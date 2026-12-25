// Kahn longest-path layering, cycle breaking, barycenter ordering,
// semantic SVG Bezier edge routing, and trackpad pinch-zoom / drag-pan helper.
;(() => {
  'use strict'

  function computeTopoLayers(nodeIds, edges) {
    const uniqueIds = [...new Set(nodeIds)]
    const idSet = new Set(uniqueIds)
    const preds = {}
    const succs = {}
    const inDeg = {}

    for (const id of uniqueIds) {
      preds[id] = []
      succs[id] = []
      inDeg[id] = 0
    }
    for (const e of edges) {
      const u = Array.isArray(e) ? e[0] : e.from
      const v = Array.isArray(e) ? e[1] : e.to
      if (!idSet.has(u) || !idSet.has(v) || u === v) continue
      if (!succs[u].includes(v)) {
        succs[u].push(v)
        preds[v].push(u)
        inDeg[v]++
      }
    }

    const cycleEdges = new Set()
    const placed = new Set()
    const order = []
    const layer = {}
    for (const id of uniqueIds) layer[id] = 0
    const queue = uniqueIds.filter((id) => inDeg[id] === 0)

    while (order.length < uniqueIds.length) {
      if (queue.length === 0) {
        let best = null
        let bestDeg = Infinity
        for (const id of uniqueIds) {
          if (placed.has(id)) continue
          if (inDeg[id] < bestDeg) {
            bestDeg = inDeg[id]
            best = id
          }
        }
        if (!best) break
        for (const p of preds[best]) {
          if (!placed.has(p)) cycleEdges.add(`${p}->${best}`)
        }
        queue.push(best)
      }
      const u = queue.shift()
      if (placed.has(u)) continue
      placed.add(u)
      order.push(u)
      for (const v of succs[u]) {
        if (cycleEdges.has(`${u}->${v}`) || placed.has(v)) continue
        layer[v] = Math.max(layer[v], layer[u] + 1)
        inDeg[v] = Math.max(0, inDeg[v] - 1)
        if (inDeg[v] === 0) queue.push(v)
      }
    }

    const maxL = Math.max(0, ...Object.values(layer))
    const layers = Array.from({ length: maxL + 1 }, () => [])
    for (const id of order) layers[layer[id]].push(id)

    for (let l = 1; l < layers.length; l++) {
      const prevIdx = {}
      layers[l - 1].forEach((id, i) => { prevIdx[id] = i })
      layers[l].sort((a, b) => {
        const avg = (nid) => {
          const ps = preds[nid].filter((p) => prevIdx[p] !== undefined)
          return ps.length ? ps.reduce((s, p) => s + prevIdx[p], 0) / ps.length : 999
        }
        return avg(a) - avg(b)
      })
    }

    return { layers, preds, succs, layer, cycleEdges, hasCycle: cycleEdges.size > 0 }
  }

  function layoutStepDag(stepsPayload, opts) {
    const NODE_W = (opts && opts.nodeW) || 214
    const NODE_H = (opts && opts.nodeH) || 74
    const GAP_X = (opts && opts.gapX) || 22
    const GAP_Y = (opts && opts.gapY) || 38
    const PORT_W = (opts && opts.portW) || 190
    const PORT_H = (opts && opts.portH) || 26
    const PAD_X = 24
    const PAD_Y = 18

    const nodes = stepsPayload.nodes || []
    const edges = stepsPayload.edges || []
    const extIn = stepsPayload.externalIn || []
    const extOut = stepsPayload.externalOut || []

    const topo = computeTopoLayers(nodes.map((n) => n.id), edges)
    const maxCols = Math.max(1, ...topo.layers.map((l) => l.length), extIn.length, extOut.length)
    const stageW = Math.max(420, PAD_X * 2 + maxCols * NODE_W + (maxCols - 1) * GAP_X)

    let curY = PAD_Y
    const extInPos = {}
    if (extIn.length) {
      const rowW = extIn.length * PORT_W + (extIn.length - 1) * 12
      let sx = (stageW - rowW) / 2
      for (const p of extIn) {
        extInPos[p.id] = { x: sx, y: curY, w: PORT_W, h: PORT_H }
        sx += PORT_W + 12
      }
      curY += PORT_H + 34
    }

    const nodePos = {}
    for (const row of topo.layers) {
      const rowW = row.length * NODE_W + (row.length - 1) * GAP_X
      let sx = (stageW - rowW) / 2
      for (const id of row) {
        nodePos[id] = { x: sx, y: curY, w: NODE_W, h: NODE_H }
        sx += NODE_W + GAP_X
      }
      curY += NODE_H + GAP_Y
    }

    const extOutPos = {}
    if (extOut.length) {
      curY += 2
      const rowW = extOut.length * PORT_W + (extOut.length - 1) * 12
      let sx = (stageW - rowW) / 2
      for (const p of extOut) {
        extOutPos[p.id] = { x: sx, y: curY, w: PORT_W, h: PORT_H }
        sx += PORT_W + 12
      }
      curY += PORT_H + PAD_Y
    } else {
      curY += PAD_Y - GAP_Y + 12
    }

    const stageH = Math.max(260, curY)
    return { topo, stageW, stageH, nodePos, extInPos, extOutPos }
  }

  function computeChainHighlight(focusId, preds, succs) {
    const ancSet = new Set()
    const descSet = new Set()
    if (!focusId) return { ancSet, descSet }
    const q1 = [focusId]
    while (q1.length) {
      const u = q1.shift()
      for (const p of preds[u] || []) {
        if (!ancSet.has(p)) {
          ancSet.add(p)
          q1.push(p)
        }
      }
    }
    const q2 = [focusId]
    while (q2.length) {
      const u = q2.shift()
      for (const s of succs[u] || []) {
        if (!descSet.has(s)) {
          descSet.add(s)
          q2.push(s)
        }
      }
    }
    return { ancSet, descSet }
  }

  function bezierPath(x1, y1, x2, y2) {
    const dy = Math.max(22, Math.abs(y2 - y1) * 0.48)
    return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${(y1 + dy).toFixed(1)}, ${x2.toFixed(1)} ${(y2 - dy).toFixed(1)}, ${x2.toFixed(1)} ${(y2 - 2).toFixed(1)}`
  }

  function attachPanZoom(viewportEl, stageEl, stateRef, onZoomChange) {
    if (!viewportEl || !stageEl) return
    let isDragging = false
    let startX = 0
    let startY = 0
    let scrollL = 0
    let scrollT = 0

    viewportEl.addEventListener('mousedown', (e) => {
      if (e.target.closest('.dag-node') || e.target.closest('.ext-port-node')) return
      isDragging = true
      viewportEl.classList.add('dragging')
      startX = e.pageX - viewportEl.offsetLeft
      startY = e.pageY - viewportEl.offsetTop
      scrollL = viewportEl.scrollLeft
      scrollT = viewportEl.scrollTop
    })

    const onUp = () => {
      if (!isDragging) return
      isDragging = false
      viewportEl.classList.remove('dragging')
    }
    window.addEventListener('mouseup', onUp)

    viewportEl.addEventListener('mousemove', (e) => {
      if (!isDragging) return
      e.preventDefault()
      viewportEl.scrollLeft = scrollL - (e.pageX - viewportEl.offsetLeft - startX)
      viewportEl.scrollTop = scrollT - (e.pageY - viewportEl.offsetTop - startY)
    })

    // Trackpad pinch-zoom (ctrlKey / metaKey wheel event on macOS/Chromium)
    viewportEl.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.09 : 0.92
      const next = Math.min(1.8, Math.max(0.4, +(stateRef.stepZoom * factor).toFixed(2)))
      if (next !== stateRef.stepZoom) {
        stateRef.stepZoom = next
        stageEl.style.transform = `scale(${next})`
        onZoomChange(next)
      }
    }, { passive: false })

    return () => {
      window.removeEventListener('mouseup', onUp)
    }
  }

  window.SpecDagLayout = {
    computeTopoLayers,
    layoutStepDag,
    computeChainHighlight,
    bezierPath,
    attachPanZoom
  }
})()
