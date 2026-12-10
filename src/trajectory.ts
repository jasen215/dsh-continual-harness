/**
 * Two-layer tail-biased trajectory serialization for the review/plan prompt
 * (spec §2.3): the signal layer keeps the newest turns verbatim, the digest
 * layer summarizes everything older, and both drop host-injected boilerplate
 * that would otherwise burn the window on identical text.
 * @module dsh-continual-harness
 */

import type { Message } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

/** Default tail-biased trajectory window for planning (spec §2.3: 12k). */
export const DEFAULT_TRAJECTORY_MAX_CHARS = 12_000

/** Default fraction of the trajectory budget kept verbatim (spec §2.3). */
export const DEFAULT_TRAJECTORY_SIGNAL_RATIO = 0.5

/** Per-role char caps shared by the trajectory digest and signal layers. */
const TRAJECTORY_ROLE_CAPS = { user: 300, assistant: 200 } as const

/**
 * Source kinds that carry host-injected context rather than something the user
 * said or the agent did: runtime/app wrappers, time stamps, the agent
 * instruction file, the skill catalog, and the assembled system prompt. They
 * re-send every turn, so they carry no reviewable signal and would otherwise
 * burn the whole digest budget on identical boilerplate. Unknown kinds fall
 * through to "keep": the source map is merge-extensible, and silently dropping
 * a producer's message is worse than spending a few characters on it.
 */
const INJECTED_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'runtime-context',
  'time-context',
  'agent-instructions',
  'skill-catalog',
  'system-prompt',
])

/**
 * Cap for a compaction checkpoint, far above the ordinary user cap.
 *
 * A checkpoint is not something a person said; it is the compacted summary of
 * everything that came before, and after a compaction it is the ONLY record of
 * that span. Capping it at the 300-char user budget left a compaction-triggered
 * review with roughly 500 characters of total input, so it saw essentially no
 * history, which is exactly the failure this module exists to fix. Observed
 * summaries run ~9k chars, so this admits the substance while still bounding it.
 */
const TRAJECTORY_CHECKPOINT_CAP = 4_000

/** Source kind of the compaction checkpoint, which carries the collapsed history. */
const COMPACT_CHECKPOINT_SOURCE_KIND = 'compact-checkpoint'

/** Wrapper the checkpoint puts around the summary a reviewer must keep. */
const COMPACT_SUMMARY_OPEN = '<compacted-summary>'

/**
 * English preamble a compaction backend may prepend to its summary. It
 * instructs the *agent* to treat the summary as background, which is
 * meaningless to a reviewer and costs ~300 chars of the window. It is only a
 * fallback: the wording is backend-owned and unversioned, so the structural
 * `<compacted-summary>` wrapper is preferred whenever it is present.
 */
const COMPACT_CHECKPOINT_PREAMBLE = /^This is an automatically generated checkpoint[\s\S]*?\n\n/

/** Strip the checkpoint preamble, keeping the summary body. */
function stripCompactCheckpointPreamble(text: string): string {
  const summary = text.indexOf(COMPACT_SUMMARY_OPEN)
  if (summary > 0) return text.slice(summary)
  return text.replace(COMPACT_CHECKPOINT_PREAMBLE, '')
}

/**
 * Whether one message is host-injected context a review should not spend its
 * budget on. Assistant and tool messages are never "injected": their text is
 * the work itself. Role is checked because a `system/message` or
 * `developer/message` can carry the same repetitive prompt content as a
 * user-role injection.
 */
function isInjectedMessage(message: Pick<Message, 'source'> & { role?: Message['role'] }): boolean {
  if (message.role === 'assistant' || message.role === 'tool') return false
  const kind = (message.source as { kind?: unknown } | undefined)?.kind
  return typeof kind === 'string' && INJECTED_SOURCE_KINDS.has(kind)
}

