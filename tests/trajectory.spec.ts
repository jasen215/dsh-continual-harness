import { describe, expect, it } from 'vitest'
import { ToolCallId, createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { serializeTrajectory } from '../src/trajectory.ts'

describe('serializeTrajectory', () => {
  it('collects user and assistant text turns', () => {
    const session = Session.create(SessionId('traj-1'))
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'first prompt' }],
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'second prompt' }],
    }), { surfaceOp: 'append' })
    const text = serializeTrajectory(session, 10_000)
    expect(text).toContain('[user/message] first prompt')
    expect(text).toContain('[user/message] second prompt')
  })

  it('truncates tail-biased beyond the cap', () => {
    const session = Session.create(SessionId('traj-2'))
    const long = 'x'.repeat(2000)
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: `second prompt ${long}` }],
    }), { surfaceOp: 'append' })
    const text = serializeTrajectory(session, 300)
    // The digest layer truncates the oversized message and marks the cut,
    // and the marker itself is reserved inside the digest budget, so the
    // total output never exceeds maxChars.
    expect(text).toContain('(truncated')
    expect(text).toContain('second prompt')
    expect(text).toContain('[user]')
    expect(text.length).toBeLessThanOrEqual(300)
  })

  it('keeps the verbatim signal layer for recent messages and digests older ones', () => {
    const session = Session.create(SessionId('traj-3'))
    const old = 'old-' + 'x'.repeat(2000)
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: old }] }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'recent prompt' }] }), { surfaceOp: 'append' })
    const text = serializeTrajectory(session, 12_000, 0.5)
    expect(text).toContain('recent prompt')     // signal layer verbatim
    expect(text).toContain(old.slice(0, 300))   // digest layer truncated to 300
    expect(text).not.toContain(old.slice(300))  // truncated away
  })

  it('returns empty string for a non-positive budget', () => {
    const session = Session.create(SessionId('traj-4'))
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] }), { surfaceOp: 'append' })
    expect(serializeTrajectory(session, 0)).toBe('')
    expect(serializeTrajectory(session, -5)).toBe('')
  })

  it('annotates assistant tool calls in the digest layer with tool names', () => {
    const session = Session.create(SessionId('traj-5'))
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({
        source: { provider: 'p', model: 'm' },
        content: [
          { type: 'text', text: 'summary ' + 'y'.repeat(300) },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'bash', arguments: '{}' },
        ],
      }),
    } as never, { surfaceOp: 'append' })
    const text = serializeTrajectory(session, 12_000, 0.5)
    expect(text).toContain('[tools: bash]')
  })

  it('clamps the signal ratio into [0,1]', () => {
    const session = Session.create(SessionId('traj-6'))
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'a'.repeat(100) }] }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'recent' }] }), { surfaceOp: 'append' })
    // ratio >1 clamps to 1: everything fits the verbatim signal layer.
    const high = serializeTrajectory(session, 1_000, 2)
    expect(high).toContain('[user/message]')
    expect(high).not.toContain('[user]')
    // ratio <0 clamps to 0: nothing is kept verbatim, all digested.
    const low = serializeTrajectory(session, 1_000, -1)
    expect(low).toContain('[user]')
    expect(low).not.toContain('[user/message]')
  })

  it('keeps the total trajectory within maxChars when both layers overflow', () => {
    // A signal layer packed with many short turns plus a digest that overflows
    // its budget: the total must still respect maxChars, with the cut marker
    // reserved inside the digest budget rather than added on top. Every ratio
    // is checked because the signal layer's own join separators used to be
    // free, so mid ratios overflowed the cap even when the extremes did not.
    const session = Session.create(SessionId('traj-7'))
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'old-1 ' + 'a'.repeat(250) }] }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'old-2 ' + 'b'.repeat(250) }] }), { surfaceOp: 'append' })
    for (let i = 0; i < 200; i++) {
      session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `u${i}` }] }), { surfaceOp: 'append' })
    }
    for (const ratio of [0, 0.25, 0.5, 0.9, 1]) {
      const text = serializeTrajectory(session, 1_000, ratio)
      expect(text.length, `ratio ${ratio}`).toBeLessThanOrEqual(1_000)
    }
    expect(serializeTrajectory(session, 1_000, 0.9)).toContain('(truncated')
  })

  it('keeps recent turns verbatim even when the newest one exceeds the per-role cap', () => {
    // Regression: the signal walk used to `break` on the first oversized message
    // instead of truncating it. Real sessions end with a long assistant turn, so
    // that `break` collapsed the verbatim layer to zero lines and the reviewer
    // only ever saw opening boilerplate. Order matters, which is exactly why the
    // original case above never caught it: it put the long message FIRST.
    const session = Session.create(SessionId('traj-overlong-tail'))
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'old context' }],
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'please stop using pwsh' }],
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        source: { provider: 'p', model: 'm' },
        content: [{ type: 'text', text: 'long answer ' + 'y'.repeat(2000) }],
      }),
    } as never, { surfaceOp: 'append' })
    const text = serializeTrajectory(session, 12_000, 0.5)
    // The newest (oversized) turn and the recent correction both survive verbatim.
    expect(text).toContain('[assistant/message] long answer')
    expect(text).toContain('[user/message] please stop using pwsh')
  })

  it('omits host-injected context and empty assistant turns from both layers', () => {
    // Injected context re-sends every turn. Observed on a real gate call: 39% of
    // the digest budget was runtime/time/instruction/skill boilerplate and 28%
    // was tool-only assistant turns, leaving 27% for actual work.
    const session = Session.create(SessionId('traj-noise'))
    session.append('user/message', createUserMessage({
      source: { kind: 'runtime-context' },
      content: [{ type: 'text', text: 'INJECTED-RUNTIME-BOILERPLATE' }],
    } as never), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      source: { kind: 'skill-catalog' },
      content: [{ type: 'text', text: 'INJECTED-SKILL-CATALOG' }],
    } as never), { surfaceOp: 'append' })
    // A reasoning-only assistant turn has neither prose nor a tool call.
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        source: { provider: 'p', model: 'm' },
        content: [],
      }),
    } as never, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'the real question' }],
    }), { surfaceOp: 'append' })
    // The assembled system prompt is the same class of repeated boilerplate; a
    // `system/message` carries it with a non-user role, which the role guard
    // must not mistake for work.
    session.append('system/message', {
      turn: 2,
      step: 1,
      message: createSystemMessage('INJECTED-SYSTEM-PROMPT'),
    } as never, { surfaceOp: 'append' })
    // And the newest message is injected context, so the SIGNAL layer is the one
    // that has to skip it (the fixtures above only exercise the digest skip).
    session.append('user/message', createUserMessage({
      source: { kind: 'time-context' },
      content: [{ type: 'text', text: 'INJECTED-NEWEST-TIME' }],
    } as never), { surfaceOp: 'append' })
    const text = serializeTrajectory(session, 12_000, 0.5)
    expect(text).toContain('the real question')
    expect(text).not.toContain('INJECTED-RUNTIME-BOILERPLATE')
    expect(text).not.toContain('INJECTED-SKILL-CATALOG')
    expect(text).not.toContain('INJECTED-SYSTEM-PROMPT')
    expect(text).not.toContain('INJECTED-NEWEST-TIME')
    expect(text).not.toContain('[assistant] \n')
  })

  it('truncates the digest from the head, keeping the most recent older lines', () => {
    // Regression: the digest used `slice(0, body)`, which kept the opening of the
    // session and discarded everything since — the opposite of the documented
    // tail bias, and useless to a reviewer asking "what just happened?".
    const session = Session.create(SessionId('traj-digest-tail'))
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'EARLIEST-MARKER ' + 'a'.repeat(200) }],
    }), { surfaceOp: 'append' })
    for (let i = 0; i < 40; i++) {
      session.append('user/message', createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `filler-${i} ` + 'b'.repeat(200) }],
      }), { surfaceOp: 'append' })
    }
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'NEWEST-OLDER-MARKER' }],
    }), { surfaceOp: 'append' })
    // Force everything into the digest by spending no budget on the signal layer.
    const text = serializeTrajectory(session, 2_000, 0)
    expect(text).toContain('(truncated')
    expect(text).toContain('NEWEST-OLDER-MARKER')
    expect(text).not.toContain('EARLIEST-MARKER')
    expect(text.length).toBeLessThanOrEqual(2_000)
  })

  it('counts the omitted characters accurately when even the newest digest line is cut', () => {
    // Regression: the partial-line branch kept the head of the newest line
    // without counting it, so the marker overstated the omission by exactly the
    // prefix it had just kept.
    const session = Session.create(SessionId('traj-digest-marker'))
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'OLDEST-MARKER ' + 'a'.repeat(400) }],
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'NEWEST-MARKER ' + 'b'.repeat(400) }],
    }), { surfaceOp: 'append' })
    // Ratio 0 puts everything in the digest, so the untruncated form is the
    // exact character count the marker's arithmetic must add up to.
    const whole = serializeTrajectory(session, 12_000, 0)
    const cut = serializeTrajectory(session, 200, 0)
    expect(cut.length).toBeLessThanOrEqual(200)
    const match = /^… \(truncated, (\d+) characters omitted\)\n\n/.exec(cut)
    expect(match).not.toBeNull()
    expect(Number(match![1]) + cut.length - match![0].length).toBe(whole.length)
  })

  it('keeps the compact-checkpoint summary but drops its preamble', () => {
    // The preamble is exactly the 300-char per-role cap, so before this the
    // digest showed 300 chars of "treat this as background" and cut off the
    // 8.8k summary that is the only surviving record of the collapsed span.
    const preamble = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'
    const session = Session.create(SessionId('traj-checkpoint'))
    session.append('user/message', createUserMessage({
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: `${preamble}\n\n<compacted-summary>REAL-SUMMARY-CONTENT</compacted-summary>` }],
    } as never), { surfaceOp: 'append' })
    const text = serializeTrajectory(session, 12_000, 0.5)
    expect(text).toContain('REAL-SUMMARY-CONTENT')
    expect(text).not.toContain('without acknowledging this checkpoint')
  })

  it('finds the checkpoint summary through its wrapper even when the preamble wording changes', () => {
    // The English preamble is backend-owned and unversioned, so the structural
    // wrapper, not the sentence, is what the strip relies on.
    const session = Session.create(SessionId('traj-checkpoint-wrapper'))
    session.append('user/message', createUserMessage({
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: 'Lokaler Checkpoint: als Hintergrund behandeln.\n\n<compacted-summary>WRAPPED-SUMMARY-CONTENT</compacted-summary>' }],
    } as never), { surfaceOp: 'append' })
    const text = serializeTrajectory(session, 12_000, 0.5)
    expect(text).toContain('WRAPPED-SUMMARY-CONTENT')
    expect(text).not.toContain('Lokaler Checkpoint')
  })

  it('gives a compaction checkpoint a budget large enough to carry the collapsed history', () => {
    // Regression: after a compaction the checkpoint is the only record of
    // everything before it, yet it was capped at the 300-char user budget and
    // trimmed into a ~500-char total input — a review that saw no history at
    // all. Observed summaries run ~9k chars.
    const summary = 'HISTORY-MARKER ' + 'z'.repeat(3_000)
    const session = Session.create(SessionId('traj-checkpoint-budget'))
    session.append('user/message', createUserMessage({
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: `\n\n<compacted-summary>${summary}</compacted-summary>` }],
    } as never), { surfaceOp: 'append' })
    const text = serializeTrajectory(session, 12_000, 0.5)
    expect(text).toContain('HISTORY-MARKER')
    // Far more than the 300-char user cap made it through.
    expect(text.length).toBeGreaterThan(1_000)
  })
})
