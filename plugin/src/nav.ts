// Read-only host navigation helpers for opening the .specdag custom editor tab
// and jumping to workspaces, running worker terminals, or Bot Items.

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { OrcaCliRunner } from './discovery.ts'
import type { NavResult, NavTargetInput, PendingFocus } from './protocol.ts'

const TAB_FOLDER_NAME = 'orca-spec-dag'
const TAB_FILE_NAME = '需求交付图.specdag'
const TAB_FILE_CONTENT = '{"kind":"orca-spec-dag","version":1,"note":"Opens Spec Delivery DAG in a full Orca tab."}\n'

function tabFolderPath(): string {
  const home = homedir()
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', TAB_FOLDER_NAME)
  }
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    return join(base, TAB_FOLDER_NAME)
  }
  const base = process.env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share')
  return join(base, TAB_FOLDER_NAME)
}

function normalizeFsPath(p: string): string {
  let real = p
  try {
    real = realpathSync.native(p)
  } catch {
    real = p
  }
  const clean = resolve(real).replace(/[\\/]+$/, '')
  return process.platform === 'darwin' || process.platform === 'win32' ? clean.toLowerCase() : clean
}

function openExternalDeepLink(url: string): Promise<boolean> {
  if (!/^orca:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]+$/.test(url)) return Promise.resolve(false)
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  return new Promise((done) => {
    execFile(cmd, args, { timeout: 4000, maxBuffer: 64 * 1024 }, (err) => done(!err))
  })
}

export class TabNavigator {
  private cachedWorkspace: { workspaceId: string; projectId: string | null } | null = null
  private pendingFocus: PendingFocus | null = null

  consumePendingFocus(): PendingFocus | null {
    const f = this.pendingFocus
    this.pendingFocus = null
    return f
  }

  private async ensureTabWorkspace(orca: OrcaWorkerApi, cli: OrcaCliRunner): Promise<{ workspaceId: string; projectId: string | null } | null> {
    const folder = tabFolderPath()
    try {
      mkdirSync(folder, { recursive: true })
      const filePath = join(folder, TAB_FILE_NAME)
      if (!existsSync(filePath)) {
        writeFileSync(filePath, TAB_FILE_CONTENT, 'utf8')
      }
    } catch {
      return null
    }

    if (this.cachedWorkspace) return this.cachedWorkspace

    const normFolder = normalizeFsPath(folder)
    if (orca.host.has('workspace.list')) {
      try {
        const wsRes = await orca.host.call('workspace.list')
        const hit = wsRes.workspaces.find(
          (w) => w.kind === 'folder' && (w.hostId ?? 'local') === 'local' && normalizeFsPath(w.path) === normFolder
        )
        if (hit) {
          this.cachedWorkspace = { workspaceId: hit.id, projectId: hit.projectId ?? null }
          return this.cachedWorkspace
        }
      } catch {
        // fallback to CLI registration
      }
    }

    type RepoRow = { id: string; path: string; kind?: string; hostId?: string | null }
    const listed = await cli.runJson<{ repos?: RepoRow[] }>(['repo', 'list'])
    let repo =
      listed?.repos?.find(
        (r) => (r.kind ?? 'git') === 'folder' && (r.hostId ?? 'local') === 'local' && normalizeFsPath(r.path) === normFolder
      ) ?? null
    if (!repo) {
      const added = await cli.runJson<{ repo?: RepoRow }>(['repo', 'add', '--path', folder, '--kind', 'folder'])
      repo = added?.repo ?? null
    }
    if (!repo) return null

    if (orca.host.has('project.setHidden')) {
      await orca.host.call('project.setHidden', { projectId: repo.id, hidden: true }).catch(() => undefined)
    }

    type TreeRow = { id: string; repoId?: string; hostId?: string | null; identity?: { key?: string } | null }
    const trees = await cli.runJson<{ worktrees?: TreeRow[] }>(['worktree', 'list'])
    const row = trees?.worktrees?.find((t) => t.repoId === repo!.id && (t.hostId ?? 'local') === 'local')
    const workspaceId = row ? (row.identity?.key ? `identity:${row.identity.key}` : row.id) : null
    if (!workspaceId) return null

    this.cachedWorkspace = { workspaceId, projectId: repo.id }
    return this.cachedWorkspace
  }

  async openFullTab(orca: OrcaWorkerApi, cli: OrcaCliRunner, focus?: PendingFocus): Promise<NavResult> {
    if (focus && Object.keys(focus).length > 0) {
      this.pendingFocus = focus
    }
    if (!orca.host.has('editor.open')) {
      return { ok: false, opened: false, via: 'none', message: '当前宿主不支持 editor.open' }
    }
    const target = await this.ensureTabWorkspace(orca, cli)
    if (!target) {
      return { ok: false, opened: false, via: 'none', message: '无法准备 .specdag 标签页载体目录' }
    }
    try {
      if (orca.host.has('workspace.open')) {
        await orca.host.call('workspace.open', { workspaceId: target.workspaceId })
      }
      await orca.host.call('editor.open', { workspaceId: target.workspaceId, path: TAB_FILE_NAME })
      return { ok: true, opened: true, via: 'editor', message: '已在主编辑区标签页中展开需求交付图' }
    } catch (err) {
      return {
        ok: false,
        opened: false,
        via: 'none',
        message: `展开标签页失败（${err instanceof Error ? err.message : 'unavailable'}）`
      }
    }
  }
}

