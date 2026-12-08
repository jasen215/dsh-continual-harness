import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import { ToolCallId, createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { HarnessStore, serializeTrajectory } from '../src/store.ts'
import { HARNESS_REFINEMENT_EVENT, HARNESS_SCHEMA_VERSION } from '../src/domain.ts'
import { getGlobalHarnessStateDir, getLocalHarnessStateDir, loadHarnessState, saveHarnessState } from '../src/storage.ts'
import type { RefinementProposal } from '../src/types.ts'

const tempDirs: string[] = []

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-store-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface StubAgent {
  readonly agent: Agent
  readonly session: Session
  setStatus(status: AgentStatus): void
}

/** Build one registry-compatible live agent with a durable session. */
function stubAgent(rawId: string, cwd?: string): StubAgent {
  const id = SessionId(rawId)
  const session = cwd === undefined
    ? Session.create(id)
    : Session.create(id, undefined, {
        version: SESSION_FORMAT_VERSION,
        id,
        createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
        isSeeded: false,
        cwd,
      })
  let status: AgentStatus = 'running'
  const agent: Agent = {
    id: session.id,
    options: { provider: 'test-provider', model: 'test-model' },
    session,
    inbox: undefined as never,
    get status() { return status },
    ctx: new Context(),
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
  }
  return { agent, session, setStatus(value) { status = value } }
}

describe('HarnessStore', () => {
  /** Hermetic store: harness root + skills dir both inside one temp home. */
  function testStore(ctx: Context, root: string): HarnessStore {
    // The plugin default anchor is `stable` (cache-preserving, index-only). These
    // tests describe per-question rendering and ranking, so they pin the anchor
    // they are about instead of inheriting whatever the default becomes.
    return new HarnessStore(ctx, { harnessRoot: root, skillsDir: join(root, 'skills'), injectionAnchor: 'query' })
  }

  it('tags a live commit with the Workspace DSH accounts the session to', () => {
    const home = tempHome()
    // The workspace the user registered is the outer directory; the session cwd
    // is a nested repository. The user's unit is what the entry must be tagged
    // with, because that is the grouping the model's context will be ranked by.
    const workspaceRoot = join(home, 'monorepo')
    const nestedRepo = join(workspaceRoot, 'packages', 'app')
    mkdirSync(join(nestedRepo, '.git'), { recursive: true })
    const store = new HarnessStore(new Context(), {
      harnessRoot: home,
      skillsDir: join(home, 'skills'),
      workspacePathFor: sessionId => sessionId === 'ws-agent' ? workspaceRoot : undefined,
    })
    const { agent } = stubAgent('ws-agent', nestedRepo)

    store.applyRefinement(agent, {
      id: 'refine_ws',
      summary: 'note in this project',
      edits: [{ action: 'create', kind: 'memory', id: 'ws-note', blastRadius: 'project', content: 'x' }],
    }, { global: true })

    const state = JSON.parse(readFileSync(join(home, 'harness_state.json'), 'utf8')) as {
      entries: { memory: Record<string, { projects?: string[] }> }
    }
    expect(state.entries.memory['ws-note']?.projects).toEqual(['monorepo'])
  })

  it('records injections and exposes persisted usage stats', () => {
    const home = tempHome()
    const store = testStore(new Context(), home)
    const { agent } = stubAgent('usage-agent')

    store.recordInjections(agent, ['global:memory:fact', 'global:memory:fact', 'local:usage-agent:memory:note'])

    expect(store.usageStatsFor('global:memory:fact')).toEqual({ injectionCount: 2, lastInjectedAt: expect.any(String) })
    expect(store.usageStatsFor('local:usage-agent:memory:note')).toEqual({ injectionCount: 1, lastInjectedAt: expect.any(String) })
    const lines = readFileSync(join(home, 'usage.events.jsonl'), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(3)
    expect(lines.map(line => JSON.parse(line).key)).toEqual([
      'global:memory:fact',
      'global:memory:fact',
      'local:usage-agent:memory:note',
    ])
  })

  it('does nothing for an empty injection list', () => {
    const home = tempHome()
    const store = testStore(new Context(), home)
    const { agent } = stubAgent('usage-empty')

    store.recordInjections(agent, [])

    expect(existsSync(join(home, 'usage.events.jsonl'))).toBe(false)
    expect(store.usageStatsFor('global:memory:missing')).toBeUndefined()
  })

  it('lazy-loads usage stats from an existing event log', () => {
    const home = tempHome()
    writeFileSync(join(home, 'usage.events.jsonl'), [
      JSON.stringify({ key: 'global:memory:fact', at: '2026-01-01T00:00:00.000Z' }),
      JSON.stringify({ key: 'global:memory:fact', at: '2026-01-02T00:00:00.000Z' }),
    ].join('\n') + '\n')
    const store = testStore(new Context(), home)

    expect(store.usageStatsFor('global:memory:fact')).toEqual({
      injectionCount: 2,
      lastInjectedAt: '2026-01-02T00:00:00.000Z',
    })
  })

  it('does not throw when usage log loading fails', () => {
    const home = tempHome()
    mkdirSync(join(home, 'usage.events.jsonl'))
    const store = testStore(new Context(), home)
    const { agent } = stubAgent('usage-failure')

    expect(() => store.recordInjections(agent, ['global:memory:fact'])).not.toThrow()
    expect(store.usageStatsFor('global:memory:fact')?.injectionCount).toBe(1)
  })

  it('applies a refinement locally: state file, merged view, and history from the store', () => {
    const ctx = new Context()
    const store = testStore(ctx, tempHome())
    const { agent, session } = stubAgent('agent-1')
    const plan: RefinementProposal = {
      id: 'refine_1',
      summary: 'remember',
      edits: [{ action: 'create', kind: 'memory', id: 'fact', blastRadius: 'project', content: 'durable' }],
    }
    const result = store.applyRefinement(agent, plan, {})
    expect(result.scope).toBe('local')
    // No informational session event is written: an out-of-repo append would
    // make the whole log refuse a cold read (see `registerSessionEventType`
    // in domain.ts); history() reads the on-disk store instead.
    expect(session.snapshotEvents().some(event => event.type === HARNESS_REFINEMENT_EVENT)).toBe(false)
    expect(store.state(agent).entries.memory['fact']?.content).toBe('durable')
    expect(store.history(agent).map(entry => entry.id)).toEqual(['refine_1'])
  })

  it('keeps the state file conclusion-only while the session journal holds full records', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = testStore(ctx, home)
    const { agent } = stubAgent('journal-agent')
    store.applyRefinement(agent, {
      id: 'refine_j', summary: 'update',
      edits: [{ action: 'create', kind: 'memory', id: 'note', blastRadius: 'project', content: 'first' }],
    }, {})
    const sessionDir = getLocalHarnessStateDir(home, 'journal-agent')
    // Session journal: the full record with snapshot bodies, for rollback.
    const journal = readFileSync(join(sessionDir, 'refinements.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(journal).toHaveLength(1)
    expect(journal[0]?.id).toBe('refine_j')
    expect(journal[0]?.appliedEdits[0]?.after).toBe('first')
    expect(journal[0]?.appliedEdits[0]?.afterEntry?.content).toBe('first')
    // State file copy: conclusion-only — same id/summary/edit metadata, no bodies.
    const saved = loadHarnessState(sessionDir)
    expect(saved.refinements[0]?.id).toBe('refine_j')
    expect(saved.refinements[0]?.summary).toBe('update')
    expect(saved.refinements[0]?.appliedEdits[0]).toMatchObject({ action: 'create', kind: 'memory', id: 'note', blastRadius: 'project', applied: true })
    expect(saved.refinements[0]?.appliedEdits[0]?.after).toBeUndefined()
    expect(saved.refinements[0]?.appliedEdits[0]?.afterEntry).toBeUndefined()
  })

  it('rolls back a refinement from the merged history', () => {
    const ctx = new Context()
    const store = testStore(ctx, tempHome())
    const { agent } = stubAgent('agent-2')
    const plan: RefinementProposal = {
      id: 'refine_2',
      summary: 'add',
      edits: [{ action: 'create', kind: 'memory', id: 'temp', blastRadius: 'project', content: 'x' }],
    }
    store.applyRefinement(agent, plan, {})
    const rollback = store.rollbackRefinement(agent, 'refine_2', {})
    expect(rollback.rollbackOf).toBe('refine_2')
    expect(store.state(agent).entries.memory['temp']).toBeUndefined()
  })

  it('applies globally and persists the cross-session history', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = testStore(ctx, home)
    const { agent } = stubAgent('agent-3')
    const plan: RefinementProposal = {
      id: 'refine_3',
      summary: 'global',
      edits: [{ action: 'create', kind: 'prompt', id: 'global-note', blastRadius: 'project', content: 'cross-session' }],
    }
    store.applyRefinement(agent, plan, { global: true })
    expect(store.state(agent).entries.prompt['global-note']?.content).toBe('cross-session')
    expect(store.history(agent).map(entry => entry.id)).toContain('refine_3')
    expect(store.render(agent).overview).toContain('global-note')
  })

  it('promotes a local entry to global by copy, leaving local unchanged', () => {
    const ctx = new Context()
    const store = testStore(ctx, tempHome())
    const { agent } = stubAgent('promote-1')
    store.applyRefinement(agent, {
      id: 'rp1', summary: 'local seed',
      edits: [{ action: 'create', kind: 'memory', id: 'lesson', blastRadius: 'project', content: 'durable' }],
    }, {})
    const out = store.promoteEntry(agent, 'lesson')
    expect(out.applied).toBe(true)
    expect(store.globalState().entries.memory['lesson']?.content).toBe('durable')
    expect(store.localState(agent).entries.memory['lesson']?.content).toBe('durable')
  })

  it('promotes every persisted local field without changing local state', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = testStore(ctx, home)
    const { agent } = stubAgent('promote-full')
    store.applyRefinement(agent, {
      id: 'rp-full', summary: 'local skill',
      edits: [{
        action: 'create', kind: 'skill', id: 'complete-skill', content: 'body', title: 'Title', blastRadius: 'project',
        description: 'Description', reference: 'Reference', arguments: '{"mode":"fast"}',
        metadata: { sourceSession: 'original', lifecycleState: 'archived', pinned: true, lastInjectedAt: 'when' },
      }],
    }, {})
    const localBefore = structuredClone(store.localState(agent).entries.skill['complete-skill'])
    expect(store.promoteEntry(agent, 'complete-skill').applied).toBe(true)
    const promoted = store.globalState().entries.skill['complete-skill']
    expect(promoted).toMatchObject({
      content: 'body', title: 'Title', description: 'Description', reference: 'Reference', arguments: '{"mode":"fast"}',
      metadata: { sourceSession: 'original', lifecycleState: 'archived', pinned: true, lastInjectedAt: 'when' },
    })
    expect(promoted?.updatedAt).toEqual(expect.any(String))
    expect(store.localState(agent).entries.skill['complete-skill']).toEqual(localBefore)
  })

  it('refuses to promote a session-radius entry into the store every session reads', () => {
    const ctx = new Context()
    const store = testStore(ctx, tempHome())
    const { agent } = stubAgent('promote-session')
    store.applyRefinement(agent, {
      id: 'rp-session', summary: 'session seed',
      edits: [{ action: 'create', kind: 'memory', id: 'session-fact', content: 'only here', blastRadius: 'session' }],
    }, {})
    // The local copy is legal, the global layer is not (3.4.1), and the refusal
    // must be reported instead of swallowed as a successful promotion.
    const out = store.promoteEntry(agent, 'session-fact')
    expect(out.applied).toBe(false)
    expect(out.error).toContain(`blastRadius 'session'`)
    expect(store.globalState().entries.memory['session-fact']).toBeUndefined()
    expect(store.localState(agent).entries.memory['session-fact']?.content).toBe('only here')
  })

  it('reports an unknown local id without changing either store', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = testStore(ctx, home)
    const { agent } = stubAgent('promote-missing')
    expect(store.promoteEntry(agent, 'missing')).toEqual({ applied: false, error: 'local entry not found: missing' })
    expect(store.globalState().entries).toEqual({ prompt: {}, memory: {}, skill: {}, subagent: {} })
  })

  it('rejects an ambiguous id shared by multiple kinds instead of picking one', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = testStore(ctx, home)
    const { agent } = stubAgent('promote-ambig')
    store.applyRefinement(agent, {
      id: 'rp-a', summary: 'seed memory',
      edits: [{ action: 'create', kind: 'memory', id: 'same', blastRadius: 'project', content: 'm' }],
    }, {})
    store.applyRefinement(agent, {
      id: 'rp-b', summary: 'seed skill',
      edits: [{ action: 'create', kind: 'skill', id: 'same', blastRadius: 'project', content: 's' }],
    }, {})
    expect(store.promoteEntry(agent, 'same')).toEqual({ applied: false, error: 'ambiguous local id: same' })
    expect(store.globalState().entries).toEqual({ prompt: {}, memory: {}, skill: {}, subagent: {} })
  })

  it('promote conflicts when the global id already exists and leaves everything unchanged', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = testStore(ctx, home)
    const { agent } = stubAgent('promote-2')
    store.applyRefinement(agent, {
      id: 'rp2', summary: 'seed both',
      edits: [{ action: 'create', kind: 'memory', id: 'same', blastRadius: 'project', content: 'local' }],
    }, {})
    store.applyRefinement(agent, {
      id: 'rp3', summary: 'seed global',
      edits: [{ action: 'create', kind: 'memory', id: 'same', blastRadius: 'project', content: 'global' }],
    }, { global: true })
    const out = store.promoteEntry(agent, 'same')
    expect(out.applied).toBe(false)
    expect(out.error).toBe('global id conflict')
    expect(store.globalState().entries.memory['same']?.content).toBe('global')
  })

  it('renders an empty overview when nothing is stored', () => {
    const store = testStore(new Context(), tempHome())
    const { agent } = stubAgent('agent-4')
    expect(store.render(agent).overview).toContain('# Continual Harness State')
    expect(store.render(agent).overview).toContain('- none')
  })

  it('materializes skill edits as SKILL.md bundles and restores them on rollback', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = testStore(ctx, home)
    const { agent } = stubAgent('agent-5')
    const bundle = join(home, 'skills', 'repro', 'SKILL.md')
    store.applyRefinement(agent, {
      id: 'refine_skill',
      summary: 'add repro skill',
      edits: [{ action: 'create', kind: 'skill', id: 'repro', blastRadius: 'project', content: 'repro body', description: 'reproduce fast' }],
    }, {})
    expect(existsSync(bundle)).toBe(true)
    expect(readFileSync(bundle, 'utf8')).toContain('name: repro')
    expect(readFileSync(bundle, 'utf8')).toContain('repro body')

    store.rollbackRefinement(agent, 'refine_skill', {})
    expect(existsSync(bundle)).toBe(false)
    expect(store.state(agent).entries.skill['repro']).toBeUndefined()
  })

  it('removes archived skill bundles and restores them on unarchive', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = testStore(ctx, home)
    const { agent } = stubAgent('agent-archive-skill')
    const bundle = join(home, 'skills', 'repro', 'SKILL.md')

    store.applyRefinement(agent, {
      id: 'skill_seed',
      summary: 'seed skill',
      edits: [{ action: 'create', kind: 'skill', id: 'repro', blastRadius: 'project', content: 'body' }],
    }, {})
    expect(existsSync(bundle)).toBe(true)

    store.applyRefinement(agent, {
      id: 'skill_archive',
      summary: 'archive skill',
      edits: [{ action: 'update', kind: 'skill', id: 'repro', blastRadius: 'project', archive: true, reason: 'hide' }],
    }, {})
    expect(existsSync(bundle)).toBe(false)

    store.applyRefinement(agent, {
      id: 'skill_unarchive',
      summary: 'restore skill',
      edits: [{ action: 'update', kind: 'skill', id: 'repro', blastRadius: 'project', archive: false, reason: 'restore' }],
    }, {})
    expect(existsSync(bundle)).toBe(true)
  })

  it('materializes a repeated skill touch once', () => {
    const root = tempHome()
    const ctx = new Context()
    const store = new HarnessStore(ctx, { harnessRoot: root, skillsDir: join(root, 'skills') })
    const { agent } = stubAgent('repeated-skill-touch')

    store.applyRefinement(agent, {
      id: 'seed_repeated_skill',
      summary: 'seed skill',
      edits: [{ action: 'create', kind: 'skill', id: 'repeat-demo', blastRadius: 'project', content: 'before', description: 'Use repeat demo' }],
    }, { global: true })
    const result = store.applyRefinement(agent, {
      id: 'update_repeated_skill',
      summary: 'update skill twice',
      edits: [
        { action: 'update', kind: 'skill', id: 'repeat-demo', blastRadius: 'project', content: 'after', reason: 'first update' },
        { action: 'update', kind: 'skill', id: 'repeat-demo', blastRadius: 'project', content: 'after', reason: 'second update' },
      ],
    }, { global: true })

    expect(result.appliedEdits.filter(edit => edit.applied)).toHaveLength(2)
    expect(result.materialization.written).toHaveLength(1)
    expect(result.materialization.unchanged).toHaveLength(0)
  })

  it('materializes a skill bundle with files and returns a completed materialization', () => {
    const root = tempHome()
    const ctx = new Context()
    const store = new HarnessStore(ctx, { harnessRoot: root, skillsDir: join(root, 'skills') })
    const { agent } = stubAgent('m')
    const result = store.applyRefinement(agent, {
      id: 'refine_bundle',
      summary: 'create a bundle skill',
      edits: [{
        action: 'create', kind: 'skill', id: 'bundle-demo', blastRadius: 'project',
        description: 'Use whenever bundling',
        content: '## Steps\\n1. Run `scripts/bundle.py`',
        files: { 'scripts/bundle.py': 'print(1)', 'references/t.md': '# t' },
      }],
    }, { global: true })
    expect(result.materialization.status).toBe('completed')
    expect(existsSync(join(root, 'skills', 'bundle-demo', 'SKILL.md'))).toBe(true)
    expect(readFileSync(join(root, 'skills', 'bundle-demo', 'scripts', 'bundle.py'), 'utf8')).toBe('print(1)')
    expect(result.materialization.written).toHaveLength(3)
  })

  it('rejects a create edit whose target is an existing empty directory', () => {
    const root = tempHome()
    const ctx = new Context()
    const store = new HarnessStore(ctx, { harnessRoot: root, skillsDir: join(root, 'skills') })
    mkdirSync(join(root, 'skills', 'empty'), { recursive: true })
    const { agent } = stubAgent('m')
    const result = store.applyRefinement(agent, {
      id: 'refine_empty_conflict',
      summary: 'take an existing directory',
      edits: [{ action: 'create', kind: 'skill', id: 'empty', blastRadius: 'project', content: 'body' }],
    }, { global: true })
    const failed = result.appliedEdits.find(edit => edit.id === 'empty')
    expect(failed?.applied).toBe(false)
    expect(failed?.error).toContain('not harness-owned')
    expect(existsSync(join(root, 'skills', 'empty', 'SKILL.md'))).toBe(false)
  })

  it('rejects a create edit whose target directory holds a non-harness-owned SKILL.md', () => {
    const root = tempHome()
    const ctx = new Context()
    const store = new HarnessStore(ctx, { harnessRoot: root, skillsDir: join(root, 'skills') })
    mkdirSync(join(root, 'skills', 'taken'), { recursive: true })
    writeFileSync(join(root, 'skills', 'taken', 'SKILL.md'), '---\\nname: taken\\n---\\nuser skill')
    const { agent } = stubAgent('m')
    const result = store.applyRefinement(agent, {
      id: 'refine_conflict',
      summary: 'take a used name',
      edits: [{ action: 'create', kind: 'skill', id: 'taken', blastRadius: 'project', content: 'body' }],
    }, { global: true })
    const failed = result.appliedEdits.find(edit => edit.id === 'taken')
    expect(failed?.applied).toBe(false)
    expect(failed?.error).toContain('not harness-owned')
    expect(readFileSync(join(root, 'skills', 'taken', 'SKILL.md'), 'utf8')).toBe('---\\nname: taken\\n---\\nuser skill')
  })

  it('reports a partial materialization when a non-harness-owned bundle is targeted by an update', () => {
    const root = tempHome()
    const ctx = new Context()
    const store = new HarnessStore(ctx, { harnessRoot: root, skillsDir: join(root, 'skills') })
    // seed a harness-owned bundle
    const { agent } = stubAgent('m')
    store.applyRefinement(agent, {
      id: 'refine_seed', summary: 'seed',
      edits: [{ action: 'create', kind: 'skill', id: 'ours', blastRadius: 'project', content: 'body', description: 'use ours' }],
    }, { global: true })
    // replace the seeded SKILL.md with a user-owned one, then update must skip
    writeFileSync(join(root, 'skills', 'ours', 'SKILL.md'), '---\\nname: ours\\n---\\nuser skill')
    const result = store.applyRefinement(agent, {
      id: 'refine_update', summary: 'update',
      edits: [{ action: 'update', kind: 'skill', id: 'ours', blastRadius: 'project', content: 'body2', reason: 'why' }],
    }, { global: true })
    expect(result.materialization.status).toBe('partial')
    expect(result.materialization.skipped).toEqual([join(root, 'skills', 'ours')])
    expect(readFileSync(join(root, 'skills', 'ours', 'SKILL.md'), 'utf8')).toBe('---\\nname: ours\\n---\\nuser skill')
  })

  it('applies store-configured growth limit and protected layers', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = new HarnessStore(ctx, {
      harnessRoot: home,
      skillsDir: join(home, 'skills'),
      maxEntryGrowth: 0.1,
      protectedKinds: ['skill'],
    })
    const { agent } = stubAgent('agent-gov')

    // growth limit: an update growing 100 -> 200 chars (100% > 10%) is rejected
    store.applyRefinement(agent, {
      id: 'refine_seed',
      summary: 'seed a long memory',
      edits: [{ action: 'create', kind: 'memory', id: 'long', blastRadius: 'project', content: 'x'.repeat(100) }],
    }, {})
    const grown = store.applyRefinement(agent, {
      id: 'refine_grow',
      summary: 'grow too much',
      edits: [{ action: 'update', kind: 'memory', id: 'long', blastRadius: 'project', reason: 'grow', content: 'y'.repeat(200) }],
    }, {})
    expect(grown.appliedEdits[0]!.applied).toBe(false)
    expect(grown.appliedEdits[0]!.error).toBe('entry growth exceeds the maxEntryGrowth cap')
    expect(store.state(agent).entries.memory['long']!.content).toBe('x'.repeat(100))

    // protected layer: an automatic-path write of a protected global skill is
    // rejected — here the configured protectedKinds gate fires first
    saveHarnessState(getGlobalHarnessStateDir(home), {
      schemaVersion: HARNESS_SCHEMA_VERSION,
      entries: {
        prompt: {},
        memory: {},
        skill: {
          'pinned-skill': {
            id: 'pinned-skill',
            kind: 'skill',
            version: 1,
            content: 'protected body',
            updatedAt: '2026-01-01T00:00:00.000Z',
            protection: 'pinned',
          },
        },
        subagent: {},
      },
      refinements: [],
    })
    const automatic = store.applyRefinement(agent, {
      id: 'refine_auto',
      summary: 'automatic write',
      edits: [{ action: 'update', kind: 'skill', id: 'pinned-skill', blastRadius: 'project', reason: 'auto', content: 'tampered' }],
    }, { automatic: true, global: true })
    expect(automatic.appliedEdits[0]!.applied).toBe(false)
    expect(automatic.appliedEdits[0]!.error).toBe('kind skill is protected from automatic refinement')
    expect(store.state(agent).entries.skill['pinned-skill']?.content).toBe('protected body')

    // with an empty protectedKinds list, the per-entry protection guard still
    // rejects the same automatic write (the second line of defense)
    const perEntryStore = new HarnessStore(ctx, {
      harnessRoot: home,
      skillsDir: join(home, 'skills'),
      protectedKinds: [],
    })
    const perEntry = perEntryStore.applyRefinement(agent, {
      id: 'refine_auto_per_entry',
      summary: 'automatic write',
      edits: [{ action: 'update', kind: 'skill', id: 'pinned-skill', blastRadius: 'project', reason: 'auto', content: 'tampered' }],
    }, { automatic: true, global: true })
    expect(perEntry.appliedEdits[0]!.applied).toBe(false)
    expect(perEntry.appliedEdits[0]!.error).toBe('protected entries are mutable only in explicit user sessions')
  })

  it('rejects automatic-path writes on a configured protected kind, even for unprotected entries', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = new HarnessStore(ctx, {
      harnessRoot: home,
      skillsDir: join(home, 'skills'),
      protectedKinds: ['skill'],
    })
    const { agent } = stubAgent('agent-protected-kind')
    const automatic = store.applyRefinement(agent, {
      id: 'refine_auto_kind',
      summary: 'automatic skill create',
      edits: [{ action: 'create', kind: 'skill', id: 'fresh-skill', blastRadius: 'project', content: 'body' }],
    }, { automatic: true })
    expect(automatic.appliedEdits[0]!.applied).toBe(false)
    expect(automatic.appliedEdits[0]!.error).toBe('kind skill is protected from automatic refinement')
    expect(store.state(agent).entries.skill['fresh-skill']).toBeUndefined()
    // the explicit tool path (no `automatic`) may still write the kind
    const manual = store.applyRefinement(agent, {
      id: 'refine_manual_kind',
      summary: 'explicit skill create',
      edits: [{ action: 'create', kind: 'skill', id: 'fresh-skill', blastRadius: 'project', content: 'body' }],
    }, {})
    expect(manual.appliedEdits[0]!.applied).toBe(true)
    expect(store.state(agent).entries.skill['fresh-skill']?.content).toBe('body')
  })

  it('rejects a commit over entries changed between planning and commit via the captured baseline', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = testStore(ctx, home)
    const { agent } = stubAgent('agent-baseline')
    store.applyRefinement(agent, {
      id: 'seed',
      summary: 'seed',
      edits: [{ action: 'create', kind: 'memory', id: 'fact', blastRadius: 'project', content: 'original' }],
    }, {})
    // the state the planner saw
    const planningBaseline = store.localState(agent)
    // a concurrent change lands between planning and commit
    store.applyRefinement(agent, {
      id: 'concurrent',
      summary: 'concurrent',
      edits: [{ action: 'update', kind: 'memory', id: 'fact', blastRadius: 'project', reason: 'other writer', content: 'changed concurrently' }],
    }, {})
    const result = store.applyRefinement(agent, {
      id: 'stale',
      summary: 'stale plan',
      edits: [{ action: 'update', kind: 'memory', id: 'fact', blastRadius: 'project', reason: 'stale plan', content: 'stale write' }],
    }, { baseline: planningBaseline })
    expect(result.appliedEdits[0]!.applied).toBe(false)
    expect(result.appliedEdits[0]!.error).toBe('entry changed during refinement planning')
    expect(store.state(agent).entries.memory['fact']!.content).toBe('changed concurrently')
  })

  it('a commit without a captured baseline keeps the commit-time read (rollback semantics)', () => {
    const ctx = new Context()
    const home = tempHome()
    const store = testStore(ctx, home)
    const { agent } = stubAgent('agent-no-baseline')
    store.applyRefinement(agent, {
      id: 'seed',
      summary: 'seed',
      edits: [{ action: 'create', kind: 'memory', id: 'fact', blastRadius: 'project', content: 'original' }],
    }, {})
    const result = store.applyRefinement(agent, {
      id: 'no-baseline',
      summary: 'commit without baseline',
      edits: [{ action: 'update', kind: 'memory', id: 'fact', blastRadius: 'project', reason: 'write', content: 'applied' }],
    }, {})
    expect(result.appliedEdits[0]!.applied).toBe(true)
    expect(store.state(agent).entries.memory['fact']!.content).toBe('applied')
  })

  describe('captureSnapshot', () => {
    /** Seed one memory entry into the given store dir. */
    function seedMemory(dir: string, id: string, content: string): void {
      saveHarnessState(dir, {
        schemaVersion: HARNESS_SCHEMA_VERSION,
        entries: {
          prompt: {},
          memory: { [id]: { id, kind: 'memory', version: 1, content, updatedAt: '2026-08-19T00:00:00.000Z' } },
          skill: {},
          subagent: {},
        },
        refinements: [],
      })
    }

    it('captures merged local and global entries', () => {
      const home = tempHome()
      const store = testStore(new Context(), home)
      const { agent } = stubAgent('snap-agent')
      seedMemory(getGlobalHarnessStateDir(home), 'global-fact', 'global value')
      seedMemory(getLocalHarnessStateDir(home, String(agent.session.id)), 'local-fact', 'local value')

      const snapshot = store.captureSnapshot(agent, 'ref-1')
      expect(snapshot.snapshotId).toBe('ref-1')
      expect(snapshot.stateHash).toMatch(/^[a-f0-9]{64}$/)
      expect(snapshot.capturedAt).toEqual(expect.any(String))
      expect(snapshot.state.entries.memory['global-fact']?.content).toBe('global value')
      expect(snapshot.state.entries.memory['local-fact']?.content).toBe('local value')
    })

    it('later store writes do not mutate the captured object', () => {
      const ctx = new Context()
      const home = tempHome()
      const store = testStore(ctx, home)
      const { agent } = stubAgent('snap-agent')
      store.applyRefinement(agent, {
        id: 'seed',
        summary: 'seed',
        edits: [{ action: 'create', kind: 'memory', id: 'fact', blastRadius: 'project', content: 'original' }],
      }, {})
      const captured = store.captureSnapshot(agent, 'ref-1')
      expect(captured.state.entries.memory['fact']?.content).toBe('original')

      // mutate the live store afterwards
      store.applyRefinement(agent, {
        id: 'grow',
        summary: 'grow',
        edits: [{ action: 'update', kind: 'memory', id: 'fact', blastRadius: 'project', reason: 'grow', content: 'changed' }],
      }, {})
      expect(store.state(agent).entries.memory['fact']?.content).toBe('changed')
      expect(captured.state.entries.memory['fact']?.content).toBe('original')
    })

    it('capture has no side effects: no files, no usage events, no state mutation', () => {
      const home = tempHome()
      const store = testStore(new Context(), home)
      const { agent } = stubAgent('snap-agent')

      const before = store.state(agent)
      const snapshot = store.captureSnapshot(agent, 'ref-1')

      // no files written by the capture itself
      expect(existsSync(join(home, 'benchmark'))).toBe(false)
      expect(existsSync(join(home, 'usage.events.jsonl'))).toBe(false)
      // no state mutation: the merged view is unchanged
      expect(store.state(agent)).toEqual(before)
      // and the captured object is a detached structured clone
      expect(snapshot.state.entries.memory).toEqual({})
    })
  })
})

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
    // A signal layer near its full share (ratio 0.9) plus a digest that
    // overflows its budget: the total must still respect maxChars, with the
    // cut marker reserved inside the digest budget rather than added on top.
    const session = Session.create(SessionId('traj-7'))
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'old-1 ' + 'a'.repeat(250) }] }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'old-2 ' + 'b'.repeat(250) }] }), { surfaceOp: 'append' })
    for (let i = 0; i < 9; i++) {
      session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `m${i} ` + 'c'.repeat(95) }] }), { surfaceOp: 'append' })
    }
    const text = serializeTrajectory(session, 1_000, 0.9)
    expect(text).toContain('(truncated') // the digest overflow is actually exercised
    expect(text.length).toBeLessThanOrEqual(1_000)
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
    const text = serializeTrajectory(session, 12_000, 0.5)
    expect(text).toContain('the real question')
    expect(text).not.toContain('INJECTED-RUNTIME-BOILERPLATE')
    expect(text).not.toContain('INJECTED-SKILL-CATALOG')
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

