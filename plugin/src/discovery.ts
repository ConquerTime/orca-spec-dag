// Three-level automatic discovery for Orca Bots, GitHub repos, Spec swimlanes,
// and non-Spec coordination items. Strictly zero project-specific hardcoding.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { sanitizeText } from './localOrchestration.ts'
import type { CoordinationItem, PluginSettings, RunOption, SpecTimeEvidence } from './protocol.ts'

export type RawBot = {
  id: string
  name: string
  agent?: string
  paused?: boolean
  specialty?: string
  chats?: { count?: number; home?: boolean }
}

export type RawAgent = {
  orcaSessionId: string
  kind?: string
  agent?: string | null
  state?: string
  worktreeId?: string | null
  workspace?: string | null
  repo?: string | null
  title?: string | null
  updatedAt?: number | string | null
  lastAssistantMessage?: string | null
}

export type RawRepo = {
  id: string
  displayName?: string
  path?: string
  hidden?: boolean
  gitRemoteIdentity?: {
    canonicalKey?: string | null
    remoteName?: string | null
    remoteUrl?: string | null
  } | null
}

export type RawWorktree = {
  id: string
  repoId?: string
  projectId?: string
  displayName?: string | null
  branch?: string | null
  linkedIssue?: number | null
  linkedPR?: number | null
  isArchived?: boolean
}

export type SessionLocation = {
  workspaceId: string | null
  workspaceKind: string | null
  launchDirectory: string | null
  provider: string | null
}

export type RawBotItemLink = {
  kind: string
  ref?: string
  title?: string
  name?: string
}

export type RawBotItem = {
  uid?: string
  number: number
  owner?: { botId?: string; name?: string }
  title?: string
  description?: string | null
  doneMeans?: string | null
  status?: string
  chat?: { id?: string; kind?: string; title?: string } | null
  question?: string | { text?: string } | null
  wait?: string | { text?: string; at?: number } | null
  dueAt?: number | string | null
  due?: number | string | null
  deadlineAt?: number | string | null
  deadline?: number | string | null
  links?: RawBotItemLink[]
  updatedAt?: number | string | null
}

export type OrcaCliRunner = {
  runJson<T>(args: string[]): Promise<T | null>
}

export type RunLookup = {
  findLatestRunByCoordinatorSession(sessionId: string): RunOption | null
  findRunById(runId: string): RunOption | null
  runsForItem?(uid: string): string[]
  findRunIdsByDispatchIds(dispatchIds: string[]): string[]
}

export type RepoInference = {
  repo: string | null
  githubMode: 'repo' | 'none'
  source: 'settings' | 'item_links' | 'text' | 'none'
}

export type DiscoveredSpec = {
  specKey: string
  parentIssueNumber: number | null
  repo: string | null
  itemNumber: number | null
  itemTitle: string
  itemStatus: string | null
  itemWaitText: string | null
  itemQuestion: string | null
  itemUpdatedAt: string | null
  ownerName: string
  chatId: string | null
  currentRunId: string | null
  historicalRunIds: string[]
  source: 'github_parent' | 'local_run'
  origin?: 'bot_item' | 'bot_session' | 'project_session' | 'project_fallback'
  /** 可核实的需求提出、开始处理与验收记录；缺失时不得猜测。 */
  timeEvidence?: SpecTimeEvidence
  /** 可核实的截止时间记录；缺失时不补造。 */
  itemDueAt?: string | null
}

export type BotDiscoveryResult = {
  bot: RawBot
  repoInfo: RepoInference
  specs: DiscoveredSpec[]
  coordinationItems: CoordinationItem[]
}

const VALID_REPO_RE = /^[A-Za-z][A-Za-z0-9_.-]*\/[A-Za-z][A-Za-z0-9_.-]+$/
const REJECTED_OWNER_PREFIXES = new Set([
  'spec',
  'feat',
  'fix',
  'chore',
  'docs',
  'refactor',
  'test',
  'perf',
  'ci',
  'build',
  'origin',
  'refs',
  'heads',
  'tags',
  'pull',
  'pr',
  'issue',
  'issues',
  'users',
  'home',
  'var',
  'etc',
  'tmp',
  'usr',
  'opt',
  'library',
  'applications',
  'http',
  'https',
  'c1',
  'c2',
  'v1',
  'v2',
  'v3'
])

