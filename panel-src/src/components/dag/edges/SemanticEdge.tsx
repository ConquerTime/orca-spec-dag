import type { Edge, EdgeProps } from '@xyflow/react'
import { BaseEdge, getBezierPath } from '@xyflow/react'

export type SemanticEdgeKind =
  | 'normal'
  | 'review'
  | 'rework'
  | 'sync'
  | 'failed'
  | 'external'
  | 'intra'
  | 'cross-active'
  | 'cross-closed'

export type SemanticEdgeData = {
  kind?: SemanticEdgeKind
  /** Optional overrides (Layer-1 intra edges use each Spec's theme color). */
  stroke?: string
  dash?: string
  strokeWidth?: number
  highlight?: 'hl' | 'dimmed' | ''
  /** Edge belongs to the critical path (tight zero-slack link). */
  critical?: boolean
}

export type SemanticEdgeType = Edge<SemanticEdgeData, 'semantic'>

export const SEMANTIC_EDGE_COLORS: Record<string, string> = {
  normal: '#5B8DEF',
  review: '#6366F1',
  rework: '#A855F7',
  sync: '#FB923C',
  failed: '#F43F5E',
  external: '#06B6D4',
  intra: '#5B8DEF',
  'cross-active': '#F43F5E',
  'cross-closed': '#0E7490'
}

export const SEMANTIC_EDGE_DASH: Record<string, string | undefined> = {
  rework: '5 3',
  sync: '5 3',
  external: '4 3',
  'cross-active': '6 4',
  'cross-closed': '4 4'
}

export function semanticStroke(kind: SemanticEdgeKind | undefined): string {
  return SEMANTIC_EDGE_COLORS[kind || 'normal'] || SEMANTIC_EDGE_COLORS.normal
}

export default function SemanticEdge({
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  markerEnd,
  animated
}: EdgeProps<SemanticEdgeType>) {
  const [path] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition
  })
  const kind = data?.kind || 'normal'
  const stroke = data?.stroke || semanticStroke(kind)
  const dash = data?.dash ?? SEMANTIC_EDGE_DASH[kind]
  const strokeWidth = data?.strokeWidth ?? (kind === 'failed' ? 2.3 : kind === 'external' ? 1.3 : 1.7)
  const hl = data?.highlight
  const isAnimated = Boolean(animated)
  const cls = [
    'semantic-edge',
    hl === 'hl' ? 'hl' : hl === 'dimmed' ? 'dimmed' : '',
    data?.critical ? 'cp-critical-edge' : '',
    isAnimated ? 'flow-animated' : ''
  ]
    .filter(Boolean)
    .join(' ')
  const dashArray = isAnimated ? dash || '5 3' : dash

  return (
    <BaseEdge
      path={path}
      markerEnd={markerEnd}
      className={cls}
      style={{
        stroke,
        strokeWidth,
        strokeDasharray: dashArray
      }}
    />
  )
}
