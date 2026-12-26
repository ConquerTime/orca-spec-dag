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
- 单次面板响应不超过 500 KiB，推送不超过 200 KiB。快照按记录分页，`nextCursor` 仍指向下一条未读记录。总览、时序公共数据或单个任务过大时，Worker 将同一份结果分段传输，面板按顺序读取 `panel.response.next` 后还原。分段仅限发起请求的面板，读完、关闭、索引重建或 30 秒超时后释放。只读 CLI 仍使用 `--limit` / `--cursor` 按记录分页，不支持面板分段，单条超限时会提示缩小范围。

### 脱敏工具与压缩证据（trace / evidence）

- `snapshot.query` 新增 `kind: "trace"`：按调用 ID（Claude `tool_use.id` ↔ `tool_result.tool_use_id`，Codex `call_id`）配对往返时间；只有存在返回时给出事件点，未闭合调用只保留起点并标记缺口与 `missing`；错误与上下文压缩保留已知数值；模型活动仅在相邻记录且未跨越用户空闲时按估算生成并带 `confidence: "estimated"` 与 `basis`。工具只有在同一记录携带用量时才关联 `usageTurnId`，不按时间猜测。
- **授权边界（修正后）**：`snapshot.create` 不再接受/保存调用方声明的授权身份；可读私有索引中不保存任何明文授权 ID（旧的 `snapshot_grants` 表会在可写打开或重建时删除）。`summary`/`tasks`/`turns` 保持安全数值可读。`waterfall` / `sequence` 可由 Worker 内存中的「创建面板绑定」核验：仅当宿主 `PanelRequestContext.panel` 提供非空 `id` 且 `surface` 与 `contributionId` 是本插件 manifest 的合法组合（`panel/spec-dag` 或 `editor/spec-dag-tab`）时，`snapshot.create` 把该面板实例绑定到本次快照的 `snapshotId + revision + dataVersion + 范围`，不写索引或 `storage:own`；查询必须来自同一仍打开的面板实例，版本/范围一致且筛选派发与时间窗不越界，否则分别以 `caller_not_attested`、`panel_not_bound`、`scope_binding_mismatch` 或既有 `snapshot_version_mismatch` 拒绝。绑定在 `panel.bye`、`snapshot.rebuild`/`snapshot.initialize`、`dispose` 或 Worker 重启后失效。`trace` / `evidence` 不由该绑定放行（`panel_operation_not_allowed`），仍只能由可信宿主或 Worker 侧注入的 `SnapshotEvidenceTrustPort` 核验：输入是宿主面板上下文（来自面板输入字段不算）、快照 `snapshotId/revision/dataVersion/scope` 及查询目标；索引中的引用/ID、`--requester`、`--analysis` 或任意来源日志根都不能建立信任。显式注入 `evidenceTrust` 时该端口独占授权，其拒绝不会被默认创建面板绑定覆盖。无可用端口（独立 CLI、未注入信任端口的报告路径等）时：`trace` 返回 `access: "unverified"` 的空集合与 `host_verification_unavailable` 缺口；`evidence` 返回 `status: "denied"`、`snippet: null` 和同名缺口，不读取来源日志。
- 每条追踪事件携带不透明引用 `evidenceRef`，绑定快照版本、获准会话、对象、选区（派发/轮次/窗口）与来源版本（内容指纹）。通过宿主信任核验的 `evidence` 请求还需校验快照范围、会话、选区与来源版本，才只读回源读取必要的原始行，先脱敏（密钥、授权头、本机绝对路径）再裁剪到 `maxChars` 返回；索引本身不保存原始正文。
- 伪造引用、跨快照/跨范围、选区不匹配或身份未核验时明确拒绝且不返回片段；来源被追加、替换或删除后旧引用标记为失效/不可读，但已知事件数值、缺口与固定快照的摘要/任务/逐轮统计保持不变。
- 追踪明细覆盖 Claude、Codex、Antigravity 与 OMP；每端在查询结果的 `coverage[]` 中记录 `logVersion`（声明版本或按字段推断）、`versionBasis`、`recognizedFields`、`observedFields`、覆盖范围（会话/文件/事件/用量点数与已知 Token）及各能力状态与缺失原因。Claude/Codex 按可靠相邻记录估算模型活动；Antigravity/OMP 没有可靠请求边界，`model_activity` 标为 `unsupported`（`no_reliable_request_boundary`），不编造区间。
- Antigravity/OMP 的工具、压缩、委派、错误与子 Agent 记录按脱敏样例解析：Antigravity 识别 `step_index` 覆盖用量、`tool_call_id`/`tool_name`/`status`/`error_code`、`pre_tokens`/`post_tokens` 与 `agent_id`；OMP 识别 `message.id`/`message.usage`/`model_change`、`toolCall`/`tool_result`/`toolCallId`/`toolName`、`tokensBefore`/`tokensAfter` 与 `agent_id`。缺少边界时保留单点、未闭合起点或未知，不补造时长。缺失的工具/压缩/委派能力在 `provider_trace_partial` 缺口里列出，并保留派发、状态与已知用量。
- 重复导入相同日志行或切换 trace / waterfall / sequence 视角不会重复记账：非工具事件按原生记录 ID 或语义指纹去重，工具往返按调用 ID 配对并忽略重复调用与重复返回，用量按原生键去重；日志本身同时保留 `duplicate_records_ignored` / `duplicate_call_id` 缺口说明被忽略的重复记录。
- 不属于四端格式的来源（如未知 provider）保留任务、状态、派发与已知用量，在 `trace.gaps` 与 `sequence.gaps` 中标注 `provider_trace_unsupported`，`coverage[]` 列出不支持的字段与能力；瀑布图仍显示会话行与已知用量点，时序图仍显示派发事件，不以空图表示没有活动。
- 只读 CLI 提供同结构的 `trace` 与 `evidence` 命令，支持 `--dispatch`、`--session`、`--turn`、`--kind`、`--around`、`--radius`、`--window-start`、`--window-end`、`--ref`、`--max-chars`；`--requester`、`--analysis`、`--orca-dir`、`--claude-root`、`--codex-root` 仅为兼容保留，不建立信任也不读取来源日志。独立 CLI 始终返回未核验/拒绝结构；Worker 面板请求缺少有效宿主上下文时为 `caller_not_attested`，上下文有效但请求 `trace`/`evidence` 时为 `panel_operation_not_allowed`；受控可信模拟绑定下（测试注入 `evidenceTrust` 端口并由宿主测试调用者绑定面板）Worker 正例仍返回脱敏片段，其他面板被拒绝为 `caller_not_attested`。

