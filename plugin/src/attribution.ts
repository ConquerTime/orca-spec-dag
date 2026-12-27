import type { DiscoveredSpec, RawBotItem, RawWorktree } from './discovery.ts'
import type { LocalDispatchRecord, LocalRunsBundle, LocalTaskRecord } from './localOrchestration.ts'
import { restrictedBundle } from './collaborationSource.ts'
import type { DispatchAttribution, ItemCoverage } from './protocol.ts'

export function forSpec(bundle: LocalRunsBundle, key: string): LocalRunsBundle {
  return bundle.bySpec?.get(key) ?? bundle
}

// 业务票与编排来源独立。标题前缀和工作树同时指向外部票时，不再回退到说明里的引用。
function corroboratedIssue(title: string, name: string | null): number | null {
  const lead = /^\s*#?(\d{1,6})\s*[·:：—-]/.exec(title)
  if (!lead || !name) return null
  return name.split(/[\/_-]/).includes(lead[1]) ? Number(lead[1]) : null
}

export function businessIssue(
  task: LocalTaskRecord, dispatches: LocalDispatchRecord[], children: Set<number>,
  prIssues: Map<number, number[]>, parent: number | null
): number[] {
  if (!children.size) return []
  const candidates = new Set<number>()
  const unique = () => {
    const [n] = candidates
    return candidates.size === 1 && children.has(n) && n !== parent ? [n] : []
  }
  for (const d of dispatches) {
    const a = d.attribution
    if (a?.issue && a.issue !== parent) candidates.add(a.issue)
    if (a?.pr) for (const n of prIssues.get(a.pr) ?? []) candidates.add(n)
  }
  if (candidates.size) return unique()
  for (const d of dispatches) {
    const hint = corroboratedIssue(task.title, d.worktreeName)
    if (hint) candidates.add(hint)
  }
  if (candidates.size) return unique()
  const add = (n: number) => { if (n !== parent && children.has(n)) candidates.add(n) }
  for (const m of task.title.matchAll(/#(\d{1,6})\b/g)) add(Number(m[1]))
  const lead = /^\s*(\d{1,6}(?:\s*[+/&,、]\s*\d{1,6})*)\s*[·:：—-]/.exec(task.title)
  if (lead) for (const n of lead[1].split(/[+/&,、]/)) add(Number(n))
  if (candidates.size) return unique()
  for (const d of dispatches) {
    for (const n of d.worktreeName?.split(/[\/_-]/) ?? []) if (/^\d{2,6}$/.test(n)) add(Number(n))
  }
  if (candidates.size) return unique()
  for (const pr of task.resultPrNumbers) for (const n of prIssues.get(pr) ?? []) add(n)
  if (candidates.size) return unique()
  for (const m of task.specHint.slice(0, 400).matchAll(/#(\d{1,6})\b/g)) add(Number(m[1]))
  return unique()
}

// 只在同一 Bot 的本机目录中解析 UID。原始 UID 和工作区路径不进入面板或索引。
export function attributeItems(
  source: LocalRunsBundle, items: RawBotItem[], specs: DiscoveredSpec[], worktrees: RawWorktree[]
): LocalRunsBundle {
  const numbers = new Map<string, number>()
  const links = new Map<string, Set<number>>()
  for (const item of items) {
    if (item.uid) numbers.set('bot-item:' + item.uid, item.number)
    for (const link of item.links ?? []) {
      if (link.kind !== 'dispatch' || !link.ref) continue
      const id = link.ref.trim()
      const set = links.get(id) ?? new Set<number>()
      set.add(item.number)
      links.set(id, set)
    }
  }
  const byId = new Map(source.allDispatches.map(d => [d.dispatchId, d]))
  const tasks = new Map([...source.tasksByRun.values()].flat().map(t => [t.id, t]))
  const work = new Map(worktrees.map(w => [w.id, w]))
  const visiting = new Set<string>()
  type Owner = Pick<DispatchAttribution, 'item' | 'basis'>
  const unknown: Owner = { item: null, basis: 'unknown' }
  const conflict: Owner = { item: null, basis: 'conflict' }
  const memo = new Map<string, Owner>()

  function resolve(d: LocalDispatchRecord): Owner {
    const id = d.dispatchId
    if (visiting.has(id) || visiting.size >= 512) return conflict
    const hit = memo.get(id)
    if (hit) return hit
    visiting.add(id)
    const owner = lookup(d)
    visiting.delete(id)
    memo.set(id, owner)
    return owner
  }

  function lookup(d: LocalDispatchRecord): Owner {
    const linked = links.get(d.dispatchId)
    const direct = d.originRef ? numbers.get(d.originRef) : undefined
    if (linked && (linked.size > 1 || (d.originRef && (!direct || !linked.has(direct))))) return conflict
    if (d.originRef) return direct ? { item: direct, basis: 'origin' } : unknown
    if (linked) return { item: [...linked][0], basis: 'link' }
    const prior = new Set<number>()
    for (const id of [d.retryOfDispatchId, d.followUpOfDispatchId, d.creatorDispatchId]) {
      if (!id) continue
      const p = byId.get(id)
      if (!p || p.runId !== d.runId) return unknown
      if (id === d.creatorDispatchId && id !== d.retryOfDispatchId && id !== d.followUpOfDispatchId &&
          tasks.get(d.taskId)?.parentId !== p.taskId) return unknown
      const owner = resolve(p)
      if (owner.item == null) return owner
      prior.add(owner.item)
    }
    if (prior.size > 1) return conflict
    return prior.size ? { item: [...prior][0], basis: 'inherited' } : unknown
  }

  const lanes = new Map<string, DiscoveredSpec[]>()
  for (const spec of specs) {
    for (const rid of new Set([spec.currentRunId, ...spec.historicalRunIds])) {
      if (rid) lanes.set(rid, [...(lanes.get(rid) ?? []), spec])
    }
  }
  const mixedRuns = new Set<string>()
  const attributed: LocalDispatchRecord[] = []
  for (const rid of source.runs.keys()) {
    const ds = source.dispatchesByRun.get(rid) ?? []
    const candidates = lanes.get(rid) ?? []
    const sole = candidates.length === 1 ? candidates[0] : null
    const owners = new Set(ds.map(d => resolve(d).item).filter(x => x !== null))
    // 旧库没有原生来源时只允许单需求 Run 兼容，明确标为推断。
    const legacy = sole && (source.hasOriginColumn === false || sole.itemNumber === null) &&
      !ds.some(d => d.originRef) && [...owners].every(n => n === sole.itemNumber)
    for (const d of ds) {
      let owner = resolve(d)
      const chain = [d.retryOfDispatchId, d.followUpOfDispatchId, d.creatorDispatchId]
      if (legacy && owner.basis === 'unknown' && chain.every(id => !id || byId.get(id)?.runId === rid)) {
        owner = { item: sole.itemNumber, basis: 'run' }
      }
      if (owner.item == null && owner.basis !== 'run') mixedRuns.add(rid)
      const tree = work.get(d.worktreeId ?? '')
      const hint = corroboratedIssue(tasks.get(d.taskId)?.title ?? '', d.worktreeName)
      const attribution = {
        ...owner, issue: tree?.linkedIssue ?? null, pr: tree?.linkedPR ?? null,
        ...(hint && !tree?.linkedIssue ? { inferredIssue: hint } : {})
      }
      attributed.push({ ...d, attribution })
    }
    if (owners.size > 1 || candidates.length > 1 ||
        (sole && [...owners].some(n => n !== sole.itemNumber))) mixedRuns.add(rid)
  }

  source = restrictedBundle({ ...source, allDispatches: attributed, mixedRuns }, new Set(byId.keys()), new Set(source.runs.keys()))
  const bySpec = new Map<string, LocalRunsBundle>()
  const included = new Set<string>()
  for (const spec of specs) {
    const ids = new Set<string>()
    const coverage: ItemCoverage = { origin: 0, link: 0, inherited: 0, run: 0, other: 0, pending: 0 }
    const runIds = new Set([spec.currentRunId, ...spec.historicalRunIds].filter((id): id is string => !!id))
    for (const rid of runIds) {
      for (const d of source.dispatchesByRun.get(rid) ?? []) {
        const a = d.attribution!
        if (a.basis === 'unknown' || a.basis === 'conflict') coverage.pending++
        else if (a.item !== spec.itemNumber) coverage.other++
        else {
          coverage[a.basis]++
          ids.add(d.dispatchId)
          included.add(d.dispatchId)
        }
      }
    }
    const view = restrictedBundle(source, ids, runIds)
    view.coverage = coverage
    bySpec.set(spec.specKey, view)
  }
  return { ...restrictedBundle(source, included, new Set(source.runs.keys())), bySpec, mixedRuns }
}
