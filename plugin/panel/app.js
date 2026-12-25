// orca-spec-dag dual-surface UI (wide collapsible 3-column DAG + narrow <=520px sidebar).
;(() => {
  'use strict'

  const orca = window.orca || null
  const previewData = window.__SPEC_DAG_PREVIEW__ || null
  const Ico = window.SpecDagIcons
  const Lay = window.SpecDagLayout
  const $ = (id) => document.getElementById(id)
  const NARROW_BP = 520
  const PREFS_KEY = 'uiPrefs.v1'

  const state = {
    projects: null,
    dashboard: null,
    settings: null,
    mode: 'spec', // 'spec' | 'run' | 'timeline'
    botName: null,
    runId: null,
    theme: 'dark',
    leftCollapsed: false,
    rightCollapsed: false,
    isEditorSurface: false,

    filter: 'all', // 'all' | 'in_progress' | 'ready' | 'bad' | 'completed' | 'pending'
    search: '',
    specFilter: 'all',
    onlyAnom: false,
    unfoldedSpecs: {}, // specKey -> true
    allUnfolded: false,
    collapsedSpecs: {}, // specKey -> true
    hoverCrossNode: null, // `${specKey}::${nodeId}`

    // Timeline view
    timelineRange: 'all', // '7d' | '30d' | 'all'
    timelineRunId: null, // null = all Runs
    timeline: null,
    timelineLoading: false,
    timelineZoom: 1,
    timelineTrackW: 1100,
    timelineBaseW: 900,
    timelineExpandedNodes: {}, // `${specKey}::${nodeId}` -> true
    timelineExpandedTasks: {}, // `${specKey}::${nodeId}::${runId}::${taskId}` -> true
    timelineCollapsedSpecs: {}, // specKey -> true
    timelineDragged: false,
    timelineReqSeq: 0,

    selectedKind: null, // 'spec' | 'node' | 'step'
    selectedSpecKey: null,
    selectedNodeId: null,
    selectedStepId: null,
    previewTab: 'spec', // 'spec' | 'result'
    taskDetailCache: {}, // `${runId}::${taskId}` -> TaskDetailPayload
    loadingDetailKey: null,

    // Layer-2 step DAG
    stepPaneOpen: false,
    stepScope: 'current', // 'current' | 'history'
    stepHistoryRunId: null,
    stepsPayload: null,
    stepLoading: false,
    stepZoom: 1.0,
    stepAutoFit: true,
    hoveredStepId: null,
    cleanupPanZoom: null,

    refreshing: false,
    toastTimer: null
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    })[c])
  }

  function fmtTok(n) {
    if (!n || n <= 0) return '0'
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B'
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
    return String(Math.round(n))
  }

  function fmtDur(sec) {
    if (sec === null || sec === undefined) return '—'
    if (sec < 60) return Math.round(sec) + 's'
    return Math.floor(sec / 60) + 'm' + Math.round(sec % 60) + 's'
  }

  function fmtTime(iso) {
    if (!iso) return '—'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '—'
    const pad = (n) => String(n).padStart(2, '0')
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  function fmtDurLong(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—'
    const s = Math.max(0, sec)
    if (s < 60) return Math.round(s) + 's'
    if (s < 3600) return Math.floor(s / 60) + 'm'
    if (s < 86400) {
      const h = Math.floor(s / 3600)
      const m = Math.floor((s % 3600) / 60)
      return m ? `${h}h ${m}m` : `${h}h`
    }
    const d = Math.floor(s / 86400)
    const h = Math.floor((s % 86400) / 3600)
    return h ? `${d}d ${h}h` : `${d}d`
  }

  function fmtDate(d, withYear) {
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) return '—'
    const pad = (n) => String(n).padStart(2, '0')
    const y = withYear ? `${d.getFullYear()}-` : ''
    return `${y}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  function fmtAbsTs(sec, withYear) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—'
    return fmtDate(new Date(sec * 1000), withYear)
  }

  function fmtAbsIso(iso, withYear) {
    if (!iso) return '—'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '—'
    return fmtDate(d, withYear)
  }

  function timelineRangeLabel(range) {
    return ({ '7d': '7天', '30d': '30天', all: '全部' }[range] || '全部')
  }

  function statusTip(st) {
    return ({
      completed: '已完成 / 已合入',
      in_progress: '进行中（活跃执行）',
      ready: '待验收 / 就绪',
      failed: '执行失败',
      blocked: '上游/硬阻塞',
      pending: '等待前置'
    }[st] || st)
  }

  function categoryTip(cat) {
    return ({
      core_dev: '核心开发 · 生成/实现',
      core_review: '核心评审 · 审查',
      core_accept: '核心验收 · 核对交付',
      rework_fix: '返工修复',
      rework_review: '返工复审',
      sync_wave: '主干同步',
      isolated_wave: '隔离补验',
      cross_check: '交叉核查'
    }[cat] || cat)
  }

  function provTip(p) {
    return ({
      exact_exclusive: '精确归因（独占会话直连）',
      exact_window_split: '精确归因（共享会话时间窗切分）',
      interval_approx: '区间近似（协调者主聊天）',
      unknown_missing: '数据缺口（日志缺失）',
      unassigned: '未派发 / 人工验收'
    }[p] || p)
  }

  function provCls(p) {
    if (p === 'exact_exclusive') return 'exact'
    if (p === 'exact_window_split') return 'split'
    if (p === 'interval_approx') return 'approx'
    return 'unknown'
  }

  function isNarrow() {
    return window.innerWidth <= NARROW_BP
  }

  function showToast(msg) {
    const el = $('toast')
    if (!el) return
    el.textContent = msg
    el.classList.remove('hidden')
    if (state.toastTimer) clearTimeout(state.toastTimer)
    state.toastTimer = setTimeout(() => el.classList.add('hidden'), 2600)
  }

  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark'
    document.documentElement.classList.toggle('dark', state.theme === 'dark')
    document.documentElement.classList.toggle('light', state.theme === 'light')
    const btn = $('btn-theme')
    if (btn) btn.innerHTML = Ico.svg(state.theme === 'dark' ? 'sun' : 'moon', 13)
  }

  function applyRailState() {
    const layout = $('wide-layout')
    if (!layout) return
    layout.classList.toggle('left-collapsed', state.leftCollapsed)
    layout.classList.toggle('right-collapsed', state.rightCollapsed)
    $('btn-toggle-left').classList.toggle('active', !state.leftCollapsed)
    $('btn-toggle-right').classList.toggle('active', !state.rightCollapsed)
    $('edge-restore-left').classList.toggle('hidden', !state.leftCollapsed)
    $('edge-restore-right').classList.toggle('hidden', !state.rightCollapsed)
    requestAnimationFrame(drawAllSpecEdges)
  }

  async function savePrefs() {
    if (!orca?.storage) return
    try {
      await orca.storage.set(PREFS_KEY, {
        theme: state.theme,
        leftCollapsed: state.leftCollapsed,
        rightCollapsed: state.rightCollapsed
      })
    } catch {
      // ignore storage failure
    }
  }

  async function rpc(name, input) {
    if (orca?.plugin) {
      if (input === undefined) {
        return orca.plugin.request(name)
      }
      const clean = JSON.parse(JSON.stringify(input))
      return orca.plugin.request(name, clean)
    }
    if (previewData) {
      if (name === 'projects.list') return previewData.projects
      if (name === 'dashboard.load') return previewData.dashboard
      if (name === 'timeline.load') {
        if (previewData.timeline) return previewData.timeline
        return {
          range: input?.range || 'all',
          runId: input?.runId ?? null,
          botName: previewData.dashboard?.botName || null,
          generatedAt: new Date().toISOString(),
          nowSec: Date.now() / 1000,
          startSec: null,
          endSec: null,
          summary: { activeSec: 0, peakConcurrency: 0, avgCycleSec: null, reworkSec: 0, reworkPct: null, completedCount: 0, dispatchCount: 0, nodeCount: 0, ongoingCount: 0 },
          completions: [],
          lanes: [],
          emptyMessage: '预览模式无时间轴数据'
        }
      }
      if (name === 'spec.steps') return previewData.steps || { specKey: input.specKey, scope: input.scope, runIds: [], activeRunId: null, availableHistoryRuns: [], issueNumber: input.issueNumber ?? null, nodes: [], edges: [], externalIn: [], externalOut: [], hasCycle: false, emptyReason: '预览模式无步骤详情' }
      if (name === 'task.detail') return previewData.taskDetails?.[`${input.runId}::${input.taskId}`] || null
      if (name === 'settings.get') return previewData.settings || {}
    }
    throw new Error('RPC unavailable: ' + name)
  }

  function openExternalUrl(url) {
    if (!url || !/^https?:\/\//i.test(url)) return
    if (orca?.shell?.openExternal) {
      orca.shell.openExternal(url).catch(() => showToast('外链打开已取消'))
      return
    }
    showToast(url)
  }

  function findSpec(specKey) {
    return state.dashboard?.specs?.find((s) => s.specKey === specKey) || null
  }

  function findNode(specKey, nodeId) {
    const sp = findSpec(specKey)
    return sp ? (sp.nodes.find((n) => n.id === nodeId) || null) : null
  }

  function findTimelineLane(specKey) {
    return state.timeline?.lanes?.find((l) => l.specKey === specKey) || null
  }

  function findTimelineNode(specKey, nodeId) {
    const lane = findTimelineLane(specKey)
    return lane ? (lane.nodes.find((n) => n.id === nodeId) || null) : null
  }

  function getDashboardMode() {
    if (state.mode === 'timeline') return state.timelineRunId ? 'run' : 'spec'
    return state.mode
  }

  function getActiveRunId() {
    if (state.mode === 'timeline') return state.timelineRunId
    return state.mode === 'run' ? state.runId : null
  }

  function renderCenterPane() {
    if (state.mode === 'timeline') renderTimeline()
    else renderSwimlanes()
  }

  function nodeMatchesFilter(n) {
    if (state.filter === 'in_progress' && n.status !== 'in_progress') return false
    if (state.filter === 'ready' && n.status !== 'ready') return false
    if (state.filter === 'bad' && n.status !== 'failed' && n.status !== 'blocked') return false
    if (state.filter === 'completed' && n.status !== 'completed') return false
    if (state.filter === 'pending' && n.status !== 'pending') return false
    if (state.onlyAnom) {
      const interesting =
        n.status === 'in_progress' ||
        n.status === 'failed' ||
        n.status === 'blocked' ||
        n.status === 'ready' ||
        n.flags.prConflict ||
        n.flags.headDiff ||
        n.flags.highRework ||
        n.flags.waitingHuman
      if (!interesting) return false
    }
    if (state.search) {
      const q = state.search.toLowerCase()
      const hay = [
        n.title,
        n.issueNumber ? `#${n.issueNumber}` : '',
        n.tokens.historicalTotal.primaryModel || '',
        n.tokens.currentRun.primaryModel || '',
        n.branch || '',
        n.prs.map((p) => `#${p.number} ${p.headRefName}`).join(' ')
      ].join(' ').toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  }

  function isCrossLinked(specKey, nodeId) {
    if (!state.hoverCrossNode) return false
    const cur = `${specKey}::${nodeId}`
    if (cur === state.hoverCrossNode) return true
    for (const ce of state.dashboard?.crossSpecEdges || []) {
      const fromKey = `${ce.fromSpecKey}::${ce.fromNodeId}`
      const toKey = `${ce.toSpecKey}::${ce.toNodeId}`
      if (state.hoverCrossNode === fromKey && cur === toKey) return true
      if (state.hoverCrossNode === toKey && cur === fromKey) return true
    }
    return false
  }

  // ── Static Chrome Init ────────────────────────────────────────────────
  function initChromeIcons() {
    $('brand-mark').innerHTML = Ico.svg('layers', 14)
    $('search-ico').innerHTML = Ico.svg('search', 12)
    $('btn-refresh').innerHTML = Ico.svg('refresh', 13)
    $('btn-settings').innerHTML = Ico.svg('settings', 13)
    $('btn-toggle-left').innerHTML = Ico.svg('panel-left', 13)
    $('btn-toggle-right').innerHTML = Ico.svg('panel-right', 13)
    $('edge-restore-left').innerHTML = Ico.svg('chevron-right', 12)
    $('edge-restore-right').innerHTML = Ico.svg('chevron-left', 12)
    $('btn-only-anom').innerHTML = Ico.svg('filter', 12)
    $('btn-toggle-fold').innerHTML = Ico.svg('unfold', 12)
    $('btn-toggle-steps').innerHTML = Ico.svg('panel-right', 12)
    $('btn-open-tab').innerHTML = `${Ico.svg('maximize', 12)}<span>主标签</span>`
    $('btn-close-settings').innerHTML = Ico.svg('close', 12)
    $('btn-theme').innerHTML = Ico.svg(state.theme === 'dark' ? 'sun' : 'moon', 13)
  }

  // ── Render Topbar ─────────────────────────────────────────────────────
  function renderTopbar() {
    const dash = state.dashboard
    if (!dash) return

    // Bot selector
    const botSel = $('bot-select')
    const bots = state.projects?.bots || (dash.botName ? [{ name: dash.botName, githubMode: dash.repo ? 'repo' : 'none' }] : [])
    botSel.innerHTML = bots.map((b) => {
      const selected = b.name === (state.botName || dash.botName) ? 'selected' : ''
      const suffix = b.githubMode === 'repo' ? '' : ' (local)'
      return `<option value="${esc(b.name)}" ${selected}>${esc(b.name + suffix)}</option>`
    }).join('')
    botSel.classList.toggle('hidden', state.mode === 'run')

    // Mode switch
    $('mode-spec').classList.toggle('active', state.mode === 'spec')
    $('mode-run').classList.toggle('active', state.mode === 'run')
    $('mode-timeline').classList.toggle('active', state.mode === 'timeline')

    // Run selector (visible in Run mode and Timeline mode)
    const runSel = $('run-select')
    const runs = dash.availableRuns || state.projects?.recentRuns || []
    runSel.classList.toggle('hidden', state.mode === 'spec')
    if (state.mode === 'run') {
      runSel.innerHTML = runs.map((r) => {
        const sel = r.id === (state.runId || dash.selectedRunId) ? 'selected' : ''
        return `<option value="${esc(r.id)}" ${sel}>${esc(r.id.slice(0, 12))} · ${esc(r.objective.slice(0, 22))} (${r.taskCount})</option>`
      }).join('')
    } else if (state.mode === 'timeline') {
      const selectedRun = state.timelineRunId || ''
      runSel.innerHTML = [
        `<option value="" ${selectedRun === '' ? 'selected' : ''}>全部 Run（项目总览）</option>`,
        ...runs.map((r) => `<option value="${esc(r.id)}" ${r.id === selectedRun ? 'selected' : ''}>${esc(r.id.slice(0, 12))} · ${esc(r.objective.slice(0, 22))} (${r.taskCount})</option>`)
      ].join('')
    }

    // 5-state icon filter strip
    const s = dash.summary
    const filters = [
      { id: 'all', ico: 'layers', cls: '', cnt: s.totalTasks, tip: `全部子任务 (${s.totalTasks})` },
      { id: 'in_progress', ico: 'pulse-dot', cls: 'st-in_progress', cnt: s.inProgress, tip: `进行中 (${s.inProgress})` },
      { id: 'ready', ico: 'clock', cls: 'st-ready', cnt: s.ready, tip: `待验收 / 就绪 (${s.ready})` },
      { id: 'bad', ico: 'x-octagon', cls: 'st-bad', cnt: s.failed + s.blocked, tip: `失败 ${s.failed} / 阻塞 ${s.blocked}` },
      { id: 'completed', ico: 'check-circle', cls: 'st-completed', cnt: s.completed, tip: `已完成 / 已合入 (${s.completed})` },
      { id: 'pending', ico: 'lock', cls: 'st-pending', cnt: s.pending, tip: `等待前置 (${s.pending})` }
    ]
    $('filter-bar').innerHTML = filters.map((f) => `
      <button class="f-pill ${f.cls} ${state.filter === f.id ? 'active' : ''}" data-filter="${f.id}" title="${esc(f.tip)}">
        ${Ico.svg(f.ico, 11)}<span>${f.cnt}</span>
      </button>
    `).join('')
    $('filter-bar').querySelectorAll('.f-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filter = btn.dataset.filter
        renderTopbar()
        renderCenterPane()
      })
    })

    // Compact summary metric pills
    const tokDisplay = s.historicalTotalTokens > 0 ? fmtTok(s.historicalTotalTokens) : '0'
    $('top-metrics').innerHTML = `
      <span class="metric-chip emerald" title="业务子任务真实完成率：${s.completed}/${s.totalTasks}（不含返工步骤分母）">
        ${Ico.svg('check-circle', 11)}${s.completed}/${s.totalTasks} · ${s.progressPct}%
      </span>
      <span class="metric-chip cyan" title="四端去重 Worker Token（当前 Run ${fmtTok(s.currentRunTokens)} / 历史累计 ${tokDisplay} · 精确覆盖率 ${dash.freshness.tokenCoveragePct}%）">
        ${Ico.svg('target', 11)}${tokDisplay}
      </span>
      <span class="metric-chip orange" title="返工与同步环节占比：${s.reworkSteps}/${s.totalSteps} 步 (${s.reworkStepsPct}%) · ${s.reworkTokensPct}% Token">
        ${Ico.svg('flame', 11)}${s.reworkTokensPct}%
      </span>
    `

    // Sync freshness indicator
    const fr = dash.freshness
    const ghTip = [
      `GitHub: ${fr.githubStatus}${fr.githubSyncedAt ? ` (${fmtTime(fr.githubSyncedAt)})` : ''}`,
      fr.githubNote,
      `本地: ${fr.localNote}`,
      `Token 覆盖率: ${fr.tokenCoveragePct}% (L2 命中 ${fr.tokenCacheHits}/${fr.tokenTotalSessions})`,
      `快轨监听: ${fr.watching ? '活跃' : '待机'}`
    ].filter(Boolean).join('\n')
    const syncBtn = $('btn-sync-status')
    syncBtn.title = ghTip
    syncBtn.innerHTML = `<span class="sync-dot ${esc(fr.githubStatus)}"></span><span>${esc(fmtTime(fr.githubSyncedAt || fr.localAt))}</span>`

    $('btn-refresh').classList.toggle('spin', state.refreshing)
    $('btn-open-tab').classList.toggle('hidden', state.isEditorSurface || !orca)
    $('btn-toggle-fold').classList.toggle('active', state.allUnfolded)
    $('btn-toggle-fold').innerHTML = Ico.svg(state.allUnfolded ? 'fold' : 'unfold', 12)
    $('btn-toggle-steps').classList.toggle('active', state.stepPaneOpen)
    $('btn-only-anom').classList.toggle('active', state.onlyAnom)
  }

  // ── Render Layer-1 Spec Swimlanes ─────────────────────────────────────
  function renderSpecTabs() {
    const specs = state.dashboard?.specs || []
    const html = [
      `<button class="spec-tab ${state.specFilter === 'all' ? 'active' : ''}" data-sk="all">
        <span class="dot-sm" style="background:var(--text-dim)"></span><span>${specs.length}</span>
      </button>`,
      ...specs.map((sp) => `
        <button class="spec-tab ${state.specFilter === sp.specKey ? 'active' : ''}" data-sk="${esc(sp.specKey)}" title="${esc(sp.title)}">
          <span class="dot-sm" style="background:${esc(sp.color)}"></span>
          <span>${esc(sp.parentIssueNumber ? `#${sp.parentIssueNumber}` : sp.shortLabel.slice(0, 10))}</span>
        </button>
      `)
    ].join('')
    $('spec-tabs').innerHTML = html
    $('spec-tabs').querySelectorAll('.spec-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.specFilter = btn.dataset.sk
        renderSpecTabs()
        renderSwimlanes()
      })
    })
  }

  function renderNodeTimeTip(t) {
    if (!t) return ''
    if (t.unknown) return t.dispatchCount ? '\n耗时：未知（缺少时间戳）' : ''
    if (t.activeSec === null) return ''
    const parts = [`活跃 ${fmtDurLong(t.activeSec)}`, `总历时 ${fmtDurLong(t.totalSec)}`]
    if (t.waitSec) parts.push(`等待 ${fmtDurLong(t.waitSec)}`)
    if (t.reworkPct !== null) parts.push(`返工 ${t.reworkPct}%`)
    return `\n耗时：${parts.join(' · ')}`
  }

  function renderMiniBadges(n) {    const out = []
    if (n.flags.prConflict) out.push(`<span class="micro-badge conflict" title="PR 合并冲突">${Ico.svg('git-merge', 10)}</span>`)
    if (n.flags.headDiff) out.push(`<span class="micro-badge diff" title="本地 HEAD 与远端 PR SHA 不一致">${Ico.svg('git-compare', 10)}</span>`)
    if (n.flags.highRework) out.push(`<span class="micro-badge rework" title="返工 / 高轮次：返工 ${n.reworkCount} 步 · 最高 ${n.maxTurns} 轮">${Ico.svg('flame', 10)}${n.reworkCount || n.maxTurns}</span>`)
    if (n.flags.waitingHuman) out.push(`<span class="micro-badge human" title="等待人工确认或授权">${Ico.svg('hand', 10)}</span>`)
    if (n.flags.cycleWarning) out.push(`<span class="micro-badge cycle" title="检测到依赖环路（已自动破环）">${Ico.svg('cycle', 10)}</span>`)
    return out.join('')
  }

  function renderSubTaskCard(sp, n, isWide) {
    const isSel = state.selectedKind === 'node' && state.selectedSpecKey === sp.specKey && state.selectedNodeId === n.id
    const isExp = state.stepPaneOpen && state.selectedSpecKey === sp.specKey && state.selectedNodeId === n.id
    const dim = state.hoverCrossNode && !isCrossLinked(sp.specKey, n.id) ? 'dimmed' : ''
    const cls = ['st-card', `st-${n.status}`, isWide ? 'wide-card' : '', isSel ? 'selected' : '', isExp ? 'expanded' : '', dim].filter(Boolean).join(' ')
    const label = n.issueNumber ? `#${n.issueNumber}` : (n.isSpecLevelSlot ? '集成' : n.id.slice(0, 6))
    const totTok = n.tokens.historicalTotal.total
    const curTok = n.tokens.currentRun.total
    const prov = n.tokens.provenance
    const shortTitle = n.title.replace(/^\[子票\s*\d+\/\d+\]\s*/, '')

    const stubs = []
    for (const c of n.crossDepsIn) {
      stubs.push(`<span class="cross-stub ${c.active ? 'active-block' : ''}" data-peer-spec="${esc(c.peerSpecKey || '')}" data-peer-node="${esc(c.peerNodeId)}" data-self-key="${esc(sp.specKey)}::${esc(n.id)}" title="跨 Spec 前置依赖：${esc(c.peerRepo || '')}${esc(c.label)} (${esc(c.peerState || '')}) · 悬停高亮关联节点，点击跳转">${Ico.svg('arrow-up-right', 9)}${esc(c.label)}</span>`)
    }
    for (const c of n.crossDepsOut.slice(0, 2)) {
      stubs.push(`<span class="cross-stub" data-peer-spec="${esc(c.peerSpecKey || '')}" data-peer-node="${esc(c.peerNodeId)}" data-self-key="${esc(sp.specKey)}::${esc(n.id)}" title="下游跨 Spec 依赖：${esc(c.label)} · 悬停高亮关联节点，点击跳转">${Ico.svg('arrow-up-right', 9)}→${esc(c.label)}</span>`)
    }

    const tip = `${label} ${n.title}\n状态：${statusTip(n.status)}${n.githubState ? ` (GH:${n.githubState})` : ''}${n.localState ? ` (Local:${n.localState})` : ''}\nToken：当前 ${fmtTok(curTok)} / 历史 ${fmtTok(totTok)} · ${provTip(prov)}${renderNodeTimeTip(n.time)}`
    return `
      <div class="${cls}" id="card-${esc(sp.specKey)}--${esc(n.id)}" data-spec="${esc(sp.specKey)}" data-node="${esc(n.id)}" title="${esc(tip)}">
        <div class="sc-top">
          <span class="sc-id-wrap">
            <span class="st-ico-${n.status}" title="状态：${esc(statusTip(n.status))}">${Ico.svg(Ico.statusIcon(n.status), 12)}</span>
            <span>${esc(label)}</span>
          </span>
          <span class="sc-icons">${renderMiniBadges(n)}</span>
        </div>
        <div class="sc-title">${esc(shortTitle)}</div>
        <div class="sc-foot">
          <span class="micro-badge ${provCls(prov)}" title="Token 归因：${esc(provTip(prov))}">
            ${Ico.svg(Ico.provenanceIcon(prov), 9)}${totTok > 0 ? fmtTok(totTok) : (n.currentStepCount + n.historyStepCount > 0 ? `${n.currentStepCount}+${n.historyStepCount}` : '—')}
          </span>
          <span>${n.prs.length ? `PR#${n.prs[0].number}` : (n.currentStepCount > 0 ? `${n.currentStepCount}步` : (n.historyStepCount > 0 ? `${n.historyStepCount}历` : ''))}</span>
        </div>
        ${stubs.length ? `<div class="cross-row">${stubs.join('')}</div>` : ''}
      </div>
    `
  }

  function renderFoldSummaryCard(sp, kind, ids) {
    const isDone = kind === 'done'
    const stCls = isDone ? 'st-completed' : 'st-pending'
    const ico = isDone ? 'check-circle' : 'lock'
    const label = isDone ? `${ids.length} 已合基线` : `${ids.length} 待开工队列`
    const tip = isDone ? '点击展开全部已合入基线子任务' : '点击展开全部待开工排队子任务'
    return `
      <div class="st-card fold-card ${stCls}" data-unfold-spec="${esc(sp.specKey)}" title="${esc(tip)}">
        <div class="sc-top">
          <span class="sc-id-wrap">
            <span class="st-ico-${isDone ? 'completed' : 'pending'}" title="${isDone ? '已合基线（已完成并合入）' : '待开工队列（等待前置）'}">${Ico.svg(ico, 12)}</span>
            <span>${esc(label)}</span>
          </span>
          <span title="点击展开">${Ico.svg('unfold', 11)}</span>
        </div>
        <div class="prog-bar" style="margin-top:4px;">
          <div class="${isDone ? 'pb-done' : 'pb-pend'}" style="width:100%"></div>
        </div>
      </div>
    `
  }

  // 悬停跨 Spec 依赖 chip 时只切换卡片 dimmed 类，避免重建 DOM 导致 mouseleave 丢失、高亮卡死
  function applyCrossHover() {
    const pane = $('swimlane-pane')
    if (!pane) return
    pane.querySelectorAll('.st-card[data-spec][data-node]').forEach((card) => {
      const dim = Boolean(state.hoverCrossNode) && !isCrossLinked(card.dataset.spec, card.dataset.node)
      card.classList.toggle('dimmed', dim)
    })
  }

  function renderSwimlanes() {
    const pane = $('swimlane-pane')
    if (!state.dashboard) return
    state.hoverCrossNode = null
    pane.classList.toggle('full-width', !state.stepPaneOpen)

    const specs = state.dashboard.specs.filter((sp) => state.specFilter === 'all' || sp.specKey === state.specFilter)
    if (specs.length === 0) {
      pane.innerHTML = `<div class="empty-state">${esc(state.dashboard.emptyMessage || '当前无匹配 Spec 泳道')}</div>`
      return
    }

    const html = specs.map((sp) => {
      const c = sp.counts
      const isCollapsed = Boolean(state.collapsedSpecs[sp.specKey])
      const filteredNodes = sp.nodes.filter(nodeMatchesFilter)
      if (filteredNodes.length === 0 && (state.filter !== 'all' || state.search || state.onlyAnom)) return ''

      const shouldFold =
        sp.foldMeta.autoFold &&
        !state.allUnfolded &&
        !state.unfoldedSpecs[sp.specKey] &&
        state.filter === 'all' &&
        !state.search &&
        !state.onlyAnom

      const doneFoldSet = new Set(shouldFold ? sp.foldMeta.completedBaselineIds : [])
      const pendFoldSet = new Set(shouldFold ? sp.foldMeta.pendingQueueIds : [])

      const displayItems = []
      const nodeToDisplayId = new Map()
      const doneFoldId = `fold-done-${sp.specKey}`
      const pendFoldId = `fold-pend-${sp.specKey}`

      if (doneFoldSet.size > 0) {
        displayItems.push({ kind: 'fold-done', id: doneFoldId, ids: [...doneFoldSet] })
        for (const id of doneFoldSet) nodeToDisplayId.set(id, doneFoldId)
      }
      for (const n of filteredNodes) {
        if (doneFoldSet.has(n.id) || pendFoldSet.has(n.id)) continue
        displayItems.push({ kind: 'node', id: n.id, node: n })
        nodeToDisplayId.set(n.id, n.id)
      }
      if (pendFoldSet.size > 0) {
        displayItems.push({ kind: 'fold-pend', id: pendFoldId, ids: [...pendFoldSet] })
        for (const id of pendFoldSet) nodeToDisplayId.set(id, pendFoldId)
      }

      const displayEdges = []
      const seenEdge = new Set()
      for (const e of sp.intraEdges) {
        const u = nodeToDisplayId.get(e.from)
        const v = nodeToDisplayId.get(e.to)
        if (!u || !v || u === v) continue
        const key = `${u}->${v}`
        if (seenEdge.has(key)) continue
        seenEdge.add(key)
        displayEdges.push([u, v])
      }

      const topo = Lay.computeTopoLayers(displayItems.map((it) => it.id), displayEdges)
      const itemMap = new Map(displayItems.map((it) => [it.id, it]))

      const pDone = c.total > 0 ? (c.completed / c.total * 100).toFixed(1) : '0'
      const pProg = c.total > 0 ? (c.inProgress / c.total * 100).toFixed(1) : '0'
      const pBad = c.total > 0 ? ((c.failed + c.blocked) / c.total * 100).toFixed(1) : '0'
      const pReady = c.total > 0 ? (c.ready / c.total * 100).toFixed(1) : '0'

      const bodyHtml = isCollapsed ? '' : `
        <div class="spec-body" data-spec-body="${esc(sp.specKey)}" data-spec-color="${esc(sp.color)}" data-edges='${esc(JSON.stringify(displayEdges))}'>
          <svg class="spec-dag-svg"></svg>
          <div class="spec-layers">
            ${topo.layers.map((rowIds) => `
              <div class="spec-layer-row">
                ${rowIds.map((id) => {
                  const item = itemMap.get(id)
                  if (!item) return ''
                  if (item.kind === 'fold-done') return renderFoldSummaryCard(sp, 'done', item.ids)
                  if (item.kind === 'fold-pend') return renderFoldSummaryCard(sp, 'pend', item.ids)
                  return renderSubTaskCard(sp, item.node, rowIds.length === 1 && !state.stepPaneOpen)
                }).join('')}
              </div>
            `).join('')}
          </div>
        </div>
      `

      return `
        <section class="spec-lane" style="border-left:4px solid ${esc(sp.color)};" data-spec-lane="${esc(sp.specKey)}">
          <div class="spec-header" data-select-spec="${esc(sp.specKey)}" style="background:linear-gradient(90deg, ${esc(sp.color)}1f, transparent 65%);" title="${esc(sp.title + renderNodeTimeTip(sp.time))}">
            <div class="spec-head-left">
              <span class="dot-sm" style="background:${esc(sp.color)}" title="泳道色标"></span>
              <span class="spec-head-title">${esc(sp.shortLabel)}</span>
              ${sp.hasCycle ? `<span class="micro-badge cycle" title="存在依赖环路（已自动破环）">${Ico.svg('cycle', 10)}</span>` : ''}
            </div>
            <div class="spec-head-meta">
              <div class="spec-head-bar" title="完成 ${c.completed} · 进行中 ${c.inProgress} · 失败/阻塞 ${c.failed + c.blocked} · 就绪 ${c.ready} / 共 ${c.total}">
                <div class="pb-done" style="width:${pDone}%"></div>
                <div class="pb-prog" style="width:${pProg}%"></div>
                <div class="pb-bad" style="width:${pBad}%"></div>
                <div class="pb-ready" style="width:${pReady}%"></div>
              </div>
              <span>${c.completed}/${c.total}</span>
              ${c.failed + c.blocked > 0 ? `<span class="st-ico-failed" title="失败 / 阻塞子任务：${c.failed + c.blocked} 个">${Ico.svg('x-octagon', 10)}${c.failed + c.blocked}</span>` : ''}
              ${c.conflictingPrs > 0 ? `<span class="micro-badge conflict" title="存在合并冲突的 PR：${c.conflictingPrs} 个">${Ico.svg('git-merge', 9)}${c.conflictingPrs}</span>` : ''}
              <span title="历史累计 Token（四端去重）">${fmtTok(sp.tokens.historicalTotal.total)}</span>
              <button class="icon-btn" style="height:20px;min-width:20px;padding:0;" data-collapse-spec="${esc(sp.specKey)}" title="${isCollapsed ? '展开泳道' : '折叠泳道'}">
                ${Ico.svg(isCollapsed ? 'chevron-right' : 'chevron-down', 11)}
              </button>
            </div>
          </div>
          ${bodyHtml}
        </section>
      `
    }).filter(Boolean).join('')

    pane.innerHTML = html || '<div class="empty-state">筛选条件下无匹配节点</div>'

    // Listeners
    pane.querySelectorAll('[data-collapse-spec]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        const sk = btn.dataset.collapseSpec
        state.collapsedSpecs[sk] = !state.collapsedSpecs[sk]
        renderSwimlanes()
      })
    })
    pane.querySelectorAll('[data-select-spec]').forEach((hdr) => {
      hdr.addEventListener('click', () => {
        state.selectedKind = 'spec'
        state.selectedSpecKey = hdr.dataset.selectSpec
        state.selectedNodeId = null
        renderLeftRail()
      })
    })
    pane.querySelectorAll('[data-unfold-spec]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation()
        state.unfoldedSpecs[el.dataset.unfoldSpec] = true
        renderSwimlanes()
      })
    })
    pane.querySelectorAll('.st-card[data-node]').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.cross-stub')) return
        const sk = card.dataset.spec
        const nid = card.dataset.node
        selectSubTask(sk, nid)
      })
    })
    pane.querySelectorAll('.cross-stub').forEach((stub) => {
      stub.addEventListener('mouseenter', () => {
        state.hoverCrossNode = stub.dataset.selfKey
        applyCrossHover()
      })
      stub.addEventListener('mouseleave', () => {
        if (state.hoverCrossNode !== stub.dataset.selfKey) return
        state.hoverCrossNode = null
        applyCrossHover()
      })
      stub.addEventListener('click', (e) => {
        e.stopPropagation()
        const pSpec = stub.dataset.peerSpec
        const pNode = stub.dataset.peerNode
        if (pSpec && pNode) {
          jumpToNode(pSpec, pNode)
        } else {
          showToast('外部仓库前置节点')
        }
      })
    })

    requestAnimationFrame(drawAllSpecEdges)
  }

  function drawAllSpecEdges() {
    document.querySelectorAll('[data-spec-body]').forEach((body) => {
      const svg = body.querySelector('.spec-dag-svg')
      if (!svg) return
      const sk = body.dataset.specBody
      const color = body.dataset.specColor || '#3B82F6'
      let edges = []
      try { edges = JSON.parse(body.dataset.edges || '[]') } catch { edges = [] }
      const bRect = body.getBoundingClientRect()
      const pos = {}
      body.querySelectorAll('.st-card').forEach((el) => {
        const key = el.dataset.node || (el.classList.contains('fold-card') ? (el.classList.contains('st-completed') ? `fold-done-${sk}` : `fold-pend-${sk}`) : null)
        if (!key) return
        const r = el.getBoundingClientRect()
        pos[key] = {
          cx: r.left - bRect.left + r.width / 2,
          top: r.top - bRect.top,
          bottom: r.bottom - bRect.top
        }
      })
      const mid = `arr-${sk.replace(/[^a-z0-9]/gi, '')}`
      let inner = `<defs><marker id="${mid}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${esc(color)}" opacity="0.72"/></marker></defs>`
      for (const [u, v] of edges) {
        const p1 = pos[u]
        const p2 = pos[v]
        if (!p1 || !p2) continue
        inner += `<path d="${Lay.bezierPath(p1.cx, p1.bottom, p2.cx, p2.top)}" fill="none" stroke="${esc(color)}" stroke-opacity="0.45" stroke-width="1.35" marker-end="url(#${mid})"/>`
      }
      svg.innerHTML = inner
    })
  }

  // ── Timeline View ─────────────────────────────────────────────────────
  const TL_LABEL_W = 268
  const TL_BASE_W = 1100

  async function loadTimeline() {
    if (state.mode !== 'timeline') return
    const seq = ++state.timelineReqSeq
    state.timelineLoading = true
    try {
      const payload = await rpc('timeline.load', {
        botName: state.botName || undefined,
        runId: state.timelineRunId || null,
        range: state.timelineRange
      })
      if (seq !== state.timelineReqSeq || state.mode !== 'timeline') return
      state.timeline = payload
    } catch {
      if (seq === state.timelineReqSeq && state.mode === 'timeline') state.timeline = null
    } finally {
      if (seq === state.timelineReqSeq) state.timelineLoading = false
    }
  }

  function mergeClientSpans(list) {
    const sorted = list.slice().sort((a, b) => a.s - b.s || a.e - b.e)
    const out = []
    for (const r of sorted) {
      if (!(r.e > r.s)) continue
      const last = out[out.length - 1]
      if (last && r.s <= last.e) {
        if (r.e > last.e) last.e = r.e
      } else {
        out.push({ s: r.s, e: r.e })
      }
    }
    return out
  }

  function gapsFromMerged(merged) {
    const out = []
    for (let i = 0; i < merged.length - 1; i++) {
      if (merged[i + 1].s > merged[i].e) out.push({ s: merged[i].e, e: merged[i + 1].s })
    }
    return out
  }

  function clipSpanClient(start, end, pay) {
    if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end)) return null
    let e = end
    if (e < start) e = start
    if (e < pay.startSec || start > pay.endSec) return null
    const s2 = Math.max(start, pay.startSec)
    const e2 = Math.min(e, pay.endSec)
    if (e2 < s2) return null
    return { s: s2, e: e2 }
  }

  function clientMetricsFromDispatches(dispatches, pay, isRework) {
    const intervals = []
    const reworkIntervals = []
    let firstStart = null
    let lastEnd = null
    let ongoing = false
    let timed = false
    for (const d of dispatches || []) {
      if (d.start === null || d.end === null || !Number.isFinite(d.start) || !Number.isFinite(d.end)) continue
      timed = true
      const end = Math.max(d.start, d.end)
      if (d.ongoing) ongoing = true
      firstStart = firstStart === null ? d.start : Math.min(firstStart, d.start)
      lastEnd = lastEnd === null ? end : Math.max(lastEnd, end)
      const sp = clipSpanClient(d.start, end, pay)
      if (sp && sp.e > sp.s) {
        intervals.push(sp)
        if (isRework) reworkIntervals.push(sp)
      }
    }
    if (!timed) {
      return {
        totalSec: null, activeSec: null, waitSec: null, reworkSec: null, reworkPct: null,
        dispatchCount: (dispatches || []).length, firstStart: null, lastEnd: null, ongoing: false, unknown: true
      }
    }
    const merged = mergeClientSpans(intervals)
    const active = merged.reduce((sum, r) => sum + (r.e - r.s), 0)
    const total = merged.length > 0 ? Math.max(0, merged[merged.length - 1].e - merged[0].s) : 0
    const rework = mergeClientSpans(reworkIntervals).reduce((sum, r) => sum + (r.e - r.s), 0)
    return {
      totalSec: total,
      activeSec: active,
      waitSec: Math.max(0, total - active),
      reworkSec: rework,
      reworkPct: active > 0 ? Math.round((rework / active) * 1000) / 10 : null,
      dispatchCount: (dispatches || []).length,
      firstStart,
      lastEnd,
      ongoing,
      unknown: false
    }
  }

  function timelineTasksForNode(node, pay) {
    return (node.taskKeys || []).map((k) => pay?.tasks?.[k]).filter(Boolean)
  }

  function nodeClippedDispatchList(node, pay) {
    const items = []
    for (const t of timelineTasksForNode(node, pay)) {
      for (const d of t.dispatches || []) {
        const sp = clipSpanClient(d.start, d.end, pay)
        if (sp) items.push({ t, d, sp })
      }
    }
    return items
  }

  function dispatchTip(t, d) {
    const dur = d.start !== null && d.end !== null ? Math.max(0, d.end - d.start) : null
    const range = d.start !== null
      ? `${fmtAbsTs(d.start, true)} → ${d.end !== null ? fmtAbsTs(d.end, true) : '进行中'}`
      : '起止时间缺失'
    const flags = []
    if (d.ongoing) flags.push('进行中（结束取当前时间）')
    if (d.anomalous) flags.push('时间戳异常（已截断）')
    if (d.invalid) flags.push('时间戳不完整（不计入活跃时长）')
    return [
      t.title,
      `${categoryTip(t.category)}${t.isRework ? ' · 返工/同步' : ''} · ${d.status}`,
      `起止：${range}`,
      `时长：${fmtDurLong(dur)}${flags.length ? ` · ${flags.join(' · ')}` : ''}`,
      `Token：${fmtTok(d.tokensTotal)} · ${d.turns}轮${d.model ? ` · ${d.model}` : ''}`
    ].join('\n')
  }

  function timeMetricsTip(title, m) {
    if (!m) return title
    if (m.unknown) return `${title}\n时间：${m.dispatchCount ? '未知（缺少时间戳）' : '无执行记录'}`
    const parts = [`活跃 ${fmtDurLong(m.activeSec)}`, `总历时 ${fmtDurLong(m.totalSec)}`]
    if (m.waitSec) parts.push(`等待 ${fmtDurLong(m.waitSec)}`)
    if (m.reworkSec) parts.push(`返工 ${fmtDurLong(m.reworkSec)}${m.reworkPct !== null ? ` (${m.reworkPct}%)` : ''}`)
    parts.push(`Dispatch ${m.dispatchCount}`)
    const span = `${m.firstStart !== null ? fmtAbsTs(m.firstStart, true) : '—'} → ${m.lastEnd !== null ? fmtAbsTs(m.lastEnd, true) : '—'}${m.ongoing ? ' (进行中)' : ''}`
    return `${title}\n起止：${span}\n${parts.join(' · ')}`
  }

  function dispatchSegmentHtml(t, d, sp, xFn) {
    const left = xFn(sp.s)
    const width = Math.max(2, xFn(sp.e) - left)
    const dashed = t.category === 'rework_fix' || t.category === 'rework_review' || t.category === 'sync_wave' || t.category === 'isolated_wave'
    const cls = ['tl-seg', `cat-${t.category}`, dashed ? 'tl-dash' : '', d.status === 'failed' ? 'failed' : '', d.ongoing ? 'ongoing' : ''].filter(Boolean).join(' ')
    return `<div class="${cls}" data-tl-seg="1" style="left:${left.toFixed(1)}px;width:${width.toFixed(1)}px;" title="${esc(dispatchTip(t, d))}"></div>`
  }

  function buildTimelineTicks(startSec, endSec, trackW) {
    const span = endSec - startSec
    const pad = (n) => String(n).padStart(2, '0')
    const ticks = []
    if (span <= 2 * 86400) {
      const stepHours = span <= 6 * 3600 ? 1 : span <= 24 * 3600 ? 2 : 4
      const step = stepHours * 3600
      let t = Math.ceil(startSec / step) * step
      for (; t <= endSec; t += step) {
        const d = new Date(t * 1000)
        const label = d.getHours() === 0 && d.getMinutes() === 0
          ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
          : `${pad(d.getHours())}:${pad(d.getMinutes())}`
        ticks.push({ t, label })
      }
    } else if (span <= 45 * 86400) {
      const d = new Date(startSec * 1000)
      d.setHours(0, 0, 0, 0)
      if (d.getTime() / 1000 < startSec) d.setDate(d.getDate() + 1)
      let cur = d.getTime() / 1000
      while (cur <= endSec) {
        const dd = new Date(cur * 1000)
        ticks.push({ t: cur, label: `${pad(dd.getMonth() + 1)}-${pad(dd.getDate())}` })
        dd.setDate(dd.getDate() + 1)
        cur = dd.getTime() / 1000
      }
    } else {
      const d = new Date(startSec * 1000)
      d.setHours(0, 0, 0, 0)
      const diff = (d.getDay() + 6) % 7
      d.setDate(d.getDate() - diff)
      let cur = d.getTime() / 1000
      while (cur <= endSec) {
        if (cur >= startSec) {
          const dd = new Date(cur * 1000)
          ticks.push({ t: cur, label: `${pad(dd.getMonth() + 1)}-${pad(dd.getDate())}` })
        }
        d.setDate(d.getDate() + 7)
        cur = d.getTime() / 1000
      }
    }
    let lastLabelX = -1e9
    return ticks.map((tk) => {
      const x = ((tk.t - startSec) / span) * trackW
      const showLabel = x - lastLabelX >= 56
      if (showLabel) lastLabelX = x
      return { ...tk, x, showLabel }
    })
  }

  function buildDailyStripHtml(pay, trackW, x) {
    const counts = new Map()
    for (const ts of pay.completions || []) {
      if (ts < pay.startSec || ts > pay.endSec) continue
      const d = new Date(ts * 1000)
      d.setHours(0, 0, 0, 0)
      const key = Math.round(d.getTime() / 1000)
      counts.set(key, (counts.get(key) || 0) + 1)
    }
    const items = [...counts.entries()].sort((a, b) => a[0] - b[0])
    const max = Math.max(1, ...items.map(([, c]) => c))
    const bars = items.map(([dayStart, count]) => {
      const dayEnd = dayStart + 86400
      const dayLeft = x(Math.max(dayStart, pay.startSec))
      const dayRight = x(Math.min(dayEnd, pay.endSec))
      const width = Math.min(42, Math.max(2, dayRight - dayLeft - 1))
      const left = (dayLeft + dayRight) / 2 - width / 2
      const h = Math.max(3, Math.round((count / max) * 24))
      const label = fmtAbsTs(dayStart).slice(0, 5)
      return `<div class="tl-daily-bar" style="left:${left.toFixed(1)}px;width:${width.toFixed(1)}px;height:${h}px;" title="${esc(`${label} 完成 ${count} 个子任务`)}"></div>`
    }).join('')
    return `
      <div class="tl-row tl-daily-row">
        <div class="tl-label tl-label-daily">
          <span class="tl-row-name">每日完成</span>
          <span class="tl-row-metrics">${(pay.completions || []).length}</span>
        </div>
        <div class="tl-track tl-daily-track" style="width:${trackW}px;">
          ${bars || '<span class="tl-noexec">窗口内无完成子任务</span>'}
        </div>
      </div>`
  }

  function renderTimeline() {
    const pane = $('timeline-pane')
    if (!pane) return
    const vpOld = $('tl-viewport')
    const keepScroll = vpOld ? { left: vpOld.scrollLeft, top: vpOld.scrollTop } : null
    const pay = state.timeline
    const rangeBtns = [['7d', '7天'], ['30d', '30天'], ['all', '全部']]
      .map(([v, label]) => `<button class="seg-btn ${state.timelineRange === v ? 'active' : ''}" data-tl-range="${v}" type="button">${label}</button>`)
      .join('')
    const toolbar = `
      <div class="tl-toolbar">
        <div class="seg-switch" role="group" aria-label="时间范围">${rangeBtns}</div>
        <button class="icon-btn ${state.onlyAnom ? 'active' : ''}" id="tl-only-anom" type="button" title="仅看活跃与异常">${Ico.svg('filter', 12)}</button>
        <div class="tl-legend">
          <span class="tl-leg"><i class="tl-swatch cat-core_dev"></i>开发</span>
          <span class="tl-leg"><i class="tl-swatch cat-core_review"></i>审查</span>
          <span class="tl-leg"><i class="tl-swatch cat-rework_fix tl-dash"></i>返工</span>
          <span class="tl-leg"><i class="tl-swatch cat-sync_wave tl-dash"></i>同步</span>
          <span class="tl-leg"><i class="tl-swatch tl-wait-swatch"></i>等待</span>
        </div>
        <div class="tl-zoom">
          <button class="icon-btn" id="tl-fit" type="button" title="适应范围">${Ico.svg('fit', 12)}</button>
          <button class="icon-btn" id="tl-zout" type="button" title="缩小">${Ico.svg('zoom-out', 12)}</button>
          <span class="tl-zlbl">${Math.round(state.timelineZoom * 100)}%</span>
          <button class="icon-btn" id="tl-zin" type="button" title="放大">${Ico.svg('zoom-in', 12)}</button>
          <span class="tl-hint">捏合缩放 · 拖拽平移</span>
        </div>
      </div>`

    if (!pay) {
      pane.innerHTML = `${toolbar}<div class="empty-state" style="padding:32px;">${state.timelineLoading ? '正在计算时间统计…' : '暂无时间轴数据'}</div>`
      bindTimelineToolbar()
      return
    }
    if (pay.startSec === null || pay.endSec === null || pay.endSec <= pay.startSec) {
      pane.innerHTML = `${toolbar}<div class="empty-state" style="padding:32px;">${esc(pay.emptyMessage || '当前项目暂无可用的本地执行时间数据')}</div>`
      bindTimelineToolbar()
      return
    }

    const span = pay.endSec - pay.startSec
    const paneW = pane.clientWidth || 1000
    const baseW = Math.max(520, paneW - TL_LABEL_W - 16)
    state.timelineBaseW = baseW
    const trackW = Math.round(baseW * state.timelineZoom)
    state.timelineTrackW = trackW
    const x = (ts) => ((ts - pay.startSec) / span) * trackW
    const sm = pay.summary

    const summaryHtml = `
      <div class="tl-summary">
        <div class="tl-metric" title="所选范围内全部 Dispatch 区间的并集（并行不重复计时）">
          ${Ico.svg('clock', 13)}<div><div class="k">总活跃时长</div><div class="v">${fmtDurLong(sm.activeSec)}</div></div>
        </div>
        <div class="tl-metric" title="所选范围内同时活跃的最大 Dispatch 数">
          ${Ico.svg('layers', 13)}<div><div class="k">并行峰值</div><div class="v">${sm.peakConcurrency}</div></div>
        </div>
        <div class="tl-metric" title="已完成子任务（首次派发 → 最后完成）的平均周期 · 样本 ${sm.completedCount}">
          ${Ico.svg('history', 13)}<div><div class="k">平均周期</div><div class="v">${sm.avgCycleSec === null ? '—' : fmtDurLong(sm.avgCycleSec)}</div></div>
        </div>
        <div class="tl-metric" title="返工/同步类别活跃时长 ${fmtDurLong(sm.reworkSec)} ÷ 总活跃时长">
          ${Ico.svg('flame', 13)}<div><div class="k">返工耗时占比</div><div class="v" style="color:var(--orange)">${sm.reworkPct === null ? '—' : sm.reworkPct + '%'}</div></div>
        </div>
        <div class="tl-metric tl-metric-meta" title="所选范围内 Dispatch / 子任务 / 进行中数量">
          <div><div class="k">范围口径 · ${esc(timelineRangeLabel(pay.range))}</div><div class="v">${sm.dispatchCount} 派发 · ${sm.nodeCount} 子任务${sm.ongoingCount ? ` · ${sm.ongoingCount} 进行中` : ''}</div></div>
        </div>
      </div>`

    const ticks = buildTimelineTicks(pay.startSec, pay.endSec, trackW)
    const nowX = pay.nowSec >= pay.startSec && pay.nowSec <= pay.endSec ? x(pay.nowSec) : null
    const axisHtml = `
      <div class="tl-row tl-axis-row">
        <div class="tl-label tl-axis-label">Spec / 子任务 / 任务</div>
        <div class="tl-track" style="width:${trackW}px;">
          ${ticks.map((tk) => `<div class="tl-tick" style="left:${tk.x.toFixed(1)}px;"></div>${tk.showLabel ? `<div class="tl-tick-label" style="left:${tk.x.toFixed(1)}px;">${esc(tk.label)}</div>` : ''}`).join('')}
          ${nowX !== null ? `<div class="tl-now-tag" style="left:${nowX.toFixed(1)}px;">now</div>` : ''}
        </div>
      </div>`

    const lanes = (pay.lanes || []).filter((lane) => state.specFilter === 'all' || lane.specKey === state.specFilter)
    const lanesHtml = []
    let renderedLaneCount = 0
    for (const lane of lanes) {
      const dashSpec = findSpec(lane.specKey)
      const visibleNodes = lane.nodes.filter((n) => {
        const dn = dashSpec ? dashSpec.nodes.find((dnNode) => dnNode.id === n.id) : null
        return dn ? nodeMatchesFilter(dn) : true
      })
      const filtered = state.filter !== 'all' || Boolean(state.search) || state.onlyAnom
      if (filtered && visibleNodes.length === 0) continue
      renderedLaneCount++
      const collapsed = Boolean(state.timelineCollapsedSpecs[lane.specKey])
      const laneSegs = (lane.activeSegments || [])
        .map((seg) => clipSpanClient(seg.s, seg.e, pay))
        .filter(Boolean)
      const laneUnion = mergeClientSpans(laneSegs)
      const laneWait = gapsFromMerged(laneUnion)
      const laneMetrics = lane.metrics || {}
      const laneTip = timeMetricsTip(lane.title, laneMetrics)
      lanesHtml.push(`
        <div class="tl-row tl-lane-row" title="${esc(laneTip)}">
          <div class="tl-label tl-label-lane" data-tl-select-spec="${esc(lane.specKey)}">
            <button class="tl-caret" data-tl-toggle-spec="${esc(lane.specKey)}" type="button" title="${collapsed ? '展开 Spec' : '折叠 Spec'}">${Ico.svg(collapsed ? 'chevron-right' : 'chevron-down', 11)}</button>
            <span class="dot-sm" style="background:${esc(lane.color)}"></span>
            <span class="tl-lane-name">${esc(lane.shortLabel)}</span>
            <span class="tl-row-metrics">${laneMetrics.unknown ? (laneMetrics.dispatchCount ? '未知' : '无执行') : fmtDurLong(laneMetrics.activeSec)}${laneMetrics.waitSec ? `<span class="tl-wait-txt"> 等 ${fmtDurLong(laneMetrics.waitSec)}</span>` : ''}</span>
          </div>
          <div class="tl-track" style="width:${trackW}px;">
            ${laneWait.map((g) => `<div class="tl-wait" style="left:${x(g.s).toFixed(1)}px;width:${Math.max(1, x(g.e) - x(g.s)).toFixed(1)}px;"></div>`).join('')}
            ${laneUnion.map((g) => `<div class="tl-seg tl-lane-seg" style="left:${x(g.s).toFixed(1)}px;width:${Math.max(2, x(g.e) - x(g.s)).toFixed(1)}px;background:${esc(lane.color)};" title="${esc(laneTip)}"></div>`).join('')}
            ${laneUnion.length === 0 ? `<span class="tl-noexec">${laneMetrics.dispatchCount === 0 ? '无执行记录' : (laneMetrics.unknown ? '时间未知' : '窗口内无执行')}</span>` : ''}
          </div>
        </div>`)
      if (collapsed) continue

      for (const n of visibleNodes) {
        const nkey = `${lane.specKey}::${n.id}`
        const expanded = Boolean(state.timelineExpandedNodes[nkey])
        const isSel = state.selectedKind === 'node' && state.selectedSpecKey === lane.specKey && state.selectedNodeId === n.id
        const nodeTip = timeMetricsTip(`${n.label} ${n.title}`, n.metrics)
        const nodeTasks = timelineTasksForNode(n, pay)
        const dispatchItems = nodeClippedDispatchList(n, pay)
        const mergedNode = mergeClientSpans(dispatchItems.map((it) => ({ s: it.sp.s, e: it.sp.e })))
        const nodeWait = gapsFromMerged(mergedNode)
        const hasBar = dispatchItems.length > 0
        lanesHtml.push(`
          <div class="tl-row tl-node-row st-${n.status} ${isSel ? 'selected' : ''}" data-tl-node="${esc(n.id)}" data-tl-spec="${esc(lane.specKey)}" title="${esc(nodeTip)}">
            <div class="tl-label tl-label-node">
              <button class="tl-caret" data-tl-toggle-node="${esc(nkey)}" type="button" title="${expanded ? '收起任务 / Dispatch' : '展开任务 / Dispatch'}">${Ico.svg(expanded ? 'chevron-down' : 'chevron-right', 11)}</button>
              <span class="st-ico-${n.status}">${Ico.svg(Ico.statusIcon(n.status), 11)}</span>
              <span class="tl-node-id">${esc(n.label)}</span>
              <span class="tl-row-name">${esc(n.title)}</span>
              <span class="tl-row-metrics">${n.metrics.unknown ? (n.metrics.dispatchCount ? '未知' : '无执行') : (n.metrics.activeSec ? fmtDurLong(n.metrics.activeSec) : '无执行')}</span>
            </div>
            <div class="tl-track" style="width:${trackW}px;">
              ${nodeWait.map((g) => `<div class="tl-wait" style="left:${x(g.s).toFixed(1)}px;width:${Math.max(1, x(g.e) - x(g.s)).toFixed(1)}px;"></div>`).join('')}
              ${dispatchItems.map((it) => dispatchSegmentHtml(it.t, it.d, it.sp, x)).join('')}
              ${hasBar ? '' : `<span class="tl-noexec">${n.metrics.dispatchCount === 0 ? '无执行记录' : (n.metrics.unknown ? '时间未知' : '窗口内无执行')}</span>`}
            </div>
          </div>`)
        if (!expanded) continue
        for (const t of nodeTasks) {
          const tkey = `${nkey}::${t.runId}::${t.taskId}`
          const tExpanded = Boolean(state.timelineExpandedTasks[tkey])
          const tItems = (t.dispatches || [])
            .map((d) => ({ t, d, sp: clipSpanClient(d.start, d.end, pay) }))
            .filter((it) => it.sp)
          const tMerged = mergeClientSpans(tItems.map((it) => ({ s: it.sp.s, e: it.sp.e })))
          const tWait = gapsFromMerged(tMerged)
          const tMetrics = clientMetricsFromDispatches(t.dispatches, pay, t.isRework)
          const tTip = timeMetricsTip(t.title, tMetrics)
          lanesHtml.push(`
            <div class="tl-row tl-task-row st-${t.status}" data-tl-node="${esc(n.id)}" data-tl-spec="${esc(lane.specKey)}" title="${esc(tTip)}">
              <div class="tl-label tl-label-task">
                <button class="tl-caret" data-tl-toggle-task="${esc(tkey)}" type="button" title="${tExpanded ? '收起 Dispatch' : '展开 Dispatch'}">${Ico.svg(tExpanded ? 'chevron-down' : 'chevron-right', 11)}</button>
                <span class="st-ico-${t.status}">${Ico.svg(Ico.statusIcon(t.status), 10)}</span>
                <span class="tl-row-name">${esc(t.title)}</span>
                <span class="tl-run-tag" title="所属 Run：${esc(t.runId)}">${t.isCurrentRun ? '当前' : esc(t.runId.slice(0, 6))}</span>
                <span class="tl-row-metrics">${tMetrics.unknown ? '未知' : fmtDurLong(tMetrics.activeSec)}</span>
              </div>
              <div class="tl-track" style="width:${trackW}px;">
                ${tWait.map((g) => `<div class="tl-wait" style="left:${x(g.s).toFixed(1)}px;width:${Math.max(1, x(g.e) - x(g.s)).toFixed(1)}px;"></div>`).join('')}
                ${tItems.map((it) => dispatchSegmentHtml(it.t, it.d, it.sp, x)).join('')}
                ${tItems.length === 0 ? `<span class="tl-noexec">${(t.dispatches || []).length === 0 ? '无 Dispatch' : '窗口内无执行'}</span>` : ''}
              </div>
            </div>`)
          if (!tExpanded) continue
          for (const d of t.dispatches || []) {
            const sp = clipSpanClient(d.start, d.end, pay)
            const dur = d.start !== null && d.end !== null ? Math.max(0, d.end - d.start) : null
            lanesHtml.push(`
              <div class="tl-row tl-disp-row" data-tl-node="${esc(n.id)}" data-tl-spec="${esc(lane.specKey)}" title="${esc(dispatchTip(t, d))}">
                <div class="tl-label tl-label-disp">
                  <span class="tl-disp-model">${esc(d.model || '—')}</span>
                  <span class="tl-row-name">${esc(d.status)}${d.ongoing ? ' · 进行中' : ''}</span>
                  <span class="tl-row-metrics">${fmtDurLong(dur)}${d.turns ? ` · ${d.turns}r` : ''}</span>
                </div>
                <div class="tl-track" style="width:${trackW}px;">
                  ${sp ? dispatchSegmentHtml(t, d, sp, x) : `<span class="tl-noexec">${d.invalid ? '时间戳缺失/不完整' : '窗口外'}</span>`}
                </div>
              </div>`)
          }
        }
      }
    }

    if (renderedLaneCount === 0) {
      pane.innerHTML = `${toolbar}${summaryHtml}<div class="empty-state" style="padding:28px;">${esc(pay.emptyMessage || '筛选条件下无匹配节点')}</div>`
      bindTimelineToolbar()
      return
    }

    const dailyHtml = buildDailyStripHtml(pay, trackW, x)
    pane.innerHTML = `${toolbar}${summaryHtml}
      <div class="tl-viewport" id="tl-viewport">
        <div class="tl-content" style="width:${TL_LABEL_W + trackW}px;">
          ${axisHtml}
          ${lanesHtml.join('')}
          ${dailyHtml}
          ${nowX !== null ? `<div class="tl-now-line-full" style="left:${(TL_LABEL_W + nowX).toFixed(1)}px;"></div>` : ''}
        </div>
      </div>`

    bindTimelineToolbar()
    bindTimelineRows()
    bindTimelinePanZoom()
    const vp = $('tl-viewport')
    if (vp && keepScroll) {
      vp.scrollLeft = keepScroll.left
      vp.scrollTop = keepScroll.top
    }
  }

  function bindTimelineToolbar() {
    const pane = $('timeline-pane')
    if (!pane) return
    pane.querySelectorAll('[data-tl-range]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (state.timelineRange === btn.dataset.tlRange) return
        state.timelineRange = btn.dataset.tlRange
        state.timeline = null
        renderTimeline()
        await loadTimeline()
        if (state.mode === 'timeline') {
          renderTimeline()
          renderLeftRail()
        }
      })
    })
    const anom = $('tl-only-anom')
    if (anom) anom.addEventListener('click', () => {
      state.onlyAnom = !state.onlyAnom
      renderTimeline()
    })
    const fit = $('tl-fit')
    if (fit) fit.addEventListener('click', () => setTimelineZoom(1))
    const zin = $('tl-zin')
    if (zin) zin.addEventListener('click', () => setTimelineZoom(Math.min(16, +(state.timelineZoom * 1.25).toFixed(2))))
    const zout = $('tl-zout')
    if (zout) zout.addEventListener('click', () => setTimelineZoom(Math.max(0.5, +(state.timelineZoom / 1.25).toFixed(2))))
  }

  function setTimelineZoom(z) {
    state.timelineZoom = z
    renderTimeline()
  }

  function bindTimelineRows() {
    const pane = $('timeline-pane')
    if (!pane) return
    pane.querySelectorAll('[data-tl-toggle-spec]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        const sk = btn.dataset.tlToggleSpec
        state.timelineCollapsedSpecs[sk] = !state.timelineCollapsedSpecs[sk]
        renderTimeline()
      })
    })
    pane.querySelectorAll('[data-tl-toggle-node]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        const k = btn.dataset.tlToggleNode
        state.timelineExpandedNodes[k] = !state.timelineExpandedNodes[k]
        renderTimeline()
      })
    })
    pane.querySelectorAll('[data-tl-toggle-task]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        const k = btn.dataset.tlToggleTask
        state.timelineExpandedTasks[k] = !state.timelineExpandedTasks[k]
        renderTimeline()
      })
    })
    pane.querySelectorAll('.tl-lane-row').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (state.timelineDragged || e.target.closest('button')) return
        const sk = row.querySelector('[data-tl-select-spec]')?.dataset.tlSelectSpec
        if (sk) selectTimelineSpec(sk)
      })
    })
    pane.querySelectorAll('.tl-node-row[data-tl-node], .tl-task-row[data-tl-node], .tl-disp-row[data-tl-node]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (state.timelineDragged) return
        if (e.target.closest('button')) return
        selectTimelineNode(row.dataset.tlSpec, row.dataset.tlNode)
      })
    })
  }

  function bindTimelinePanZoom() {
    const vp = $('tl-viewport')
    if (!vp) return
    let dragging = false
    let startX = 0
    let startY = 0
    let startLeft = 0
    let startTop = 0
    vp.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return
      dragging = true
      startX = e.clientX
      startY = e.clientY
      startLeft = vp.scrollLeft
      startTop = vp.scrollTop
    })
    vp.addEventListener('pointermove', (e) => {
      if (!dragging) return
      const dx = e.clientX - startX
      const dy = e.clientY - startY
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        state.timelineDragged = true
        vp.scrollLeft = startLeft - dx
        vp.scrollTop = startTop - dy
      }
    })
    const endDrag = () => {
      if (!dragging) return
      dragging = false
      setTimeout(() => { state.timelineDragged = false }, 0)
    }
    vp.addEventListener('pointerup', endDrag)
    vp.addEventListener('pointercancel', endDrag)
    vp.addEventListener('pointerleave', endDrag)
    vp.addEventListener('wheel', (e) => {
      if (!(e.ctrlKey || e.metaKey)) return
      e.preventDefault()
      const pay = state.timeline
      if (!pay || pay.startSec === null || pay.endSec === null) return
      const rect = vp.getBoundingClientRect()
      const oldW = Math.max(1, state.timelineTrackW)
      const trackX = e.clientX - rect.left + vp.scrollLeft - TL_LABEL_W
      const ratio = Math.min(1, Math.max(0, trackX / oldW))
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15
      const nextZoom = Math.min(16, Math.max(0.5, +(state.timelineZoom * factor).toFixed(3)))
      if (nextZoom === state.timelineZoom) return
      state.timelineZoom = nextZoom
      renderTimeline()
      const vp2 = $('tl-viewport')
      if (vp2) {
        const newW = Math.round((state.timelineBaseW || TL_BASE_W) * nextZoom)
        const cursorOffset = e.clientX - rect.left - TL_LABEL_W
        vp2.scrollLeft = Math.max(0, ratio * newW - cursorOffset)
      }
    }, { passive: false })
  }

  function selectTimelineNode(specKey, nodeId) {
    state.selectedKind = 'node'
    state.selectedSpecKey = specKey
    state.selectedNodeId = nodeId
    state.selectedStepId = null
    renderTimeline()
    renderLeftRail()
  }

  function selectTimelineSpec(specKey) {
    state.selectedKind = 'spec'
    state.selectedSpecKey = specKey
    state.selectedNodeId = null
    state.selectedStepId = null
    renderTimeline()
    renderLeftRail()
  }

  // ── Layer-2 Step DAG ──────────────────────────────────────────────────
  async function selectSubTask(specKey, nodeId) {
    state.selectedKind = 'node'
    state.selectedSpecKey = specKey
    state.selectedNodeId = nodeId
    state.selectedStepId = null
    state.stepPaneOpen = true
    state.stepScope = 'current'
    state.stepHistoryRunId = null
    state.stepAutoFit = true
    state.hoveredStepId = null
    renderSwimlanes()
    renderLeftRail()
    renderTopbar()
    await loadSteps()
  }

  async function loadSteps() {
    const sp = findSpec(state.selectedSpecKey)
    const node = sp ? findNode(sp.specKey, state.selectedNodeId) : null
    if (!sp || !node) return
    state.stepLoading = true
    renderStepPane()
    try {
      const payload = await rpc('spec.steps', {
        specKey: sp.specKey,
        scope: state.stepScope,
        issueNumber: node.issueNumber,
        historyRunId: state.stepHistoryRunId,
        botName: state.botName,
        mode: state.mode,
        runId: state.runId
      })
      state.stepsPayload = payload
    } catch {
      state.stepsPayload = { specKey: sp.specKey, scope: state.stepScope, runIds: [], activeRunId: null, availableHistoryRuns: [], issueNumber: node.issueNumber, nodes: [], edges: [], externalIn: [], externalOut: [], hasCycle: false, emptyReason: '步骤数据加载失败' }
    } finally {
      state.stepLoading = false
      renderStepPane()
    }
  }

  function renderStepPane() {
    const pane = $('step-pane')
    state.hoveredStepId = null
    if (state.cleanupPanZoom) {
      state.cleanupPanZoom()
      state.cleanupPanZoom = null
    }
    if (!state.stepPaneOpen) {
      pane.classList.add('hidden')
      return
    }
    pane.classList.remove('hidden')
    const sp = findSpec(state.selectedSpecKey)
    const node = sp ? findNode(sp.specKey, state.selectedNodeId) : null
    const data = state.stepsPayload

    if (state.stepLoading) {
      pane.innerHTML = `<div class="loading-screen" style="height:100%;"><div class="spinner"></div></div>`
      return
    }
    if (!data || !sp || !node) {
      pane.innerHTML = `<div class="empty-state">点击任意子任务展开执行步骤拓扑</div>`
      return
    }

    const histRuns = data.availableHistoryRuns || []
    const scopeBar = `
      <div class="seg-switch">
        <button class="seg-btn ${state.stepScope === 'current' ? 'active' : ''}" data-scope="current" title="当前活跃 Run 步骤">当前</button>
        <button class="seg-btn ${state.stepScope === 'history' ? 'active' : ''}" data-scope="history" title="历史关联 Run 步骤" ${histRuns.length === 0 ? 'disabled' : ''}>历史 (${histRuns.length})</button>
      </div>
      ${state.stepScope === 'history' && histRuns.length > 1 ? `
        <select id="step-hist-select" class="picker-select" style="max-width:130px;font-size:10px;padding:2px 5px;">
          ${histRuns.map((r) => `<option value="${esc(r.runId)}" ${r.runId === data.activeRunId ? 'selected' : ''}>${esc(r.runId.slice(0, 10))} (${r.taskCount})</option>`).join('')}
        </select>
      ` : ''}
    `

    const headHtml = `
      <div class="step-head">
        <div style="min-width:0;">
          <div class="step-head-sub">${esc(state.stepScope === 'current' ? '当前 Run 步骤' : '历史 Run 步骤')} · ${data.nodes.length} 步 / ${data.edges.length} 边${data.hasCycle ? ' · 含环路' : ''}</div>
          <div class="step-head-title">${esc(node.issueNumber ? `#${node.issueNumber} ` : '')}${esc(node.title)}</div>
        </div>
        <div class="step-controls">
          ${scopeBar}
          <button class="icon-btn" id="step-fit" title="适应视口">${Ico.svg('fit', 12)}</button>
          <button class="icon-btn" id="step-zout" title="缩小">${Ico.svg('zoom-out', 12)}</button>
          <span id="step-zlbl" style="font-family:var(--font-mono);font-size:10px;min-width:32px;text-align:center;">${Math.round(state.stepZoom * 100)}%</span>
          <button class="icon-btn" id="step-zin" title="放大">${Ico.svg('zoom-in', 12)}</button>
          <button class="icon-btn" id="step-close" title="收起步骤图">${Ico.svg('close', 12)}</button>
        </div>
      </div>
      <div class="step-legend">
        <span class="leg-item" title="普通执行边：生成 / 实现步骤衔接"><span class="leg-line normal"></span>${Ico.svg('code', 10)}</span>
        <span class="leg-item" title="评审边：审查 / 验收步骤衔接"><span class="leg-line review"></span>${Ico.svg('shield-check', 10)}</span>
        <span class="leg-item" title="返工边：修复 / 重跑 / 复审回环"><span class="leg-line rework"></span>${Ico.svg('rotate-ccw', 10)}</span>
        <span class="leg-item" title="同步 / 隔离边：主干同步或隔离补验"><span class="leg-line sync"></span>${Ico.svg('git-branch', 10)}</span>
        <span class="leg-item" title="失败边：上游步骤执行失败（虚线粗边）"><span class="leg-line failed"></span>${Ico.svg('alert-triangle', 10)}</span>
        <span class="leg-item" title="外部边：跨任务 / 跨 Spec 的上下游步骤"><span class="leg-line ext"></span>${Ico.svg('arrow-up-right', 10)}</span>
        <span style="margin-left:auto;">双指捏合缩放 · 拖拽平移</span>
      </div>
    `

    if (!data.nodes.length) {
      pane.innerHTML = `${headHtml}<div class="empty-state" style="padding:36px 20px;">
        <div style="margin-bottom:10px;">${esc(data.emptyReason || '暂无执行步骤')}</div>
        ${state.stepScope === 'current' && histRuns.length > 0 ? `<button class="expand-tab-btn" id="btn-switch-history">${Ico.svg('history', 12)}一键切至历史步骤 (${histRuns.length})</button>` : ''}
      </div>`
      bindStepHeaderEvents()
      const sw = $('btn-switch-history')
      if (sw) sw.addEventListener('click', () => { state.stepScope = 'history'; state.stepAutoFit = true; loadSteps() })
      return
    }

    const layout = Lay.layoutStepDag(data)
    const focusId = state.hoveredStepId || (state.selectedKind === 'step' ? state.selectedStepId : null)
    const { ancSet, descSet } = Lay.computeChainHighlight(focusId, layout.topo.preds, layout.topo.succs)
    const inChain = (id) => !focusId || id === focusId || ancSet.has(id) || descSet.has(id)

    const edgeColors = {
      normal: { stroke: '#5B8DEF', dash: '', sw: 1.6, m: 'ms-norm' },
      review: { stroke: '#6366F1', dash: '', sw: 1.6, m: 'ms-rev' },
      rework: { stroke: '#A855F7', dash: '5 3', sw: 1.7, m: 'ms-rew' },
      sync: { stroke: '#FB923C', dash: '5 3', sw: 1.7, m: 'ms-sync' },
      failed: { stroke: '#F43F5E', dash: '', sw: 2.3, m: 'ms-fail' }
    }

    let svg = `<defs>
      <marker id="ms-norm" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#5B8DEF"/></marker>
      <marker id="ms-rev" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#6366F1"/></marker>
      <marker id="ms-rew" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#A855F7"/></marker>
      <marker id="ms-sync" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#FB923C"/></marker>
      <marker id="ms-fail" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#F43F5E"/></marker>
      <marker id="ms-ext" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#06B6D4"/></marker>
    </defs>`

    for (const e of data.edges) {
      const p1 = layout.nodePos[e.from]
      const p2 = layout.nodePos[e.to]
      if (!p1 || !p2) continue
      const ec = edgeColors[e.kind] || edgeColors.normal
      const hl = focusId ? (inChain(e.from) && inChain(e.to) ? 'hl' : 'dimmed') : ''
      svg += `<path class="dag-edge ${hl}" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${Lay.bezierPath(p1.x + p1.w / 2, p1.y + p1.h, p2.x + p2.w / 2, p2.y)}" stroke="${ec.stroke}" stroke-width="${ec.sw}" ${ec.dash ? `stroke-dasharray="${ec.dash}"` : ''} marker-end="url(#${ec.m})"/>`
    }

    for (const ext of data.externalIn) {
      const p1 = layout.extInPos[ext.id]
      if (!p1) continue
      for (const tid of ext.targetIds) {
        const p2 = layout.nodePos[tid]
        if (!p2) continue
        const dim = focusId && !inChain(tid) ? 'dimmed' : ''
        svg += `<path class="dag-edge ${dim}" data-ext="1" data-node="${esc(tid)}" d="${Lay.bezierPath(p1.x + p1.w / 2, p1.y + p1.h, p2.x + p2.w / 2, p2.y)}" stroke="#06B6D4" stroke-width="1.3" stroke-dasharray="4 3" marker-end="url(#ms-ext)"/>`
      }
    }
    for (const ext of data.externalOut) {
      const p2 = layout.extOutPos[ext.id]
      if (!p2) continue
      for (const sid of ext.sourceIds) {
        const p1 = layout.nodePos[sid]
        if (!p1) continue
        const dim = focusId && !inChain(sid) ? 'dimmed' : ''
        svg += `<path class="dag-edge ${dim}" data-ext="1" data-node="${esc(sid)}" d="${Lay.bezierPath(p1.x + p1.w / 2, p1.y + p1.h, p2.x + p2.w / 2, p2.y)}" stroke="#06B6D4" stroke-width="1.3" stroke-dasharray="4 3" marker-end="url(#ms-ext)"/>`
      }
    }

    const maxTok = Math.max(1, ...data.nodes.map((n) => n.tokens.total))
    const nodesHtml = data.nodes.map((st) => {
      const p = layout.nodePos[st.id]
      if (!p) return ''
      const isSel = state.selectedKind === 'step' && state.selectedStepId === st.id
      let hlCls = ''
      if (focusId) {
        if (st.id === focusId) hlCls = ''
        else if (ancSet.has(st.id)) hlCls = 'hl-anc'
        else if (descSet.has(st.id)) hlCls = 'hl-desc'
        else hlCls = 'dimmed'
      }
      const cls = ['dag-node', `st-${st.status}`, isSel ? 'selected' : '', hlCls].filter(Boolean).join(' ')
      const pct = st.tokens.total > 0 ? Math.max(5, Math.round(st.tokens.total / maxTok * 100)) : 0
      const tip = `${st.title}\n状态：${statusTip(st.status)} (${st.rawStatus})\n分类：${st.category}${st.isRework ? ` · 返工(${st.reworkReason})` : ''}\nToken：${fmtTok(st.tokens.total)} · ${st.tokens.turns}轮 · ${provTip(st.provenance)}`
      return `
        <div class="${cls}" data-step-id="${esc(st.id)}" data-run-id="${esc(st.runId)}" style="left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px;" title="${esc(tip)}">
          <div class="dn-top">
            <span class="dn-left">
              <span class="st-ico-${st.status}" title="状态：${esc(statusTip(st.status))} (${esc(st.rawStatus)})">${Ico.svg(Ico.statusIcon(st.status), 12)}</span>
              <span class="tag ${st.isRework ? 'tag-orange' : 'tag-neutral'}" style="padding:1px 4px;" title="步骤分类：${esc(categoryTip(st.category))}${st.role ? ` · 角色 @${esc(st.role)}` : ''}${st.isRework ? ` · 返工(${esc(st.reworkReason)})` : ''}">${Ico.svg(Ico.categoryIcon(st.category), 10)}${st.role ? `@${esc(st.role)}` : ''}</span>
              ${st.flags.highTurns ? `<span class="micro-badge rework" title="高轮次调用：${st.tokens.turns} 轮（超过阈值）">${Ico.svg('flame', 9)}${st.tokens.turns}</span>` : ''}
            </span>
            <span class="dn-tok" title="Token 用量：${fmtTok(st.tokens.total)} · ${st.tokens.turns} 轮">${st.tokens.total > 0 ? fmtTok(st.tokens.total) : '—'}</span>
          </div>
          <div class="dn-title">${esc(st.title)}</div>
          <div class="dn-meta">
            <span>${st.models[0] ? esc(st.models[0].slice(0, 17)) : '—'}</span>
            <span>${st.tokens.turns ? `${st.tokens.turns}r · ${fmtDur(st.durationSec)}` : ''}</span>
          </div>
          ${st.tokens.total > 0 ? `<div class="tok-bar"><div class="tok-fill" style="width:${pct}%"></div></div>` : ''}
        </div>
      `
    }).join('')

    const extInHtml = data.externalIn.map((e) => {
      const p = layout.extInPos[e.id]
      const dim = focusId && !e.targetIds.some(inChain) ? 'dimmed' : ''
      return `<div class="ext-port-node ${dim}" data-ext-nodes="${esc(e.targetIds.join(','))}" style="left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px;" title="外部上游步骤（跨任务/跨 Spec 输入）：${esc(e.title)}">${Ico.svg('arrow-up-right', 10)}${esc(e.title.slice(0, 18))}</div>`
    }).join('')
    const extOutHtml = data.externalOut.map((e) => {
      const p = layout.extOutPos[e.id]
      const dim = focusId && !e.sourceIds.some(inChain) ? 'dimmed' : ''
      return `<div class="ext-port-node ${dim}" data-ext-nodes="${esc(e.sourceIds.join(','))}" style="left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px;" title="外部下游步骤（跨任务/跨 Spec 输出）：${esc(e.title)}">${Ico.svg('arrow-up-right', 10)}→${esc(e.title.slice(0, 17))}</div>`
    }).join('')

    pane.innerHTML = `
      ${headHtml}
      <div class="step-viewport" id="step-viewport">
        <div class="step-stage" id="step-stage" style="width:${layout.stageW}px;height:${layout.stageH}px;">
          <svg class="step-svg" width="${layout.stageW}" height="${layout.stageH}">${svg}</svg>
          ${extInHtml}
          ${nodesHtml}
          ${extOutHtml}
        </div>
      </div>
    `

    bindStepHeaderEvents()
    const vp = $('step-viewport')
    const stage = $('step-stage')
    const applyZoom = (z) => {
      state.stepZoom = z
      stage.style.transform = `scale(${z})`
      const lbl = $('step-zlbl')
      if (lbl) lbl.textContent = Math.round(z * 100) + '%'
    }
    const doFit = () => {
      const vw = vp.clientWidth || 460
      const vh = vp.clientHeight || 640
      const s = Math.min(1.0, Math.max(0.45, Math.min((vw - 20) / layout.stageW, (vh - 20) / layout.stageH)))
      applyZoom(+s.toFixed(2))
    }
    if (state.stepAutoFit) {
      state.stepAutoFit = false
      requestAnimationFrame(doFit)
    } else {
      applyZoom(state.stepZoom)
    }
    $('step-fit').addEventListener('click', doFit)
    $('step-zin').addEventListener('click', () => applyZoom(Math.min(1.8, +(state.stepZoom + 0.12).toFixed(2))))
    $('step-zout').addEventListener('click', () => applyZoom(Math.max(0.4, +(state.stepZoom - 0.12).toFixed(2))))
    state.cleanupPanZoom = Lay.attachPanZoom(vp, stage, state, (z) => {
      const lbl = $('step-zlbl')
      if (lbl) lbl.textContent = Math.round(z * 100) + '%'
    })

    pane.querySelectorAll('.dag-node').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation()
        selectStep(el.dataset.runId, el.dataset.stepId)
      })
      el.addEventListener('mouseenter', () => {
        if (state.hoveredStepId !== el.dataset.stepId) {
          state.hoveredStepId = el.dataset.stepId
          applyStepFocus()
        }
      })
      el.addEventListener('mouseleave', () => {
        if (state.hoveredStepId !== null) {
          state.hoveredStepId = null
          applyStepFocus()
        }
      })
    })

    // 悬停只切换上下游高亮类，不重建节点 DOM（重建会丢失 mouseleave，导致高亮卡死）
    function applyStepFocus() {
      const focusId = state.hoveredStepId || (state.selectedKind === 'step' ? state.selectedStepId : null)
      const { ancSet, descSet } = Lay.computeChainHighlight(focusId, layout.topo.preds, layout.topo.succs)
      const inChain = (id) => !focusId || id === focusId || ancSet.has(id) || descSet.has(id)
      stage.querySelectorAll('.dag-node').forEach((el) => {
        const id = el.dataset.stepId
        el.classList.remove('hl-anc', 'hl-desc', 'dimmed')
        if (!focusId || id === focusId) return
        if (ancSet.has(id)) el.classList.add('hl-anc')
        else if (descSet.has(id)) el.classList.add('hl-desc')
        else el.classList.add('dimmed')
      })
      stage.querySelectorAll('.dag-edge').forEach((el) => {
        el.classList.remove('hl', 'dimmed')
        if (!focusId) return
        if (el.dataset.ext === '1') {
          if (!inChain(el.dataset.node)) el.classList.add('dimmed')
          return
        }
        el.classList.add(inChain(el.dataset.from) && inChain(el.dataset.to) ? 'hl' : 'dimmed')
      })
      stage.querySelectorAll('.ext-port-node').forEach((el) => {
        const ids = (el.dataset.extNodes || '').split(',').filter(Boolean)
        el.classList.toggle('dimmed', Boolean(focusId) && !ids.some(inChain))
      })
    }
  }

  function bindStepHeaderEvents() {
    const closeBtn = $('step-close')
    if (closeBtn) closeBtn.addEventListener('click', () => {
      state.stepPaneOpen = false
      state.hoveredStepId = null
      renderSwimlanes()
      renderStepPane()
      renderTopbar()
    })
    $('step-pane').querySelectorAll('[data-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return
        state.stepScope = btn.dataset.scope
        state.stepAutoFit = true
        loadSteps()
      })
    })
    const histSel = $('step-hist-select')
    if (histSel) histSel.addEventListener('change', () => {
      state.stepHistoryRunId = histSel.value
      state.stepAutoFit = true
      loadSteps()
    })
  }

  async function selectStep(runId, taskId) {
    state.selectedKind = 'step'
    state.selectedStepId = taskId
    state.hoveredStepId = null
    renderStepPane()
    renderLeftRail()
    const key = `${runId}::${taskId}`
    if (!state.taskDetailCache[key] && state.loadingDetailKey !== key) {
      state.loadingDetailKey = key
      try {
        const detail = await rpc('task.detail', { runId, taskId })
        if (detail) state.taskDetailCache[key] = detail
      } catch {
        // leave empty
      } finally {
        if (state.loadingDetailKey === key) state.loadingDetailKey = null
        renderLeftRail()
      }
    }
  }

  // ── Left Inspector Rail ───────────────────────────────────────────────
  function renderTokenCard(ledger, coordApprox) {
    const cur = ledger.currentRun
    const hist = ledger.historicalTotal
    const isExact = ledger.provenance === 'exact_exclusive' || ledger.provenance === 'exact_window_split'
    return `
      <div class="token-card">
        <div class="token-split">
          <div class="tok-col">
            <div class="k">当前 Run (${ledger.dispatchCountCurrent}p)</div>
            <div class="v">${fmtTok(cur.total)}</div>
          </div>
          <div class="tok-col hist">
            <div class="k">历史累计 (${ledger.dispatchCountTotal}p)</div>
            <div class="v">${fmtTok(hist.total)}</div>
          </div>
        </div>
        <div class="tok-grid">
          <div class="kv"><div class="k">非缓存 Input</div><div class="v">${fmtTok(hist.input)}</div></div>
          <div class="kv"><div class="k">Cache Read</div><div class="v">${fmtTok(hist.cacheRead)} (${hist.cacheHitRate}%)</div></div>
          <div class="kv"><div class="k">Output (含思考)</div><div class="v">${fmtTok(hist.output)}</div></div>
          <div class="kv"><div class="k">返工损耗</div><div class="v" style="color:var(--orange)">${fmtTok(ledger.reworkTokensTotal)} (${ledger.reworkStepsTotal})</div></div>
        </div>
        <div class="prov-row ${isExact ? '' : 'warn'}">
          ${Ico.svg(Ico.provenanceIcon(ledger.provenance), 12)}
          <span>${esc(provTip(ledger.provenance))}</span>
        </div>
        ${coordApprox && coordApprox.bucket.total > 0 ? `
          <div class="prov-row warn" style="margin-top:4px;">
            ${Ico.svg('approx', 12)}
            <span>协调者估算：${fmtTok(coordApprox.bucket.total)} · ${coordApprox.bucket.turns}r</span>
          </div>
        ` : ''}
      </div>
    `
  }

  function renderTimeMetricsCard(m) {
    if (!m) {
      return '<div class="token-card"><div class="empty-state" style="padding:8px;">暂无时间数据</div></div>'
    }
    if (m.unknown) {
      const txt = m.dispatchCount ? '未知（缺少时间戳）' : '无执行记录'
      return `<div class="token-card"><div class="kv"><div class="k">执行时间</div><div class="v" style="color:${m.dispatchCount ? 'var(--amber)' : 'var(--text-muted)'}">${txt}</div></div></div>`
    }
    const reworkTxt = m.reworkPct !== null && m.reworkSec !== null
      ? `${fmtDurLong(m.reworkSec)} (${m.reworkPct}%)`
      : '—'
    return `
      <div class="token-card">
        <div class="tok-grid">
          <div class="kv"><div class="k">首次派发</div><div class="v">${fmtAbsTs(m.firstStart)}</div></div>
          <div class="kv"><div class="k">最后完成</div><div class="v">${fmtAbsTs(m.lastEnd)}${m.ongoing ? ' · 进行中' : ''}</div></div>
          <div class="kv"><div class="k">总历时</div><div class="v">${fmtDurLong(m.totalSec)}</div></div>
          <div class="kv"><div class="k">活跃执行</div><div class="v" style="color:var(--cyan)">${fmtDurLong(m.activeSec)}</div></div>
          <div class="kv"><div class="k">等待空窗</div><div class="v">${fmtDurLong(m.waitSec)}</div></div>
          <div class="kv"><div class="k">返工耗时</div><div class="v" style="color:var(--orange)">${reworkTxt}</div></div>
          <div class="kv"><div class="k">Dispatch 次数</div><div class="v">${m.dispatchCount}</div></div>
        </div>
      </div>`
  }

  function timeMetricsFromDetail(det) {
    if (!det || !Array.isArray(det.dispatches) || det.dispatches.length === 0) return null
    const nowMs = Date.now()
    const intervals = []
    let ongoing = false
    let firstStart = null
    let lastEnd = null
    for (const d of det.dispatches) {
      const sMs = d.dispatchedAt ? Date.parse(d.dispatchedAt) : NaN
      if (!Number.isFinite(sMs)) continue
      const hasEnd = Boolean(d.completedAt)
      const parsedEnd = hasEnd ? Date.parse(d.completedAt) : nowMs
      if (!hasEnd) ongoing = true
      const s = sMs / 1000
      let ee = (Number.isFinite(parsedEnd) ? parsedEnd : nowMs) / 1000
      if (ee < s) ee = s
      firstStart = firstStart === null ? s : Math.min(firstStart, s)
      lastEnd = lastEnd === null ? ee : Math.max(lastEnd, ee)
      if (ee > s) intervals.push({ s, e: ee })
    }
    if (firstStart === null) return { unknown: true, dispatchCount: det.dispatches.length }
    const merged = mergeClientSpans(intervals)
    const active = merged.reduce((sum, r) => sum + (r.e - r.s), 0)
    const total = lastEnd !== null ? Math.max(0, lastEnd - firstStart) : null
    return {
      totalSec: total,
      activeSec: active,
      waitSec: total !== null ? Math.max(0, total - active) : null,
      reworkSec: null,
      reworkPct: null,
      dispatchCount: det.dispatches.length,
      firstStart,
      lastEnd,
      ongoing,
      unknown: false
    }
  }

  function renderLeftRail() {
    const el = $('left-col')
    const dash = state.dashboard
    if (!dash) return

    // Step selected
    if (state.selectedKind === 'step' && state.selectedStepId && state.stepsPayload) {
      const st = state.stepsPayload.nodes.find((x) => x.id === state.selectedStepId)
      if (st) {
        const det = state.taskDetailCache[`${st.runId}::${st.id}`]
        const stepMetrics = timeMetricsFromDetail(det)
        const preview = state.previewTab === 'spec'
          ? (det?.specExcerpt || (state.loadingDetailKey ? '正在懒加载…' : '暂无 Spec 摘录'))
          : (det ? `${det.resultSubject ? `【${det.resultSubject}】\n\n` : ''}${det.resultBody || '暂无执行回执'}` : (state.loadingDetailKey ? '正在懒加载…' : '暂无回执'))

        el.innerHTML = `
          <div class="pane-section">
            <div class="section-title"><span>执行步骤 · STEP</span><span style="font-family:var(--font-mono)">${esc(st.id.slice(0, 12))}</span></div>
            <div class="detail-title">${esc(st.title)}</div>
            <div class="meta-row">
              <span class="tag tag-${st.status}">${Ico.svg(Ico.statusIcon(st.status), 10)}${esc(statusTip(st.status))}</span>
              <span class="tag ${st.isRework ? 'tag-orange' : 'tag-neutral'}" title="步骤分类：${esc(categoryTip(st.category))}">${Ico.svg(Ico.categoryIcon(st.category), 10)}${esc(st.category)}</span>
              ${st.providers.map((p) => `<span class="tag tag-neutral">${esc(p)}</span>`).join('')}
            </div>
            <div class="jump-row">
              ${st.workspaceId ? `<button class="icon-btn" data-nav="workspace" data-ws="${esc(st.workspaceId)}" title="跳转工作区">${Ico.svg('folder', 12)}</button>` : ''}
              ${st.terminalId ? `<button class="icon-btn" data-nav="terminal" data-term="${esc(st.terminalId)}" data-ws="${esc(st.workspaceId || '')}" title="聚焦终端">${Ico.svg('terminal', 12)}</button>` : ''}
            </div>
          </div>
          <div class="pane-section">
            <div class="section-title"><span>执行时间</span><span>${stepMetrics && !stepMetrics.unknown && stepMetrics.ongoing ? '进行中' : ''}</span></div>
            ${stepMetrics
              ? renderTimeMetricsCard(stepMetrics)
              : `<div class="token-card"><div class="tok-grid">
                  <div class="kv"><div class="k">执行时长</div><div class="v">${fmtDurLong(st.durationSec)}</div></div>
                  <div class="kv"><div class="k">Dispatch 次数</div><div class="v">${st.dispatchCount}</div></div>
                  <div class="kv"><div class="k">任务创建</div><div class="v">${fmtAbsIso(st.createdAt)}</div></div>
                  <div class="kv"><div class="k">任务完成</div><div class="v">${fmtAbsIso(st.completedAt)}</div></div>
                </div></div>`}
          </div>
          <div class="pane-section">
            <div class="section-title"><span>单步 Token 账单</span><span>${st.tokens.turns} 轮</span></div>
            <div class="token-card">
              <div class="tok-grid">
                <div class="kv"><div class="k">总 Token</div><div class="v" style="color:var(--cyan)">${fmtTok(st.tokens.total)}</div></div>
                <div class="kv"><div class="k">Cache 命中</div><div class="v">${st.tokens.cacheHitRate}%</div></div>
                <div class="kv"><div class="k">非缓存 Input</div><div class="v">${fmtTok(st.tokens.input)}</div></div>
                <div class="kv"><div class="k">Output</div><div class="v">${fmtTok(st.tokens.output)}</div></div>
              </div>
              <div class="prov-row ${st.provenance.startsWith('exact') ? '' : 'warn'}">
                ${Ico.svg(Ico.provenanceIcon(st.provenance), 12)}
                <span>${esc(provTip(st.provenance))}</span>
              </div>
            </div>
          </div>
          <div class="pane-section">
            <div class="section-title"><span>脱敏摘录</span></div>
            <div class="tabs-inline">
              <button class="tab-btn ${state.previewTab === 'spec' ? 'active' : ''}" data-ptab="spec">Spec</button>
              <button class="tab-btn ${state.previewTab === 'result' ? 'active' : ''}" data-ptab="result">回执</button>
            </div>
            <div class="preview-box">${esc(preview)}</div>
          </div>
        `
        bindLeftRailEvents(el)
        return
      }
    }

    // Sub-task node selected
    const sp = findSpec(state.selectedSpecKey) || dash.specs[0]
    if (!sp) {
      el.innerHTML = `<div class="empty-state">暂无可选中对象</div>`
      return
    }
    const node = state.selectedKind === 'node' ? findNode(sp.specKey, state.selectedNodeId) : null
    if (node) {
      const tlNode = state.mode === 'timeline' ? findTimelineNode(sp.specKey, node.id) : null
      const timeMetrics = tlNode?.metrics || node.time || null
      const timeScopeLabel = state.mode === 'timeline' ? timelineRangeLabel(state.timelineRange) : '全部'
      el.innerHTML = `
        <div class="pane-section">
          <div class="section-title">
            <span>子任务 · ${esc(node.issueNumber ? `#${node.issueNumber}` : 'TASK')}</span>
            <span>${esc(sp.shortLabel.slice(0, 12))}</span>
          </div>
          <div class="detail-title">${esc(node.title)}</div>
          <div class="meta-row">
            <span class="tag tag-${node.status}">${Ico.svg(Ico.statusIcon(node.status), 10)}${esc(statusTip(node.status))}</span>
            ${node.githubState ? `<span class="tag tag-neutral">GH: ${esc(node.githubState)}</span>` : ''}
            ${node.localState ? `<span class="tag tag-cyan">Local: ${esc(node.localState)}</span>` : ''}
            ${renderMiniBadges(node)}
          </div>
          <div class="jump-row">
            ${node.workspaceId ? `<button class="icon-btn" data-nav="workspace" data-ws="${esc(node.workspaceId)}" title="打开工作区">${Ico.svg('folder', 12)}</button>` : ''}
            ${node.terminalId ? `<button class="icon-btn" data-nav="terminal" data-term="${esc(node.terminalId)}" data-ws="${esc(node.workspaceId || '')}" title="聚焦终端">${Ico.svg('terminal', 12)}</button>` : ''}
            ${sp.itemNumber ? `<button class="icon-btn" data-nav="item" data-item="${sp.itemNumber}" data-bot="${esc(sp.ownerName || '')}" data-chat="${esc(sp.chatId || '')}" title="跳 Orca Item #${sp.itemNumber}">${Ico.svg('bot', 12)}</button>` : ''}
            ${node.url ? `<button class="icon-btn" data-ext="${esc(node.url)}" title="在浏览器打开 Issue">${Ico.svg('external-link', 12)}Issue</button>` : ''}
            ${node.prs.map((p) => `<button class="icon-btn ${p.mergeable === 'CONFLICTING' ? 'active' : ''}" data-ext="${esc(p.url)}" title="PR #${p.number} (${p.state}${p.isDraft ? ' Draft' : ''} · ${p.mergeable})">${Ico.svg('git-merge', 11)}#${p.number}</button>`).join('')}
          </div>
        </div>
        <div class="pane-section">
          <div class="section-title"><span>执行时间</span><span>${esc(timeScopeLabel)}</span></div>
          ${renderTimeMetricsCard(timeMetrics)}
        </div>
        <div class="pane-section">
          <div class="section-title"><span>双账单 Token 归因</span><span class="sec-right-mono">${esc(node.tokens.historicalTotal.primaryModel || '—')}</span></div>
          ${renderTokenCard(node.tokens, null)}
        </div>
        ${node.prs.length ? `
          <div class="pane-section">
            <div class="section-title"><span>关联 PR 与 SHA 对照</span></div>
            ${node.prs.map((p) => `
              <div class="kv" style="margin-bottom:4px;cursor:pointer;" data-ext="${esc(p.url)}">
                <div class="k">#${p.number} ${p.isDraft ? 'Draft' : p.state} · ${esc(p.mergeable)}</div>
                <div class="v" style="font-size:10px;">R:${esc(p.remoteHeadSha.slice(0, 7))} ${p.localHeadSha ? `L:${esc(p.localHeadSha.slice(0, 7))}` : ''} ${p.headDiff ? '⚠' : ''}</div>
              </div>
            `).join('')}
          </div>
        ` : ''}
        <div class="pane-section">
          <div class="section-title"><span>上下游依赖</span></div>
          <div>
            ${node.deps.map((d) => `<button class="dep-chip" data-jump-spec="${esc(sp.specKey)}" data-jump-node="${esc(d)}" title="前置依赖：${esc(d.replace(/^gh-/, '#'))}（点击跳转）">← ${esc(d.replace(/^gh-/, '#'))}</button>`).join('')}
            ${node.crossDepsIn.map((c) => `<button class="dep-chip" data-jump-spec="${esc(c.peerSpecKey || '')}" data-jump-node="${esc(c.peerNodeId)}" title="跨 Spec 前置依赖：${esc(c.label)}（点击跳转）">${Ico.svg('arrow-up-right', 9)}${esc(c.label)}</button>`).join('')}
            ${node.crossDepsOut.map((c) => `<button class="dep-chip" data-jump-spec="${esc(c.peerSpecKey || '')}" data-jump-node="${esc(c.peerNodeId)}" title="下游跨 Spec 依赖：${esc(c.label)}（点击跳转）">→${esc(c.label)}</button>`).join('')}
            ${node.deps.length + node.crossDepsIn.length + node.crossDepsOut.length === 0 ? '<span style="color:var(--text-muted);font-size:10.5px;">无显式依赖</span>' : ''}
          </div>
        </div>
      `
      bindLeftRailEvents(el)
      return
    }

    // Spec summary inspector
    const tlLane = state.mode === 'timeline' ? findTimelineLane(sp.specKey) : null
    const specTimeMetrics = tlLane?.metrics || sp.time || null
    const specTimeScope = state.mode === 'timeline' ? timelineRangeLabel(state.timelineRange) : '全部'
    el.innerHTML = `
      <div class="pane-section">
        <div class="section-title"><span>需求 Spec 概览</span><span>${esc(sp.repo || 'local')}</span></div>
        <div class="detail-title">${esc(sp.title)}</div>
        <div class="meta-row">
          <span class="tag tag-completed">${sp.counts.completed}/${sp.counts.total} · ${sp.counts.progressPct}%</span>
          ${sp.itemNumber ? `<span class="tag tag-cyan">Item #${sp.itemNumber}</span>` : ''}
          ${sp.currentRunId ? `<span class="tag tag-neutral">${esc(sp.currentRunId.slice(0, 12))}</span>` : ''}
          ${sp.historicalRunIds.length ? `<span class="tag tag-violet">历史 ${sp.historicalRunIds.length} Run</span>` : ''}
        </div>
        <div class="jump-row">
          ${sp.itemNumber ? `<button class="icon-btn" data-nav="item" data-item="${sp.itemNumber}" data-bot="${esc(sp.ownerName || '')}" data-chat="${esc(sp.chatId || '')}" title="跳 Orca Item">${Ico.svg('bot', 12)}Item</button>` : ''}
          ${sp.parentIssueUrl ? `<button class="icon-btn" data-ext="${esc(sp.parentIssueUrl)}" title="打开 GitHub 母票">${Ico.svg('external-link', 12)}母票</button>` : ''}
        </div>
      </div>
      <div class="pane-section">
        <div class="section-title"><span>执行时间</span><span>${esc(specTimeScope)}</span></div>
        ${renderTimeMetricsCard(specTimeMetrics)}
      </div>
      <div class="pane-section">
        <div class="section-title"><span>Spec 汇总账单</span></div>
        ${renderTokenCard(sp.tokens, sp.coordinatorApprox)}
      </div>
      ${sp.itemWaitText || sp.itemQuestion ? `
        <div class="pane-section">
          <div class="section-title"><span>等待人工说明</span></div>
          <div class="preview-box">${esc(sp.itemQuestion || sp.itemWaitText)}</div>
        </div>
      ` : ''}
    `
    bindLeftRailEvents(el)
  }

  function bindLeftRailEvents(el) {
    el.querySelectorAll('[data-ptab]').forEach((btn) => {
      btn.addEventListener('click', () => { state.previewTab = btn.dataset.ptab; renderLeftRail() })
    })
    el.querySelectorAll('[data-ext]').forEach((btn) => {
      btn.addEventListener('click', () => openExternalUrl(btn.dataset.ext))
    })
    el.querySelectorAll('[data-nav]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const kind = btn.dataset.nav
        const payload = kind === 'workspace'
          ? { kind: 'workspace', workspaceId: btn.dataset.ws }
          : kind === 'terminal'
            ? { kind: 'terminal', terminalId: btn.dataset.term, workspaceId: btn.dataset.ws }
            : { kind: 'item', itemNumber: Number(btn.dataset.item), botName: btn.dataset.bot, chatId: btn.dataset.chat }
        try {
          const res = await rpc('nav.openTarget', payload)
          showToast(res?.message || (res?.ok ? '已跳转' : '跳转失败'))
        } catch {
          showToast('当前环境不支持宿主跳转')
        }
      })
    })
    el.querySelectorAll('[data-jump-node]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.jumpSpec) jumpToNode(btn.dataset.jumpSpec, btn.dataset.jumpNode)
      })
    })
  }

  // ── Right Manager Control Rail ────────────────────────────────────────
  function alertIcon(kind) {
    switch (kind) {
      case 'task_failed': return 'x-octagon'
      case 'cross_spec_block': return 'ban'
      case 'item_waiting': return 'hand'
      case 'agent_waiting': return 'user-check'
      case 'dangling_ready': return 'clock'
      case 'pr_conflict': return 'git-merge'
      case 'pr_ready_merge': return 'check-circle'
      case 'high_rework':
      case 'high_turns': return 'flame'
      default: return 'alert-triangle'
    }
  }

  function renderRightRail() {
    const el = $('right-col')
    const dash = state.dashboard
    if (!dash) return

    const roadmapHtml = dash.specs.map((sp) => {
      const c = sp.counts
      const pDone = c.total > 0 ? (c.completed / c.total * 100).toFixed(1) : '0'
      const pProg = c.total > 0 ? (c.inProgress / c.total * 100).toFixed(1) : '0'
      const pBad = c.total > 0 ? ((c.failed + c.blocked) / c.total * 100).toFixed(1) : '0'
      const pReady = c.total > 0 ? (c.ready / c.total * 100).toFixed(1) : '0'
      return `
        <div class="roadmap-row" data-focus-spec="${esc(sp.specKey)}" title="${esc(sp.title)}">
          <div class="roadmap-head">
            <span class="roadmap-name"><span class="dot-sm" style="background:${esc(sp.color)}"></span>${esc(sp.shortLabel)}</span>
            <span class="roadmap-cnt">${c.completed}/${c.total}</span>
          </div>
          <div class="prog-bar">
            <div class="pb-done" style="width:${pDone}%"></div>
            <div class="pb-prog" style="width:${pProg}%"></div>
            <div class="pb-bad" style="width:${pBad}%"></div>
            <div class="pb-ready" style="width:${pReady}%"></div>
          </div>
        </div>
      `
    }).join('')

    const renderAlertGroup = (title, items, badgeCls) => {
      if (!items.length) return ''
      return `
        <div class="pane-section">
          <div class="section-title"><span>${esc(title)}</span><span class="tag ${badgeCls}">${items.length}</span></div>
          ${items.slice(0, 14).map((a) => `
            <div class="alert-row sev-${a.severity}" data-alert-id="${esc(a.id)}" title="${esc(a.tooltip)}">
              <span class="st-ico-${a.severity === 'P0' ? 'failed' : a.severity === 'P1' ? 'ready' : 'pending'}" style="${a.severity === 'P2' ? 'color:var(--orange)' : ''}">${Ico.svg(alertIcon(a.kind), 11)}</span>
              <span class="alert-anchor">${esc(a.anchor)}</span>
              <span class="alert-text">${esc(a.summary)}</span>
            </div>
          `).join('')}
        </div>
      `
    }

    const p0 = dash.alerts.filter((a) => a.severity === 'P0')
    const p1 = dash.alerts.filter((a) => a.severity === 'P1')
    const p2 = dash.alerts.filter((a) => a.severity === 'P2')

    const coordHtml = dash.coordinationItems.length
      ? dash.coordinationItems.map((ci) => `
          <div class="coord-row" data-open-item="${ci.number}" data-bot="${esc(ci.botName || '')}" data-chat="${esc(ci.chatId || '')}" title="${esc(ci.title)}${ci.waitText ? `\n${ci.waitText}` : ''}">
            <span class="${ci.status === 'waiting' ? 'st-ico-ready' : 'st-ico-in_progress'}">${Ico.svg(ci.status === 'waiting' ? 'hand' : 'pulse-dot', 11)}</span>
            <span class="alert-anchor">#${ci.number}</span>
            <span class="coord-title">${esc(ci.title)}</span>
          </div>
        `).join('')
      : '<div class="empty-state" style="padding:6px;">无非 Spec 协调项</div>'

    el.innerHTML = `
      <div class="pane-section">
        <div class="section-title"><span>Spec 路线图</span><span>${dash.summary.progressPct}%</span></div>
        ${roadmapHtml || '<div class="empty-state">无泳道</div>'}
      </div>
      ${renderAlertGroup('P0 · 失败与硬阻塞', p0, 'tag-failed')}
      ${renderAlertGroup('P1 · 待人工与 PR 风险', p1, 'tag-ready')}
      ${renderAlertGroup('P2 · 返工与轮次异常', p2, 'tag-orange')}
      <div class="pane-section">
        <div class="section-title"><span>协调与待办</span><span class="tag tag-neutral">${dash.coordinationItems.length}</span></div>
        ${coordHtml}
      </div>
    `

    el.querySelectorAll('[data-focus-spec]').forEach((row) => {
      row.addEventListener('click', () => {
        const sk = row.dataset.focusSpec
        state.specFilter = state.specFilter === sk ? 'all' : sk
        state.selectedKind = 'spec'
        state.selectedSpecKey = sk
        state.selectedNodeId = null
        renderSpecTabs()
        renderCenterPane()
        renderLeftRail()
      })
    })

    el.querySelectorAll('.alert-row').forEach((row) => {
      row.addEventListener('click', () => {
        const a = dash.alerts.find((x) => x.id === row.dataset.alertId)
        if (!a) return
        handleAlertClick(a)
      })
    })

    el.querySelectorAll('[data-open-item]').forEach((row) => {
      row.addEventListener('click', async () => {
        try {
          const res = await rpc('nav.openTarget', {
            kind: 'item',
            itemNumber: Number(row.dataset.openItem),
            botName: row.dataset.bot,
            chatId: row.dataset.chat
          })
          showToast(res?.message || '已跳转')
        } catch {
          showToast('当前环境不支持跳转 Item')
        }
      })
    })
  }

  function handleAlertClick(a) {
    if (a.specKey && a.nodeId) {
      jumpToNode(a.specKey, a.nodeId)
    } else if (a.specKey) {
      state.specFilter = a.specKey
      state.selectedKind = 'spec'
      state.selectedSpecKey = a.specKey
      renderSpecTabs()
      renderSwimlanes()
      renderLeftRail()
    } else if (a.url) {
      openExternalUrl(a.url)
    } else if (a.terminalId || a.workspaceId) {
      rpc('nav.openTarget', { kind: a.terminalId ? 'terminal' : 'workspace', terminalId: a.terminalId, workspaceId: a.workspaceId }).catch(() => undefined)
    } else if (a.itemNumber) {
      rpc('nav.openTarget', { kind: 'item', itemNumber: a.itemNumber, botName: state.botName }).catch(() => undefined)
    }
  }

  function jumpToNode(specKey, nodeId) {
    state.filter = 'all'
    state.specFilter = 'all'
    state.onlyAnom = false
    state.search = ''
    $('search-input').value = ''
    state.collapsedSpecs[specKey] = false
    state.unfoldedSpecs[specKey] = true
    if (state.mode === 'timeline') {
      if (specKey.startsWith('run:')) {
        state.mode = 'run'
        state.runId = specKey.slice(4)
      } else {
        state.mode = 'spec'
      }
      state.timelineRunId = null
      state.timeline = null
      loadDashboard(false).then(() => {
        selectSubTask(specKey, nodeId)
      })
      return
    }
    selectSubTask(specKey, nodeId)
    requestAnimationFrame(() => {
      const card = document.getElementById(`card-${specKey}--${nodeId}`)
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' })
        card.classList.remove('flash')
        void card.offsetWidth
        card.classList.add('flash')
      }
    })
  }

  // ── Narrow Sidebar View (<= 520px) ────────────────────────────────────
  function renderNarrowView() {
    const el = $('narrow-shell')
    const dash = state.dashboard
    if (!dash) return
    const s = dash.summary
    const bots = state.projects?.bots || (dash.botName ? [{ name: dash.botName }] : [])

    el.innerHTML = `
      <div class="narrow-hero">
        <div class="narrow-hero-top">
          <div style="display:flex;align-items:center;gap:6px;min-width:0;">
            <span class="brand-mark">${Ico.svg('layers', 13)}</span>
            <select id="narrow-bot-select" class="picker-select" style="max-width:160px;">
              ${bots.map((b) => `<option value="${esc(b.name)}" ${b.name === (state.botName || dash.botName) ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
            </select>
          </div>
          <span class="narrow-pct">${s.progressPct}%</span>
        </div>
        <div class="prog-bar" style="height:6px;">
          <div class="pb-done" style="width:${s.totalTasks ? (s.completed / s.totalTasks * 100).toFixed(1) : 0}%"></div>
          <div class="pb-prog" style="width:${s.totalTasks ? (s.inProgress / s.totalTasks * 100).toFixed(1) : 0}%"></div>
          <div class="pb-bad" style="width:${s.totalTasks ? ((s.failed + s.blocked) / s.totalTasks * 100).toFixed(1) : 0}%"></div>
          <div class="pb-ready" style="width:${s.totalTasks ? (s.ready / s.totalTasks * 100).toFixed(1) : 0}%"></div>
        </div>
        <div style="display:flex;justify-content:space-between;font-family:var(--font-mono);font-size:10.5px;color:var(--text-dim);">
          <span>${s.completed}/${s.totalTasks}</span>
          <span title="历史累计 Token（四端去重）">${Ico.svg('target', 10)} ${fmtTok(s.historicalTotalTokens)}</span>
          <span style="color:var(--orange)" title="返工与同步环节 Token 占比">${Ico.svg('flame', 10)} ${s.reworkTokensPct}%</span>
        </div>
        <button id="narrow-open-tab" class="narrow-cta" type="button">
          ${Ico.svg('maximize', 13)}<span>在主标签页展开</span>
        </button>
      </div>

      <div class="narrow-card">
        <div class="section-title"><span>Spec 进度</span><span>${dash.specs.length}</span></div>
        ${dash.specs.map((sp) => {
          const c = sp.counts
          return `
            <div class="roadmap-row" data-n-open-spec="${esc(sp.specKey)}">
              <div class="roadmap-head">
                <span class="roadmap-name"><span class="dot-sm" style="background:${esc(sp.color)}"></span>${esc(sp.shortLabel)}</span>
                <span class="roadmap-cnt">${c.completed}/${c.total}</span>
              </div>
              <div class="prog-bar">
                <div class="pb-done" style="width:${c.total ? (c.completed / c.total * 100).toFixed(1) : 0}%"></div>
                <div class="pb-prog" style="width:${c.total ? (c.inProgress / c.total * 100).toFixed(1) : 0}%"></div>
                <div class="pb-bad" style="width:${c.total ? ((c.failed + c.blocked) / c.total * 100).toFixed(1) : 0}%"></div>
                <div class="pb-ready" style="width:${c.total ? (c.ready / c.total * 100).toFixed(1) : 0}%"></div>
              </div>
            </div>
          `
        }).join('')}
      </div>

      <div class="narrow-card">
        <div class="section-title"><span>告警与待人工</span><span class="tag ${dash.alerts.length ? 'tag-failed' : 'tag-completed'}">${dash.alerts.length}</span></div>
        ${dash.alerts.slice(0, 10).map((a) => `
          <div class="alert-row sev-${a.severity}" data-n-alert="${esc(a.id)}" title="${esc(a.tooltip)}">
            <span class="st-ico-${a.severity === 'P0' ? 'failed' : a.severity === 'P1' ? 'ready' : 'pending'}">${Ico.svg(alertIcon(a.kind), 11)}</span>
            <span class="alert-anchor">${esc(a.anchor)}</span>
            <span class="alert-text">${esc(a.summary)}</span>
          </div>
        `).join('') || '<div class="empty-state" style="padding:8px;">暂无告警</div>'}
      </div>
    `

    const nSel = $('narrow-bot-select')
    if (nSel) nSel.addEventListener('change', () => {
      state.botName = nSel.value
      state.mode = 'spec'
      loadDashboard(false)
    })
    $('narrow-open-tab').addEventListener('click', () => openFullTab({ mode: getDashboardMode(), botName: state.botName || undefined, runId: getActiveRunId() || undefined }))
    el.querySelectorAll('[data-n-open-spec]').forEach((row) => {
      row.addEventListener('click', () => openFullTab({ mode: 'spec', botName: state.botName || undefined, specKey: row.dataset.nOpenSpec }))
    })
    el.querySelectorAll('[data-n-alert]').forEach((row) => {
      row.addEventListener('click', () => {
        const a = dash.alerts.find((x) => x.id === row.dataset.nAlert)
        if (a) openFullTab({ mode: getDashboardMode(), botName: state.botName || undefined, runId: getActiveRunId() || undefined, specKey: a.specKey })
      })
    })
  }

  async function openFullTab(focus) {
    try {
      const res = await rpc('nav.openTab', focus)
      showToast(res?.message || (res?.ok ? '已在主标签页展开' : '展开失败'))
    } catch {
      showToast('预览模式无法打开宿主标签页')
    }
  }

  function renderAll() {
    $('loading-screen').classList.add('hidden')
    const narrow = isNarrow()
    $('wide-shell').classList.toggle('hidden', narrow)
    $('narrow-shell').classList.toggle('hidden', !narrow)
    if (narrow) {
      renderNarrowView()
      return
    }
    const isTimeline = state.mode === 'timeline'
    const canvasToolbar = document.querySelector('.canvas-toolbar')
    const centerSplit = document.querySelector('.center-split')
    if (canvasToolbar) canvasToolbar.classList.toggle('hidden', isTimeline)
    if (centerSplit) centerSplit.classList.toggle('hidden', isTimeline)
    $('timeline-pane').classList.toggle('hidden', !isTimeline)
    applyRailState()
    renderTopbar()
    if (isTimeline) {
      renderTimeline()
    } else {
      renderSpecTabs()
      renderSwimlanes()
      renderStepPane()
    }
    renderLeftRail()
    renderRightRail()
  }

  async function loadDashboard(forceRefresh) {
    try {
      const reqMode = getDashboardMode()
      const reqRunId = reqMode === 'run' ? getActiveRunId() : null
      const dash = await rpc('dashboard.load', {
        mode: reqMode,
        botName: state.botName || undefined,
        runId: reqRunId || undefined,
        forceRefresh: Boolean(forceRefresh)
      })
      state.dashboard = dash
      if (!state.selectedSpecKey && dash.specs.length > 0) {
        state.selectedKind = 'spec'
        state.selectedSpecKey = dash.specs[0].specKey
      }
      if (state.mode === 'timeline') {
        await loadTimeline()
      }
      renderAll()
    } catch (err) {
      $('loading-text').textContent = `加载失败：${err?.message || err}`
    }
  }

  function applySyncPatch(patch) {
    if (!patch || !state.dashboard) return
    if (patch.reloadRequired) {
      loadDashboard(false)
      return
    }
    state.dashboard.freshness = patch.freshness
    if (patch.summary) state.dashboard.summary = patch.summary
    if (patch.changedAlerts) state.dashboard.alerts = patch.changedAlerts
    if (Array.isArray(patch.changedNodes)) {
      for (const u of patch.changedNodes) {
        const n = findNode(u.specKey, u.nodeId)
        if (!n) continue
        n.status = u.status
        n.localState = u.localState
        n.agentState = u.agentState
        n.workspaceId = u.workspaceId
        n.terminalId = u.terminalId
        n.flags = u.flags
        n.currentStepCount = u.currentStepCount
        n.historyStepCount = u.historyStepCount
        n.tokens = u.tokens
      }
    }
    renderAll()
    if (state.mode === 'timeline') {
      loadTimeline().then(() => {
        if (state.mode === 'timeline') {
          renderTimeline()
          renderLeftRail()
        }
      })
    }
  }

  function wireGlobalEvents() {
    $('bot-select').addEventListener('change', (e) => {
      state.botName = e.target.value
      state.selectedSpecKey = null
      state.selectedNodeId = null
      state.stepPaneOpen = false
      if (state.mode === 'timeline') {
        state.timelineRunId = null
        state.timeline = null
        state.specFilter = 'all'
      }
      loadDashboard(false)
    })
    $('run-select').addEventListener('change', (e) => {
      if (state.mode === 'timeline') {
        state.timelineRunId = e.target.value || null
        state.timeline = null
        state.selectedSpecKey = null
        state.selectedNodeId = null
        state.stepPaneOpen = false
        loadDashboard(false)
        return
      }
      state.runId = e.target.value
      state.selectedSpecKey = null
      state.selectedNodeId = null
      state.stepPaneOpen = false
      loadDashboard(false)
    })
    $('mode-spec').addEventListener('click', () => {
      if (state.mode === 'spec') return
      state.mode = 'spec'
      state.timelineRunId = null
      state.selectedSpecKey = null
      state.selectedNodeId = null
      state.stepPaneOpen = false
      loadDashboard(false)
    })
    $('mode-run').addEventListener('click', () => {
      if (state.mode === 'run') return
      state.mode = 'run'
      state.timelineRunId = null
      state.selectedSpecKey = null
      state.selectedNodeId = null
      state.stepPaneOpen = false
      loadDashboard(false)
    })
    $('mode-timeline').addEventListener('click', () => {
      if (state.mode === 'timeline') return
      state.mode = 'timeline'
      state.timelineRunId = null
      state.timeline = null
      state.specFilter = 'all'
      state.selectedSpecKey = null
      state.selectedNodeId = null
      state.stepPaneOpen = false
      loadDashboard(false)
    })
    $('search-input').addEventListener('input', (e) => {
      state.search = e.target.value.trim()
      renderCenterPane()
    })
    $('btn-only-anom').addEventListener('click', (e) => {
      state.onlyAnom = !state.onlyAnom
      e.currentTarget.classList.toggle('active', state.onlyAnom)
      renderCenterPane()
    })
    $('btn-toggle-fold').addEventListener('click', () => {
      state.allUnfolded = !state.allUnfolded
      if (!state.allUnfolded) state.unfoldedSpecs = {}
      renderTopbar()
      renderSwimlanes()
    })
    $('btn-toggle-steps').addEventListener('click', () => {
      if (state.stepPaneOpen) {
        state.stepPaneOpen = false
      } else if (state.selectedSpecKey && state.selectedNodeId) {
        state.stepPaneOpen = true
      } else {
        const sp = findSpec(state.selectedSpecKey) || state.dashboard?.specs?.[0]
        const first = sp?.nodes?.find((n) => n.currentStepCount > 0 || n.historyStepCount > 0) || sp?.nodes?.[0]
        if (sp && first) {
          selectSubTask(sp.specKey, first.id)
          return
        }
      }
      renderTopbar()
      renderSwimlanes()
      renderStepPane()
    })
    $('btn-refresh').addEventListener('click', async () => {
      if (state.refreshing) return
      state.refreshing = true
      renderTopbar()
      try {
        await rpc('sync.refresh', {
          scope: 'all',
          mode: getDashboardMode(),
          botName: state.botName || undefined,
          runId: getActiveRunId() || undefined
        })
        await loadDashboard(false)
        showToast('已完成本地与 GitHub 全量同步')
      } catch {
        showToast('刷新失败')
      } finally {
        state.refreshing = false
        renderTopbar()
      }
    })
    $('btn-toggle-left').addEventListener('click', () => { state.leftCollapsed = !state.leftCollapsed; applyRailState(); savePrefs() })
    $('btn-toggle-right').addEventListener('click', () => { state.rightCollapsed = !state.rightCollapsed; applyRailState(); savePrefs() })
    $('edge-restore-left').addEventListener('click', () => { state.leftCollapsed = false; applyRailState(); savePrefs() })
    $('edge-restore-right').addEventListener('click', () => { state.rightCollapsed = false; applyRailState(); savePrefs() })
    $('btn-theme').addEventListener('click', () => { applyTheme(state.theme === 'dark' ? 'light' : 'dark'); savePrefs() })
    $('btn-open-tab').addEventListener('click', () => openFullTab({ mode: getDashboardMode(), botName: state.botName || undefined, runId: getActiveRunId() || undefined }))

    // Settings popover
    $('btn-settings').addEventListener('click', async () => {
      const pop = $('settings-popover')
      pop.classList.toggle('hidden')
      if (!pop.classList.contains('hidden')) {
        try {
          const s = await rpc('settings.get')
          state.settings = s
          $('set-repo-map').value = JSON.stringify(s.botRepoMap || {}, null, 2)
          $('set-rework-re').value = s.reworkPattern || ''
          $('set-turns').value = s.highTurnsThreshold || 80
          $('set-gh-interval').value = s.githubRefreshIntervalMin || 5
        } catch {
          showToast('无法读取设置')
        }
      }
    })
    $('btn-close-settings').addEventListener('click', () => $('settings-popover').classList.add('hidden'))
    $('btn-save-settings').addEventListener('click', async () => {
      let botRepoMap = {}
      try {
        const parsed = JSON.parse($('set-repo-map').value || '{}')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) botRepoMap = parsed
      } catch {
        showToast('Bot → Repo 映射 JSON 格式无效')
        return
      }
      try {
        await rpc('settings.update', {
          botRepoMap,
          reworkPattern: $('set-rework-re').value.trim(),
          highTurnsThreshold: Number($('set-turns').value) || 80,
          githubRefreshIntervalMin: Number($('set-gh-interval').value) || 5
        })
        $('settings-popover').classList.add('hidden')
        showToast('设置已保存，正在重算…')
        loadDashboard(true)
      } catch {
        showToast('保存设置失败')
      }
    })

    // Keyboard shortcuts: [ toggles left rail, ] toggles right rail
    window.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (e.key === '[') { state.leftCollapsed = !state.leftCollapsed; applyRailState(); savePrefs() }
      if (e.key === ']') { state.rightCollapsed = !state.rightCollapsed; applyRailState(); savePrefs() }
    })

    let resizeTimer = null
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => renderAll(), 100)
    })

    // 中栏宽度变化（窗口缩放 / 左右栏折叠）会切换上下布局并移动卡片，需重绘泳道连线；
    // 时间轴视角下还需按新的可视宽度重算时间刻度。
    const colCenter = document.querySelector('.col-center')
    if (colCenter && typeof ResizeObserver !== 'undefined') {
      let edgeRaf = 0
      let tlResizeTimer = null
      new ResizeObserver(() => {
        cancelAnimationFrame(edgeRaf)
        edgeRaf = requestAnimationFrame(drawAllSpecEdges)
        if (state.mode === 'timeline') {
          clearTimeout(tlResizeTimer)
          tlResizeTimer = setTimeout(() => {
            if (state.mode === 'timeline') renderTimeline()
          }, 60)
        }
      }).observe(colCenter)
    }

    window.addEventListener('pagehide', () => {
      if (orca?.plugin) orca.plugin.request('panel.bye', {}).catch(() => undefined)
    })
  }

  async function boot() {
    initChromeIcons()
    wireGlobalEvents()

    if (previewData) {
      if (previewData.prefs) {
        if (previewData.prefs.theme) applyTheme(previewData.prefs.theme)
        if (typeof previewData.prefs.leftCollapsed === 'boolean') state.leftCollapsed = previewData.prefs.leftCollapsed
        if (typeof previewData.prefs.rightCollapsed === 'boolean') state.rightCollapsed = previewData.prefs.rightCollapsed
      }
      state.projects = previewData.projects || null
      state.dashboard = previewData.dashboard
      state.botName = previewData.dashboard?.botName || null
      if (previewData.steps) {
        state.stepsPayload = previewData.steps
        state.stepPaneOpen = true
        state.selectedKind = 'node'
        state.selectedSpecKey = previewData.focusSpecKey || previewData.steps.specKey
        state.selectedNodeId = previewData.focusNodeId || (previewData.steps.issueNumber ? `gh-${previewData.steps.issueNumber}` : null)
      } else if (previewData.dashboard?.specs?.[0]) {
        state.selectedKind = 'spec'
        state.selectedSpecKey = previewData.dashboard.specs[0].specKey
      }
      if (previewData.timeline) {
        state.timeline = previewData.timeline
        state.mode = 'timeline'
        state.timelineRange = previewData.timeline.range || 'all'
      }
      renderAll()
      return
    }

    if (orca?.storage) {
      try {
        const prefs = await orca.storage.get(PREFS_KEY)
        if (prefs && typeof prefs === 'object') {
          if (prefs.theme) applyTheme(prefs.theme)
          if (typeof prefs.leftCollapsed === 'boolean') state.leftCollapsed = prefs.leftCollapsed
          if (typeof prefs.rightCollapsed === 'boolean') state.rightCollapsed = prefs.rightCollapsed
        }
      } catch {
        // default dark + expanded rails
      }
    }

    state.isEditorSurface = Boolean(orca?.document)
    if (orca?.document?.get) {
      orca.document.get().catch(() => undefined)
    }
    if (orca?.plugin?.on) {
      orca.plugin.on('sync.patch', applySyncPatch)
    }

    let pendingFocus = null
    try {
      const hello = await rpc('panel.hello', { surface: state.isEditorSurface ? 'editor' : 'panel' })
      pendingFocus = hello?.pendingFocus || null
    } catch {
      // continue loading
    }

    try {
      const projects = await rpc('projects.list')
      state.projects = projects
      state.botName = pendingFocus?.botName || projects?.defaultBotName || null
      if (pendingFocus?.mode) state.mode = pendingFocus.mode
      if (pendingFocus?.runId) state.runId = pendingFocus.runId
    } catch {
      // continue with default
    }

    await loadDashboard(false)
    if (pendingFocus?.specKey && pendingFocus?.issueNumber) {
      jumpToNode(pendingFocus.specKey, `gh-${pendingFocus.issueNumber}`)
    } else if (pendingFocus?.specKey) {
      state.selectedKind = 'spec'
      state.selectedSpecKey = pendingFocus.specKey
      renderLeftRail()
    }

    // Keep the "now" line and ongoing durations fresh while the timeline view is open.
    setInterval(() => {
      if (state.mode === 'timeline' && !document.hidden && !state.timelineLoading) {
        loadTimeline().then(() => {
          if (state.mode === 'timeline') renderTimeline()
        })
      }
    }, 60000)
  }

  boot()
})()
