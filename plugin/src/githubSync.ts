// Slow-track GitHub native graph sync via `gh api graphql`.
// Fetches parent issues, paginated subIssues, blockedBy (including cross-spec/cross-repo),
// and linked/open PRs. Caches to storage:own with instant open + background refresh + offline fallback.

import { execFile } from 'node:child_process'
import type { GithubSyncStatus } from './protocol.ts'

export type GhPrNode = {
  number: number
  title: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  checkState: string | null
  headRefOid: string
  headRefName: string
  baseRefName: string
  url: string
  closingIssueNumbers: number[]
}

export type GhBlockedByNode = {
  number: number
  state: 'OPEN' | 'CLOSED'
  repo: string
}

export type GhSubIssueNode = {
  number: number
  title: string
  state: 'OPEN' | 'CLOSED'
  url: string
  labels: Array<{ name: string; color: string }>
  blockedBy: GhBlockedByNode[]
  linkedPrs: GhPrNode[]
}

export type GhParentIssueGraph = {
  number: number
  title: string
  state: 'OPEN' | 'CLOSED'
  url: string
  updatedAt: string | null
  subIssues: GhSubIssueNode[]
}

export type GhRepoGraph = {
  repo: string
  syncedAt: string
  parents: Record<string, GhParentIssueGraph>
  openPrs: GhPrNode[]
}

export type GhCliRunner = {
  graphql(query: string): Promise<unknown>
}

export type StoragePort = {
  get(key: string): Promise<unknown | null>
  set(key: string, value: unknown): Promise<void>
}

type GhGraphCacheEntry = {
  schemaVersion: 1
  repo: string
  syncedAt: string
  parentNumbers: number[]
  graph: GhRepoGraph
}

const CACHE_PREFIX = 'ghGraphCache.v1.'
const BATCH_SIZE = 15
const MAX_SUB_ISSUE_PAGES = 10
const MAX_PR_PAGES = 2

const inFlightRefreshes = new Map<string, Promise<void>>()

export function createDefaultGhCliRunner(): GhCliRunner {
  return {
    graphql(query: string): Promise<unknown> {
      return new Promise((resolvePromise, rejectPromise) => {
        execFile(
          'gh',
          ['api', 'graphql', '-H', 'GraphQL-Features: sub_issues,issue_types', '-f', `query=${query}`],
          { timeout: 25000, maxBuffer: 16 * 1024 * 1024 },
          (err, stdout, stderr) => {
            if (err) {
              const detail = `${stderr || ''} ${err.message || ''}`.trim()
              const wrapped = new Error(detail || 'gh graphql failed') as Error & { code?: string | number }
              wrapped.code = err.code
              rejectPromise(wrapped)
              return
            }
            try {
              const parsed = JSON.parse(stdout) as { data?: unknown; errors?: Array<{ message?: string }> }
              if (parsed.errors && parsed.errors.length > 0 && !parsed.data) {
                rejectPromise(new Error(parsed.errors.map((e) => e.message ?? 'GraphQL error').join('; ')))
                return
              }
              resolvePromise(parsed.data ?? parsed)
            } catch (parseErr) {
              rejectPromise(parseErr)
            }
          }
        )
      })
    }
  }
}

export function classifyGithubError(err: unknown): { status: 'unauthenticated' | 'offline'; note: string } {
  const e = err as { code?: string | number; message?: string } | null
  const msg = String(e?.message ?? err ?? '').trim()
  if (
    e?.code === 'ENOENT' ||
    /gh auth login|not logged into|bad credentials|authentication|401\b/i.test(msg)
  ) {
    return { status: 'unauthenticated', note: e?.code === 'ENOENT' ? '未检测到 gh CLI' : 'GitHub 未登录或认证已失效' }
  }
  if (/rate limit|403\b/i.test(msg)) {
    return { status: 'offline', note: 'GitHub API 限流，已回退缓存' }
  }
  return { status: 'offline', note: msg ? `GitHub 同步失败：${msg.slice(0, 120)}` : 'GitHub 网络不可达' }
}