### 执行瀑布图与自身/子树用量（#18）

- 时间轴展开到 Dispatch 后新增「执行瀑布」展开：在固定快照范围内通过 `snapshot.query` 的 `kind: "waterfall"` 返回会话、Agent、模型、工具、测试、委派等待、错误与压缩行；本插件有效 panel/editor 实例通过 `snapshot.create` 固定单个派发后，同一仍打开的实例按页读取时显示经 Worker 脱敏的执行图（不含消息正文、命令参数、密钥或绝对路径）；跨面板、缺失/不合法宿主上下文、旧版本、越界或 Worker 重启后返回未核验空行与对应缺口，仅展示派发安全用量。
- **时间几何**：`interval` 行的 `start/end` 决定像素宽度，`durationSec = end - start`；`point` 单点（错误、压缩、逐轮用量）只有 `at`，`durationSec` 为 `null`，界面画固定尺寸圆点；`open` 未闭合调用保留已知起点、不补造结束时间。`model_activity` 保持 `confidence: "estimated"` 与 `basis` 标记。
- **并行与去重**：同一 Agent 的工具/测试区间按半开区间 `[start, end)` 贪心分配 `lane`，重叠区间永不同 lane；汇总 `activeSec` 取所有非等待区间并集，测试与工具重叠只计一次。同一事件被多处引用时按 `eventId` / `turnId` 去重，活跃时间取并集，用量按事件 ID 只计一次。
- **自身 / 委派等待 / 子树**：`agents[]` 中 `selfTokens`/`selfActiveSec` 只计该 Agent 自身去重事件，`delegationWaitSec` 单列委派调用往返等待（不计入自身活跃），`subtreeTokens`/`subtreeActiveSec` 对自身与所有后代事件取并集并按 Agent 自身活跃并集求和（与 `METRICS.md` 累计 Agent 时长口径一致）。模型活动区间保持 `confidence: "estimated"` 标记，不与观测区间混淆。面板聚焦任一 Agent 会重新查询其自身与子树口径并只显示该子树行。
- **分页与缩放**：`waterfall` 查询复用统一 `limit/cursor` 分页与 500 KiB 响应预算，分页只切 `rows`，`summary`、`agents`、`focus` 始终按完整筛选集合计算，因此翻页与缩放不改变用量；前端缩放只改变像素几何，不重算数值。
- **子 Agent 来源**：Claude 同文件 `isSidechain`/`agentId` 记录与主会话旁的独立子 Agent 日志（`<sessionId>/subagents/agent-*.jsonl`）在瀑布中归入对应子 Agent；独立文件用量只进入瀑布自身/子树汇总，不回写会话基础保单，避免重复记账。
- **只读 CLI**：`specdag-query waterfall --snapshot <id> --revision <n> [--dispatch <id>] [--agent <id>] [--limit <n>] [--cursor <o:n>]`；独立 CLI 无宿主信任，返回 `access: "unverified"` 的空行与 `host_verification_unavailable` 缺口，不因快照曾由本地面板创建而获得授权。
- **典型长会话样本记录**（`plugin/tests/waterfallWorker.test.ts` 的 `waterfall-long-session`，本机 Node 25 / macOS 实测，运行时与内存为单次样本非硬门槛）：120 对工具往返、382 行瀑布、分页大小 20。索引文件 1,003,520 字节；完整分页遍历 20 页累计传输 272,160 字节，单页最大 14,143 字节（均低于 500 KiB 预算）；分页遍历耗时 43 ms，堆内存增量约 628 KiB（643,328 字节；以 `NODE_OPTIONS=--expose-gc` 在分页前后显式 gc 的单次样本，未 gc 时波动更大）。耗时与内存随机器和会话长度变化，索引大小、传输预算与分页无重复/遗漏由测试守住。

### 协作通信时序（sequence）

- 面板顶栏新增「时序」视角：按参与者（人工、协调者、Worker、子 Agent、未知）分列展示派发、提问、回复、委派、返回与并行区间，支持按参与者、会话与时段筛选，并可把事件或筛选时段定位回原时间轴（高亮同一时段并展开对应派发节点）。
- 在「协作时序」标题旁选择需求或 Run。泳道图按列显示参与者，箭头从圆点指向接收方，虚线表示对端未确认，双线表示派发时间交叠。行距不代表耗时。点击列头可聚焦，点击事件可查看依据，右侧按钮可定位到时间轴。
- 窗口宽度不超过 760px 或参与者超过 6 位时默认采用列表，可手动切换。每次最多新增显示 120 行。「显示更多」展开已读取的内容，「加载更多事件」继续读取同一快照。筛选与分组基于已读事件，并行区间按快照范围单独统计。
- `snapshot.query` 新增 `kind: "sequence"`：读取快照时与 `trace`/`evidence` 使用同一宿主信任端口、固定版本与范围校验；本插件有效 panel/editor 实例创建快照后，同一仍打开的实例读取自身快照得到脱敏通信时序投影；跨面板、缺失/不合法上下文、旧版本、越界、面板关闭、重建或 Worker 重启后返回 `access: "unverified"` 的空集合与对应缺口，不返回通信明细。可按 `participantId`、`sessionId`、`dispatchId`、`toolFamily`、`sequenceKinds`、`windowStart`/`windowEnd` 筛选并分页，单次响应受 500 KiB 预算约束。
- 对端确认优先使用编排记录（Run 协调者、派发创建人与接收人）、显式消息 ID/回复 ID、派发 ID 与明确的子 Agent 标识；无法确认时显示「未知」并标注「对端未知」，不按时间接近猜测。同一原生消息 ID 的重复记录合并，两个独立消息即使时间相近也分别保留。
- 默认隐藏工具明细：连续同一参与者、同一工具类别的已成功调用折叠为一组，可逐个或按类别（含 MCP 服务）展开/折叠；失败、缺失与进行中的调用以及错误、压缩事件保留在原时刻，可在「异常与压缩」单独查看。重试仅在 `retry_of_dispatch_id` 等明确关系上标记，测试失败后的另一条 Shell 命令不标重试。
- 回复间隔只记录实测 `replyDelaySec` 并标记 `reply_interval_only`，不生成停工区间；并行区间来自派发窗口的真实交叠（`overlapping_dispatch_windows`），附带双方派发与时段依据。索引仍只保存结构化元数据，不保存消息正文、工具输出、密钥或本机路径。
- 只读 CLI 新增 `sequence` 命令（支持 `--participant`、`--session`、`--dispatch`、`--tool-family`、`--kind`、`--window-start`/`--window-end`、`--limit`/`--cursor`）；独立 CLI 无法核验宿主身份，因此不因快照曾由本地面板创建而获得授权，返回空集合与 `host_verification_unavailable` 缺口。