/** Role tag the trajectory uses; only assistants are distinguished from the rest. */
function roleOf(message: Pick<Message, 'role'>): 'user' | 'assistant' {
  return message.role === 'assistant' ? 'assistant' : 'user'
}

/**
 * Render one trajectory line, or `undefined` when the message carries nothing
 * worth a line.
 *
 * An assistant turn with neither text nor a tool call (reasoning-only) used to
 * render as a bare `[assistant] ` line: pure budget waste that crowded real work
 * out of the window. Both layers truncate the body at the same per-role cap and
 * annotate tool calls, so a turn reads the same wherever it lands; only the role
 * tag differs (`user/message` for the verbatim layer, per the pre-refactor
 * format, `user` for the digest).
 */
function trajectoryLine(
  role: 'user' | 'assistant',
  blocks: Message['content'],
  verbatim: boolean,
  sourceKind?: unknown,
): string | undefined {
  let text = messageText({ content: blocks })
  const isCheckpoint = role === 'user' && sourceKind === COMPACT_CHECKPOINT_SOURCE_KIND
  // The checkpoint's preamble is exactly the per-role cap long, so without this
  // the digest showed 300 chars of "treat this as background" and cut off the
  // actual summary behind it.
  if (isCheckpoint) text = stripCompactCheckpointPreamble(text)
  const toolNames = blocks
    .filter((block): block is Extract<Message['content'][number], { type: 'tool-call' }> =>
      block.type === 'tool-call')
    .map(block => block.name)
  if (!text.trim() && toolNames.length === 0) return undefined
  // A checkpoint carries the collapsed history, so it gets the checkpoint cap
  // rather than the ordinary user cap that would reduce it to nothing.
  const cap = isCheckpoint ? TRAJECTORY_CHECKPOINT_CAP : TRAJECTORY_ROLE_CAPS[role]
  const cut = text.length > cap ? `${text.slice(0, cap)}…` : text
  const tools = toolNames.length > 0 ? ` [tools: ${[...new Set(toolNames)].join(', ')}]` : ''
  return `[${verbatim ? `${role}/message` : role}] ${cut}${tools}`
}

/**
 * Keep the newest digest lines that fit `budget`, marking how much was dropped.
 *
 * Truncation happens at LINE granularity from the tail, not by slicing the
 * joined string: a review asks "what just happened?", so the oldest lines are
 * the ones it can afford to lose, and every surviving line keeps its own
 * beginning (its role tag and the start of what was said). Only when the single
 * newest line cannot fit at all does that one line get head-truncated, because
 * dropping its head would leave a fragment with no role tag.
 */
function truncateDigestTail(lines: readonly string[], budget: number): string {
  const joined = lines.join('\n')
  const markerFor = (dropped: number) => `… (truncated, ${dropped} characters omitted)`
  // `dropped` never exceeds `joined.length`, so reserving the marker for that
  // (longest) number bounds the marker on the way back out: the real marker can
  // only be shorter.
  const body = budget - markerFor(joined.length).length - 2
  if (body <= 0) return budget > 0 ? '…' : ''
  const kept: string[] = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const add = kept.length > 0 ? 1 : 0
    if (used + add + line.length > body) {
      if (kept.length === 0) {
        kept.push(line.slice(0, body))
        used = body
      }
      break
    }
    kept.unshift(line)
    used += add + line.length
  }
  return `${markerFor(joined.length - used)}\n\n${kept.join('\n')}`
}

/**
 * Serialized text of one derived message (text blocks only). A tool result is
 * its own tool-role message in dsh 0.1.7, no longer a `tool-result` first
 * block, and contributes no text to the trajectory or the char budget either
 * way, hence the role check. `role` stays optional because the digest layer
 * passes bare blocks.
 */