function normalizePr(raw: Record<string, unknown>): GhPrNode | null {
  const num = Number(raw.number)
  if (!Number.isInteger(num) || num <= 0) return null
  const stateRaw = String(raw.state ?? 'OPEN').toUpperCase()
  const state: GhPrNode['state'] = stateRaw === 'MERGED' ? 'MERGED' : stateRaw === 'CLOSED' ? 'CLOSED' : 'OPEN'
  const mergeRaw = String(raw.mergeable ?? 'UNKNOWN').toUpperCase()
  const mergeable: GhPrNode['mergeable'] =
    mergeRaw === 'MERGEABLE' ? 'MERGEABLE' : mergeRaw === 'CONFLICTING' ? 'CONFLICTING' : 'UNKNOWN'
  const rollup = raw.statusCheckRollup && typeof raw.statusCheckRollup === 'object'
    ? (raw.statusCheckRollup as Record<string, unknown>)
    : null
  const closingRef = raw.closingIssuesReferences && typeof raw.closingIssuesReferences === 'object'
    ? (raw.closingIssuesReferences as { nodes?: Array<{ number?: number }> })
    : null
  const closingIssueNumbers = (closingRef?.nodes ?? [])
    .map((n) => Number(n?.number))
    .filter((n) => Number.isInteger(n) && n > 0)

  return {
    number: num,
    title: String(raw.title ?? ''),
    state,
    isDraft: Boolean(raw.isDraft),
    mergeable,
    checkState: typeof rollup?.state === 'string' ? rollup.state : null,
    headRefOid: String(raw.headRefOid ?? ''),
    headRefName: String(raw.headRefName ?? ''),
    baseRefName: String(raw.baseRefName ?? ''),
    url: String(raw.url ?? ''),
    closingIssueNumbers
  }
}

function normalizeSubIssue(raw: Record<string, unknown>, fallbackRepo: string): GhSubIssueNode | null {
  const num = Number(raw.number)
  if (!Number.isInteger(num) || num <= 0) return null
  const labelsConn = raw.labels && typeof raw.labels === 'object' ? (raw.labels as { nodes?: Array<{ name?: string; color?: string }> }) : null
  const blockedConn = raw.blockedBy && typeof raw.blockedBy === 'object'
    ? (raw.blockedBy as { nodes?: Array<{ number?: number; state?: string; repository?: { nameWithOwner?: string } }> })
    : null
  const prsConn = raw.closedByPullRequestsReferences && typeof raw.closedByPullRequestsReferences === 'object'
    ? (raw.closedByPullRequestsReferences as { nodes?: Array<Record<string, unknown>> })
    : null

  const blockedBy: GhBlockedByNode[] = []
  for (const b of blockedConn?.nodes ?? []) {
    const bn = Number(b?.number)
    if (!Number.isInteger(bn) || bn <= 0) continue
    blockedBy.push({
      number: bn,
      state: String(b?.state ?? 'OPEN').toUpperCase() === 'CLOSED' ? 'CLOSED' : 'OPEN',
      repo: String(b?.repository?.nameWithOwner ?? fallbackRepo)
    })
  }

  const linkedPrs: GhPrNode[] = []
  for (const prRaw of prsConn?.nodes ?? []) {
    const pr = normalizePr(prRaw)
    if (pr) linkedPrs.push(pr)
  }

  return {
    number: num,
    title: String(raw.title ?? `#${num}`),
    state: String(raw.state ?? 'OPEN').toUpperCase() === 'CLOSED' ? 'CLOSED' : 'OPEN',
    url: String(raw.url ?? ''),
    labels: (labelsConn?.nodes ?? []).map((l) => ({
      name: String(l?.name ?? ''),
      color: String(l?.color ?? '')
    })),
    blockedBy,
    linkedPrs
  }
}

function escapeGqlString(s: string): string {
  return JSON.stringify(s)
}

function subIssueFragment(): string {
  return `
    number
    title
    state
    url
    labels(first: 10) { nodes { name color } }
    blockedBy(first: 25) {
      nodes {
        number
        state
        repository { nameWithOwner }
      }
    }
    closedByPullRequestsReferences(first: 10) {
      nodes {
        number
        title
        state
        isDraft
        mergeable
        headRefOid
        headRefName
        baseRefName
        url
        statusCheckRollup { state }
      }
    }
  `
}