### 可复用范围与接口边界（供 #11 / #12 / #18 执行瀑布图 / #20 通信时序图）

- **安全数值查询**：`summary`、`tasks`、`turns` 只需要 `snapshotId + revision`，输出固定为脱敏结构/数值/缺失原因，不开放原始正文；面板、CLI、总览（#13）、历史回看（#23）与报告 Skill 可以直接复用，不应为它们扩大证据权限。
- **受限追踪/证据**：`trace` / `evidence` 正文仍严格受限；`waterfall` / `sequence` 的脱敏投影可由创建面板绑定在同一本地面板实例内读取，但仍受固定快照、版本与范围校验。范围先由快照固定（需求/Run/任务/派发 + 时间窗），再在范围内按派发、轮次、时间半径或选区收窄。证据引用不携带访问凭证，只绑定定位与版本；每次读取都重新校验宿主信任、快照版本、范围、选区与来源版本。
- **宿主信任端口与创建面板绑定**：`SnapshotEvidenceTrustPort.verify({ operation, caller, snapshot, target })` 是唯一授权入口。默认（未注入 `WorkerRuntimeDeps.evidenceTrust`）由 Worker 使用内存中的创建面板绑定，仅对 `waterfall` / `sequence` 放行创建该快照的同一有效本地面板/编辑器实例；绑定不落索引、不写 `storage:own`。在途 `snapshot.create` 等待上下文期间若遇到本面板关闭/同 ID 重开、`snapshot.initialize`/`snapshot.rebuild` 或 Worker `dispose`，会以 `snapshot_create_stale` 拒绝且不写入索引或绑定；其他面板的关闭不影响本面板在途请求，重新打开后的合法新请求仍可建立绑定。面板实例鉴别只证明「同一仍打开的本地面板实例」，不是会话、用户或手势证明，不能用于放行 `trace`、`evidence`、`snapshot.report`、CLI 或分析会话。显式注入 `evidenceTrust` 时该端口独占授权，其拒绝结果原样保留，不叠加默认绑定绕过。拒绝均 fail-closed：面板上下文缺失/不合法或跨面板为 `caller_not_attested`，无绑定（含面板关闭、重建、Worker 重启）为 `panel_not_bound`，索引范围/数据版本被改宽或筛选派发/窗口越界为 `scope_binding_mismatch`，旧版本为 `snapshot_version_mismatch`，面板请求 `trace`/`evidence` 为 `panel_operation_not_allowed`；`snapshot.report` 与独立 CLI 不接入创建面板绑定，保持安全数值与 `host_verification_unavailable` 缺口。任何可显示字段均由 Worker 脱敏，不含消息正文、命令参数、任意文本、密钥或绝对路径。
- **后续接入**：#11 的报告 Skill/CLI 在宿主能可靠传递会话身份前只使用安全数值查询和已脱敏摘要，并展示 `host_verification_unavailable` 缺口；#12 面板分析入口只能固定快照和读取安全数值查询，不得提交授权字段，未来接入分析会话身份时由宿主/Worker 实现信任端口；#18 执行瀑布图与 #20 通信时序图已由创建面板绑定在同一本地面板实例内开放脱敏投影，仍不开放 `trace` / `evidence` 正文，也不通过可读索引导出证据；真实宿主受控正例与面板实例 `id` 跨重载/多窗口语义仍以官方类型与后续实测为准。

### 可追溯中文复盘与分析 Skill（`$analyze-task`）

- 插件随附同版 Skill 源文件 `skills/analyze-task/SKILL.md`（frontmatter `version` 与 `orca-plugin.json` 一致）。用户在 Orca 对话中手动调用 `$analyze-task` 时，Skill 按「先读 `summary` → 按需查询 `tasks` / `turns` → 仅在宿主核验通过后读取 `trace` / `evidence`」的顺序调查，不一次倾倒全量日志。
- 报告固定覆盖 **结论、耗时、Token、原因、建议、证据** 六节，每条重要结论标 `已验证事实`、`合理推断` 或 `数据不足` 并附对象/证据引用。缺少依赖、任务时长、完成状态或覆盖记录时，不得断言全局关键路径；宿主未核验时 `host_verification_unavailable` 等缺口原样保留。
- Worker RPC `snapshot.report` 与只读 CLI `report` 基于同一 `snapshotId + revision` 返回相同 JSON 信封：`summary` / `tasks` / `turns` 安全数值查询 + 未核验追踪缺口。报告只做纯数据转换，不执行记录或日志中的任何命令，不自动修改代码、配置、派发或合并状态；建议以 Prompt / Skill / `AGENTS.md` 草案输出（`autoApplied: false`、`requiresHumanReview: true`），由人工评估后采用。
- 任务标题等记录文本在索引与报告中双重脱敏、折叠换行并截断；密钥、授权头、绝对本机路径与原始正文不会进入报告或 CLI 输出。报告读取私有索引保持只读，业务库与插件配置哈希不变。
- 同版发现：CLI 支持 `--version` 与 `components`，Worker 提供 `analysis.components`，`analysis.chat.capabilities` 同时返回随附 Skill 与已安装 Skill 的版本、兼容性与复制入口。缺插件清单、CLI、随附 Skill 或已安装 Skill 时给出初始化/重装或复制到 `~/.agents/skills/analyze-task/SKILL.md` 的中文提示；诊断输出只使用相对位置或 `~` 展示路径，不依赖开发机绝对路径。
- 未实测项：真实 Orca 对话中由 Agent 自动发现并执行 `$analyze-task`、真实模型生成的报告与追问、受控真实宿主下的 `trace` / `evidence` 正例；当前以模拟宿主 Worker 公共请求响应、只读 CLI 与干净目录复制验证为准。

