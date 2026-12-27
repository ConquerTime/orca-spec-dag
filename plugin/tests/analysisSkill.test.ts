import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SKILL_REL = 'skills/analyze-task/SKILL.md'

function copyCleanPlugin(destRoot: string): string {
  const dest = join(destRoot, 'plugin')
  cpSync(PLUGIN_ROOT, dest, { recursive: true })
  rmSync(join(dest, '.orca'), { recursive: true, force: true })
  rmSync(join(dest, 'tests'), { recursive: true, force: true })
  return dest
}

function runNode(script: string, args: string[], env?: Record<string, string | undefined>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [script, ...args],
      { timeout: 15000, maxBuffer: 4 * 1024 * 1024, ...(env ? { env } : {}) },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
        resolve({ code, stdout: typeof stdout === 'string' ? stdout : '', stderr: typeof stderr === 'string' ? stderr : '' })
      }
    )
  })
}

function installSkill(home: string, version: string): void {
  const dir = join(home, '.agents', 'skills', 'analyze-task')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: analyze-task\ndescription: 测试用分析 Skill\nversion: ${version}\n---\n\n# analyze-task\n`,
    'utf8'
  )
}

type ComponentsResult = {
  expectedVersion: string | null
  plugin: { available: boolean; version: string | null; compatible: boolean; location: string; hint: string | null }
  cli: { available: boolean; version: string | null; compatible: boolean; location: string; hint: string | null }
  skill: {
    name: string
    hint: string | null
    bundled: { available: boolean; version: string | null; compatible: boolean; location: string; hint: string | null }
    installed: { available: boolean; version: string | null; compatible: boolean; checked: string[]; hint: string | null }
    checked: string[]
    copy: { source: string; destinations: string[]; instruction: string }
  }
  sameVersion: boolean
  allAvailable: boolean
  hints: string[]
}