export function resolveOrcaBinary(): string | null {
  const candidates: string[] = []
  const envCmd = process.env.ORCA_CLI_COMMAND?.trim()
  if (envCmd) candidates.push(envCmd)
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  }
  candidates.push(join(homedir(), '.local', 'bin', 'orca'))
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

export function createDefaultOrcaCliRunner(): OrcaCliRunner {
  return {
    runJson<T>(args: string[]): Promise<T | null> {
      const bin = resolveOrcaBinary()
      if (!bin) return Promise.resolve(null)
      const local = args.includes('--environment') ? args : [...args, '--environment', 'local']
      const fullArgs = local.includes('--json') ? local : [...local, '--json']
      return new Promise((done) => {
        execFile(bin, fullArgs, { timeout: 12000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
          if (err || !stdout) {
            done(null)
            return
          }
          try {
            const parsed = JSON.parse(stdout) as { ok?: boolean; result?: T }
            done(parsed.ok === false ? null : (parsed.result ?? null))
          } catch {
            done(null)
          }
        })
      })
    }
  }
}

export async function listBots(cli: OrcaCliRunner): Promise<RawBot[]> {
  const res = await cli.runJson<{ bots?: RawBot[] }>(['bot', 'list'])
  return Array.isArray(res?.bots) ? res!.bots : []
}

export async function listBotItems(botName: string, cli: OrcaCliRunner): Promise<RawBotItem[]> {
  if (!botName.trim()) return []
  const items = new Map<number, RawBotItem>()
  const seen = new Set<string>()
  const args = ['bot', 'item', 'list', '--bot', botName, '--environment', 'local', '--all', '--limit', '100']
  let cursor = ''
  do {
    const page = await cli.runJson<{ items?: RawBotItem[]; nextCursor?: string }>(
      cursor ? [...args, '--cursor', cursor] : args
    )
    if (!Array.isArray(page?.items)) {
      if (cursor) throw new Error('Bot 事项分页读取失败，请刷新后重试')
      return []
    }
    for (const item of page.items) if (!items.has(item.number)) items.set(item.number, item)
    cursor = page.nextCursor || ''
    if (seen.has(cursor)) throw new Error('Bot 事项分页游标重复，请刷新后重试')
    seen.add(cursor)
  } while (cursor)
  return [...items.values()]
}

export function openBotItems(items: RawBotItem[]): RawBotItem[] {
  return items.filter(i => !['done', 'canceled', 'cancelled', 'closed'].includes(i.status ?? ''))
}

export async function listAgents(cli: OrcaCliRunner): Promise<RawAgent[]> {
  const res = await cli.runJson<{ agents?: RawAgent[] }>(['agent', 'list'])
  return Array.isArray(res?.agents) ? res!.agents : []
}

export async function listRepos(cli: OrcaCliRunner): Promise<RawRepo[]> {
  const res = await cli.runJson<{ repos?: RawRepo[] }>(['repo', 'list'])
  return Array.isArray(res?.repos) ? res!.repos : []
}

export async function listWorktrees(cli: OrcaCliRunner): Promise<RawWorktree[]> {
  const res = await cli.runJson<{ worktrees?: RawWorktree[] }>(['worktree', 'list'])
  return Array.isArray(res?.worktrees) ? res!.worktrees : []
}

export function repoSlugFromRawRepo(repo: RawRepo | null | undefined): string | null {
  const ck = repo?.gitRemoteIdentity?.canonicalKey ?? ''
  const m = /^github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(ck.trim())
  if (!m) return null
  return isPlausibleRepoSlug(m[1]) ? m[1] : null
}

export function repoIdFromWorktreeId(wid: string | null | undefined): string | null {
  if (!wid || wid.startsWith('folder:')) return null
  const idx = wid.indexOf('::')
  return idx > 0 ? wid.slice(0, idx) : null
}

