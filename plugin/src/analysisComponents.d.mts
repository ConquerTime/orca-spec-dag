import type { AnalysisComponentsStatus } from './protocol.ts'

export const CLI_VERSION: string
export const ANALYSIS_SKILL_NAME: string
export const SKILL_RELATIVE_PATH: string

export type AnalyzeComponentsOptions = {
  pluginRoot?: string
  homeDir?: string
  skillPaths?: string[]
  cliPath?: string
}

export function analyzeComponents(options?: AnalyzeComponentsOptions): AnalysisComponentsStatus
export function displaySkillPath(path: string, home: string): string
export function parseSkillVersion(markdown: string): string | null