test('clean environment discovers plugin, CLI and bundled analyze-task Skill at the same version and gives a copy entry when the installed Skill is missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specdag-skill-clean-'))
  try {
    const pluginDir = copyCleanPlugin(root)
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const cliPath = join(pluginDir, 'bin', 'specdag-query.mjs')

    const version = await runNode(cliPath, ['--version'])
    assert.equal(version.code, 0, version.stderr || version.stdout)
    assert.ok(version.stdout.includes('1.0.0'), `--version 应输出同版版本号：${version.stdout}`)

    const res = await runNode(cliPath, ['components', '--home', home])
    assert.equal(res.code, 0, res.stderr || res.stdout)
    const parsed = JSON.parse(res.stdout) as { ok: boolean; result: ComponentsResult }
    assert.equal(parsed.ok, true)
    const status = parsed.result
    assert.equal(status.expectedVersion, '1.0.0')
    assert.equal(status.plugin.available, true)
    assert.equal(status.plugin.version, '1.0.0')
    assert.equal(status.plugin.compatible, true)
    assert.equal(status.cli.available, true)
    assert.equal(status.cli.version, '1.0.0')
    assert.equal(status.cli.compatible, true)
    assert.equal(status.skill.name, 'analyze-task')
    assert.equal(status.skill.bundled.available, true)
    assert.equal(status.skill.bundled.version, '1.0.0')
    assert.equal(status.skill.bundled.compatible, true)
    assert.equal(status.skill.installed.available, false)
    assert.equal(status.sameVersion, true)
    assert.equal(status.allAvailable, false)
    assert.equal(status.skill.copy.source.includes(SKILL_REL), true)
    assert.ok(status.skill.copy.destinations.includes('~/.agents/skills/analyze-task/SKILL.md'))
    assert.ok(status.skill.copy.instruction.includes('复制'))
    assert.ok(status.hints.some((h) => h.includes('~/.agents/skills/analyze-task/SKILL.md')))
    // 干净环境输出不依赖开发机路径或临时绝对路径。
    for (const forbidden of [root, process.cwd(), '/Users/zhouyangdong']) {
      assert.equal(res.stdout.includes(forbidden), false, `组件状态不应暴露绝对路径：${forbidden}`)
    }
    for (const loc of [status.plugin.location, status.cli.location, status.skill.bundled.location]) {
      assert.equal(loc.startsWith('/'), false)
    }

    // 安装同版 Skill 后组件齐全，不再提示复制。
    installSkill(home, '1.0.0')
    const installedRes = await runNode(cliPath, ['components', '--home', home])
    assert.equal(installedRes.code, 0)
    const installed = (JSON.parse(installedRes.stdout) as { ok: boolean; result: ComponentsResult }).result
    assert.equal(installed.skill.installed.available, true)
    assert.equal(installed.skill.installed.version, '1.0.0')
    assert.equal(installed.skill.installed.compatible, true)
    assert.equal(installed.allAvailable, true)
    assert.deepEqual(installed.hints, [])

    // 安装旧版 Skill：明确报告版本不一致并保留复制/更新入口。
    installSkill(home, '0.9.0')
    const staleRes = await runNode(cliPath, ['components', '--home', home])
    const stale = (JSON.parse(staleRes.stdout) as { ok: boolean; result: ComponentsResult }).result
    assert.equal(stale.skill.installed.compatible, false)
    assert.equal(stale.allAvailable, false)
    assert.ok(stale.hints.some((h) => h.includes('版本') && h.includes('1.0.0')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('missing plugin manifest, bundled Skill, CLI or mismatched versions produce initialization or copy hints instead of dev paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specdag-skill-missing-'))
  try {
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })

    // 1) 缺少插件清单：仍返回诊断结果与初始化/重装入口。
    {
      const pluginDir = copyCleanPlugin(join(root, 'no-manifest'))
      rmSync(join(pluginDir, 'orca-plugin.json'), { force: true })
      const cliPath = join(pluginDir, 'bin', 'specdag-query.mjs')
      const res = await runNode(cliPath, ['components', '--home', home])
      assert.equal(res.code, 0, res.stderr || res.stdout)
      const status = (JSON.parse(res.stdout) as { ok: boolean; result: ComponentsResult }).result
      assert.equal(status.plugin.available, false)
      assert.equal(status.sameVersion, false)
      assert.ok(status.plugin.hint?.includes('orca-plugin.json'))
      assert.ok(status.plugin.hint?.includes('重新安装') || status.plugin.hint?.includes('初始化'))
      assert.ok(status.hints.length > 0)
      assert.equal(res.stdout.includes(root), false)
    }

    // 2) 缺少随附 Skill：给出重装/复制入口。
    {
      const pluginDir = copyCleanPlugin(join(root, 'no-skill'))
      rmSync(join(pluginDir, SKILL_REL), { force: true })
      const cliPath = join(pluginDir, 'bin', 'specdag-query.mjs')
      const res = await runNode(cliPath, ['components', '--home', home])
      assert.equal(res.code, 0, res.stderr || res.stdout)
      const status = (JSON.parse(res.stdout) as { ok: boolean; result: ComponentsResult }).result
      assert.equal(status.skill.bundled.available, false)
      assert.equal(status.sameVersion, false)
      assert.ok(status.skill.bundled.hint?.includes('SKILL.md'))
      assert.ok(status.hints.some((h) => h.includes('~/.agents/skills/analyze-task/SKILL.md')))
    }

    // 3) 插件与 CLI/Skill 版本不一致：不把旧组件当作同版可用。
    {
      const pluginDir = copyCleanPlugin(join(root, 'version-mismatch'))
      const manifestPath = join(pluginDir, 'orca-plugin.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version: string }
      manifest.version = '2.0.0'
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
      const cliPath = join(pluginDir, 'bin', 'specdag-query.mjs')
      const res = await runNode(cliPath, ['components', '--home', home])
      assert.equal(res.code, 0, res.stderr || res.stdout)
      const status = (JSON.parse(res.stdout) as { ok: boolean; result: ComponentsResult }).result
      assert.equal(status.plugin.version, '2.0.0')
      assert.equal(status.cli.compatible, false)
      assert.equal(status.skill.bundled.compatible, false)
      assert.equal(status.sameVersion, false)
      assert.ok(status.hints.some((h) => h.includes('版本') && h.includes('2.0.0')))
    }

    // 4) 缺少 CLI 入口：通过 Worker 公共组件诊断请求返回初始化/重装提示，不依赖开发机路径。
    {
      const pluginDir = copyCleanPlugin(join(root, 'no-cli'))
      rmSync(join(pluginDir, 'bin', 'specdag-query.mjs'), { force: true })
      const runtime: { current: WorkerRuntimeController | null } = { current: null }
      const host = mockHost({
        capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
        results: { 'workspace.list': { workspaces: [], truncated: false }, 'agents.list': { agents: [] } }
      })
      const customModule = {
        default(orca: OrcaWorkerApi) {
          runtime.current = createWorkerRuntime(orca, {
            orcaAppDir: join(root, 'orca'),
            analysisHomeDir: home,
            analysisPluginRoot: pluginDir,
            cli: { async runJson<T>(): Promise<T | null> { return null } }
          })
          return runtime.current
        },
        deactivate() {
          runtime.current?.dispose()
        }
      }
      const worker = await mountWorker(customModule, { host })
      try {
        const status = (await worker.request('analysis.components' as never, undefined as never)) as unknown as ComponentsResult
        assert.equal(status.cli.available, false)
        assert.equal(status.sameVersion, false)
        assert.ok(status.cli.hint?.includes('重新安装') || status.cli.hint?.includes('初始化'))
        assert.equal(JSON.stringify(status).includes(pluginDir), false)
      } finally {
        await worker.deactivate()
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('simulated host analysis.components reports same-version components and missing installed Skill copy entry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specdag-skill-worker-'))
  try {
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const runtime: { current: WorkerRuntimeController | null } = { current: null }
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
      results: { 'workspace.list': { workspaces: [], truncated: false }, 'agents.list': { agents: [] } }
    })
    const customModule = {
      default(orca: OrcaWorkerApi) {
        runtime.current = createWorkerRuntime(orca, {
          orcaAppDir: join(root, 'orca'),
          analysisHomeDir: home,
          cli: { async runJson<T>(): Promise<T | null> { return null } }
        })
        return runtime.current
      },
      deactivate() {
        runtime.current?.dispose()
      }
    }
    const worker = await mountWorker(customModule, { host })
    try {
      const status = (await worker.request('analysis.components' as never, undefined as never)) as unknown as ComponentsResult
      assert.equal(status.expectedVersion, '1.0.0')
      assert.equal(status.plugin.available, true)
      assert.equal(status.cli.available, true)
      assert.equal(status.skill.bundled.available, true)
      assert.equal(status.skill.bundled.version, '1.0.0')
      assert.equal(status.sameVersion, true)
      assert.equal(status.skill.installed.available, false)
      assert.ok(status.hints.some((h) => h.includes('~/.agents/skills/analyze-task/SKILL.md')))
      assert.equal(JSON.stringify(status).includes(PLUGIN_ROOT), false)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
