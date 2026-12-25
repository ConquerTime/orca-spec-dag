import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import {
  discoverBotSpecs,
  extractParentIssue,
  inferBotRepo,
  type RawBot,
  type RawBotItem,
  type RunLookup
} from '../src/discovery.ts'
import { DEFAULT_SETTINGS, type RunOption } from '../src/protocol.ts'

function makeLookup(runs: RunOption[], dispatchMap: Record<string, string[]>): RunLookup {
  const byId = new Map(runs.map((r) => [r.id, r]))
  return {
    findLatestRunByCoordinatorSession(sessionId: string): RunOption | null {
      const hits = runs
        .filter((r) => r.coordinatorSessionId === sessionId)
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      return hits[0] ?? null
    },
    findRunById(runId: string): RunOption | null {
      return byId.get(runId) ?? null
    },
    findRunIdsByDispatchIds(dispatchIds: string[]): string[] {
      const out = new Set<string>()
      for (const id of dispatchIds) {
        for (const rid of dispatchMap[id] ?? []) out.add(rid)
      }
      return [...out]
    }
  }
}

test('inferBotRepo follows P1 settings > P2 item URLs > P3 text > P4 none', () => {
  const bot: RawBot = { id: 'b1', name: 'alpha-bot', specialty: 'Maintains acme/from-text repo.' }
  const items: RawBotItem[] = [
    {
      number: 1,
      title: 'Item A',
      links: [
        { kind: 'url', ref: 'https://github.com/acme/from-links/issues/10' },
        { kind: 'url', ref: 'https://github.com/acme/from-links/issues/11' },
        { kind: 'url', ref: 'https://github.com/acme/other/issues/1' }
      ]
    }
  ]

  // P1
  const p1 = inferBotRepo(bot, items, { ...DEFAULT_SETTINGS, botRepoMap: { 'alpha-bot': 'acme/override' } })
  assert.equal(p1.repo, 'acme/override')
  assert.equal(p1.source, 'settings')

  // P2
  const p2 = inferBotRepo(bot, items, DEFAULT_SETTINGS)
  assert.equal(p2.repo, 'acme/from-links')
  assert.equal(p2.source, 'item_links')

  // P3 (no URL links)
  const p3 = inferBotRepo(bot, [{ number: 2, title: 'Branch spec/123 and date 12/25' }], DEFAULT_SETTINGS)
  assert.equal(p3.repo, 'acme/from-text')
  assert.equal(p3.source, 'text')

  // P4 (pure local bot)
  const p4 = inferBotRepo({ id: 'b2', name: 'study-bot', specialty: 'Daily reading 12/25' }, [{ number: 3, title: 'Notes 18/22' }], DEFAULT_SETTINGS)
  assert.equal(p4.repo, null)
  assert.equal(p4.githubMode, 'none')
  assert.equal(p4.source, 'none')
})

test('extractParentIssue ignores doneMeans and recognizes url, parent label, and Spec #N', () => {
  const supervisor: RawBotItem = {
    number: 99,
    title: 'Weekly coordination check',
    doneMeans: 'Verify parent issues #100, #200, #300 are closed.',
    description: null,
    links: []
  }
  assert.equal(extractParentIssue(supervisor, 'acme/alpha'), null)

  const byUrl = extractParentIssue(
    {
      number: 10,
      title: 'Feature X',
      links: [{ kind: 'url', ref: 'https://github.com/acme/alpha/issues/100' }]
    },
    null
  )
  assert.deepEqual(byUrl, { repo: 'acme/alpha', number: 100 })

  const byParentLabel = extractParentIssue(
    { number: 11, title: 'Checkout flow（母票 #200）' },
    'acme/alpha'
  )
  assert.deepEqual(byParentLabel, { repo: 'acme/alpha', number: 200 })

  const byFullSlug = extractParentIssue(
    { number: 12, title: 'Track acme/beta#42' },
    'acme/alpha'
  )
  assert.deepEqual(byFullSlug, { repo: 'acme/beta', number: 42 })

  const bySpecTag = extractParentIssue(
    { number: 13, title: 'Deliver Spec #55' },
    'acme/alpha'
  )
  assert.deepEqual(bySpecTag, { repo: 'acme/alpha', number: 55 })
})

