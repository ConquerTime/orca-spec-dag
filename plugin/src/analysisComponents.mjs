// Same-version discovery for the plugin manifest, read-only query CLI and bundled/installed Skill.
// Shared by the Worker RPC and the standalone read-only CLI. Outputs only relative/display locations
// so clean environments never depend on a developer machine path.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CLI_VERSION = '1.0.0'
export const ANALYSIS_SKILL_NAME = 'analyze-task'
export const SKILL_RELATIVE_PATH = 'skills/analyze-task/SKILL.md'
const MANIFEST_RELATIVE_PATH = 'orca-plugin.json'
const CLI_RELATIVE_PATH = 'bin/specdag-query.mjs'
const COPY_DESTINATIONS = [
  '~/.agents/skills/analyze-task/SKILL.md',
  '~/.claude/skills/analyze-task/SKILL.md',
  '~/.codex/skills/analyze-task/SKILL.md'
]
const SKILL_COPY_INSTRUCTION =
  '将插件随附的 skills/analyze-task/SKILL.md 复制到 ~/.agents/skills/analyze-task/SKILL.md（或所选 Agent 的 skills 目录），然后重新检测；缺少组件时仍可复制脱敏摘要与提示词继续。'

function defaultPluginRoot() {
  // This module lives in <plugin>/src/analysisComponents.mjs.
  return dirname(dirname(fileURLToPath(import.meta.url)))
}

function readManifestVersion(manifestPath) {
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (raw && typeof raw === 'object' && typeof raw.version === 'string' && raw.version.trim()) {
      return raw.version.trim()
    }
    return null
  } catch {
    return null
  }
}

export function parseSkillVersion(markdown) {
  if (typeof markdown !== 'string' || !markdown.startsWith('---')) return null
  const end = markdown.indexOf('\n---', 3)
  if (end < 0) return null
  const frontmatter = markdown.slice(3, end)
  const match = /(?:^|\n)\s*version\s*:\s*["']?([^\s"'#]+)["']?/.exec(frontmatter)
  return match ? match[1].trim() : null
}

