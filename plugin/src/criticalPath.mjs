// Dependency-constrained critical path and slack analysis (METRICS §2.2).
// Pure deterministic input: every node carries its own execution duration and
// measured envelope; no estimates are invented for missing timestamps.
import { round1 } from './stats.mjs';
function finiteNumber(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function topologicalOrder(ids, depsById, succsById) {
    const inDeg = new Map();
    for (const id of ids)
        inDeg.set(id, (depsById.get(id) ?? []).length);
    const queue = ids.filter((id) => (inDeg.get(id) ?? 0) === 0);
    const order = [];
    while (queue.length > 0) {
        const u = queue.shift();
        order.push(u);
        for (const v of succsById.get(u) ?? []) {
            const next = (inDeg.get(v) ?? 1) - 1;
            inDeg.set(v, next);
            if (next === 0)
                queue.push(v);
        }
    }
    return order.length === ids.length ? order : [];
}
function forwardPathLength(nodes, order, zeroId) {
    const ef = new Map();
    let maxEf = 0;
    for (const id of order) {
        const n = nodes.get(id);
        const weight = id === zeroId ? 0 : n.durationSec;
        let es = 0;
        for (const p of n.deps) {
            const pef = ef.get(p) ?? 0;
            if (pef > es)
                es = pef;
        }
        const finish = es + weight;
        ef.set(id, finish);
        if (finish > maxEf)
            maxEf = finish;
    }
    return maxEf;
}
export function computeCriticalPath(input) {
    const asOfRaw = finiteNumber(input.asOf);
    const asOf = asOfRaw === null ? Math.round(Date.now() / 1000) : Math.round(asOfRaw);
    const gaps = [];
    const idOrder = [];
    const rawById = new Map();
    const inputNodes = input.nodes ?? [];
    const idSet = new Set(inputNodes.map((x) => x.id));
    for (const n of inputNodes) {
        if (!n || rawById.has(n.id))
            continue;
        const rawRefs = [];
        for (const ref of [...(n.deps ?? []), ...(n.missingDeps ?? [])]) {
            if (ref && !rawRefs.includes(ref))
                rawRefs.push(ref);
        }
        const selfDep = rawRefs.includes(n.id);
        const unknownDeps = rawRefs.filter((ref) => ref !== n.id && !idSet.has(ref));
        const knownDeps = rawRefs.filter((ref) => ref !== n.id && idSet.has(ref));
        const externalDeps = [];
        for (const ref of n.externalDeps ?? []) {
            if (ref && !externalDeps.includes(ref))
                externalDeps.push(ref);
        }
        const start = finiteNumber(n.startSec);
        const endRaw = finiteNumber(n.endSec);
        let anomalous = Boolean(n.anomalous);
        let end = endRaw;
        if (start !== null && endRaw !== null && endRaw < start) {
            anomalous = true;
            end = null;
        }
        if (endRaw !== null && start === null)
            end = null;
        const durationRaw = finiteNumber(n.durationSec);
        const durationSec = durationRaw !== null && durationRaw >= 0 && !anomalous ? durationRaw : null;
        rawById.set(n.id, {
            id: n.id,
            label: n.label || n.id,
            title: n.title || '',
            knownDeps,
            unknownDeps,
            selfDep,
            externalDeps,
            durationSec,
            startSec: start,
            endSec: end,
            ongoing: Boolean(n.ongoing),
            anomalous
        });
        idOrder.push(n.id);
    }
    if (idOrder.length === 0) {
        return {
            status: 'unavailable',
            provisional: false,
            pathLengthSec: null,
            measuredElapsedSec: null,
            unexplainedGapSec: null,
            criticalNodeIds: [],
            criticalPaths: [],
            nodes: [],
            slackByNode: {},
            excludedNodeIds: [],
            parallelCandidates: [],
            gaps: [],
            asOf
        };
    }
    const dependents = new Map();
    for (const id of idOrder)
        dependents.set(id, []);
    for (const id of idOrder) {
        for (const dep of rawById.get(id).knownDeps) {
            dependents.get(dep).push(id);
        }
    }
    const excluded = new Set();
    const excludeSeeds = [];
    const addSeed = (id) => {
        if (excluded.has(id))
            return;
        excluded.add(id);
        excludeSeeds.push(id);
    };
    for (const id of idOrder) {
        const n = rawById.get(id);
        if (n.anomalous) {
            addSeed(id);
            gaps.push({
                kind: 'anomalous_time',
                nodeIds: [id],
                message: `${n.label} 时间戳异常（缺失或逆序），不参与关键路径`
            });
        }
        else if (n.durationSec === null) {
            addSeed(id);
            gaps.push({
                kind: 'missing_duration',
                nodeIds: [id],
                message: `${n.label} 缺少有效执行时长，未参与关键路径计算`
            });
        }
        if (n.unknownDeps.length > 0) {
            addSeed(id);
            gaps.push({
                kind: 'missing_dependency',
                nodeIds: [id],
                message: `${n.label} 的前置依赖缺失：${n.unknownDeps.join('、')}；仅计算已有依据的上游链路`
            });
        }
        if (n.externalDeps.length > 0) {
            gaps.push({
                kind: 'external_dependency',
                nodeIds: [id],
                message: `${n.label} 存在泳道外前置：${n.externalDeps.join('、')}；关键路径仅覆盖本泳道本地依赖`
            });
        }
    }
    // Find nodes participating in any cycle (including self-dependency).
    const cyclic = new Set();
    for (const id of idOrder) {
        const n = rawById.get(id);
        if (n.selfDep) {
            cyclic.add(id);
            continue;
        }
        const stack = [...n.knownDeps];
        const seen = new Set();
        while (stack.length > 0) {
            const cur = stack.pop();
            if (cur === id) {
                cyclic.add(id);
                break;
            }
            if (seen.has(cur))
                continue;
            seen.add(cur);
            const cn = rawById.get(cur);
            if (cn)
                for (const d of cn.knownDeps)
                    stack.push(d);
        }
    }
    if (cyclic.size > 0) {
        const cycleIds = idOrder.filter((id) => cyclic.has(id));
        for (const id of cycleIds)
            addSeed(id);
        gaps.push({
            kind: 'cycle',
            nodeIds: cycleIds,
            message: `依赖存在环路（${cycleIds.map((id) => rawById.get(id).label).join('、')}），环路及其下游不参与关键路径`
        });
    }
    const propagateExclusions = () => {
        while (excludeSeeds.length > 0) {
            const cur = excludeSeeds.shift();
            for (const dep of dependents.get(cur) ?? []) {
                if (excluded.has(dep))
                    continue;
                excluded.add(dep);
                excludeSeeds.push(dep);
            }
        }
    };
    propagateExclusions();
    // Time conflict: declared finish-to-start edge overlaps in measured timestamps.
    const conflictSeeds = [];
    for (const id of idOrder) {
        if (excluded.has(id))
            continue;
        const v = rawById.get(id);
        if (v.startSec === null || v.endSec === null)
            continue;
        for (const dep of v.knownDeps) {
            if (excluded.has(dep))
                continue;
            const u = rawById.get(dep);
            if (u.startSec === null || u.endSec === null)
                continue;
            if (v.startSec < u.endSec - 0.0001) {
                conflictSeeds.push(id);
                gaps.push({
                    kind: 'time_conflict',
                    nodeIds: [dep, id],
                    message: `${v.label} 在 ${u.label} 结束前已开始，依赖与实测时间冲突；仅保留冲突前可解释链路`
                });
            }
        }
    }
    if (conflictSeeds.length > 0) {
        for (const id of conflictSeeds)
            addSeed(id);
        propagateExclusions();
    }
    const remainingIds = idOrder.filter((id) => !excluded.has(id));
    // Build the explainable DAG (all predecessors of a remaining node are remaining).
    let activeIds = remainingIds.slice();
    let prepared = new Map();
    let depsById = new Map();
    let succsById = new Map();
    let order = [];
    for (let attempt = 0; attempt < 4; attempt++) {
        prepared = new Map();
        depsById = new Map();
        succsById = new Map();
        for (const id of activeIds) {
            const raw = rawById.get(id);
            prepared.set(id, {
                id,
                label: raw.label,
                title: raw.title,
                deps: raw.knownDeps.filter((d) => activeIds.includes(d)),
                succs: [],
                durationSec: raw.durationSec,
                ongoing: raw.ongoing
            });
            depsById.set(id, []);
            succsById.set(id, []);
        }
        for (const id of activeIds) {
            const node = prepared.get(id);
            for (const dep of node.deps) {
                if (!prepared.has(dep))
                    continue;
                depsById.get(id).push(dep);
                prepared.get(dep).succs.push(id);
            }
        }
        for (const id of activeIds) {
            succsById.set(id, prepared.get(id).succs);
        }
        order = topologicalOrder(activeIds, depsById, succsById);
        if (order.length === activeIds.length)
            break;
        const placed = new Set(order);
        const leftover = activeIds.filter((id) => !placed.has(id));
        for (const id of leftover) {
            excluded.add(id);
            addSeed(id);
        }
        gaps.push({
            kind: 'cycle',
            nodeIds: leftover,
            message: `依赖存在环路（${leftover.map((id) => rawById.get(id).label).join('、')}），相关节点不参与关键路径`
        });
        propagateExclusions();
        activeIds = activeIds.filter((id) => !excluded.has(id));
    }
    const pathLength = order.length > 0 ? forwardPathLength(prepared, order, null) : 0;
    const esMap = new Map();
    const efMap = new Map();
    for (const id of order) {
        const node = prepared.get(id);
        let es = 0;
        for (const p of node.deps) {
            const pef = efMap.get(p) ?? 0;
            if (pef > es)
                es = pef;
        }
        esMap.set(id, es);
        efMap.set(id, es + node.durationSec);
    }
    const lfMap = new Map();
    const lsMap = new Map();
    for (let i = order.length - 1; i >= 0; i--) {
        const id = order[i];
        const node = prepared.get(id);
        let lf = pathLength;
        if (node.succs.length > 0) {
            let minSuccLs = Number.POSITIVE_INFINITY;
            for (const s of node.succs) {
                const sls = lsMap.get(s);
                if (sls !== undefined && sls < minSuccLs)
                    minSuccLs = sls;
            }
            if (Number.isFinite(minSuccLs))
                lf = minSuccLs;
        }
        lfMap.set(id, lf);
        lsMap.set(id, lf - node.durationSec);
    }
    const slackRaw = new Map();
    for (const id of order) {
        const raw = Math.max(0, (lsMap.get(id) ?? 0) - (esMap.get(id) ?? 0));
        slackRaw.set(id, round1(raw));
    }
    const isCritical = (id) => (slackRaw.get(id) ?? 1) === 0;
    const criticalNodeIds = order.filter(isCritical);
    const criticalSet = new Set(criticalNodeIds);
    // Enumerate every zero-slack chain from critical sources to critical sinks.
    const tightSuccs = new Map();
    const hasCriticalPred = new Set();
    for (const id of criticalNodeIds)
        tightSuccs.set(id, []);
    for (const id of criticalNodeIds) {
        for (const s of prepared.get(id).succs) {
            if (!criticalSet.has(s))
                continue;
            if (Math.abs((efMap.get(id) ?? 0) - (esMap.get(s) ?? 0)) < 0.001) {
                tightSuccs.get(id).push(s);
                hasCriticalPred.add(s);
            }
        }
    }
    const criticalSources = criticalNodeIds.filter((id) => !hasCriticalPred.has(id));
    const criticalPaths = [];
    const maxPaths = 64;
    const walk = (path) => {
        if (criticalPaths.length >= maxPaths)
            return;
        const last = path[path.length - 1];
        const nexts = tightSuccs.get(last) ?? [];
        if (nexts.length === 0) {
            criticalPaths.push(path);
            return;
        }
        for (const s of nexts) {
            if (path.includes(s))
                continue;
            walk([...path, s]);
        }
    };
    for (const src of criticalSources)
        walk([src]);
    criticalPaths.sort((a, b) => a.join('\u0000').localeCompare(b.join('\u0000')));
    const entries = order.map((id) => {
        const node = prepared.get(id);
        const zeroed = forwardPathLength(prepared, order, id);
        return {
            nodeId: id,
            label: node.label,
            title: node.title,
            critical: criticalSet.has(id),
            durationSec: round1(node.durationSec),
            earliestStartSec: round1(esMap.get(id) ?? 0),
            earliestFinishSec: round1(efMap.get(id) ?? 0),
            latestStartSec: round1(lsMap.get(id) ?? 0),
            latestFinishSec: round1(lfMap.get(id) ?? 0),
            slackSec: round1(slackRaw.get(id) ?? 0),
            impactSec: Math.max(0, round1(pathLength - zeroed))
        };
    });
    entries.sort((a, b) => {
        if (a.critical !== b.critical)
            return a.critical ? -1 : 1;
        if (a.impactSec !== b.impactSec)
            return b.impactSec - a.impactSec;
        if (a.durationSec !== b.durationSec)
            return b.durationSec - a.durationSec;
        if (a.earliestStartSec !== b.earliestStartSec)
            return a.earliestStartSec - b.earliestStartSec;
        return a.nodeId.localeCompare(b.nodeId);
    });
    const slackByNode = {};
    for (const id of idOrder) {
        const slack = slackRaw.get(id);
        slackByNode[id] = slack === undefined ? null : slack;
    }
    // Parallel opportunity: independent tasks that actually ran serially.
    const reachMemo = new Map();
    const descendants = (id) => {
        const cached = reachMemo.get(id);
        if (cached)
            return cached;
        const seen = new Set();
        const stack = [...(prepared.get(id)?.succs ?? [])];
        while (stack.length > 0) {
            const cur = stack.pop();
            if (seen.has(cur))
                continue;
            seen.add(cur);
            for (const s of prepared.get(cur)?.succs ?? [])
                stack.push(s);
        }
        reachMemo.set(id, seen);
        return seen;
    };
    const related = (a, b) => descendants(a).has(b) || descendants(b).has(a);
    const parallelCandidates = [];
    for (let i = 0; i < order.length; i++) {
        const a = rawById.get(order[i]);
        if (a.startSec === null || a.endSec === null)
            continue;
        for (let j = i + 1; j < order.length; j++) {
            const b = rawById.get(order[j]);
            if (b.startSec === null || b.endSec === null)
                continue;
            if (related(a.id, b.id))
                continue;
            const aBeforeB = a.endSec <= b.startSec + 0.0001;
            const bBeforeA = b.endSec <= a.startSec + 0.0001;
            if (!aBeforeB && !bBeforeA)
                continue;
            const first = aBeforeB ? a : b;
            const second = aBeforeB ? b : a;
            const gap = round1(Math.max(0, second.startSec - first.endSec));
            parallelCandidates.push({
                beforeNodeId: first.id,
                afterNodeId: second.id,
                beforeLabel: first.label,
                afterLabel: second.label,
                gapSec: gap,
                reason: `无直接依赖边，但实测 ${first.label} 先结束、${second.label} 后开始（间隔 ${gap}s）；仅列为并行候选`
            });
        }
    }
    parallelCandidates.sort((a, b) => b.gapSec - a.gapSec ||
        a.beforeNodeId.localeCompare(b.beforeNodeId) ||
        a.afterNodeId.localeCompare(b.afterNodeId));
    // Measured elapsed comes from actual valid windows, independent of dependency shape.
    let minStart = null;
    let maxEnd = null;
    for (const n of rawById.values()) {
        if (n.anomalous || n.startSec === null || n.endSec === null)
            continue;
        minStart = minStart === null ? n.startSec : Math.min(minStart, n.startSec);
        maxEnd = maxEnd === null ? n.endSec : Math.max(maxEnd, n.endSec);
    }
    const measuredElapsedSec = minStart !== null && maxEnd !== null ? round1(Math.max(0, maxEnd - minStart)) : null;
    const unexplainedGapSec = measuredElapsedSec !== null && order.length > 0
        ? round1(measuredElapsedSec - pathLength)
        : null;
    let status;
    if (order.length === 0)
        status = 'unavailable';
    else if (excluded.size > 0 || gaps.length > 0)
        status = 'partial';
    else
        status = 'complete';
    return {
        status,
        provisional: order.some((id) => prepared.get(id)?.ongoing),
        pathLengthSec: order.length > 0 ? round1(pathLength) : null,
        measuredElapsedSec,
        unexplainedGapSec,
        criticalNodeIds,
        criticalPaths,
        nodes: entries,
        slackByNode,
        excludedNodeIds: idOrder.filter((id) => excluded.has(id)),
        parallelCandidates,
        gaps,
        asOf
    };
}