export function extractIssueNumbersFromPr(pr: GhPrNode, knownSubIssues: Set<number>): number[] {
  const matched = new Set<number>()
  for (const n of pr.closingIssueNumbers) {
    if (knownSubIssues.has(n)) matched.add(n)
  }
  const titleMatches = pr.title.matchAll(/#(\d{1,6})\b/g)
  for (const m of titleMatches) {
    const n = Number(m[1])
    if (knownSubIssues.has(n)) matched.add(n)
  }
  const branchMatches = pr.headRefName.matchAll(/(?:^|[\/_-])(\d{2,6})(?=$|[\/_-])/g)
  for (const m of branchMatches) {
    const n = Number(m[1])
    if (knownSubIssues.has(n)) matched.add(n)
  }
  return [...matched]
}

export function attachOpenPrsToSubIssues(graph: GhRepoGraph): void {
  const subByNumber = new Map<number, GhSubIssueNode>()
  for (const parent of Object.values(graph.parents)) {
    for (const sub of parent.subIssues) {
      subByNumber.set(sub.number, sub)
    }
  }
  const knownNums = new Set(subByNumber.keys())

  for (const pr of graph.openPrs) {
    const targets = extractIssueNumbersFromPr(pr, knownNums)
    for (const num of targets) {
      const sub = subByNumber.get(num)
      if (!sub) continue
      const existingIdx = sub.linkedPrs.findIndex((x) => x.number === pr.number)
      if (existingIdx >= 0) {
        sub.linkedPrs[existingIdx] = pr
      } else {
        sub.linkedPrs.push(pr)
      }
    }
  }
}

export async function fetchRepoGraph(
  repo: string,
  parentNumbers: number[],
  gh: GhCliRunner
): Promise<GhRepoGraph> {
  const [owner, name] = repo.split('/')
  if (!owner || !name) {
    throw new Error(`Invalid repository slug: ${repo}`)
  }

  const uniqueParents = [...new Set(parentNumbers.filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
  const parents: Record<string, GhParentIssueGraph> = {}
  const pendingPages: Array<{ num: number; cursor: string }> = []

  for (let i = 0; i < uniqueParents.length; i += BATCH_SIZE) {
    const slice = uniqueParents.slice(i, i + BATCH_SIZE)
    const aliases = slice
      .map(
        (num) => `
      i_${num}: issue(number: ${num}) {
        number
        title
        state
        url
        updatedAt
        subIssues(first: 100) {
          pageInfo { hasNextPage endCursor }
          nodes { ${subIssueFragment()} }
        }
      }`
      )
      .join('\n')

    const query = `query { repository(owner: ${escapeGqlString(owner)}, name: ${escapeGqlString(name)}) { ${aliases} } }`
    const data = (await gh.graphql(query)) as { repository?: Record<string, Record<string, unknown> | null> }
    const repoObj = data?.repository ?? {}
    for (const num of slice) {
      const raw = repoObj[`i_${num}`]
      if (!raw || typeof raw !== 'object') continue
      const subConn = raw.subIssues && typeof raw.subIssues === 'object'
        ? (raw.subIssues as { pageInfo?: { hasNextPage?: boolean; endCursor?: string }; nodes?: Array<Record<string, unknown>> })
        : null
      const subIssues: GhSubIssueNode[] = []
      for (const sn of subConn?.nodes ?? []) {
        const norm = normalizeSubIssue(sn, repo)
        if (norm) subIssues.push(norm)
      }
      parents[String(num)] = {
        number: Number(raw.number ?? num),
        title: String(raw.title ?? `#${num}`),
        state: String(raw.state ?? 'OPEN').toUpperCase() === 'CLOSED' ? 'CLOSED' : 'OPEN',
        url: String(raw.url ?? ''),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
        subIssues
      }
      if (subConn?.pageInfo?.hasNextPage && subConn.pageInfo.endCursor) {
        pendingPages.push({ num, cursor: subConn.pageInfo.endCursor })
      }
    }
  }

  // Paginate parent issues with >100 sub-issues
  for (const item of pendingPages) {
    let cursor: string | null = item.cursor
    let page = 1
    while (cursor && page < MAX_SUB_ISSUE_PAGES) {
      const q = `query {
        repository(owner: ${escapeGqlString(owner)}, name: ${escapeGqlString(name)}) {
          issue(number: ${item.num}) {
            subIssues(first: 100, after: ${escapeGqlString(cursor)}) {
              pageInfo { hasNextPage endCursor }
              nodes { ${subIssueFragment()} }
            }
          }
        }
      }`
      const pageData = (await gh.graphql(q)) as {
        repository?: {
          issue?: {
            subIssues?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string }; nodes?: Array<Record<string, unknown>> }
          }
        }
      }
      const subConn = pageData?.repository?.issue?.subIssues
      const parent = parents[String(item.num)]
      if (parent && subConn?.nodes) {
        const existingNums = new Set(parent.subIssues.map((s) => s.number))
        for (const sn of subConn.nodes) {
          const norm = normalizeSubIssue(sn, repo)
          if (norm && !existingNums.has(norm.number)) {
            parent.subIssues.push(norm)
            existingNums.add(norm.number)
          }
        }
      }
      cursor = subConn?.pageInfo?.hasNextPage && subConn.pageInfo.endCursor ? subConn.pageInfo.endCursor : null
      page++
    }
  }

  // Fetch Open PRs (up to 200 most recently updated)
  const openPrs: GhPrNode[] = []
  let prCursor: string | null = null
  for (let p = 0; p < MAX_PR_PAGES; p++) {
    const afterClause = prCursor ? `, after: ${escapeGqlString(prCursor)}` : ''
    const q = `query {
      repository(owner: ${escapeGqlString(owner)}, name: ${escapeGqlString(name)}) {
        pullRequests(states: [OPEN], first: 100, orderBy: { field: UPDATED_AT, direction: DESC }${afterClause}) {
          pageInfo { hasNextPage endCursor }
          nodes {
            number
            title
            state
            isDraft
            mergeable
            headRefOid
            headRefName
            baseRefName
            url
            statusCheckRollup { state }
            closingIssuesReferences(first: 10) { nodes { number } }
          }
        }
      }
    }`
    const prData = (await gh.graphql(q)) as {
      repository?: {
        pullRequests?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string }; nodes?: Array<Record<string, unknown>> }
      }
    }
    const conn = prData?.repository?.pullRequests
    for (const rawPr of conn?.nodes ?? []) {
      const pr = normalizePr(rawPr)
      if (pr) openPrs.push(pr)
    }
    if (conn?.pageInfo?.hasNextPage && conn.pageInfo.endCursor) {
      prCursor = conn.pageInfo.endCursor
    } else {
      break
    }
  }

  const graph: GhRepoGraph = {
    repo,
    syncedAt: new Date().toISOString(),
    parents,
    openPrs
  }
  attachOpenPrsToSubIssues(graph)
  return graph
}

