import type { CriticalPathAnalysis } from './protocol.ts'

export type CriticalPathInputNode = {
  id: string
  label: string
  title: string
  /** Explicit finish-to-start predecessors known inside this graph. */
  deps?: string[]
  /** Predecessor references already known to be unresolved (e.g. external issue). */
  missingDeps?: string[]
  /** Known dependencies that live outside this lane; reported as a scope gap. */
  externalDeps?: string[]
  durationSec: number | null
  startSec?: number | null
  endSec?: number | null
  ongoing?: boolean
  anomalous?: boolean
}

export type CriticalPathInput = {
  nodes: CriticalPathInputNode[]
  asOf?: number
}

export declare function computeCriticalPath(input: CriticalPathInput): CriticalPathAnalysis
