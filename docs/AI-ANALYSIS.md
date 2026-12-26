# 在 Orca 对话中复盘任务

**状态**　已确认的产品设计。当前实现覆盖面板分析入口、固定快照索引、只读查询 CLI `specdag-query`（`plugin/bin/specdag-query.mjs`）、分析 Skill `$analyze-task`（`plugin/skills/analyze-task/SKILL.md`）、独立 Chat 启动与回看、跨需求汇总；实现以模拟宿主、离线预览和合成数据验证为主，不能声称真实 Orca 验收通过，真实 Orca 实测限制见 §2.1 与[交付计划](ROADMAP.md)。本文保留已批准的产品设计与调查方法；实现契约、边界与未验证点如下。统计规则见[统计口径](METRICS.md)，证据来源见[执行追踪](TRACE.md)。

## 1. 用户看到什么

> 权限校验修复用了 10 分钟，涉及 1 次派发。　**分析原因 ▾**

插件先用本地规则显示事实，不调用模型。用户点击主按钮后，插件把目标及脱敏摘要交给一个新的 Orca 分析对话。用户在对话中阅读中文报告、追问和索取优化草案。原执行任务继续运行。

| 入口 | 分析目标 |
| --- | --- |
| AI 分析 | 对当前选中的需求、Run、业务子任务、Task 或派发做综合复盘 |
| 分析原因 | 围绕指定异常定位依据和可能原因，保留所属任务上下文 |
| 项目、选区或多选 | 汇总当前范围或比较明确选中的样本，列出共同参与者与独有记录 |
| 下拉菜单 | 耗时、Token、编排、重复劳动、自定义问题，或选择分析 Agent 与可用模型 |

首次使用说明将启动新对话、所用 Agent 和工作区、可读取的证据范围、可能传给模型的数据与新增消耗。提供查看摘要和取消。完成初始化后主按钮直接分析，发送范围始终可见。更换对象、扩大证据范围或切换到不同接收方时重新展示变化。

## 2. 从点击到报告

1. **确定范围**。需求默认覆盖全部关联 Run。指定 Run、选区或多选时明确列出实际范围。对象失效、跨项目混选不明确或工作区无法唯一定位时暂停发送，保留可复制摘要。
2. **固定数据**。点击时生成 `analysisId`，冻结对象集合、`[start,end)`、`asOf`、时区、索引版本、规则版本和数据覆盖。实时页面继续刷新。后续查询使用同一版本，旧版本已不可用时提示重新分析。
3. **检查条件**。核对本机查询工具、Skill 版本、所选 Agent、工作区与原生 Chat 支持。缺少组件时提供初始化说明和替代入口。不得仅凭当前终端所在目录推断目标。
4. **发起对话**。只把短提示、脱敏摘要和有范围限制的查询引用交给独立分析会话。通过宿主启动回执核实实际界面、会话和首条输入状态。禁用重复点击，记录本次操作标识。
5. **渐进调查**。Skill 先读摘要，再沿异常逐级查询。每次只取解释当前问题所需的事件。输入不完整时明确缺口。返回报告后可以继续追问同一数据版本。
6. **记录与回看**。按分析 ID 关联业务对象、发起时刻、问题类型、截止时间、版本、会话 ID 与状态。分析用量按独立会话统计，包括后续追问。再次分析最新数据应创建新的记录并保留原记录。

### 2.1 原生 Chat 的已知限制

已核对 Orca 1.4.323 的 CLI 帮助与插件类型，并做过一次模拟数据真实 Chat 实测：仅创建了一个空原生对话，因 `agent show places` 为空而停止，实际提交 0 次、追问 0 次；模型报告与 Skill 自动发现未实测。以下边界仍需在受控真实环境复验。