export type ResolvedIssueCandidate = {
  repo: string
  number: number
  exists: boolean
  title: string | null
  state: string | null
  url: string | null
  parentRepo: string | null
  parentNumber: number | null
}

export async function resolveIssueCandidates(
  repo: string,
  numbers: number[],
  gh: GhCliRunner
): Promise<Map<number, ResolvedIssueCandidate>> {
  const out = new Map<number, ResolvedIssueCandidate>()
  const [owner, name] = repo.split('/')
  if (!owner || !name) return out
  const unique = [...new Set(numbers.filter((n) => Number.isInteger(n) && n > 0))]
  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    const slice = unique.slice(i, i + BATCH_SIZE)
    const aliases = slice
      .map(
        (num) => `i_${num}: issue(number: ${num}) {
          number title state url
          parent { number repository { nameWithOwner } }
        }`
      )
      .join('\n')
    const query = `query { repository(owner: ${escapeGqlString(owner)}, name: ${escapeGqlString(name)}) { ${aliases} } }`
    const data = (await gh.graphql(query)) as { repository?: Record<string, Record<string, unknown> | null> }
    const repoObj = data?.repository ?? {}
    for (const num of slice) {
      const raw = repoObj[`i_${num}`]
      if (!raw || typeof raw !== 'object') {
        out.set(num, {
          repo,
          number: num,
          exists: false,
          title: null,
          state: null,
          url: null,
          parentRepo: null,
          parentNumber: null
        })
        continue
      }
      const parentRaw = raw.parent && typeof raw.parent === 'object' ? (raw.parent as Record<string, unknown>) : null
      const parentRepoObj =
        parentRaw?.repository && typeof parentRaw.repository === 'object'
          ? (parentRaw.repository as Record<string, unknown>)
          : null
      const parentNum = Number(parentRaw?.number)
      const parentRepoName =
        typeof parentRepoObj?.nameWithOwner === 'string' && parentRepoObj.nameWithOwner.includes('/')
          ? parentRepoObj.nameWithOwner
          : null
      out.set(num, {
        repo,
        number: Number(raw.number ?? num),
        exists: true,
        title: typeof raw.title === 'string' ? raw.title : null,
        state: typeof raw.state === 'string' ? raw.state.toUpperCase() : null,
        url: typeof raw.url === 'string' ? raw.url : null,
        parentNumber: Number.isInteger(parentNum) && parentNum > 0 ? parentNum : null,
        parentRepo: parentRepoName
      })
    }
  }
  return out
}

