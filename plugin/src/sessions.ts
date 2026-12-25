// Session-based discovery: project worktree sessions + bot sessions.
// Implements the Bot-first / Project-optional rules (Spec issue #1).

import {
  classifyCoordinatorSession,
  extractIssueCandidatesFromText,
  repoIdFromWorktreeId,
  repoSlugFromRawRepo,
  type DiscoveredSpec,
  type IssueCandidate,
  type RawAgent,
  type RawBotItem,
  type RawRepo,
  type RawWorktree,
  type SessionClassification,
  type SessionLocation
} from './discovery.ts'
import type { ResolvedIssueCandidate } from './githubSync.ts'
import { sanitizeText, type RunSpecSignals } from './localOrchestration.ts'
import type { CommunicationSession, ProjectEntry, RunOption } from './protocol.ts'

export type IssueResolver = (
  repo: string,
  numbers: number[]
) => Promise<Map<number, ResolvedIssueCandidate>>

type MaybeIso = string | null

function isoFromMaybe(v: number | string | null | undefined): MaybeIso {
  if (v === null || v === undefined) return null
  if (typeof v === 'number' && Number.isFinite(v)) {
    const ms = v > 1e12 ? v : v * 1000
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d.toISOString()
  }
  const d = new Date(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z'))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function msFromMaybe(v: number | string | null | undefined): number | null {
  const iso = isoFromMaybe(v)
  return iso ? Date.parse(iso) : null
}

function maxIso(a: MaybeIso, b: MaybeIso): MaybeIso {
  if (!a) return b
  if (!b) return a
  return a >= b ? a : b
}

export function deriveSpecStatusFromStatuses(statuses: string[], hasParentIssue: boolean): string {
  const list = statuses.map((s) => s.toLowerCase())
  if (list.length === 0) return hasParentIssue ? 'pending' : 'pending'
  if (list.every((s) => s === 'completed' || s === 'done')) return 'completed'
  if (list.some((s) => s === 'failed' || s === 'blocked' || s === 'cancelled')) return 'blocked'
  if (list.some((s) => s === 'dispatched' || s === 'in_progress' || s === 'ready' || s === 'working')) {
    return 'in_progress'
  }
  return 'pending'
}

function normalizeSessionState(raw: string | null | undefined): CommunicationSession['state'] {
  if (raw === 'working' || raw === 'blocked' || raw === 'waiting' || raw === 'done') return raw
  return 'done'
}

function stripBranch(branch: string | null | undefined): string | null {
  if (!branch) return null
  return branch.replace(/^refs\/heads\//, '')
}

export function buildProjectEntries(opts: {
  repos: RawRepo[]
  agents: RawAgent[]
  runs: RunOption[]
  nowMs?: number
}): ProjectEntry[] {
  const now = opts.nowMs ?? Date.now()
  const agentsBySession = new Map(opts.agents.map((a) => [a.orcaSessionId, a]))
  const entries: ProjectEntry[] = []
  for (const repo of opts.repos) {
    if (repo.hidden) continue
    const slug = repoSlugFromRawRepo(repo)
    const repoAgents = opts.agents.filter(
      (a) => !(a.worktreeId || '').startsWith('folder:') && repoIdFromWorktreeId(a.worktreeId) === repo.id
    )
    let activeSessionCount = 0
    let latestMs = 0
    for (const a of repoAgents) {
      const state = normalizeSessionState(a.state)
      const ms = msFromMaybe(a.updatedAt) ?? 0
      if (state === 'working' || state === 'blocked' || state === 'waiting' || now - ms <= 24 * 3600 * 1000) {
        activeSessionCount++
      }
      if (ms > latestMs) latestMs = ms
    }
    let activeRunCount = 0
    for (const r of opts.runs) {
      if (!r.coordinatorSessionId) continue
      const ag = agentsBySession.get(r.coordinatorSessionId)
      if (!ag || (ag.worktreeId || '').startsWith('folder:')) continue
      if (repoIdFromWorktreeId(ag.worktreeId) !== repo.id) continue
      activeRunCount++
      const rms = msFromMaybe(r.updatedAt) ?? 0
      if (rms > latestMs) latestMs = rms
    }
    entries.push({
      kind: 'project',
      botId: repo.id,
      projectKey: repo.id,
      name: repo.displayName || repo.id,
      repo: slug,
      githubMode: slug ? 'repo' : 'none',
      repoSource: slug ? 'project' : 'none',
      paused: false,
      activeRunCount,
      activeItemCount: 0,
      activeSessionCount,
      latestActivityAt: latestMs > 0 ? new Date(latestMs).toISOString() : null
    })
  }
  entries.sort((a, b) => {
    const ta = a.latestActivityAt ?? ''
    const tb = b.latestActivityAt ?? ''
    return tb.localeCompare(ta) || a.name.localeCompare(b.name)
  })
  return entries
}

type RootInfo = {
  repo: string
  number: number
  title: string | null
  state: string | null
  url: string | null
  verified: boolean
}

function candidateSortKey(c: IssueCandidate): number[] {
  const srcRank =
    c.source === 'linked_issue' ? 0 : c.source === 'objective' ? 1 : c.source === 'dispatch_linked' ? 2 : 3
  return [c.marker ? 0 : 1, srcRank, c.fromSlug ? 0 : 1, c.order, c.number]
}

function compareCandidates(a: IssueCandidate, b: IssueCandidate): number {
  const ka = candidateSortKey(a)
  const kb = candidateSortKey(b)
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return ka[i] - kb[i]
  }
  return 0
}

class CandidateResolver {
  private cache = new Map<string, ResolvedIssueCandidate | null | 'error'>()
  private repoErrors = new Set<string>()

  constructor(private readonly resolve: IssueResolver) {}

  private key(repo: string, num: number): string {
    return `${repo.toLowerCase()}#${num}`
  }

  private async meta(repo: string, num: number): Promise<ResolvedIssueCandidate | null | 'error'> {
    const key = this.key(repo, num)
    if (this.cache.has(key)) return this.cache.get(key)!
    if (this.repoErrors.has(repo.toLowerCase())) return 'error'
    try {
      const res = await this.resolve(repo, [num])
      const meta = res.get(num) ?? null
      this.cache.set(key, meta)
      return meta
    } catch {
      this.repoErrors.add(repo.toLowerCase())
      this.cache.set(key, 'error')
      return 'error'
    }
  }

  async prefetch(candidates: IssueCandidate[]): Promise<void> {
    const byRepo = new Map<string, Set<number>>()
    for (const c of candidates) {
      if (!c.repo) continue
      const repo = c.repo
      const lower = repo.toLowerCase()
      if (this.repoErrors.has(lower)) continue
      const nums = byRepo.get(repo) ?? new Set<number>()
      if (!this.cache.has(this.key(repo, c.number)) && !nums.has(c.number)) nums.add(c.number)
      if (nums.size > 0) byRepo.set(repo, nums)
    }
    await Promise.all(
      [...byRepo.entries()].map(async ([repo, nums]) => {
        try {
          const res = await this.resolve(repo, [...nums])
          for (const n of nums) {
            const meta = res.get(n) ?? null
            this.cache.set(this.key(repo, n), meta)
          }
        } catch {
          this.repoErrors.add(repo.toLowerCase())
        }
      })
    )
  }

  async resolveRoot(cand: IssueCandidate): Promise<RootInfo | null> {
    if (!cand.repo) return null
    let repo = cand.repo
    let number = cand.number
    const seen = new Set<string>()
    for (let depth = 0; depth < 5; depth++) {
      const k = this.key(repo, number)
      if (seen.has(k)) break
      seen.add(k)
      const meta = await this.meta(repo, number)
      if (meta === 'error') {
        // GitHub unavailable: accept only explicit / linked candidates conservatively.
        if (cand.marker || cand.source === 'linked_issue') {
          return { repo, number, title: null, state: null, url: null, verified: false }
        }
        return null
      }
      if (!meta || !meta.exists) return null
      if (
        meta.parentNumber &&
        meta.parentRepo &&
        meta.parentRepo.toLowerCase() === repo.toLowerCase()
      ) {
        repo = meta.parentRepo
        number = meta.parentNumber
        continue
      }
      return {
        repo,
        number: meta.number || number,
        title: meta.title,
        state: meta.state,
        url: meta.url,
        verified: true
      }
    }
    return { repo, number, title: null, state: null, url: null, verified: true }
  }
}

function dedupeCandidates(candidates: IssueCandidate[]): IssueCandidate[] {
  const best = new Map<string, IssueCandidate>()
  for (const c of candidates) {
    if (!c.repo) continue
    const key = `${c.repo.toLowerCase()}#${c.number}`
    const prev = best.get(key)
    if (!prev || compareCandidates(c, prev) < 0) best.set(key, c)
  }
  return [...best.values()]
}

async function pickRootForCandidates(
  resolver: CandidateResolver,
  candidates: IssueCandidate[]
): Promise<RootInfo | null> {
  const deduped = dedupeCandidates(candidates).sort(compareCandidates)
  await resolver.prefetch(deduped)
  for (const c of deduped) {
    const root = await resolver.resolveRoot(c)
    if (root) return root
  }
  return null
}

export type ProjectDiscoveryResult = {
  repoInfo: { repo: string | null; githubMode: 'repo' | 'none'; source: 'project' | 'none' }
  specs: DiscoveredSpec[]
  communicationSessions: CommunicationSession[]
}

export async function discoverProjectView(opts: {
  repo: RawRepo
  agents: RawAgent[]
  worktrees: RawWorktree[]
  sessionLocations: Map<string, SessionLocation>
  botItemChats: Map<string, string>
  botNames: Set<string>
  botFolderMap: Map<string, string>
  agentsBySession: Map<string, RawAgent>
  reposById: Map<string, RawRepo>
  runs: RunOption[]
  signals: Map<string, RunSpecSignals>
  resolveIssues: IssueResolver
  nowMs?: number
}): Promise<ProjectDiscoveryResult> {
  const repo = opts.repo
  const repoSlug = repoSlugFromRawRepo(repo)
  const nowMs = opts.nowMs ?? Date.now()
  const worktreeById = new Map(opts.worktrees.map((w) => [w.id, w]))
  const resolver = new CandidateResolver(opts.resolveIssues)
  const ownerName = repo.displayName || repo.id

  const projectAgents = opts.agents.filter((a) => {
    const wid = a.worktreeId || ''
    if (wid.startsWith('folder:')) return false
    if (a.workspace && opts.botNames.has(a.workspace)) return false
    if (opts.botItemChats.has(a.orcaSessionId)) return false
    return repoIdFromWorktreeId(wid) === repo.id
  })

  type RunEntry = {
    run: RunOption
    origin: 'project_session' | 'project_fallback'
    cls: SessionClassification | null
  }
  const projectRuns: RunEntry[] = []
  for (const run of opts.runs) {
    if (run.id === 'run_unbound' || run.id === 'run_legacy_local') continue
    if (run.coordinatorSessionId) {
      const cls = classifyCoordinatorSession({
        sessionId: run.coordinatorSessionId,
        botItemChats: opts.botItemChats,
        botNames: opts.botNames,
        botFolderMap: opts.botFolderMap,
        agentsBySession: opts.agentsBySession,
        reposById: opts.reposById,
        location: opts.sessionLocations.get(run.coordinatorSessionId) ?? null
      })
      if (cls.kind === 'project' && cls.repoId === repo.id) {
        projectRuns.push({ run, origin: 'project_session', cls })
      }
      continue
    }
    const sig = opts.signals.get(run.id)
    const repoIds = [...new Set(sig?.dispatchRepoIds ?? [])]
    if (repoIds.length === 1 && repoIds[0] === repo.id) {
      projectRuns.push({ run, origin: 'project_fallback', cls: null })
    }
  }

  type SpecAcc = {
    specKey: string
    parentIssueNumber: number | null
    repo: string | null
    title: string | null
    source: 'github_parent' | 'local_run'
    origin: 'project_session' | 'project_fallback'
    runs: RunOption[]
    sessionUpdatedAt: MaybeIso
    sessionState: string | null
    chatId: string | null
  }
  const groups = new Map<string, SpecAcc>()

  for (const entry of projectRuns) {
    const run = entry.run
    const sig = opts.signals.get(run.id)
    const candidates: IssueCandidate[] = []
    if (repoSlug) {
      const coordWid = entry.cls?.worktreeId || ''
      const coordWt = coordWid ? worktreeById.get(coordWid) : undefined
      if (coordWt?.linkedIssue) {
        candidates.push({
          repo: repoSlug,
          number: coordWt.linkedIssue,
          marker: true,
          fromSlug: false,
          source: 'linked_issue',
          order: -100
        })
      }
      let order = -50
      for (const dwid of sig?.dispatchWorktreeIds ?? []) {
        const dwt = worktreeById.get(dwid)
        if (dwt?.linkedIssue) {
          candidates.push({
            repo: repoSlug,
            number: dwt.linkedIssue,
            marker: false,
            fromSlug: false,
            source: 'dispatch_linked',
            order: order++
          })
        }
      }
    }
    if (sig) {
      const objCands = extractIssueCandidatesFromText(sig.objective, {
        defaultRepo: repoSlug,
        source: 'objective',
        startOrder: 0
      })
      candidates.push(...objCands.filter((c) => c.repo))
      let taskOrder = 1000
      for (const text of sig.taskTexts) {
        const tc = extractIssueCandidatesFromText(text, {
          defaultRepo: repoSlug,
          source: 'task',
          startOrder: taskOrder
        })
        taskOrder += 100
        candidates.push(...tc.filter((c) => c.repo))
      }
    }
    // Project view only considers issues in this project's repo when a repo slug exists.
    const scoped = repoSlug
      ? candidates.filter((c) => (c.repo ?? '').toLowerCase() === repoSlug.toLowerCase())
      : candidates

    const root = await pickRootForCandidates(resolver, scoped)
    if (root) {
      const key = `${root.repo.toLowerCase()}#${root.number}`
      const prev = groups.get(key)
      const agent = run.coordinatorSessionId ? opts.agentsBySession.get(run.coordinatorSessionId) : undefined
      if (prev) {
        prev.runs.push(run)
        if (entry.origin === 'project_session') prev.origin = 'project_session'
        prev.sessionUpdatedAt = maxIso(prev.sessionUpdatedAt, isoFromMaybe(agent?.updatedAt))
        if (!prev.sessionState && agent?.state) prev.sessionState = agent.state
      } else {
        groups.set(key, {
          specKey: key,
          parentIssueNumber: root.number,
          repo: root.repo,
          title: root.title,
          source: 'github_parent',
          origin: entry.origin,
          runs: [run],
          sessionUpdatedAt: isoFromMaybe(agent?.updatedAt),
          sessionState: agent?.state ?? null,
          chatId: run.coordinatorSessionId ?? null
        })
      }
    } else if ((sig?.taskCount ?? run.taskCount) > 0) {
      const key = `run-${run.id}`
      const agent = run.coordinatorSessionId ? opts.agentsBySession.get(run.coordinatorSessionId) : undefined
      groups.set(key, {
        specKey: key,
        parentIssueNumber: null,
        repo: repoSlug,
        title: run.objective || run.id,
        source: 'local_run',
        origin: entry.origin,
        runs: [run],
        sessionUpdatedAt: isoFromMaybe(agent?.updatedAt),
        sessionState: agent?.state ?? null,
        chatId: run.coordinatorSessionId ?? null
      })
    }
  }

  const specs: DiscoveredSpec[] = []
  const specSessionIds = new Set<string>()
  for (const acc of groups.values()) {
    const sorted = acc.runs.slice().sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
    const current = sorted.find((r) => r.taskCount > 0) ?? sorted[0]
    if (!current) continue
    const historicalRunIds = sorted.filter((r) => r.id !== current.id).map((r) => r.id)
    const currentSig = opts.signals.get(current.id)
    const statuses = currentSig?.taskStatuses ?? []
    const waitState = acc.sessionState === 'blocked' || acc.sessionState === 'waiting'
    specs.push({
      specKey: acc.specKey,
      parentIssueNumber: acc.parentIssueNumber,
      repo: acc.repo,
      itemNumber: null,
      itemTitle: (acc.title || current.objective || `Run ${current.id}`).trim().slice(0, 120),
      itemStatus: deriveSpecStatusFromStatuses(statuses, acc.parentIssueNumber !== null),
      itemWaitText: waitState ? '等待人工确认' : null,
      itemQuestion: null,
      itemUpdatedAt: maxIso(acc.sessionUpdatedAt, current.updatedAt),
      ownerName,
      chatId: current.coordinatorSessionId ?? acc.chatId,
      currentRunId: current.id,
      historicalRunIds,
      source: acc.source,
      origin: acc.origin
    })
    for (const r of acc.runs) {
      if (r.coordinatorSessionId) specSessionIds.add(r.coordinatorSessionId)
    }
  }

  // Pending specs from worktree linkedIssue with no run, and communication sessions.
  const pendingKeys = new Set(specs.map((s) => s.specKey))
  const pendingSessions = new Set<string>()
  for (const agent of projectAgents) {
    if (specSessionIds.has(agent.orcaSessionId)) continue
    const wt = worktreeById.get(agent.worktreeId || '')
    const li = wt?.linkedIssue
    if (!repoSlug || !li) continue
    const cand: IssueCandidate = {
      repo: repoSlug,
      number: li,
      marker: true,
      fromSlug: false,
      source: 'linked_issue',
      order: -100
    }
    const root = await resolver.resolveRoot(cand)
    if (!root) continue
    const key = `${root.repo.toLowerCase()}#${root.number}`
    if (pendingKeys.has(key)) {
      pendingSessions.add(agent.orcaSessionId)
      continue
    }
    pendingKeys.add(key)
    pendingSessions.add(agent.orcaSessionId)
    const state = normalizeSessionState(agent.state)
    specs.push({
      specKey: key,
      parentIssueNumber: root.number,
      repo: root.repo,
      itemNumber: null,
      itemTitle: (root.title || `Issue #${root.number}`).trim().slice(0, 120),
      itemStatus: 'pending',
      itemWaitText: state === 'blocked' || state === 'waiting' ? '等待人工确认' : null,
      itemQuestion: null,
      itemUpdatedAt: isoFromMaybe(agent.updatedAt),
      ownerName,
      chatId: agent.orcaSessionId,
      currentRunId: null,
      historicalRunIds: [],
      source: 'github_parent',
      origin: 'project_session'
    })
  }

  const excludedSessions = new Set<string>([...specSessionIds, ...pendingSessions])
  const comm: Array<{ session: CommunicationSession; ms: number }> = []
  for (const agent of projectAgents) {
    if (excludedSessions.has(agent.orcaSessionId)) continue
    const state = normalizeSessionState(agent.state)
    const ms = msFromMaybe(agent.updatedAt) ?? 0
    const isActive = state === 'working' || state === 'blocked' || state === 'waiting'
    const isRecentDone = state === 'done' && ms > 0 && nowMs - ms <= 24 * 3600 * 1000
    if (!isActive && !isRecentDone) continue
    const wt = worktreeById.get(agent.worktreeId || '')
    comm.push({
      ms,
      session: {
        sessionId: agent.orcaSessionId,
        title: sanitizeText(agent.title || wt?.displayName || agent.workspace || '未命名会话', 80),
        agent: agent.agent ?? null,
        state,
        updatedAt: isoFromMaybe(agent.updatedAt),
        worktreeName: wt?.displayName || agent.workspace || null,
        branch: stripBranch(wt?.branch)
      }
    })
  }
  comm.sort((a, b) => b.ms - a.ms)
  const communicationSessions = comm.slice(0, 20).map((x) => x.session)

  specs.sort((a, b) => {
    if (a.parentIssueNumber !== null && b.parentIssueNumber !== null) {
      return a.parentIssueNumber - b.parentIssueNumber
    }
    if (a.parentIssueNumber !== null) return -1
    if (b.parentIssueNumber !== null) return 1
    return a.itemTitle.localeCompare(b.itemTitle)
  })

  const finalRepo = repoSlug ?? specs.find((s) => s.repo)?.repo ?? null
  return {
    repoInfo: {
      repo: finalRepo,
      githubMode: finalRepo ? 'repo' : 'none',
      source: finalRepo ? 'project' : 'none'
    },
    specs,
    communicationSessions
  }
}

export async function augmentBotSpecsWithSessions(opts: {
  botName: string
  botRepo: string | null
  specs: DiscoveredSpec[]
  items: RawBotItem[]
  runs: RunOption[]
  agents: RawAgent[]
  sessionLocations: Map<string, SessionLocation>
  botItemChats: Map<string, string>
  botNames: Set<string>
  botFolderMap: Map<string, string>
  agentsBySession: Map<string, RawAgent>
  reposById: Map<string, RawRepo>
  signals: Map<string, RunSpecSignals>
  resolveIssues: IssueResolver
  nowMs?: number
}): Promise<DiscoveredSpec[]> {
  const specs = opts.specs.map((s) => ({ ...s, historicalRunIds: [...s.historicalRunIds] }))
  if (!opts.botRepo) return specs
  const botRepo = opts.botRepo
  const usedRunIds = new Set<string>()
  for (const sp of specs) {
    if (sp.currentRunId) usedRunIds.add(sp.currentRunId)
    for (const id of sp.historicalRunIds) usedRunIds.add(id)
  }
  for (const item of opts.items) {
    const cid = item.chat?.id
    if (cid) {
      for (const r of opts.runs) {
        if (r.coordinatorSessionId === cid) usedRunIds.add(r.id)
      }
    }
  }
  const resolver = new CandidateResolver(opts.resolveIssues)
  const work: Array<{ run: RunOption; candidates: IssueCandidate[] }> = []
  const allCandidates: IssueCandidate[] = []
  for (const run of opts.runs) {
    if (usedRunIds.has(run.id)) continue
    if (run.id === 'run_unbound' || run.id === 'run_legacy_local') continue
    const sid = run.coordinatorSessionId
    if (!sid) continue
    if (opts.botItemChats.has(sid)) continue
    const cls = classifyCoordinatorSession({
      sessionId: sid,
      botItemChats: opts.botItemChats,
      botNames: opts.botNames,
      botFolderMap: opts.botFolderMap,
      agentsBySession: opts.agentsBySession,
      reposById: opts.reposById,
      location: opts.sessionLocations.get(sid) ?? null
    })
    if (cls.kind !== 'bot' || cls.botName !== opts.botName) continue
    const sig = opts.signals.get(run.id)
    if (!sig) continue
    const candidates: IssueCandidate[] = []
    candidates.push(
      ...extractIssueCandidatesFromText(sig.objective, {
        defaultRepo: botRepo,
        source: 'objective',
        startOrder: 0
      })
    )
    let order = 1000
    for (const text of sig.taskTexts) {
      candidates.push(
        ...extractIssueCandidatesFromText(text, { defaultRepo: botRepo, source: 'task', startOrder: order })
      )
      order += 100
    }
    const scoped = dedupeCandidates(
      candidates.filter((c) => (c.repo ?? '').toLowerCase() === botRepo.toLowerCase())
    )
    if (scoped.length === 0) continue
    work.push({ run, candidates: scoped })
    allCandidates.push(...scoped)
  }

  await resolver.prefetch(dedupeCandidates(allCandidates))

  for (const { run, candidates } of work) {
    const sid = run.coordinatorSessionId!
    const sig = opts.signals.get(run.id)
    if (!sig) continue
    const root = await pickRootForCandidates(resolver, candidates)
    if (!root || !root.verified) continue
    if (root.repo.toLowerCase() !== botRepo.toLowerCase()) continue
    const key = `${botRepo.toLowerCase()}#${root.number}`
    const agent = opts.agentsBySession.get(sid)
    const existing = specs.find(
      (sp) =>
        sp.specKey === key ||
        (sp.parentIssueNumber === root.number && (sp.repo ?? '').toLowerCase() === botRepo.toLowerCase())
    )
    if (existing) {
      const statuses = sig.taskStatuses
      if (run.taskCount > 0) {
        const current = existing.currentRunId ? opts.runs.find((r) => r.id === existing.currentRunId) : null
        if (!existing.currentRunId || (run.updatedAt ?? '') > (current?.updatedAt ?? '')) {
          if (existing.currentRunId && existing.currentRunId !== run.id) {
            existing.historicalRunIds = [...new Set([...existing.historicalRunIds, existing.currentRunId])]
          }
          existing.currentRunId = run.id
        } else if (!existing.historicalRunIds.includes(run.id)) {
          existing.historicalRunIds = [...existing.historicalRunIds, run.id]
        }
      }
      existing.itemUpdatedAt = maxIso(existing.itemUpdatedAt, maxIso(isoFromMaybe(agent?.updatedAt), run.updatedAt))
      if (existing.source === 'local_run' && statuses.length > 0) {
        existing.itemStatus = deriveSpecStatusFromStatuses(statuses, root.number > 0)
      }
      continue
    }
    const statuses = sig.taskStatuses
    specs.push({
      specKey: key,
      parentIssueNumber: root.number,
      repo: root.repo,
      itemNumber: null,
      itemTitle: (root.title || run.objective || `Issue #${root.number}`).trim().slice(0, 120),
      itemStatus: deriveSpecStatusFromStatuses(statuses, true),
      itemWaitText: null,
      itemQuestion: null,
      itemUpdatedAt: maxIso(isoFromMaybe(agent?.updatedAt), run.updatedAt),
      ownerName: opts.botName,
      chatId: sid,
      currentRunId: run.taskCount > 0 ? run.id : null,
      historicalRunIds: run.taskCount > 0 ? [] : [run.id],
      source: 'github_parent',
      origin: 'bot_session'
    })
  }
  return specs
}