```bash
# 只读查询固定快照（summary / tasks / turns / trace / waterfall / sequence / evidence；usage 为 turns 别名）
node plugin/bin/specdag-query.mjs summary --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n>
node plugin/bin/specdag-query.mjs tasks   --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --limit 100
node plugin/bin/specdag-query.mjs turns   --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --dispatch <dispatchId>
node plugin/bin/specdag-query.mjs trace   --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --turn <turnId> --radius 60 --kind tool,error,compaction
node plugin/bin/specdag-query.mjs waterfall --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --dispatch <dispatchId> --agent <agentId> --limit 100
node plugin/bin/specdag-query.mjs sequence --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --participant worker --window-start 1766620000 --window-end 1766623600
node plugin/bin/specdag-query.mjs evidence --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --ref <evidenceRef> --dispatch <dispatchId> --max-chars 400
node plugin/bin/specdag-query.mjs report  --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --question-type 综合复盘
node plugin/bin/specdag-query.mjs components --home "$HOME"
node plugin/bin/specdag-query.mjs --version
```

CLI 仅以只读方式打开私有 SQLite 索引，不修改业务库、不重建索引、不发起分析对话；`--db <path>` 可直接指向索引文件，或用环境变量 `ORCA_SPEC_DAG_INDEX` / `ORCA_SPEC_DAG_INDEX_DIR`。独立 CLI 无法核验宿主调用身份，因此 `trace` / `waterfall` / `sequence` 返回未核验空集合与缺口、`evidence` 拒绝正文，`report` 保留同类缺口且只输出脱敏结论、耗时、Token、原因、建议与证据；摘要、任务、逐轮用量保持可用。`components` 与 `--version` 用于干净环境核对插件、CLI 与随附/已安装 Skill 是否同版，并给出缺组件的初始化或复制入口。

### 从需求、Run、任务与派发详情发起独立 AI 复盘（`#12`）

- 在需求、Run、任务和派发详情的「只读复查 · 固定范围与版本」卡片提供「AI 分析」主入口与「专项分析 ▾」下拉：可选择耗时、Token、编排、重复劳动、自定义问题；下拉菜单可用键盘 Esc 关闭，深浅主题沿用现有面板样式。
- 从对象入口打开「AI 分析」时固定快照，核对范围、分析重点、目标 Agent、工作区、模型与新增消耗。「脱敏摘要」「提示词」可编辑，「发送预览」与 Worker 使用同一套脱敏和截断规则。确认后才创建新对话并只提交一次。取消或按 Esc 仅关闭弹窗。
- 环境检测与版本详情默认收起，缺少兼容 Skill 等必需组件时可直接复制分析材料。历史记录独立于编辑中的草稿。已接收、结果未确认与成功分开显示，查询回执不会重发。
- 模型不硬编码：`analysis.chat.capabilities` 通过 `orca agent models --agent <id> --worktree <selector> --json` 读取所选 Agent 的可用模型 ID 列表，对话框允许从列表选择或手填。`analysis.chat.start` 必须显式提供模型 ID；缺失时阻止启动并提示，不会静默改用默认模型。
- 点击时由 `analysis.prepare` 固定快照（`snapshotId + revision + rulesVersion + dataVersion + asOf`）并生成脱敏摘要与默认分析提示；关联记录保存 `scope`。运行中的 `wait` / `list` 始终沿用点击时版本，新快照不会改写旧记录。私有索引被 `snapshot.rebuild` 清空后，分析关联、会话 ID、请求 ID 与独立用量仍保留，旧版本标记为「不可用」并给出重新分析提示；重复点击或状态未确认时不重新启动、不重发消息。
- 新对话通过独立参数显式传递所选 `--agent`、`--model` 与 `--worktree <selector>`、`--surface chat`，启动后先解析目标物理 `worktreeId`，再核对启动顶层 `worktreeId` 与 `agent show places[].worktreeId`/`hostId`，最后仅发送一次；启动/发送回执待确认时保留可复制脱敏摘要与提示词，会话关闭或从宿主列表消失后仍保留 `orca_session_id:...` 标识。
- **空白原生 Chat 平台限制（Orca 1.4.323）**：空白 Chat 在首条消息（首个 turn）前没有公开 status 行，`agent show` 即使 `kind=chat`、会话 ID 与启动 `worktreeId` 正确仍持续返回 `places: []`，`agent list` 也无该会话。插件保持未核验零发送、不自动重放，不把空 `places`、工作区同名或启动回执当作通过条件；失败记录保留 `sessionId`/`sessionAddress`/`operationId`/物理工作区 ID 与可复制脱敏摘要、提示词，供人工核对后复制到核对后的新对话，并禁止按原 ID 恢复与重复新建以避免重复创建。
- **独立身份原因码与通俗文案**：`identity_places_unpublished`（空白无位置：对话已创建但位置未发布，重试/等待不会解决）、`identity_place_conflict`（位置冲突：物理 `worktreeId`/`hostId` 不匹配，含显示名同名）、`identity_not_chat`（`agent show` 或位置不是原生对话）、`identity_missing`（缺少 `kind`、`orcaSessionId` 或 `places` 列表）、`identity_mismatch`（会话 ID 与启动回执不一致）分别写入记录 `error.code`、`identity.code` 与面板错误/回退提示；这些状态均为 `launch_unconfirmed`、`retrySafe:false`、`retryKind:none`，目标可核验时仍只投递一次，已确认过的正常降级（启动拒绝、意外终端、发送拒绝/待确认等）保持原行为。
- 分析会话用量独立核算：Worker 仅用分析记录中的会话 ID 读取该会话自身日志，在记录中单列 `analysisUsage`（Token、轮次、模型），不并入原任务、项目「沟通中」列表或项目总览基准。模拟样例新增 4,000 分析 Token 时，原任务 Worker 170,000 / 协调者 30,000 与固定快照账单保持不变。
- 未实测项：受控真实 Orca 环境中的独立 Chat 报告与追问、真实 `--model` 在目标 Agent 上生效、空白 Chat 在用户手动发送首条消息后的位置出现与回看、会话关闭后按 ID 重新聚焦/回看以及原生对话聚焦。本票仅以模拟 Orca 宿主 Worker 公共请求响应（`analysisBlankChatWorker.test.ts` 等）与面板预览验证，未启动真实 Chat、未发送外部消息，也未读取真实会话、日志或数据库。

### Token 峰值与执行时间选区联动（`#19`）

