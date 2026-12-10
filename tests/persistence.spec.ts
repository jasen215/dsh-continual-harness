/**
 * Pins the cross-package assumption behind `registerSessionEventType`
 * (`src/domain.ts`): the runtime `KNOWN_SESSION_EVENT_TYPES` Set that the
 * plugin mutates on mount is the SAME instance the real persistence read path
 * consults when it refuses a stored log containing an unknown non-ignorable
 * event type (`SessionFormatUnsupportedError`, "refusing to interpret the
 * log").
 *
 * This drives the real read path end-to-end — the real `SessionPersistence`
 * service from `@deepseek-ai/dsh-session-persistence` through its real JSONL
 * file backend — over hand-seeded legacy session logs. Every package here
 * resolves to one deduplicated `@deepseek-ai/dsh-session` instance, so a
 * refusal (or acceptance) while opening/reading proves the Set is shared at
 * the module level — the exact property a production harness deployment (a
 * single dsh-session version, one instance) relies on.
 * @module dsh-continual-harness
 */

import { join } from 'node:path'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import { SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { HARNESS_REFINEMENT_EVENT, registerSessionEventType } from '../src/domain.ts'

const tempDirs: string[] = []

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-persistence-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** One plain event envelope, optionally carrying the `ignorable` marker. */
function event(type: string, seq: number, data: unknown, ignorable?: true): Record<string, unknown> {
  return { type, seq, time: Date.now(), data, ...(ignorable ? { ignorable: true } : {}) }
}

/** A refinement result as committed by pre-`8ac1ac00` plugin builds. */
const legacyRefinement = { id: 'legacy-ref-1', summary: 'written before the ignorable probe landed' }

/**
 * Build one JSONL backend over `root`. dsh 0.2.1 stopped exporting the backend
 * class as a default export: the storage service now installs itself from the
 * package's plugin entry, so the only supported way to construct it is
 * `ctx.plugin(...)` and then read `ctx.sessionPersistence`. The session store
 * is mounted first because the coordinator's write path calls
 * `ctx.sessions.list()` at construction.
 */
async function backend(root: string): Promise<{ persistence: SessionPersistence }> {
  const ctx = new Context()
  new SessionStore(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  return { persistence: ctx.sessionPersistence }
}

/** The single plaintext session artifact the backend materialized under `root`. */
function findSeededLog(root: string): string {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.jsonl')) found.push(path)
    }
  }
  walk(root)
  if (found.length !== 1) throw new Error(`expected exactly one seeded log, found ${found.length}`)
  return found[0]!
}

/**
 * Seed a legacy-style stored log (header line + plain JSONL event lines,
 * uncompressed) at the exact artifact path the real JSONL backend resolves,
 * then return a FRESH backend for the read assertions.
 *
 * dsh 0.1.5 made the backend's path helper private and replaced the one-shot
 * `load(id)` inspection with `open(id, access)` + `handle.read()`. Rather than
 * recomputing the layout, let the backend materialize the artifact once and
 * rewrite that file in place — the header line it wrote is kept verbatim, so
 * only the event lines are ours.
 */
async function seedLegacyLog(
  root: string,
  id: string,
  events: readonly Record<string, unknown>[],
): Promise<{ persistence: SessionPersistence }> {
  const header = Session.create(SessionId(id)).header
  const seeding = await backend(root)
  const handle = await seeding.persistence.create(header)
  try {
    await handle.flush()
  } finally {
    await handle.close()
  }
  const path = findSeededLog(root)
  const headerLine = readFileSync(path, 'utf8').split('\n')[0]
  writeFileSync(path, `${headerLine}\n${events.map(e => JSON.stringify(e)).join('\n')}\n`)
  return backend(root)
}

/** Open `id` read-only through the real backend and return its validated log. */
async function readStored(backend: { persistence: SessionPersistence }, id: string) {
  const handle = await backend.persistence.open(SessionId(id), 'read')
  const result = await handle.read()
  await handle.close()
  return result
}

describe('persistence read gate (real coordinator + JSONL backend)', () => {
  it('refuses a stored log containing an unregistered out-of-repo event type (gate is live)', async () => {
    const persistence = await seedLegacyLog(tempRoot(), 'control-unknown-type', [
      event('todo/write', 0, { todos: [] }),
      event('harness/control-unknown', 1, { anything: true }),
    ])
    const refusal = await readStored(persistence, 'control-unknown-type').then(
      () => { throw new Error('expected SessionFormatUnsupportedError') },
      (error: unknown) => error,
    )
    expect(refusal).toBeInstanceOf(SessionFormatUnsupportedError)
    expect(String(refusal)).toContain('harness/control-unknown')
    expect(String(refusal)).toContain('refusing to interpret the log')
  })

  it('loads a legacy bare harness/refinement log once the type is registered (shared Set pin)', async () => {
    const root = tempRoot()
    const id = 'registered-bare-refinement'
    const persistence = await seedLegacyLog(root, id, [
      event('todo/write', 0, { todos: [] }),
      event(HARNESS_REFINEMENT_EVENT, 1, legacyRefinement),
    ])
    registerSessionEventType(HARNESS_REFINEMENT_EVENT)
    const inspection = await readStored(persistence, id)
    const types = inspection.events.map(e => e.type)
    expect(types).toContain('todo/write')
    expect(types).toContain(HARNESS_REFINEMENT_EVENT)
    expect(inspection.events.find(e => e.type === HARNESS_REFINEMENT_EVENT)?.data).toMatchObject(legacyRefinement)
  })

  it('loads an ignorable-marked harness/refinement log without any registration', async () => {
    const root = tempRoot()
    const id = 'ignorable-refinement'
    const persistence = await seedLegacyLog(root, id, [
      event(HARNESS_REFINEMENT_EVENT, 0, legacyRefinement, true),
    ])
    const inspection = await readStored(persistence, id)
    expect(inspection.events.map(e => e.type)).toContain(HARNESS_REFINEMENT_EVENT)
  })
})
