# 需求交付图（`orca-spec-dag`）

通用 Orca 只读插件：面向多 Agent 并行研发场景下的管理者，自动联接 **Orca Bot & Items / 项目 worktree 会话**、**GitHub 原生图（Sub-issues / `blockedBy` / PR）** 与 **本机只读 SQLite / 四端会话日志**，提供双层拓扑 DAG 可视化与精确 Token 归因工作台。

- **Bot 优先、项目可选**：顶栏分组选择 Bot 与 Orca 项目；支持项目 worktree 普通会话作为协调者，按「会话 → Run → Spec → 拆任务 → 执行」自动发现，并展示「沟通中」会话。
- **零项目硬编码、零手工快照**：不依赖任何交接 JSON 文件，自动从任意 Bot / 项目推导 GitHub 仓库与 Spec 泳道；无 GitHub 仓库时自动降级为纯本地 Run/Task 视图。
- **业务状态零写入**：所有 SQLite 连接严格使用 `{ readOnly: true }`；不提供启动、停止、重跑、改依赖、发消息或合并/关闭等任何写操作。
- **双形态视口**：
  - **主标签页（`.specdag` Custom Editor）**：复刻高密度深色三栏分屏 DAG（支持浅色主题切换、左右两栏 `[` / `]` 一键收起全画布浏览、大 Spec 头尾自动折叠、触控板双指捏合缩放/平移、上下游高亮与只读宿主跳转）；顶栏另有 `时间轴` 第三视角，提供项目级执行耗时总览（Spec 分组甘特、活跃/等待/返工着色、汇总指标与每日完成带，懒加载 `timeline.load`）。
  - **右侧窄栏（`≤520px`）**：极简聚焦模式（总进度、Spec 进度条、告警清单、一键展开至主标签页）。

## 三速增量同步架构

| 轨道 | 触发方式 | 作用范围 |
| --- | --- | --- |
| **快轨** | Host Events + `orchestration.db-wal` 监听（防抖 1.5s） | 仅在面板打开时激活，全部关闭后自动释放 watcher；推送 ≤200 KiB 轻量 `sync.patch` |
| **中轨** | 内存字节偏移增量 tail + `storage:own` 终结会话 L2 数值缓存 | 四端（Claude / Codex / Antigravity / OMP）JSONL 精确去重归因，分列当前 Run 与历史累计，不缓存正文或本机路径 |
| **慢轨** | `gh api graphql` 批量查询（缓存至 `storage:own`） | 秒开缓存 + 后台静默刷新 + 手动强刷 + 离线/未认证自动降级 |

## 最小权限与配置项

| 权限 | 用途 |
| --- | --- |
| `storage:own` | 保存可重建的派生缓存（GitHub GraphQL 图、终结会话数值型 Token 摘要）与 UI 偏好（主题、栏折叠态） |
| `settings:own` | 保存 Bot→仓库映射、返工词表正则、超高轮次阈值、GitHub 刷新周期 |
| `workspace:read` | 读取工作区在线状态、分支与终端列表 |
| `workspace:write` | 仅用于 `workspace.open` / `editor.open` / `terminal.focus` / `project.setHidden` 实现只读跳转与 `.specdag` 主标签展开 |
| `agent:read` | 监听活跃/阻塞/等待人工的 Agent 状态 |

## 固定范围与只读复查（面板 + CLI）

- 在面板选定需求、Run、任务或派发后点击「固定并查询」，插件通过 `snapshot.create` 固定范围、时区、固定截止时刻 `asOf`、数据时间、规则版本与快照版本 `revision`，并把脱敏后的摘要、任务关系与逐轮用量写入插件私有 SQLite 索引 `plugins-data/<pluginKey>/specdag-index.sqlite`。
- 面板只用 `snapshot.query` 读取已固定的快照；同一范围、`snapshotId` 与 `revision` 下，只读 CLI 返回与面板完全相同的 JSON 结构（时区、数据时间、版本、去重用量、缺失原因、分页信息）。
- 复盘期间源数据更新或再次固定新版本，不会改变旧快照的结果。查询携带过期版本会明确失败（`snapshot_version_mismatch`），旧快照被重建清除后返回 `snapshot_not_found`，都不会静默改用新数据。索引版本不兼容时 `snapshot.status` 给出初始化提示，需先调用 `snapshot.initialize`。
- 业务库连接保持 `{ readOnly: true }`；私有索引仅存结构 ID、时间、数值用量与固定缺失原因，不存任务正文、绝对路径或密钥。
- 单次面板响应不超过 500 KiB，推送保持 ≤ 200 KiB；超出阈值时 `snapshot.query` 返回 `nextCursor` 与分页提示。只读 CLI 通过 `--limit` / `--cursor` 使用同一分页逻辑。