export type IssueCandidate = {
  repo: string | null
  number: number
  marker: boolean
  fromSlug: boolean
  source: 'linked_issue' | 'dispatch_linked' | 'objective' | 'task'
  order: number
}

export function extractIssueCandidatesFromText(
  rawText: string,
  opts: { defaultRepo: string | null; source: 'objective' | 'task'; startOrder?: number }
): IssueCandidate[] {
  const text = String(rawText || '').replace(/https?:\/\/\S+/g, ' ')
  const out: IssueCandidate[] = []
  let order = opts.startOrder ?? 0
  const push = (repo: string | null, numStr: string, marker: boolean, fromSlug: boolean) => {
    const number = Number(numStr)
    if (!Number.isInteger(number) || number <= 0) return
    const cleanRepo = repo && isPlausibleRepoSlug(repo) ? repo : null
    if (repo && !cleanRepo) return
    out.push({ repo: cleanRepo ?? opts.defaultRepo, number, marker, fromSlug, source: opts.source, order: order++ })
  }

  // 1) Explicit markers: 母票/父 Spec + Spec #N / Issue #N
  for (const m of text.matchAll(/(?:母票|父\s*Spec)\s*[:：]?\s*([A-Za-z][A-Za-z0-9_.-]*\/[A-Za-z][A-Za-z0-9_.-]+)?\s*#?(\d+)/gu)) {
    push(m[1] ?? null, m[2], true, Boolean(m[1]))
  }
  for (const m of text.matchAll(/(?:Spec|Issue)\s*#\s*(\d+)/gi)) {
    push(null, m[1], true, false)
  }
  // 2) Full slug: owner/repo#N
  for (const m of text.matchAll(/([A-Za-z][A-Za-z0-9_.-]*\/[A-Za-z][A-Za-z0-9_.-]{1,})#(\d+)/g)) {
    push(m[1], m[2], false, true)
  }
  // 3) Bare #N (not preceded by PR / merge request wording)
  for (const m of text.matchAll(/(?:^|[\s(（\[,，;；:：])#(\d+)/g)) {
    const idx = m.index ?? 0
    const before = text.slice(Math.max(0, idx - 24), idx).toLowerCase()
    if (/(?:pull\s*request|merge\s*request|\bpr|\bmr)\s*$/i.test(before)) continue
    push(null, m[1], false, false)
  }

  // Keep highest priority per repo#number
  const seen = new Map<string, IssueCandidate>()
  for (const c of out) {
    const key = `${(c.repo ?? '').toLowerCase()}#${c.number}`
    const prev = seen.get(key)
    if (!prev) {
      seen.set(key, c)
      continue
    }
    const rank = (x: IssueCandidate) => (x.marker ? 0 : x.fromSlug ? 1 : 2) * 1000 + x.order
    if (rank(c) < rank(prev)) seen.set(key, c)
  }
  return [...seen.values()]
}

export type SessionClassification = {
  kind: 'bot' | 'project' | 'unassigned' | 'unknown'
  botName: string | null
  repoId: string | null
  repoSlug: string | null
  worktreeId: string | null
  session: RawAgent | null
}

export function buildBotFolderMap(agents: RawAgent[], botNames: Set<string>): Map<string, string> {
  const map = new Map<string, string>()
  for (const a of agents) {
    const wid = a.worktreeId || ''
    const ws = a.workspace || ''
    if (wid.startsWith('folder:') && botNames.has(ws)) map.set(wid, ws)
  }
  return map
}

export function classifyCoordinatorSession(params: {
  sessionId: string | null
  botItemChats: Map<string, string>
  botNames: Set<string>
  botFolderMap: Map<string, string>
  agentsBySession: Map<string, RawAgent>
  reposById: Map<string, RawRepo>
  location?: SessionLocation | null
}): SessionClassification {
  const sessionId = params.sessionId
  if (!sessionId) {
    return { kind: 'unknown', botName: null, repoId: null, repoSlug: null, worktreeId: null, session: null }
  }
  const botFromItem = params.botItemChats.get(sessionId)
  if (botFromItem) {
    const agent = params.agentsBySession.get(sessionId) ?? null
    return {
      kind: 'bot',
      botName: botFromItem,
      repoId: null,
      repoSlug: null,
      worktreeId: agent?.worktreeId ?? null,
      session: agent
    }
  }
  const agent = params.agentsBySession.get(sessionId) ?? null
  if (agent) {
    const wid = agent.worktreeId || ''
    if (wid.startsWith('folder:')) {
      const botName = agent.workspace && params.botNames.has(agent.workspace)
        ? agent.workspace
        : (params.botFolderMap.get(wid) ?? null)
      if (botName) {
        return { kind: 'bot', botName, repoId: null, repoSlug: null, worktreeId: wid, session: agent }
      }
      return { kind: 'unassigned', botName: null, repoId: null, repoSlug: null, worktreeId: wid, session: agent }
    }
    const repoId = repoIdFromWorktreeId(wid)
    const repo = repoId ? params.reposById.get(repoId) : undefined
    if (repoId && repo) {
      return {
        kind: 'project',
        botName: null,
        repoId,
        repoSlug: repoSlugFromRawRepo(repo),
        worktreeId: wid,
        session: agent
      }
    }
    return { kind: 'unassigned', botName: null, repoId, repoSlug: null, worktreeId: wid, session: agent }
  }

  const loc = params.location
  if (loc) {
    const wid = loc.workspaceId || ''
    if (wid.startsWith('folder:')) {
      const botName = params.botFolderMap.get(wid) ?? null
      if (botName) {
        return { kind: 'bot', botName, repoId: null, repoSlug: null, worktreeId: wid, session: null }
      }
      return { kind: 'unassigned', botName: null, repoId: null, repoSlug: null, worktreeId: wid, session: null }
    }
    const repoId = repoIdFromWorktreeId(wid)
    const repo = repoId ? params.reposById.get(repoId) : undefined
    if (repoId && repo) {
      return {
        kind: 'project',
        botName: null,
        repoId,
        repoSlug: repoSlugFromRawRepo(repo),
        worktreeId: wid,
        session: null
      }
    }
    if (loc.launchDirectory && loc.launchDirectory.includes('/.orca/bots/')) {
      return { kind: 'unassigned', botName: null, repoId: null, repoSlug: null, worktreeId: wid || null, session: null }
    }
  }
  return { kind: 'unknown', botName: null, repoId: null, repoSlug: null, worktreeId: null, session: null }
}

function isPlausibleRepoSlug(candidate: string): boolean {
  if (!VALID_REPO_RE.test(candidate)) return false
  const [owner, repo] = candidate.split('/')
  if (!owner || !repo || repo.length < 2) return false
  if (REJECTED_OWNER_PREFIXES.has(owner.toLowerCase())) return false
  if (/^\d+$/.test(owner) || /^\d+$/.test(repo)) return false
  if (/\.(?:md|json|ts|js|py|csv|png|html|css|yml|yaml|sql|db|log)$/i.test(repo)) return false
  if (/^\d{2,4}[-_]\d{2}/.test(repo)) return false
  return true
}

function extractGithubRepoFromUrl(url: string): string | null {
  const m = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:issues|pull|pulls|tree|blob)\b|\/?$|[?#])/i.exec(url)
  if (!m) return null
  const slug = m[1]
  return isPlausibleRepoSlug(slug) ? slug : null
}

function extractFirstRepoFromText(text: string): string | null {
  const re = /(?:^|[\s`"'(\[（【：:,;])([A-Za-z][A-Za-z0-9_.-]*\/[A-Za-z][A-Za-z0-9_.-]{1,})(?=$|[\s`"')\]）】#：:,;])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const slug = m[1].replace(/[.,;:]+$/, '')
    if (isPlausibleRepoSlug(slug)) return slug
  }
  return null
}

export function inferBotRepo(
  bot: RawBot,
  items: RawBotItem[],
  settings: PluginSettings
): RepoInference {
  // P1: explicit user override in settings:own
  const mapped = settings.botRepoMap?.[bot.name]?.trim()
  if (mapped && isPlausibleRepoSlug(mapped)) {
    return { repo: mapped, githubMode: 'repo', source: 'settings' }
  }

  // P2: highest-frequency GitHub repo in item URL links
  const counts = new Map<string, number>()
  for (const item of items) {
    for (const link of item.links ?? []) {
      if (link.kind !== 'url' || typeof link.ref !== 'string') continue
      const slug = extractGithubRepoFromUrl(link.ref)
      if (slug) counts.set(slug, (counts.get(slug) ?? 0) + 1)
    }
  }
  if (counts.size > 0) {
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]
    return { repo: best[0], githubMode: 'repo', source: 'item_links' }
  }

  // P3: bot specialty, then item title/description (never doneMeans)
  if (typeof bot.specialty === 'string' && bot.specialty.trim()) {
    const hit = extractFirstRepoFromText(bot.specialty)
    if (hit) return { repo: hit, githubMode: 'repo', source: 'text' }
  }
  for (const item of items) {
    const tHit = typeof item.title === 'string' ? extractFirstRepoFromText(item.title) : null
    if (tHit) return { repo: tHit, githubMode: 'repo', source: 'text' }
    const dHit = typeof item.description === 'string' ? extractFirstRepoFromText(item.description) : null
    if (dHit) return { repo: dHit, githubMode: 'repo', source: 'text' }
  }

  // P4: pure local Bot
  return { repo: null, githubMode: 'none', source: 'none' }
}

function extractTextField(v: string | { text?: string } | null | undefined): string | null {
  if (!v) return null
  const raw = typeof v === 'string' ? v.trim() : typeof v.text === 'string' ? v.text.trim() : ''
  // Item wait/question strings may contain credentials or local paths; redact before
  // they reach overview hints, alerts or the detail first screen.
  return raw ? sanitizeText(raw, 300) : null
}

function toIsoMaybe(v: number | string | null | undefined): string | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'number' && Number.isFinite(v)) {
    const ms = v > 1e12 ? v : v * 1000
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d.toISOString()
  }
  const d = new Date(String(v))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export function extractParentIssue(
  item: RawBotItem,
  defaultRepo: string | null
): { repo: string | null; number: number } | null {
  // 1. Explicit GitHub issue URL in item.links
  for (const link of item.links ?? []) {
    if (link.kind !== 'url' || typeof link.ref !== 'string') continue
    const m = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)/i.exec(link.ref)
    if (m) {
      return { repo: m[1], number: Number(m[2]) }
    }
  }

  // 2. title then description ONLY — deliberately NEVER doneMeans
  const candidates = [item.title ?? '', item.description ?? '']
  for (const text of candidates) {
    if (!text) continue
    const mParent = /母票\s*(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?\s*#(\d+)/.exec(text)
    if (mParent) {
      const repo = mParent[1] && isPlausibleRepoSlug(mParent[1]) ? mParent[1] : defaultRepo
      return { repo, number: Number(mParent[2]) }
    }
    const mFull = /([A-Za-z][A-Za-z0-9_.-]*\/[A-Za-z][A-Za-z0-9_.-]+)#(\d+)/.exec(text)
    if (mFull && isPlausibleRepoSlug(mFull[1])) {
      return { repo: mFull[1], number: Number(mFull[2]) }
    }
    const mSpec = /\bSpec\s*#(\d+)/i.exec(text)
    if (mSpec) {
      return { repo: defaultRepo, number: Number(mSpec[1]) }
    }
  }

  return null
}

function extractRunIdsFromText(text: string): string[] {
  const out: string[] = []
  const re = /\brun_[a-f0-9]{6,}\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m[0] !== 'run_unbound' && !out.includes(m[0])) out.push(m[0])
  }
  return out
}

export function discoverBotSpecs(
  bot: RawBot,
  items: RawBotItem[],
  runLookup: RunLookup,
  settings: PluginSettings
): BotDiscoveryResult {
  const repoInfo = inferBotRepo(bot, items, settings)
  const specs: DiscoveredSpec[] = []
  const coordinationItems: CoordinationItem[] = []
  const seenSpecKeys = new Set<string>()

  for (const item of items) {
    const parent = extractParentIssue(item, repoInfo.repo)
    const chatId = item.chat?.id ?? null
    const isHomeChat = item.chat?.kind === 'home'

    // Current active Run: match non-home coordinator session first
    let currentRun: RunOption | null = null
    if (chatId && !isHomeChat) {
      currentRun = runLookup.findLatestRunByCoordinatorSession(chatId)
      if (currentRun && currentRun.id === 'run_unbound') currentRun = null
    }
    // Fallback: explicit run_<hex> in item.description verified in orchestration.db
    if (!currentRun && typeof item.description === 'string') {
      for (const rid of extractRunIdsFromText(item.description)) {
        const found = runLookup.findRunById(rid)
        if (found) {
          currentRun = found
          break
        }
      }
    }

    // Historical Runs via item.links[kind === 'dispatch']
    const dispatchIds: string[] = []
    for (const link of item.links ?? []) {
      if (link.kind === 'dispatch' && typeof link.ref === 'string' && link.ref.trim()) {
        dispatchIds.push(link.ref.trim())
      }
    }
    const linkedRunIds = dispatchIds.length > 0
      ? runLookup.findRunIdsByDispatchIds(dispatchIds).filter((id) => id && id !== 'run_unbound')
      : []

    if (item.uid) linkedRunIds.push(...(runLookup.runsForItem?.(item.uid) ?? []))

    // If still no current Run, promote most recently updated dispatch-linked run with tasks
    if (!currentRun && linkedRunIds.length > 0) {
      const candidates = linkedRunIds
        .map((id) => runLookup.findRunById(id))
        .filter((r): r is RunOption => Boolean(r && r.taskCount > 0))
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      if (candidates.length > 0) currentRun = candidates[0]
    }

    const currentRunId = currentRun?.id ?? null
    const historicalRunIds = [...new Set(linkedRunIds.filter((id) => id !== currentRunId))]

    const hasTasks =
      (currentRun?.taskCount ?? 0) > 0 ||
      historicalRunIds.some((id) => (runLookup.findRunById(id)?.taskCount ?? 0) > 0)

    const waitText = extractTextField(item.wait)
    const question = extractTextField(item.question)
    const updatedAt = toIsoMaybe(item.updatedAt)
    const dueCandidate = item.dueAt ?? item.deadlineAt ?? item.due ?? item.deadline ?? null
    const itemDueAt = toIsoMaybe(dueCandidate)

    if (parent !== null || hasTasks) {
      const repo = parent?.repo ?? repoInfo.repo
      let specKey = parent
        ? `${repo ? `${repo}#` : 'issue#'}${parent.number}`
        : `item-${item.number}`
      if (seenSpecKeys.has(specKey)) {
        specKey = `${specKey}-item-${item.number}`
      }
      seenSpecKeys.add(specKey)

      specs.push({
        specKey,
        parentIssueNumber: parent?.number ?? null,
        repo,
        itemNumber: item.number,
        itemTitle: (item.title ?? `Item #${item.number}`).trim(),
        itemStatus: item.status ?? null,
        itemWaitText: waitText,
        itemQuestion: question,
        itemUpdatedAt: updatedAt,
        ownerName: item.owner?.name ?? bot.name,
        chatId,
        currentRunId,
        historicalRunIds,
        source: parent !== null ? 'github_parent' : 'local_run',
        itemDueAt
      })
    } else {
      coordinationItems.push({
        number: item.number,
        title: (item.title ?? `Item #${item.number}`).trim(),
        status: item.status ?? 'in_progress',
        botId: item.owner?.botId ?? bot.id ?? null,
        botName: item.owner?.name ?? bot.name,
        chatId,
        waitText,
        question,
        updatedAt
      })
    }
  }

  // Stable order: specs with parent issue first sorted by issue number, then local runs
  specs.sort((a, b) => {
    if (a.parentIssueNumber !== null && b.parentIssueNumber !== null) {
      return a.parentIssueNumber - b.parentIssueNumber
    }
    if (a.parentIssueNumber !== null) return -1
    if (b.parentIssueNumber !== null) return 1
    return (a.itemNumber ?? 0) - (b.itemNumber ?? 0)
  })

  return { bot, repoInfo, specs, coordinationItems }
}