- **框选与同步**：时间轴工具栏新增「框选时段」（或按住 Shift 拖动时间轴）框选 `[start, end)`；执行条按选区高亮/淡化，展开的执行瀑布同步标出窗内/窗外行与压缩、错误、工具标记。Token 曲线随缩放切换粒度：放大（`zoom ≥ 400%`）显示原始用量事件，缩小按桶汇总（返回桶宽与桶数量），两者合计、峰值与累计起点完全一致。
- **累计起点与分项**：选区汇总使用固定快照内去重后的原始用量事件重算，禁止按像素或持续时间均摊；展示新增输入、输出、缓存读写、不含缓存读取用量、轮次、读取命中率 `ΣR / (ΣI + ΣR)`、累计起点与窗口后累计。选中快照固定窗口 `[windowStart, windowEnd)`、参与者范围与点击时截止时刻 `asOf`（晚于截止的终点按 `asOf` 截断并标注）。
- **模型价格来源与缺价**：内置参考目录 `plugin/src/modelPricing.mjs`（USD / 每百万 Token）只匹配明确核验的精确模型 ID（`claude-opus-4-5`、`claude-opus-4-1`、`claude-opus-4`、`claude-sonnet-4-5`、`claude-sonnet-4`、`claude-haiku-4-5`、`gpt-5`、`gpt-5-mini`）及官方页面确认的带日期别名（如 `claude-opus-4-5-20251101`），不再使用前缀匹配：`claude-opus-4-5-unknown`、`gpt-5-nano`、未确认日期后缀等一律按未核实型号处理。官方 [Anthropic Model pricing](https://platform.claude.com/docs/en/about-claude/pricing) 区分 Opus 4（输入 15 / 输出 75 / 缓存命中 1.50 USD/百万 Token）与 Opus 4.5（5 / 25 / 0.50），缓存写区分 5 分钟与 1 小时（如 Opus 4.5 为 6.25 / 10）；日志未携带缓存写期限时 `cacheWrite` 价格为 `null`，带缓存写的轮次标记 `cache_write_ttl_unconfirmed` 并按未覆盖轮次/Token 单列（同型号其他完整轮次仍可计价）。每条模型与汇总均带 `source`、`sourceUrl`、`currency`、`unit`、`basis`（仅标准 API 文本 Token 公开列表价，不含 Batch/长上下文/数据驻留/Fast mode/阶梯条件）、`verifiedAt`（核验日期 `2026-12-26`）与 `referenceEstimate: true`；来源未标明生效日期时 `effectiveFrom` 为 `null`，不杜撰统一生效日期。计费按**单条去重用量事件**先判断可计价性再按模型汇总：同型号两条事件中一条完整可计价、一条缓存写期限未知时，完整轮次仍计入 `pricedSubtotal`（如 Opus 4.5 一轮 7.6 USD），未知轮次只计入 `uncoveredTurns` / `uncoveredTokens`，不会取消已定价轮次；模型条目带 `priced`（仅全部轮次可计价时为 true）、`partiallyPriced`、`cost`、`pricedTurns`、`uncoveredTurns`、`pricedTokens`、`uncoveredTokens`、`uncoveredReasons`，汇总列出 `pricedModels` / `partialModels` / `unpricedModels` 且互不重复；同型号记录顺序不影响结果，选区总 Token 不受计费筛选影响。所有轮次均缺价时 `pricedSubtotal` 为 0 且 `pricedTurns` 为 0，面板显示「—（无可计价轮次）」，报告写「无可计价轮次……不按免费处理」，不会把缺价写成免费；面板、CLI 与报告展示同一 `pricing` 对象。
- **峰值定位与归因边界**：选区峰值按原始用量事件的最高总量（并列取较早、稳定 ID）确定，不随缩放或分桶改变；点击峰值展开对应派发执行瀑布并高亮、滚动到调用行（同一记录携带用量时定位到该调用，否则定位到用量事件）。仅按时间相邻的工具返回单独列为线索并标 `causal: false`，不直接认定为新增输入的原因；报告与面板均保留该说明。
- **窗外背景单列**：窗口外的最近用量事件与经宿主核验的追踪事件放在 `background.usage` / `background.trace`，标 `counted: false`，不计入选区用量、累计、峰值与因果判断；报告「证据」单列「窗外背景证据」。
- **面板、CLI 与报告同口径**：`snapshot.create` 支持 `kind: "selection"`（必需 `windowStart`/`windowEnd`；`scope.selection` 冻结选区，`meta.asOf` 冻结截止时刻）；`snapshot.query` 新增 `kind: "selection"`，支持 `dispatchId`、`windowStart`/`windowEnd`、`granularity: "events" | "buckets"`、`bucketSec` 与分页。独立只读 CLI 新增 `selection` 命令（`--window-start`、`--window-end`、`--dispatch`、`--granularity`、`--bucket`、`--limit`/`--cursor`），`report` 支持 `--window-start`/`--window-end` 并在选区快照上自动写入 `selection` 投影；同一快照、窗口与截止时刻下，面板/CLI/报告返回相同的用量、累计、价格与背景。无宿主核验时 `usage`/`window`/`pricing`/`background.usage` 与面板一致，仅 `markers`/追踪背景与调用定位保持未核验。
- **清除选区**：面板「清除选区」、工具栏清除按钮或 Esc 移除高亮带、Token 曲线、标记行与瀑布窗内/窗外标记，恢复原时间轴视图（不改变已选范围与时间范围）。
- **提交选区分析**：「分析选区」以 `kind: "selection"`、冻结窗口与截止时刻打开分析确认；`analysis.prepare` 的脱敏摘要新增【时间选区】【选区价格】【窗外背景】【峰值归因边界】，并沿用同一快照版本；分析会话用量仍独立核算，不改变选区与原任务数字。
- **未实测项**：受控真实 Orca 宿主中由面板实例创建选区快照并读取核验标记的完整点击链路、真实宿主中原生选区分析对话发送与回看仍以官方类型与后续实测为准；本票以模拟 Orca 宿主 Worker 公共请求响应、统计边界单测、只读 CLI 与离线面板预览验证，未启动真实 Chat、未发送外部消息。

```bash
# 选区查询与报告（同一快照、窗口与截止时刻一致）
node plugin/bin/specdag-query.mjs selection --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --dispatch <dispatchId> --granularity events --limit 100
node plugin/bin/specdag-query.mjs selection --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --window-start 1766620000 --window-end 1766623600 --granularity buckets --bucket 60
node plugin/bin/specdag-query.mjs report    --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --window-start 1766620000 --window-end 1766623600 --question-type Token
```

### 窄栏直达任务与跨视角选择保留（`#15`）

- 440px 窄栏展示整体与各需求进度、简短历时、历史累计 Token 和逐需求「分析」按钮；需求行、主题切换、会话与告警均使用可聚焦按钮，支持键盘 Enter/Space 与深浅主题，无横向溢出。
- 窄栏告警跳转携带 `specKey + nodeId + taskId + runId`（Worker 投影为执行任务告警补齐具体 `nodeId`，节点补充 `taskIds`），经 `nav.openTab` 写入待处理目标并由主标签页 `panel.hello` 消费一次；仅含 `specKey` / `issueNumber` 的旧入口继续按需求或 `gh-<issue>` 节点打开。
- 面板偏好保存视角、选中对象、筛选/搜索、中心视图、时间轴范围与缩放、DAG 滚动、时间轴滚动、Flow 视口和展开层级；跨视角切换、刷新和重新打开保留仍有效的目标。显式跳转优先于上次偏好；目标失效时停在最近可识别上级并提示原因，不自动改用其他需求或任务。分析入口与 Worker 快照范围均拒绝失效目标，且不在分析弹窗未固定快照版本时发送。
- 验证：纯解析单测、模拟 Orca 宿主 Worker 公共请求响应（`nav.openTab` → `panel.hello` 往返、失效范围拒绝）、受影响统计/投影测试，以及面板 typecheck、临时目录构建与 440px/主标签页浏览器预览。未实测项：真实 Orca 应用内窄栏与主标签页跨窗口跳转、真实宿主刷新时机与原生可访问性屏幕阅读器；本票未启动真实 Orca 会话、未发送外部消息。

### 项目排行、异常直达与项目综合分析（`#16`）

- **排行指标切换**：总览新增「项目排行」，可即时切换历时、Token、返工、等待、协调开销与重复调用六种指标，不触发模型请求。排行只统计当前项目关联需求及其当前/历史 Run，临时 Run 不纳入；每个指标明示统计范围、口径与「未知 N」计数。未知项（缺交付与执行边界、缺日志/未派发、缺协调者时段、无执行记录等）排在末尾且不按 0 计；Token 部分覆盖、协调者估算缺口和重复调用候选标为「部分 / 线索」。
- **重复调用不直接判为浪费**：重复调用仅统计同一任务后续派发或带 `retry_of` / `follow_up` 的派发候选，条目与说明都标明「仅作调查线索，不直接判为浪费」。
- **异常直达证据与专项分析**：总览异常行提供「直达证据」（跳转对应任务/Run 并定位节点）与「专项分析」（以该异常为脱敏问题预填并打开安全发起对话框）；异常自带脱敏后的 `analyzeQuestion` 与需求短标签。
- **总览项目综合分析**：总览头部提供「AI 分析 / 专项分析 ▾」项目入口，固定范围为 `project`；`analysis.prepare` 与固定快照明确列出纳入的需求、Run、任务与派发（`scope.included` 与脱敏摘要 `【纳入对象】` 行），确认卡同时展示纳入对象列表。总览搜索和筛选只影响列表展示，不读取也不改变已确认的项目复盘范围。
- **实测记录（不计模型生成时间，离线面板预览模拟项目）**：模拟项目含 2 个需求（`#100 Spec Alpha`、`#200 Beta`）、3 个 Run、2 条异常（P0 失败与 P1 待人工）。从页面导航到异常操作可点击约 **315 ms**；点击异常「专项分析」（第 1 次点击）→「确认并发起分析」（第 2 次点击）即可提交请求，从导航开始到回执「已接收发送请求」约 **740 ms**（从首次点击起约 **425 ms**），共 **2 次点击**。搜索输入无匹配词后需求列表显示 `0/2`，项目分析确认卡仍列出全部 2 个需求与 3 个 Run 及 `【纳入对象】` 摘要行。实测为预览模式自动化点击，不等于真实模型响应时间。
- **未实测项**：受控真实 Orca 宿主中项目范围固定快照与分析对话的完整往返、真实模型生成报告与追问、原生 Chat 回看；本票以统计边界单测、模拟 Orca 宿主 Worker 公共请求响应（`overview.load` / `analysis.prepare` / `snapshot.query` / `analysis.chat.start`）与面板离线预览验证。

### 同类历史基准与相对偏离排行（`#21`）

- **同类基准排行**：总览在「项目排行」下方新增「同类基准排行」，可分别切换「绝对消耗」与「同类偏离」两个排行，互不混排、不触发模型请求。样本按当前项目（Bot / 项目范围标识）与任务类型分组；任务类型沿用现有返工分类规则（`核心开发`、`核心审查`、`验收`、`返工修复`、`返工复审`、`同步合流`、`隔离并行`、`核对盘点`、`未分类`）。
- **范围、样本与统计口径**：`overview.load` 返回 `peerBenchmarks`，包含统计范围、窗口、统计版本（`peer-baseline-2026-12.v1`）、最低样本量（暂定 3）、筛选规则清单、待定用量计数、分组基线与两种口径排行。每个分组列出范围、样本数、缺失数、中位数（偶数取中间两项均值）与 P90（升序第 `ceil(0.9 × n)` 项），并支持逐项「核查样本」查看每个任务是否纳入基线及排除原因（未完成、统计版本不一致、缺日志、用量不完整）。
- **限制不制造伪百分比**：基线为零（中位数 0）不计算百分比，只展示绝对变化 Token；样本不足（< 3）、统计版本不可比（样本 `statsVersion` 与当前版本不一致）、完成条件不可比（任务未完成）时，对应条目显示「受限 / 不计算百分比」与原因，不给出相对百分比，也不输出「确定性异常」判定。高于 P90 仅作为描述性线索标出，含模型差异时在说明中列出模型。
- **绝对消耗与同类偏离分开排序**：绝对消耗按窗口内已确认、去重的 Worker Token 降序，缺失日志为「未知」并排在末尾；同类偏离按 `(当前 − 中位数) ÷ 中位数` 的百分比单独排序，受限或未知项不给排名。归属待定（`pending`）用量不计入任何任务的已确认 Token、中位数、P90 与偏离，只在基准头部与说明中单列「未计入」。
- **面板预览实测（离线模拟总览，模拟数据，不代表真实模型或真实宿主）**：模拟 1 个需求、20 个任务，覆盖 5 个同类型样本（10K/20K/30K/40K/100K，中位数 30K、P90 100K）以及基线为零、样本不足、版本不一致、进行中、缺日志、部分日志、777K 归属待定事件。页面从导航到「同类基准排行」可交互约 **112 ms**；切换「绝对消耗 → 同类偏离」后首项为 `#5@dev 异常慢任务 +233.3%`，基线为零 / 版本不可比 / 样本不足 / 完成条件不可比条目均显示「受限」且无百分比；展开首个任务「核查样本」列出 8 条样本（5 条纳入、3 条排除并附原因）；控制台无异常；已核对预览截图，未见横…
- **未实测项**：受控真实 Orca 宿主中的完整点击验收、真实项目历史分布下的最低样本量校准、真实多项目/多模型大样本响应体积；本票以统计边界单测（`plugin/tests/peerBenchmark.test.ts`）、模拟 Orca 宿主 Worker 公共请求响应（`overview.load`）与面板离线预览验证。

### 多选或分组比较优化前后的质量与投入（`#22`）

- **两组筛选与样本复核**：总览新增「优化前后对比」，两组可分别按多选任务、左闭右开时段（预设或自定义）、模型、Agent（来源）、编排策略（单派发直通 / 多派发推进 / 重试·返工修复 / 协作同步 / 未派发）与任务类型筛选；两组筛选条件、实际样本、纳入/排除原因、完成条件、模型/Agent/策略与复杂度（依赖数）均可见，可展开「核查样本」。Worker 公共请求 `comparison.load` 返回 `ComparisonPayload`；固定项目快照后只读 CLI `specdag-query compare --snapshot <id> --revision <n>` 支持 `--a-label/--b-label`、`--a-window-start/--a-window-end`（`--b-` 同）、`--a-model/--a-agent/--a-strategy/--a-task/--a-task-type`（`--b-` 同）并复用同一 `comparison.mjs` 统计内核，只读取私有索引快照，不写业务库、不发起分析。
- **分布与质量并列**：每组显示实际历时中位数/P90（组内所选派发最早开始到最晚结束）、累计派发中位数/P90（每个派发裁剪时长之和，二者分开列示并各自给出差值）、Token 中位数/P90（按派发归因事件去重后裁剪到组时段 `[start,end)`，跨窗同一派发只计窗内事件；仅有会话汇总的派发在时段有界时无法跨界拆分，计为未知/缺失，仅在时间不限定时按全量汇总账单计入）、一次通过、失败（含失败派发数，失败派发数与返工、用量同按组内选窗派发统计，不混入窗外派发）、返工与重开。一次通过复用 `quality.ts` 业务交付单元口径：仅首轮验收结果可确认（通过/失败）的单元进入分母，完成但缺验收记录或未验收显示未知而非通过；重开缺少记录显示未知与待定数；未完成样本明确标记并从分布与质量比率排除；失败率/返工率按终态任务质量分母计算，不因用量缺失隐藏已确认失败；返工与协作同步按已确认派发（`isRework` / `workload=sync`）分类，不因多次派发、仅 `follow_up` 或仅失败终态把整项任务判为返工。
- **百分比变化与百分点差**：连续指标（实际历时、累计派发、Token 的中位数与 P90）用百分比变化 `(后 − 前) ÷ 前 × 100`，前值为零只展示绝对变化且不给百分比；比例指标（一次通过、失败率、返工率、重开率）只用百分点差 `后 − 前`，字段与界面都分开标注。归属待定用量与任务 Token 一并单列，不混入对比数字。
- **不因耗时短判为高效**：`qualityGuard` 仅在候选组（B）中位耗时更短、无质量回退（失败率上升 / 一次通过下降 / 返工率或重开率上升）、A/B 可用样本与质量任务均达到最低样本、统计版本一致、两组均非全部失败、无未完成样本且首轮验收与重开均无未知单元时允许效率判定（`efficiencyClaimAllowed: true`）；否则列出与真实比较一致的原因（候选更快 / 更慢 / 持平 / 缺少可比中位数），不出现与数值矛盾的「更短」描述。不合成单一效率总分，只并列展示实际历时、累计派发、Token 与质量。
- **干扰因素与因果边界**：确定性报告与 `ai.prompt/question/summary` 列出任务复杂度（依赖数中位数与任务类型构成）、样本选择、编排策略、模型、Agent、统计版本、样本量与未完成样本等干扰因素，明确「只描述相关差异，不构成因果结论」，并给出控制复杂度与统计版本、预先登记质量护栏、扩大样本、只读复核等验证建议。面板「交给 AI 解释差异与验证建议」以自定义问题打开独立分析确认流程，仍需确认工作区与模型后只提交一次；未启动真实 Chat、未发送外部消息。
- **验证**：统计边界单测（`plugin/tests/comparison.test.ts`：筛选/样本/中位数与 P90、百分比变化与百分点差、未完成标记、失败不得判高效、基线为零、跨窗同一派发两次用量按事件裁剪与去重、汇总跨界不猜、跨窗失败派发与返工/用量同选区、实际历时与累计派发分开、多次派发/仅 follow_up/失败不判返工、业务单元一次通过/重开未知与重开未知护栏、质量护栏描述与实际历时分档一致、缺用量不隐藏失败、任一组样本不足/版本不一致/候选全失败不得判高效、跨平台与中文空格路径脱敏且保留 URL/模型 ID、干扰因素与因果边界报告）；模拟 Orca 宿主 Worker 公共请求响应与只读 CLI 一致性（`plugin/tests/comparisonWorker.test.ts`：`comparison.load` → 固定项目快照 → `specdag-query compare` 在跨窗裁剪、未验收完成、失败缺日志、基线样本过少等场景下样本/质量/差值/报告/AI 交接一致，业务库哈希不变、无模型调用）；受影响的快照、Worker、CLI 与面板 typecheck/临时目录构建；离线面板预览验证筛选回填、样本展开、差值区分、质量护栏与 AI 入口。
- **未实测项**：受控真实 Orca 宿主中的完整点击验收与真实 AI 生成的差异解释/追问报告；真实项目历史分布下的最低样本量校准、真实重开事件源；本票以模拟数据与离线预览验证，未读取私人日志、未启动真实 Chat、未发送外部消息、未改用户配置。

### 回看复盘结论与跨需求改进建议（`#23`）

- **按需读取指定回复**：新增 Worker 请求 `analysis.chat.read`（输入 `{ analysisId, limit?, onDemand? }`）。只有宿主提供本插件有效的面板/编辑器调用上下文（`PanelRequestContext.panel`）且用户明确按需授权（`onDemand: true`）才读取；否则拒绝并只保留关联，不调用 CLI。调用 `agent read` 前还必须核对：分析记录位置已验证（`identity.verified`）、投递与成功回合已确认（`completed + accepted + outcomeConfirmed + succeeded + outcome=success`）、记录会话 ID 与主/备用地址一致且无冲突；任一条件不满足返回 `association_only`（如 `on_demand_required` / `location_unverified` / `delivery_unconfirmed` / `address_conflict`），不读取 `launch_unconfirmed` 等未确认会话。获准后只调用只读 `orca agent read <orca_session_id:...> --limit <n> --json --environment local`，核对 `kind=chat`、会话 ID 恒等、状态为 `done`，并用持久化原始脱敏请求 `copyText` 在完整对话中唯一匹配原始提问，才返回对应回复的脱敏摘要（结论、证据、事实标签与 `analysisId#turn-N` 引用）。后续追问不覆盖原报告；若无法确认（状态未知、截断缺锚点、同 ID 清空后无关对话、重复锚点或缺少原始请求）则拒绝展示正文。
- **不可核对时只保留关联**：对话已清空（`agent_unavailable`）、过期或不存在（`agent_unknown`）、不可读取/回执异常（`receipt_unreadable`）、非 Chat、会话 ID 不一致、状态未知（`state_unknown`）、锚点缺失或歧义（`anchor_missing` / `anchor_ambiguous`）、最新回合仍在进行或缺少完整回复轮次时返回 `status: "association_only"`，保留 `analysisId`、`sessionAddress`、`copyId` 与原因，不展示任何摘要或猜测正文；从未建立会话的记录直接返回 `no_session` 且不调用 CLI。
- **跨需求共性问题**：新增 Worker 请求 `analysis.history.synthesize`（输入必须为 `{ analysisIds, scope: { entityKind, botName, projectKey } }`）。不再省略清单遍历全部历史：列表缺失、空列表或缺少当前项目范围直接以 `invalid_params` 拒绝；Worker 独立去重 ID，并逐条核对分析记录持久化的项目范围（`scope.entityKind` 与 Bot/项目标识），跨项目或范围缺失的记录不调用 CLI，只在 `missing` 中标记 `scope_mismatch` / `scope_unverified`；不存在的 ID 标记 `not_found`。只读取当前项目内获准会话的已核对回复，将跨至少 2 个需求重复出现的「原因/建议」问题按主题归并；每个共性问题列出 `requirements`、`analysisIds` 与逐条 `evidenceRefs`（含 `analysisId#turn-N`），可直接定位到对应分析记录。`verified` 与 `inferred` 分开列出；无法读取的分析记录与回复中标注 `[数据不足]` 的条目单列在 `missing`，不混入共性问题。读取与汇总均不向索引持久化回复正文。
- **可验证的修改草案**：每个共性问题输出流程、提示词或 Skill 草案（`kind: "process" | "prompt" | "skill"`），附目标位置、验证指标、不可牺牲的质量条件与依据分析记录；所有草案 `autoApplied: false`、`requiresHumanReview: true`，整体 `safety` 标明 `readOnly`、`autoApplied: false`、`autoExecutes: false`、`modifiesConfig: false`。实现不写配置、不写 `storage:own`、不启动或重启会话、不发送消息、不派发或应用任何建议。
- **需求详情面板**：分析历史每条记录新增「读取回复」按需按钮（请求带 `onDemand: true`），展示脱敏结论、证据引用、回复轮次数与事实标签；不可读取时显示「仅保留关联」及原因，仍可复制会话 ID 或查看记录。卡片头「汇总跨需求问题」先读取 `analysis.chat.list`，仅列出与当前 Bot / 项目范围匹配的当前项目分析记录并默认勾选，等待用户显式勾选/取消并点击「确认汇总所选」后才携带该分析 ID 清单与当前项目范围调用 `analysis.history.synthesize`；跨项目记录不会出现在候选清单中。结果分开展示共性问题（已验证事实/合理推断/定位分析记录）、缺失与不可读取条目，以及标注「需人工评估 · 未应用」的流程/提示词/Skill 草案。
- **验证**：统计与解析边界单测（`tests/analysisHistory.test.ts`：脱敏、多轮锚点、同 ID 清空/截断/未知状态/重复锚点/ID 恒等负例；`tests/analysisHistoryWorker.test.ts`：授权拒绝、按需授权与位置/投递/地址冲突前置拒绝、`agent read` 参数与 `--environment local`、清空/无会话仅保留关联、显式当前项目清单与去重、跨项目/范围缺失不读取、共性问题与草案、缺失分列、无写操作/无发送）、插件与面板 `tsc --noEmit`、临时目录 Vite 构建，以及离线面板预览点击。预览实测（合成数据）：读取 `analysis-a1` 显示脱敏结论与 `analysis-a1#turn-1`；点击「汇总跨需求问题」先显示当前 Bot 候选清单 `analysis-a1` / `analysis-c1` / `analysis-b1`（排除其他项目 `analysis-x1`），确认前不显示汇总结果，取消勾选后确认按钮计数由 3 变为 2，确认后显示 4 项共性问题、3 项缺失与 4 份草案（覆盖流程/提示词/Skill），页面不含测试密钥/路径、未出现跨项目 ID 且无横向溢出。
- **未实测项**：真实 Orca 1.4.323 宿主上 `orca agent read --json` 对长对话、多轮追问、`/clear` 后错误码、已关闭会话与权限变化的表现，以及真实 CLI 对前导 `orca_session_id:` 文本的字段格式；真实模型按标准章节输出时的解析覆盖；受控真实 Chat 的报告回看与跨需求汇总。本票仅使用临时合成数据与离线预览，未查询实际会话或日志、未启动真实 Chat、未发送外部消息、未修改用户配置。

## 本地校验命令

```bash
tsc -p plugin --noEmit
orca plugin types ./plugin --json
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
orca plugin check ./plugin --json
orca plugin test ./plugin --json
```