export function messageText(message: Pick<Message, 'content'> & { role?: Message['role'] }): string {
  if (message.role === 'tool') return ''
  return message.content
    // explicit predicate: the `typeof` guard survives the merge-extensible
    // ContentBlock union (a plugin-added 'text' block may carry non-string text)
    .filter((block): block is { type: 'text'; text: string } =>
      block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * Two-layer tail-biased trajectory (spec §2.3): the signal layer keeps the
 * most recent messages verbatim up to `maxChars * signalRatio`; the digest
 * layer truncates everything older (user 300 / assistant 200 chars + tool
 * names). Input is the surface-ordered derived history, the same messages the
 * host loop already sent, so no event-structure re-parsing is needed.
 *
 * The contract is `result.length <= maxChars`. Both join separators are charged
 * to their layer: two chars per signal line and two for the digest/signal seam.
 *
 * Compatibility: the signal layer labels lines `[user/message]` /
 * `[assistant/message]` exactly like the pre-refactor serializer, so the
 * existing store.spec assertions keep passing; the digest layer uses the
 * shorter `[user]` / `[assistant]` tags.
 */
export function serializeTrajectory(session: Session, maxChars: number, signalRatio = DEFAULT_TRAJECTORY_SIGNAL_RATIO): string {
  if (maxChars <= 0) return ''
  const messages = session.deriveMessages()
  const signalBudget = Math.floor(maxChars * Math.min(1, Math.max(0, signalRatio)))
  const digestBudget = maxChars - signalBudget

  // Signal layer: verbatim tail, newest last, labelled with the legacy
  // event-style tags so existing tests and downstream consumers are stable.
  // tool-role messages (one tool result each) carry no planner-relevant text,
  // so they are skipped entirely instead of calling messageText.
  //
  // An oversized message is TRUNCATED and the walk continues, never a `break`.
  // A `break` here silently collapsed the whole verbatim layer to zero lines on
  // any session whose newest turn was long, which is the normal case for an
  // agent (observed assistant turns of 19k-32k chars), leaving the reviewer
  // with only opening-context boilerplate. Truncating keeps the newest turns
  // present, which is what "tail-biased" is supposed to mean.
  //
  // Two chars are reserved from the line budget for the digest/signal seam, so
  // the layers together cannot exceed maxChars.
  const lineBudget = signalBudget > 0 ? Math.max(0, signalBudget - 2) : 0
  const signalLines: string[] = []
  let signalUsed = 0
  let split = messages.length
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === 'tool') continue
    if (isInjectedMessage(message)) continue
    const line = trajectoryLine(roleOf(message), message.content, true, (message.source as { kind?: unknown })?.kind)
    if (line === undefined) continue
    // Walk newest to oldest, so every line after the first also pays a separator.
    const add = signalLines.length > 0 ? 2 : 0
    // Budget exhaustion is the only legitimate stop: everything older is then
    // carried by the digest layer.
    if (signalUsed + add + line.length > lineBudget) break
    signalLines.unshift(line)
    signalUsed += add + line.length
    split = i
  }
  // The digest layer mirrors the signal layer: tool-role messages carry no
  // planner text, host-injected context is skipped, and a message with neither
  // text nor a tool call contributes no line at all.
  const digestLines: string[] = []
  for (let i = 0; i < split; i++) {
    const message = messages[i]!
    if (message.role === 'tool') continue
    if (isInjectedMessage(message)) continue
    const line = trajectoryLine(roleOf(message), message.content, false, (message.source as { kind?: unknown })?.kind)
    if (line !== undefined) digestLines.push(line)
  }
  // The kept half is the TAIL. The previous `slice(0, body)` kept the session
  // opening and discarded everything since, which is the opposite of the
  // documented tail-bias and useless to a reviewer asking "what just happened?".
  let digest = digestLines.join('\n')
  if (digest.length > digestBudget) digest = truncateDigestTail(digestLines, digestBudget)
  const signal = signalLines.join('\n\n')
  if (!signal) return digest
  return digest ? `${digest}\n\n${signal}` : signal
}