export async function openReadOnlyTarget(
  orca: OrcaWorkerApi,
  cli: OrcaCliRunner,
  input: NavTargetInput
): Promise<NavResult> {
  if (input.kind === 'terminal') {
    const directTermId = input.terminalId?.trim() || null
    if (directTermId && orca.host.has('terminal.focus')) {
      try {
        const res = await orca.host.call('terminal.focus', { terminalId: directTermId })
        if (res.focused) {
          return { ok: true, opened: true, via: 'terminal', message: '已聚焦目标终端' }
        }
      } catch {
        // fall through to terminal.list or workspace.open
      }
    }
    if (input.workspaceId && orca.host.has('terminal.list') && orca.host.has('terminal.focus')) {
      try {
        const list = await orca.host.call('terminal.list', { workspaceId: input.workspaceId })
        const first = list.terminals[0]
        if (first?.id) {
          const res = await orca.host.call('terminal.focus', { terminalId: first.id })
          if (res.focused) {
            return { ok: true, opened: true, via: 'terminal', message: `已聚焦终端（${first.title ?? first.id}）` }
          }
        }
      } catch {
        // fall through to workspace.open
      }
    }
    if (input.workspaceId && orca.host.has('workspace.open')) {
      try {
        await orca.host.call('workspace.open', { workspaceId: input.workspaceId })
        return { ok: true, opened: true, via: 'workspace', message: '终端不可聚焦，已切至对应工作区' }
      } catch {
        // fall through
      }
    }
    return { ok: false, opened: false, via: 'none', message: '未找到可聚焦的在线终端或工作区' }
  }

  if (input.kind === 'workspace') {
    if (!orca.host.has('workspace.open')) {
      return { ok: false, opened: false, via: 'none', message: '当前宿主不支持 workspace.open' }
    }
    if (input.workspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId: input.workspaceId })
        return { ok: true, opened: true, via: 'workspace', message: '已切至对应工作区' }
      } catch {
        // fallback to branch lookup
      }
    }
    const cleanBranch = input.branch ? input.branch.replace(/^refs\/heads\//, '') : ''
    if (cleanBranch && orca.host.has('workspace.list')) {
      try {
        const wsRes = await orca.host.call('workspace.list')
        const hit = wsRes.workspaces.find((w) => (w.branch ?? '').replace(/^refs\/heads\//, '') === cleanBranch)
        if (hit) {
          await orca.host.call('workspace.open', { workspaceId: hit.id })
          return { ok: true, opened: true, via: 'workspace', message: `已切至工作区（${hit.name}）` }
        }
      } catch {
        // fall through
      }
    }
    return { ok: false, opened: false, via: 'none', message: '未定位到匹配的本地工作区' }
  }

  // kind === 'item'
  const itemNumber =
    typeof input.itemNumber === 'number' && Number.isInteger(input.itemNumber) && input.itemNumber > 0
      ? input.itemNumber
      : null
  let chatId = input.chatId?.trim() || null
  let botName = input.botName?.trim() || null
  let botId: string | null = null
  const branch = input.branch?.trim() || null

  if (itemNumber !== null) {
    type ItemShow = {
      item?: {
        owner?: { botId?: string; name?: string }
        chat?: { id?: string } | null
      }
    }
    const shown = await cli.runJson<ItemShow>(['bot', 'item', 'show', String(itemNumber)])
    if (shown?.item?.owner?.botId) botId = shown.item.owner.botId
    if (shown?.item?.owner?.name) botName = shown.item.owner.name
    if (shown?.item?.chat?.id) chatId = shown.item.chat.id
  }

  if (orca.host.has('workspace.open')) {
    type AgentRow = { orcaSessionId?: string; sessionId?: string; worktreeId?: string; workspace?: string }
    if (chatId || botName) {
      const listed = await cli.runJson<{ agents?: AgentRow[] }>(['agent', 'list'])
      const rows = listed?.agents ?? []
      const byChat = chatId ? rows.find((r) => (r.orcaSessionId ?? r.sessionId) === chatId && r.worktreeId) : undefined
      const byBot = !byChat && botName ? rows.find((r) => r.workspace === botName && r.worktreeId?.startsWith('folder:')) : undefined
      const wsId = byChat?.worktreeId ?? byBot?.worktreeId ?? null
      if (wsId) {
        try {
          await orca.host.call('workspace.open', { workspaceId: wsId })
          return {
            ok: true,
            opened: true,
            via: 'workspace',
            message: itemNumber ? `已切至 Item #${itemNumber} 所在工作区` : '已切至 Bot 工作区'
          }
        } catch {
          // continue fallback
        }
      }
    }

    if (orca.host.has('workspace.list') && (branch || botName)) {
      try {
        const wsRes = await orca.host.call('workspace.list')
        const cleanBranch = branch ? branch.replace(/^refs\/heads\//, '') : ''
        const hit = wsRes.workspaces.find((w) => {
          const wb = (w.branch ?? '').replace(/^refs\/heads\//, '')
          if (cleanBranch && wb === cleanBranch) return true
          if (botName && w.kind === 'folder' && w.name === botName) return true
          return false
        })
        if (hit) {
          await orca.host.call('workspace.open', { workspaceId: hit.id })
          return { ok: true, opened: true, via: 'workspace', message: `已切至工作区（${hit.name}）` }
        }
      } catch {
        // continue fallback
      }
    }
  }

  if (botId && /^[A-Za-z0-9-]{1,128}$/.test(botId)) {
    const ok = await openExternalDeepLink(`orca://bot/${botId}`)
    if (ok) {
      return {
        ok: true,
        opened: true,
        via: 'bot_link',
        message: itemNumber ? `已跳转至 Bot 入口（Item #${itemNumber}）` : '已跳转至 Bot 主页'
      }
    }
  }

  return {
    ok: false,
    opened: false,
    via: 'none',
    message: itemNumber ? `未能定位 Item #${itemNumber} 对应工作区` : '未能定位对应工作区'
  }
}
