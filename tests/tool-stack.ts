/**
 * Shared test wiring for the current dsh tool stack.
 *
 * Since dsh 0.2.1 the tool registry no longer executes tools itself: an
 * executor plugin owns dispatch, and the agent registry requires the session
 * projection service. Every spec that mounts the real plugin therefore has to
 * mount the same services the web/desktop profiles do, then drive calls
 * through one batch-shaped `tools.execute`.
 * @module dsh-continual-harness
 */

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'

/** Mount the services a harness deployment composes before the plugin. */
export async function mountToolStack(ctx: Context): Promise<void> {
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
}

/** Execute one tool call through the mounted native executor. */
export async function executeToolCall(
  ctx: Context,
  name: string,
  args: unknown,
  agent?: Agent,
  signal: AbortSignal = new AbortController().signal,
): Promise<ToolExecutionResult> {
  const batch = await ctx.tools.execute({
    signal,
    calls: [{
      type: 'tool-call',
      id: ToolCallId(`call-${Math.random()}`),
      name,
      arguments: JSON.stringify(args),
    }],
    ...(agent === undefined ? {} : { agent }),
  })
  const result = batch.results[0]?.result
  if (result === undefined) throw new Error(`tool ${name} returned no result`)
  return result
}
