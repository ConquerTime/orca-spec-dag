// Typed facade over the shared runtime critical-path kernel (criticalPath.mjs).
// Worker projection, deterministic reports and the standalone Node CLI all load the same .mjs.
export type { CriticalPathInput, CriticalPathInputNode } from './criticalPath.mjs'
export { computeCriticalPath } from './criticalPath.mjs'
