// Three-level automatic discovery for Orca Bots, GitHub repos, Spec swimlanes,
// and non-Spec coordination items. Strictly zero project-specific hardcoding.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CoordinationItem, PluginSettings, RunOption } from './protocol.ts'

export type RawBot = {
  id: string
  name: string
  agent?: string
  paused?: boolean
  specialty?: string
  chats?: { count?: number; home?: boolean }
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
  links?: RawBotItemLink[]
  updatedAt?: number | string | null
}

export type OrcaCliRunner = {
  runJson<T>(args: string[]): Promise<T | null>
}

export type RunLookup = {
  findLatestRunByCoordinatorSession(sessionId: string): RunOption | null
  findRunById(runId: string): RunOption | null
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
      const fullArgs = args.includes('--json') ? args : [...args, '--json']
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
  const res = await cli.runJson<{ items?: RawBotItem[] }>(['bot', 'item', 'list', '--bot', botName])
  return Array.isArray(res?.items) ? res!.items : []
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
  if (typeof v === 'string') return v.trim() || null
  if (typeof v.text === 'string') return v.text.trim() || null
  return null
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
        source: parent !== null ? 'github_parent' : 'local_run'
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