function readSkillVersion(path) {
  try {
    return parseSkillVersion(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

export function displaySkillPath(path, home) {
  const cleanHome = String(home || '').replace(/[\\/]+$/, '')
  const cleanPath = String(path || '').replace(/[\\/]+$/, '')
  if (cleanHome && cleanPath.startsWith(cleanHome)) return `~${cleanPath.slice(cleanHome.length)}`
  return '外部 Skill 候选路径'
}

function skillCandidatePaths(home, override) {
  if (Array.isArray(override) && override.length > 0) return override
  return [
    join(home, '.agents', 'skills', ANALYSIS_SKILL_NAME, 'SKILL.md'),
    join(home, '.claude', 'skills', ANALYSIS_SKILL_NAME, 'SKILL.md'),
    join(home, '.codex', 'skills', ANALYSIS_SKILL_NAME, 'SKILL.md')
  ]
}

function checkInstalledSkill(paths, home, expectedVersion) {
  const checked = paths.map((p) => displaySkillPath(p, home))
  const found = []
  for (const path of paths) {
    if (!existsSync(path)) continue
    found.push({ path, version: readSkillVersion(path) })
  }
  if (found.length === 0) {
    const hint = `缺少 ${ANALYSIS_SKILL_NAME} Skill：请将插件随附的 ${SKILL_RELATIVE_PATH} 复制到 ~/.agents/skills/${ANALYSIS_SKILL_NAME}/SKILL.md（或所选 Agent 的 skills 目录）后重新检测；缺失时仍可复制摘要与提示词。`
    return {
      available: false,
      version: null,
      compatible: false,
      checked,
      hint
    }
  }
  // Unversioned legacy installs remain usable; any explicit mismatch is reported.
  const compatibleEntry = found.find((e) => e.version === null || e.version === expectedVersion)
  const representative = compatibleEntry ?? found[0]
  const compatible = Boolean(compatibleEntry)
  const hint = compatible
    ? null
    : `已安装的 ${ANALYSIS_SKILL_NAME} Skill 版本 ${representative.version ?? '未知'} 与当前版本 ${expectedVersion} 不一致：请用插件随附的 ${SKILL_RELATIVE_PATH} 覆盖安装到 ~/.agents/skills/${ANALYSIS_SKILL_NAME}/SKILL.md（或所选 Agent 的 skills 目录）。`
  return {
    available: true,
    version: representative.version,
    compatible,
    checked,
    hint
  }
}

export function analyzeComponents(options = {}) {
  const pluginRoot = options.pluginRoot || defaultPluginRoot()
  const home = options.homeDir || homedir()

  const manifestPath = join(pluginRoot, MANIFEST_RELATIVE_PATH)
  const pluginVersion = readManifestVersion(manifestPath)
  const pluginAvailable = Boolean(pluginVersion)
  const expectedVersion = pluginVersion ?? CLI_VERSION

  const pluginCompatible = pluginAvailable && pluginVersion === CLI_VERSION
  const pluginHint = !pluginAvailable
    ? `未找到插件清单 ${MANIFEST_RELATIVE_PATH}：请重新安装或初始化插件目录，保持插件、CLI 与分析 Skill 同版。`
    : !pluginCompatible
      ? `插件版本 ${pluginVersion} 与只读 CLI/Skill 版本 ${CLI_VERSION} 不一致：请重新安装同版插件，旧组件不会被当作同版可用。`
      : null

  const cliPath = options.cliPath || join(pluginRoot, CLI_RELATIVE_PATH)
  const cliAvailable = existsSync(cliPath)
  const cliCompatible = cliAvailable && CLI_VERSION === expectedVersion
  const cliHint = !cliAvailable
    ? `未找到只读查询 CLI（${CLI_RELATIVE_PATH}）：请重新安装或初始化插件目录，保持插件、CLI 与分析 Skill 同版；缺失时仍可复制脱敏摘要与提示词。`
    : !cliCompatible
      ? `CLI 版本 ${CLI_VERSION} 与插件版本 ${expectedVersion} 不一致：请重新安装同版插件与 CLI。`
      : null

  const bundledSkillPath = join(pluginRoot, SKILL_RELATIVE_PATH)
  const bundledAvailable = existsSync(bundledSkillPath)
  const bundledVersion = bundledAvailable ? readSkillVersion(bundledSkillPath) : null
  const bundledCompatible =
    bundledAvailable && bundledVersion !== null && bundledVersion === CLI_VERSION && bundledVersion === expectedVersion
  const bundledHint = !bundledAvailable
    ? `插件随附的 ${ANALYSIS_SKILL_NAME} Skill 缺失（${SKILL_RELATIVE_PATH}）：请重新安装插件，或把同版 Skill 复制到 ~/.agents/skills/${ANALYSIS_SKILL_NAME}/SKILL.md。`
    : !bundledCompatible
      ? `插件随附的 ${ANALYSIS_SKILL_NAME} Skill 版本 ${bundledVersion ?? '未知'} 与当前版本 ${expectedVersion} 不一致：请重新安装同版插件。`
      : null

  const installed = checkInstalledSkill(skillCandidatePaths(home, options.skillPaths), home, expectedVersion)

  const hints = []
  if (pluginHint) hints.push(pluginHint)
  if (cliHint) hints.push(cliHint)
  if (bundledHint) hints.push(bundledHint)
  if (installed.hint) hints.push(installed.hint)

  const sameVersion =
    pluginAvailable &&
    pluginCompatible &&
    cliAvailable &&
    cliCompatible &&
    bundledAvailable &&
    bundledCompatible &&
    pluginVersion === CLI_VERSION &&
    bundledVersion === CLI_VERSION
  const allAvailable = sameVersion && installed.available && installed.compatible

  return {
    expectedVersion,
    plugin: {
      available: pluginAvailable,
      version: pluginVersion,
      compatible: pluginCompatible,
      location: MANIFEST_RELATIVE_PATH,
      hint: pluginHint
    },
    cli: {
      available: cliAvailable,
      version: CLI_VERSION,
      compatible: cliCompatible,
      location: CLI_RELATIVE_PATH,
      hint: cliHint
    },
    skill: {
      name: ANALYSIS_SKILL_NAME,
      hint: bundledHint ?? installed.hint,
      bundled: {
        available: bundledAvailable,
        version: bundledVersion,
        compatible: bundledCompatible,
        location: SKILL_RELATIVE_PATH,
        hint: bundledHint
      },
      installed: {
        ...installed
      },
      checked: installed.checked,
      copy: {
        source: SKILL_RELATIVE_PATH,
        destinations: [...COPY_DESTINATIONS],
        instruction: SKILL_COPY_INSTRUCTION
      }
    },
    sameVersion,
    allAvailable,
    hints
  }
}