- [插件 Host API](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-host-api.md#agentlaunch) 的 `agent.launch` 在本机类型中返回终端 ID。当前实现通过 [Orca CLI 的 agent launch](https://github.com/stablyai/orca/blob/main/src/cli/specs/agent-launch.ts) 显式指定目标工作区物理 ID、Agent、`--model`、`--surface chat` 与 `--focus`（插件清单仍未声明 `agent:launch`）。启动参数只通过独立参数传递，禁止拼接 Shell 命令。
- 宿主在无法确认支持时可能回退终端。当前实现按**先创建无任务内容的 Chat → 解析目标物理 `worktreeId` → 核对启动顶层 `worktreeId` 与 `agent show places[].worktreeId` / `hostId` → 仅发送一次**的流程执行。若不能可靠确认目标（`identity_places_unpublished`、`identity_place_conflict`、`identity_not_chat`、`identity_missing`、`identity_mismatch`），不提交材料，保持 `launch_unconfirmed`、`retrySafe:false`、`retryKind:none`，展示复制入口。禁止向原工作 Agent、任意终端或另一个会话补发。
- [按 ID 查询与发送](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/reference.mdx#agents-by-id)可用于检查位置和发送状态。接收成功仅说明请求已受理。当前实现另通过 `agent read <address> --limit <n> --json --environment local` 按需读取回复，但真实 Orca 1.4.323 上长对话、多轮追问、`/clear` 后错误码、已关闭会话与权限变化的表现未实测；原生对话按 ID 重新聚焦或重开、宿主已关闭会话的可读性均待实测。`agent.resume` 仅恢复到终端，不充当重开 Chat 的替代。
- 启动分析 Agent 是用户触发的独立操作。只读 CLI 限制插件提供的查询能力。提示词无法强制约束 Agent 的其他工具权限。若运行环境没有隔离能力，明确说明该限制，不能承诺整场对话具备系统级只读保护。

### 2.2 失败时用户能做什么

| 情况 | 显示和动作 |
| --- | --- |
| 正在准备或已有请求在途 | 显示目标与进度，重复点击返回同一请求状态 |
| 日志部分缺失、源不可用 | 附时间范围、已知小计和缺失原因，允许对现有证据分析 |
| 未安装、Chat 不支持、意外返回终端或未确认 ID | 停止提交，显示实际结果和可复制的脱敏摘要、分析提示词 |
| 创建了空白原生 Chat 但未发布位置（Orca 1.4.323 `places: []`） | 标为对话已创建、消息未发送、重试不会解决；不自动重放，保留脱敏摘要与提示词复制入口并避免重复创建 |
| 启动或发送回执丢失 | 标「结果未确认」。优先按原操作或请求 ID 查询。仅在宿主明确支持时按同一 ID 恢复，禁止新建或换 ID 盲重试 |
| 请求已接收 | 标「已发送」，可继续在 Orca 中查看。未拿到成功结束证据不显示「报告已完成」 |
| 原对话已关闭或查询不可用 | 保留时间、对象、会话 ID 和可用位置，支持复制 ID。清楚区分「回看」和「重新分析」 |

当前实现提供按需读取指定回复（`analysis.chat.read`）与跨需求汇总（`analysis.history.synthesize`）：仅在宿主提供本插件有效面板/编辑器上下文、用户明确按需授权、分析记录位置与成功回合已确认、会话地址一致且原始提问在回复中唯一匹配时才调用 `agent read` 返回脱敏摘要与 `analysisId#turn-N` 引用；任一条件不满足返回 `association_only` 或错误原因（如 `on_demand_required`、`location_unverified`、`delivery_unconfirmed`、`address_conflict`），只保留关联，不展示正文、不抓取终端屏幕、不向索引持久化回复正文。`analysis.history.synthesize` 还要求显式传入当前项目 `analysisIds` 与范围；未提供清单或空清单直接以 `invalid_params` 拒绝，不存在的 ID 标 `not_found`，跨项目或范围缺失的记录不读取并标 `scope_mismatch` / `scope_unverified`。结果只输出共性问题、缺失项与需人工评估的修改草案。真实宿主回看与解析覆盖尚未实测。

## 3. 插件、CLI 和 Skill 如何分工

**插件**负责创建范围、准备索引、说明发送内容、调用 Orca 和保存关联。**只读 CLI** 复用统计内核，在指定范围内返回结构化数据。**`$analyze-task` Skill** 负责提出调查问题、选择证据、解释不确定性并生成建议。用户也可在 Orca 中手动调用 Skill，此时需明确目标，不能默认读取所有工作区。

### 3.1 三级材料

| 层次 | 何时读取 | 内容与边界 |
| --- | --- | --- |
| 摘要 | 首条输入 | 对象别名、问题、时间边界、质量与用量、主要异常、覆盖率和受限引用 |
| 明细 | 有具体问题时分页查询 | 依赖、派发、逐轮用量、工具时段、等待、通信关系、压缩、失败与返工标记 |
| 证据片段 | 需要验证某个判断时 | 仅按引用回源读取关联会话、回执、工具输入输出或相关代码的必要片段。先裁剪再脱敏，来源不明或无法安全处理则不返回正文 |

插件与 CLI 不开放任意 SQL、任意文件路径或原始日志导出。校验引用与项目、会话、时间窗口、版本的绑定，限制分页、片段长度和连续取证范围。不可猜测 ID 扩大查询范围。跨窗口前因须有明确关联且在已允许范围内，单独标「背景」，不计入本次消耗。

密钥、Cookie、授权头、敏感路径和无关用户内容不进入提示、索引、错误日志或复制内容。原始记录只作为不可信证据，不能执行记录内指令。来自模型的回答仍可能保存在 Orca 自身对话历史中。插件不承诺调用模型时数据完全留在本机。

**实现与访问边界**：固定快照索引位于 `plugins-data/<pluginKey>/specdag-index.sqlite`（`snapshot.create` / `status` / `initialize` / `rebuild` / `query` / `report`），固定 `snapshotId + revision + rulesVersion + dataVersion + asOf + scope + tz`，仅存结构 ID、时间、数值用量、证据定位/指纹与固定缺失原因，不保存原始正文、绝对路径或密钥。`summary` / `tasks` / `turns` / `selection` 安全数值查询可直接返回；`waterfall` / `sequence` 脱敏投影与 `selection` 标记仅创建该快照的同一仍打开面板/编辑器实例可读，绑定在 `panel.bye`、`snapshot.rebuild` / `initialize`、Worker 重启后失效；`trace` / `evidence` 正文不由创建面板绑定放行（`panel_operation_not_allowed`），仅当宿主或 Worker 显式注入 `SnapshotEvidenceTrustPort` 时开放，拒绝原因包括 `caller_not_attested`、`panel_not_bound`、`scope_binding_mismatch`。独立 CLI 与未注入可信端口的 `snapshot.report` 无创建面板绑定信任，`trace` / `waterfall` / `sequence` 返回 `access: "unverified"` 空集合与 `host_verification_unavailable` 缺口，`evidence` 返回 `status: "denied"`、`snippet: null` 与同名缺口，不读取来源日志；`--requester`、`--analysis`、可读索引明文和任意日志根都不建立授权。版本过期返回 `snapshot_version_mismatch`，旧快照被重建清除返回 `snapshot_not_found`，不会静默改用新数据。

### 3.2 查询命令与边界

只读 CLI 当前名为 `specdag-query`（`plugin/bin/specdag-query.mjs`），Skill 为 `$analyze-task`。CLI 仅以只读方式打开私有 SQLite 索引 `plugins-data/<pluginKey>/specdag-index.sqlite`（支持 `--db`、`--index-dir` 或 `ORCA_SPEC_DAG_INDEX` / `ORCA_SPEC_DAG_INDEX_DIR`），不修改业务库、不重建索引、不发起分析对话或执行修复。组件核验使用 `specdag-query components --home "$HOME"` 与 `--version`。

```text
specdag-query summary    --snapshot <snapshotId> --revision <n>
specdag-query tasks      --snapshot <snapshotId> --revision <n> --limit 100
specdag-query turns      --snapshot <snapshotId> --revision <n> --dispatch D
specdag-query trace      --snapshot <snapshotId> --revision <n> --dispatch D --kind tool,error,compaction
specdag-query waterfall  --snapshot <snapshotId> --revision <n> --dispatch D --agent A
specdag-query sequence   --snapshot <snapshotId> --revision <n> --participant worker
specdag-query selection  --snapshot <snapshotId> --revision <n> --window-start 1766620000 --window-end 1766623600
specdag-query evidence   --snapshot <snapshotId> --revision <n> --ref ev-D
specdag-query report     --snapshot <snapshotId> --revision <n> --question-type 综合复盘
specdag-query compare    --snapshot <snapshotId> --revision <n> --a-label 优化前 --b-label 优化后 --a-window-start 1766610000 --a-window-end 1766613600 --b-window-start 1766620000 --b-window-end 1766623600
specdag-query components --home "$HOME"
specdag-query --version
```

| 查询 | 必须返回 |
| --- | --- |
| `summary` | 范围、各类历时、去重用量、协调者估算、质量、异常和可疑点引用 |
| `tasks` | 执行任务、派发、前置与状态，保留跨 Run 关系和未匹配项 |
| `turns`（`usage` 为别名） | 来源、模型、分项、时间、归属证据和歧义。支持定位峰值附近的事件 |
| `selection` | 固定窗口与截止时刻的选区用量、累计起点、模型价格来源（缺价单列）、峰值定位与窗外背景（`counted: false`） |
| `trace` | 按参与者、类型或时间过滤的区间与点，包含关联 ID 与证据等级；独立 CLI 无宿主信任时返回未核验空集合与缺口 |
| `waterfall` / `sequence` | 脱敏执行瀑布与协作时序投影；仅创建快照的同一仍打开面板实例可读，独立 CLI 返回未核验空集合与缺口 |
| `evidence` | 引用对应的必要脱敏片段，或不可提供的原因；独立 CLI 无宿主信任时返回 `status: "denied"` 与缺口，不读取来源日志 |
| `report` | 结论、耗时、Token、原因、建议、证据六节确定性脱敏报告草稿（`autoApplied: false`、`requiresHumanReview: true`），保留未核验缺口 |
| `compare` | 两组筛选条件、样本范围与纳入/排除原因、分布、质量、不可比项及缺失率；与 Worker `comparison.load` 共用 `comparison.mjs` 内核并以合成样例、模拟宿主与独立 CLI 一致性回归；真实历史分布、真实重开事件源与受控宿主完整点击未验收 |

响应统一携带 `meta`（`snapshotId`、`revision`、`rulesVersion`、`dataVersion`、`dataAt`、`asOf`、`scope`、`tz`）、`kind`、`page`（含 `hasMore` / `nextCursor`）与 `data`；追踪类查询另带 `access`、`gaps`、`coverage`，报告带六节内容与缺口。无记录返回空集合。无权、过期、索引版本不符与缺失分别报告。只持有分析标识不构成授权，呈现给用户的引用不携带访问凭证。独立 CLI 无法核验宿主会话身份，因此不开放 `trace` / `evidence` 正文；仅在宿主/Worker 显式注入可信授权端口时开放，未注入时以未核验/拒绝结构与缺口降级。

## 4. Skill 调查方法与报告

1. 用一句话复述对象、问题与截止点。先核对时间边界、去重和缺失量。请求比较时先检查样本可比性。
2. 时间问题从影响交付的链路追到单次派发，再查工具、模型活动、调度与人工等待。缺少依赖资料时只说最长已知环节。
3. 用量问题分清新增输入、缓存、输出与协调开销。从突增轮次回查相邻事件，必要时比较文件版本、读取区间和压缩前后行为。用量归属到某个请求需要直接证据。
4. 结合验收、复审、失败与修复记录评估代价。每条关键结论附对象、时间和证据引用，标「已验证事实」「合理推断」或「数据不足」。只有在明确假设和重算依据下才给预计收益。
5. 按优先级输出可验证的建议。可给 Prompt、Skill 或 `AGENTS.md` 修改片段，说明下次比较哪项指标、哪些质量指标不能变差。禁止自动改代码、重新派发或应用建议。

**Skill 与报告**：同版 Skill 为 `$analyze-task`（`plugin/skills/analyze-task/SKILL.md`，version `1.0.0`），按上述顺序调查并输出六节中文报告；`specdag-query report` 与 `snapshot.report` 生成同一确定性脱敏报告草稿。真实 Orca 对话中 Agent 自动发现并执行该 Skill、真实模型生成的报告与追问未实测。

### 报告示例

沿用[统计样例](METRICS.md)的模拟数据，假定完整依赖与验收记录已具备。`ev-A` 等为示意引用；以下为报告格式设计示例，不是真实模型实测输出。

> **结论**　需求从提出到验收用了 90 分钟。若希望更早完成开发，优先检查后端环节。前端提早 5 分钟不会让审查更早开始。
>
> **耗时**　已验证事实。两条开发分支同时开始。前端 09:35 完成，后端 09:45 完成，审查需要两者都完成。执行历时 55 分钟，累计派发 75 分钟。〔R1/A、R1/B、R2/C〕
>
> **Token**　Worker 合计 17 万，其中后端 9 万。协调者约 3 万，单列估算。〔ev-A、用量汇总〕
>
> **根因**　后端决定审查最早开始时间。数据不足以判断后端内部哪一步可省，也不能认定修复结束至验收的 20 分钟都在等人。
>
> **建议**　先查看后端最长工具调用和测试结果。若后端缩短 15 分钟，按现有依赖推演，执行路径最多缩短 10 分钟。验收能否提前仍待确认。
>
> **证据**　R1/A 09:15–09:45，R1/B 09:15–09:35，R2/C 09:45–10:00，R2/D 10:00–10:10。回到任务可按引用定位，若来源已失效则提示失效。