### 脱敏工具与压缩证据（trace / evidence）

- `snapshot.query` 新增 `kind: "trace"`：按调用 ID（Claude `tool_use.id` ↔ `tool_result.tool_use_id`，Codex `call_id`）配对往返时间；只有存在返回时给出事件点，未闭合调用只保留起点并标记缺口与 `missing`；错误与上下文压缩保留已知数值；模型活动仅在相邻记录且未跨越用户空闲时按估算生成并带 `confidence: "estimated"` 与 `basis`。工具只有在同一记录携带用量时才关联 `usageTurnId`，不按时间猜测。
- `snapshot.create` 可绑定 `authorizedSessionId`（单独保存，不写入快照元数据或引用）。`trace` / `evidence` 请求必须携带匹配的 `requesterSessionId`（CLI `--requester`）；未绑定、不匹配或缺少身份时不返回追踪事件与片段，摘要、任务与逐轮用量查询保持原样。
- 每条追踪事件携带不透明引用 `evidenceRef`，绑定快照版本、获准会话、对象、选区（派发/轮次/窗口）与来源版本（内容指纹）。`evidence` 请求校验身份、范围、选区与来源版本后，才只读回源读取必要的原始行，先脱敏（密钥、授权头、本机绝对路径）再裁剪到 `maxChars` 返回；索引本身不保存原始正文。
- 伪造引用、跨快照/跨范围、选区不匹配或身份未知时明确拒绝且不返回片段；来源被追加、替换或删除后旧引用标记为失效/不可读，但已知事件数值、缺口与固定快照的摘要/任务/逐轮统计保持不变。
- 追踪明细优先覆盖 Claude 与 Codex；Antigravity 与 OMP 仅保留基础用量统计，并在 `trace.gaps` 中标注 `provider_trace_unsupported`（含已知 Token 小计），不编造工具或压缩事件。
- 只读 CLI 提供同结构的 `trace` 与 `evidence` 命令，支持 `--dispatch`、`--session`、`--turn`、`--kind`、`--around`、`--radius`、`--window-start`、`--window-end`、`--ref`、`--max-chars`、`--requester` 及来源根参数（`--orca-dir`、`--claude-root`、`--codex-root`）。模拟宿主 Worker 公共请求/响应与 CLI 输出逐字段一致。

```bash
# 只读查询固定快照（summary / tasks / turns / trace / evidence；usage 为 turns 别名）
node plugin/bin/specdag-query.mjs summary --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n>
node plugin/bin/specdag-query.mjs tasks   --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --limit 100
node plugin/bin/specdag-query.mjs turns   --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --dispatch <dispatchId>
node plugin/bin/specdag-query.mjs trace   --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --requester <已获准会话> --turn <turnId> --radius 60 --kind tool,error,compaction
node plugin/bin/specdag-query.mjs evidence --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --requester <已获准会话> --ref <evidenceRef> --dispatch <dispatchId> --max-chars 400 --orca-dir "<orcaAppData>" --claude-root "<claude日志根>" --codex-root "<codex日志根>"
```

CLI 仅以只读方式打开私有 SQLite 索引，不修改业务库、不重建索引、不发起分析对话；`--db <path>` 可直接指向索引文件，或用环境变量 `ORCA_SPEC_DAG_INDEX` / `ORCA_SPEC_DAG_INDEX_DIR`。`evidence` 的原生日志根默认继承用户目录，也可用 `--claude-root` / `--codex-root` 覆盖；日志来源始终只读。

## 本地校验命令

```bash
tsc -p plugin --noEmit
orca plugin types ./plugin --json
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
orca plugin check ./plugin --json
orca plugin test ./plugin --json
```