test('discoverBotSpecs skips home chat matching, separates current vs historical runs, and triages non-Spec items', () => {
  const bot: RawBot = { id: 'b1', name: 'alpha-bot', specialty: 'Owns acme/alpha' }
  const runs: RunOption[] = [
    {
      id: 'run_home_unrelated',
      objective: 'Home housekeeping',
      taskCount: 3,
      dispatchCount: 2,
      createdAt: '2026-12-20T00:00:00Z',
      updatedAt: '2026-12-25T00:00:00Z',
      coordinatorSessionId: 'sess-home'
    },
    {
      id: 'run_spec_active',
      objective: 'Spec #100 active',
      taskCount: 5,
      dispatchCount: 4,
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-25T01:00:00Z',
      coordinatorSessionId: 'sess-spec-100'
    },
    {
      id: 'run_deadbeef01',
      objective: 'Spec #100 previous',
      taskCount: 20,
      dispatchCount: 18,
      createdAt: '2026-12-21T00:00:00Z',
      updatedAt: '2026-12-22T00:00:00Z',
      coordinatorSessionId: 'sess-old'
    },
    {
      id: 'run_unbound',
      objective: 'Unbound',
      taskCount: 1,
      dispatchCount: 1,
      createdAt: '2026-12-20T00:00:00Z',
      updatedAt: '2026-12-20T00:00:00Z',
      coordinatorSessionId: 'sess-local-only'
    }
  ]

  const items: RawBotItem[] = [
    {
      number: 1,
      title: 'Overall supervisor',
      doneMeans: 'Watch #100 and #200',
      chat: { id: 'sess-home', kind: 'home' },
      status: 'in_progress',
      links: []
    },
    {
      number: 2,
      title: 'Core workflow（母票 #100）',
      chat: { id: 'sess-spec-100', kind: 'chat' },
      status: 'in_progress',
      links: [
        { kind: 'url', ref: 'https://github.com/acme/alpha/issues/100' },
        { kind: 'dispatch', ref: 'ctx_h1' },
        { kind: 'dispatch', ref: 'ctx_a1' }
      ]
    },
    {
      number: 3,
      title: 'Retrospective note',
      chat: { id: 'sess-home', kind: 'home' },
      status: 'waiting',
      wait: { text: 'Need owner approval' },
      links: []
    },
    {
      number: 4,
      title: 'No-issue local run ref',
      description: 'Continuation of run_deadbeef01',
      chat: { id: 'sess-local-only', kind: 'chat' },
      status: 'in_progress',
      links: []
    }
  ]

  const lookup = makeLookup(runs, {
    ctx_h1: ['run_deadbeef01'],
    ctx_a1: ['run_spec_active', 'run_unbound']
  })

  const res = discoverBotSpecs(bot, items, lookup, DEFAULT_SETTINGS)
  assert.equal(res.repoInfo.repo, 'acme/alpha')
  assert.equal(res.specs.length, 2)
  assert.equal(res.coordinationItems.length, 2)

  const s100 = res.specs.find((s) => s.parentIssueNumber === 100)!
  assert.equal(s100.currentRunId, 'run_spec_active')
  assert.deepEqual(s100.historicalRunIds, ['run_deadbeef01'])

  const localOnly = res.specs.find((s) => s.itemNumber === 4)!
  assert.equal(localOnly.source, 'local_run')
  assert.equal(localOnly.currentRunId, 'run_deadbeef01')

  const waitingCoord = res.coordinationItems.find((c) => c.number === 3)!
  assert.equal(waitingCoord.status, 'waiting')
  assert.equal(waitingCoord.waitText, 'Need owner approval')
})