function isCacheEntry(v: unknown): v is GhGraphCacheEntry {
  if (!v || typeof v !== 'object') return false
  const e = v as Partial<GhGraphCacheEntry>
  return e.schemaVersion === 1 && typeof e.repo === 'string' && typeof e.syncedAt === 'string' && Boolean(e.graph)
}

export async function getRepoGraphWithCache(opts: {
  repo: string | null
  parentNumbers: number[]
  storage: StoragePort
  gh: GhCliRunner
  refreshIntervalMin: number
  forceRefresh?: boolean
  onBackgroundUpdated?: (graph: GhRepoGraph) => void | Promise<void>
}): Promise<{
  graph: GhRepoGraph | null
  status: GithubSyncStatus
  syncedAt: string | null
  note: string
}> {
  if (!opts.repo || opts.parentNumbers.length === 0) {
    return {
      graph: null,
      status: 'none',
      syncedAt: null,
      note: opts.repo ? '无 GitHub 母票' : '未关联 GitHub 仓库（纯本地模式）'
    }
  }

  const cacheKey = `${CACHE_PREFIX}${opts.repo}`
  let cached: GhGraphCacheEntry | null = null
  try {
    const raw = await opts.storage.get(cacheKey)
    if (isCacheEntry(raw)) cached = raw
  } catch {
    cached = null
  }

  const wantsAll = opts.parentNumbers.every((n) => cached?.graph.parents[String(n)] !== undefined)
  const ageMs = cached ? Date.now() - Date.parse(cached.syncedAt) : Number.POSITIVE_INFINITY
  const maxAgeMs = Math.max(1, opts.refreshIntervalMin) * 60_000
  const isStale = !cached || !Number.isFinite(ageMs) || ageMs > maxAgeMs || !wantsAll

  // Fast path: return cached graph immediately, refresh silently in background if stale
  if (cached && !opts.forceRefresh) {
    if (isStale && opts.onBackgroundUpdated && !inFlightRefreshes.has(opts.repo)) {
      const mergedParents = [...new Set([...cached.parentNumbers, ...opts.parentNumbers])]
      const bg = fetchRepoGraph(opts.repo, mergedParents, opts.gh)
        .then(async (fresh) => {
          const entry: GhGraphCacheEntry = {
            schemaVersion: 1,
            repo: opts.repo!,
            syncedAt: fresh.syncedAt,
            parentNumbers: mergedParents,
            graph: fresh
          }
          await opts.storage.set(cacheKey, entry).catch(() => undefined)
          await opts.onBackgroundUpdated?.(fresh)
        })
        .catch(() => undefined)
        .finally(() => {
          inFlightRefreshes.delete(opts.repo!)
        })
      inFlightRefreshes.set(opts.repo, bg)
    }
    return {
      graph: cached.graph,
      status: isStale ? 'stale' : 'cached',
      syncedAt: cached.syncedAt,
      note: isStale ? '展示缓存，后台静默刷新中' : '命中本地 GraphQL 缓存'
    }
  }

  // Synchronous fetch (forceRefresh or cold cache)
  try {
    const mergedParents = cached
      ? [...new Set([...cached.parentNumbers, ...opts.parentNumbers])]
      : [...new Set(opts.parentNumbers)]
    const fresh = await fetchRepoGraph(opts.repo, mergedParents, opts.gh)
    const entry: GhGraphCacheEntry = {
      schemaVersion: 1,
      repo: opts.repo,
      syncedAt: fresh.syncedAt,
      parentNumbers: mergedParents,
      graph: fresh
    }
    await opts.storage.set(cacheKey, entry).catch(() => undefined)
    return {
      graph: fresh,
      status: 'live',
      syncedAt: fresh.syncedAt,
      note: `已实时同步 ${Object.keys(fresh.parents).length} 张母票 / ${fresh.openPrs.length} 个 Open PR`
    }
  } catch (err) {
    const classified = classifyGithubError(err)
    return {
      graph: cached?.graph ?? null,
      status: classified.status,
      syncedAt: cached?.syncedAt ?? null,
      note: cached ? `${classified.note}（保留旧缓存）` : classified.note
    }
  }
}
