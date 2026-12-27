# 需求交付图 · `orca-spec-dag`

面向多 Agent 并行研发场景的通用 Orca 只读插件：自动联接 **Orca Bot & Items / 项目 worktree 会话**、**GitHub 原生图（Sub-issues / `blockedBy` / PR）** 与 **本机只读 SQLite / 四端会话日志**，为管理者提供双层拓扑 DAG、项目级时间轴与精确 Token 归因工作台。

- **[协作分析](docs/COLLABORATION.md)** 从总览或顶栏查看仍阻塞的任务、修复交接、调度与正式答疑。点「查看交接记录」逐条核对，点击间隔切到「任务时间轴」对照同期工作，或用「分析这一项」预览脱敏材料。诊断本身不调用模型。
- **Bot 优先、项目可选**：顶栏选择器分组展示 Bot（置顶优先）与 Orca 项目；既支持 Bot Item 管理交付，也支持直接在项目 worktree 下开普通会话沟通需求，按同一链路（会话 → Run → Spec → 拆任务 → 执行）发现与监看。
- **零项目硬编码、零手工快照**：不依赖任何手工交接 JSON，自动从任意 Bot / 项目推导 GitHub 仓库与 Spec 泳道；无 GitHub 仓库时自动降级为纯本地 Run/Task 视图。
- **业务状态零写入**：所有 SQLite 连接严格使用 `{ readOnly: true }`；不提供启动、停止、重跑、改依赖、发消息或合并/关闭等任何写操作。
- **三速增量同步**：快轨（宿主事件 + `orchestration.db-wal` 监听）· 中轨（四端 JSONL 增量 tail + L2 数值缓存）· 慢轨（GitHub GraphQL 批量查询与离线降级）。
- **双形态视口**：主标签页（`.specdag` Custom Editor）高密度三栏 DAG 工作台与 `时间轴` 视角；右侧窄栏（`≤520px`）极简聚焦入口。

> 详细产品设计与技术规格见 [PRODUCT.md](PRODUCT.md) 与 [SPEC.md](SPEC.md)；插件目录内说明见 [plugin/README.md](plugin/README.md)。

---

## 目录结构

```text
plugin/                        # 可直接被 Orca 加载的插件目录
├── orca-plugin.json           # 插件 manifest（panel + .specdag customEditor + events + settings）
├── tsconfig.json
├── src/
│   ├── protocol.ts            # 前后端共享 TypeScript 契约（IPC 类型）
│   ├── discovery.ts           # Bot / Item / Repo / Agent / Worktree 自动发现与 Spec 分流
│   ├── attribution.ts         # 派发来源、混合 Run 隔离与业务子票匹配
│   ├── sessions.ts            # 会话归属判定、项目会话 Spec 推断、Bot 会话补挂
│   ├── githubSync.ts          # 慢轨：gh api graphql 批量拉取、分页、缓存与离线降级
│   ├── localOrchestration.ts  # 快轨：只读 orchestration.db + WAL watcher + Host API 聚合
│   ├── tokenTailer.ts         # 中轨：四端 JSONL 增量 tail + storage:own L2 缓存 + 全局去重
│   ├── timeStats.ts           # 时间内核：区间归一化 / 裁剪 / 并集 / 并行峰值 / 返工耗时
│   ├── timeline.ts            # 时间轴投影：Spec 分组、任务 / Dispatch 行、窗口裁剪汇总
│   ├── projection.ts          # 状态主权融合、双层 DAG 构建、返工规则、大 Spec 折叠、告警
│   ├── quality.ts             # 业务交付单元质量口径：首次结果 / 最终状态 / 修复 / 重开 / 测试 / 审查 / 一次通过
│   ├── requirementDetail.ts   # 需求详情投影：首屏通俗解释、阻塞与截止时间、复盘、任务派发、用量与分析历史
│   ├── nav.ts                 # 主标签页展开与只读宿主跳转
│   └── worker.ts              # activate() 入口、生命周期管理、RPC 注册与增量推送
├── panel/                     # 面板构建产物（Vite 输出，相对路径、离线可用）
└── tests/                     # discovery / sessions / projection / tokenTailer / timeline / worker 单测

panel-src/                     # React + React Flow 面板前端源码（Vite + TypeScript）
├── index.html
├── package.json
├── vite.config.ts
└── src/
    ├── main.tsx / App.tsx
    ├── bridge/orcaBridge.ts   # Orca worker IPC 桥接
    ├── store/                 # 状态机与 sync.patch 合并
    ├── components/            # 三栏布局、DAG、时间轴、总览、需求详情、分析对话框、窄栏、图标
    ├── hooks/ / lib/ / styles/ / types/
```

---

## 数据来源与架构

```mermaid
flowchart LR
  subgraph S["只读真相源（严格零写回）"]
    BOT["Orca Bot & Items<br/>orca bot list / item list"]
    AGENT["Orca 会话与项目<br/>orca agent / repo / worktree list"]
    ODB["orchestration.db (mode=ro)<br/>runs / tasks / dispatches"]
    SDB["agent-session-domain.db (mode=ro)<br/>agent_session_records"]
    LOGS["四端本地会话日志 (JSONL)<br/>Claude / Codex / Antigravity / OMP"]
    GH["GitHub 原生图 (gh api graphql)<br/>母票 / Sub-issues / blockedBy / PR"]
    HOST["Orca Host API<br/>workspace.list / agents.list / events"]
  end

  subgraph W["Trusted Worker"]
    DISC["发现与关联<br/>Bot/项目会话→Repo · Run→Spec"]
    FAST["快轨：事件 + WAL 监听"]
    MID["中轨：JSONL 增量 Tail + L2 缓存"]
    SLOW["慢轨：GraphQL 缓存 + 离线降级"]
    MERGE["融合投影<br/>双层 DAG · 时间轴 · Token 归因"]
  end

  BOT & AGENT & ODB & HOST --> DISC
  ODB & HOST --> FAST --> MERGE
  SDB & LOGS --> MID --> MERGE
  BOT & GH --> SLOW --> MERGE
  DISC --> MERGE
```

## 会话与 Spec 发现规则

- **会话归属优先级**：Bot Item `chat.id` → Bot 工作区名称 / Bot folder → 项目 git worktree（`repoId` 映射 GitHub 仓库）→ 未归属。同一会话只归一个来源，不重复出现在 Bot 与项目视图。
- **项目视图**：以项目 worktree 会话 / 无协调者 Run（dispatch worktree 全部同仓）为协调来源。
  - Spec 识别优先级：协调者 worktree `linkedIssue` → dispatch worktree `linkedIssue` → Run `objective` / task 文本中的 Issue 引用（`母票` / `Spec #N` / `owner/repo#N` / 裸 `#N`）→ 无母票则生成「本地 Run」Spec。
  - 文本引用经 GitHub GraphQL 校验存在性并归一到根母票；GitHub 不可用时仅采用显式标记与 `linkedIssue`。
  - 有 `linkedIssue` 但尚无 Run 的 worktree 会话生成「待拆解」Spec；其余活跃或 24 小时内结束的无 Run 会话展示为「沟通中」轻量列表（最多 20 条，不进入 DAG / 时间轴 / Token 账单）。
- **Bot 视图**：Bot Item 仍是 Spec 主账本；Bot 普通会话的 Run 命中已校验母票时，补挂到已有 Spec 或新建 Bot 会话 Spec；无母票的临时 Run 仅进入底层 Run 视角，避免污染主视图。
- **需求统计范围**按派发确定。Bot 视图按原生 Item 来源、事项链接和可验证的派发链归集。已关闭事项参与核对，不重新出现在活跃列表。单独打开 Run 仍能看到整轮。需求侧栏展开「派发归属」可核对纳入、排除及待核实数量，具体派发可查看来源依据和业务票线索。详见[统计口径](docs/METRICS.md)。
- **Token 归因**：项目会话与 Bot 会话的协调者窗口、Worker Dispatch 统一复用现有 `sessionId + 时间窗` 去重链路，不新增口径。

四端 Token 归因链路：`dispatch_contexts.assignee_orca_session_id` → `agent_session_records.providerHandleChain` → 四端真实日志文件；按 `message.id` / `total_token_usage` 签名 / `step_index` / `message.usage` 去重，并严格区分 5 级归因口径。

---

## 安装与开发

要求：[Orca](https://github.com/stablyai/orca) `>= 1.4.259`（支持 `pluginApi: 1`、Host API `>= 1.9`）。

```bash
# 本地开发加载（开发目录）
orca plugin dev load ./plugin --json

# 校验与测试
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
orca plugin check ./plugin --json
orca plugin test ./plugin --json
```

从目录安装插件：

```bash
orca plugin install ./plugin --approve
```

### 只读复查 CLI

面板固定需求、Run、任务或派发后，可用同版只读 CLI 复查同一份私有 SQLite 快照索引（`plugins-data/<pluginKey>/specdag-index.sqlite`）：

```bash
node plugin/bin/specdag-query.mjs summary --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n>
node plugin/bin/specdag-query.mjs tasks   --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n>
node plugin/bin/specdag-query.mjs turns   --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n>
node plugin/bin/specdag-query.mjs trace   --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --dispatch <dispatchId> --kind tool,error,compaction
node plugin/bin/specdag-query.mjs sequence --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --session <sessionId>
node plugin/bin/specdag-query.mjs evidence --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --ref <evidenceRef> --dispatch <dispatchId> --max-chars 400
node plugin/bin/specdag-query.mjs report  --index-dir "<orcaAppData>/plugins-data" --snapshot <snapshotId> --revision <n> --question-type 综合复盘
node plugin/bin/specdag-query.mjs components --home "$HOME"
node plugin/bin/specdag-query.mjs --version
```

同版分析 Skill 源文件位于 `plugin/skills/analyze-task/SKILL.md`，用户可在 Orca 对话中手动调用 `$analyze-task`。`report` 输出结论、耗时、Token、原因、建议、证据六节，区分已验证事实、合理推断与数据不足；缺少依赖或时长时不断言关键路径，敏感字段与伪指令仅作为不可信证据，不执行记录中的命令也不自动修改代码或配置。`components` 核对插件、CLI 与随附/已安装 Skill 的版本，缺组件时给出初始化/重装或复制入口，不依赖开发机路径。真实 Orca 对话内 Skill 自动发现与真实模型报告仍待受控实测。

输出包含时区、数据时间、规则/数据/快照版本、去重用量与缺失原因；过期版本或索引版本不兼容会明确失败并给出初始化提示，不会静默改用新数据。独立只读 CLI 无法核验宿主调用身份：`summary`/`tasks`/`turns` 安全数值查询保持可用；`trace`/`sequence` 返回未核验空集合与 `host_verification_unavailable` 缺口；`evidence` 拒绝正文并返回缺口，不信任 `--requester`、`--analysis`、可读索引明文或任意日志根；`report` 保留同类缺口并只输出脱敏结论、耗时、Token、原因、建议与证据。受限追踪与证据正文需由 Worker/宿主侧的受控信任端口核验调用方身份与快照范围后开放；#18/#20 的脱敏执行瀑布与通信时序可由创建快照的同一本地面板实例在固定版本与范围内读取，跨面板、缺失/不合法上下文、旧版本、越界、面板关闭、重建、Worker 重启以及 CLI/报告均保持原有限制，详见 [plugin/README.md](plugin/README.md)。

### 协作时序图（顶栏「时序」）

在面板顶栏切换到「时序」即可按参与者核对派发、提问、回复、委派、返回与并行依据：默认隐藏连续成功的工具明细（可按工具类别展开/折叠，失败与进行中单列），无法确认对端时显示「未知」，两个独立消息不会因时间相近被合并；测试失败后的另一条 Shell 命令不标重试，回复间隔仅显示实测间隔而不计为 Agent 停工。点击任意事件或「定位时段到时间轴」可返回原时间轴并高亮相同时段、展开对应派发。

### 一键发起独立 AI 复盘

需求、Run、任务与派发详情提供「AI 分析」和「专项分析 ▾」（耗时、Token、编排、重复劳动、自定义问题）。首次使用先确认范围、Agent、模型、工作区与脱敏摘要，可取消；点击时固定快照版本并在独立原生 Chat 中只提交一次，沿用该版本回看。所选 `--agent`、`--model` 与 `--worktree` 原样传给新建 Chat，未选择模型时明确阻止，不会静默切默认模型。分析会话关联与独立 Token 用量保留在插件关联记录中，不进入原任务、沟通列表或项目基准，重建快照索引后仍保留关联与可复制标识。真实独立 Chat 的报告和追问仍待明确授权后受控实测。

**空白原生 Chat 限制**：Orca 1.4.323 的空白 Chat 在首条消息前没有公开 status 行，`agent show` 即使 `kind=chat`、会话 ID 与启动 `worktreeId` 正确也会返回 `places: []`，`agent list` 也没有该会话。插件对此保持未核验零发送、不自动重放、不凭空数组/工作区同名/启动回执放行，并区分 `identity_places_unpublished`（空白无位置）、`identity_place_conflict`（位置冲突）、`identity_not_chat`（非 Chat）、`identity_missing`/`identity_mismatch`（身份缺失或不一致）原因码；记录与面板明确提示对话已创建、消息未发送、重试不会解决、避免重复创建，保留脱敏摘要与提示词供复制到人工核对后的新对话。目标可核验时仍只投递一次，已确认的正常降级行为保持不变。

### 窄栏直达任务与跨视角恢复（#15）

440px 窄栏展示进度、简短历时、Token 与逐需求分析按钮，深浅主题和键盘操作均可用；点击告警跳到具体任务，目标经 `nav.openTab` / `panel.hello` 跨标签页保留，旧入口（仅需求标识）仍可打开。跨依赖图与时间轴切换和刷新会保留有效选中对象、筛选、滚动与缩放；显式跳转优先于上次偏好，目标失效时停在最近上级并提示，不自动改用其他任务发起分析。真实 Orca 应用的跨窗口跳转与屏幕阅读器体验尚待受控实测。

### 需求详情：质量、用量构成与分析历史（#14）

从项目总览需求列表点击「查看详情」进入独立详情页；返回时保留总览筛选、搜索条件与列表滚动位置。详情页按「先通俗解释、再展开数据和证据」组织：

- **首屏通俗解释**：先说明当前是什么状态、子任务完成情况、主历时口径、Worker 与协调者用量、一次通过率。运行中显示当前阻塞与截止时间（来自 Item 可核实字段；缺失时明确显示未知而不补造），已完成显示基于已核实事实的完成复盘；原始正文、未脱敏记录和无依据推断不进入首屏。
- **质量与验收**：`quality.ts` 按业务交付单元（有 GitHub 子票时为各子票，否则为整个需求）分别呈现首次结果、最终状态、确认修复、重新打开、测试、审查轮次与一次通过。分母只纳入首轮验收结果可确认的单元；未验收与历史缺失单列，后续关闭或修复不改写首次结果。当前数据源不含 GitHub 重开事件时，重新打开明确标为「未知」。
- **总览同口径占比**：`overview.load` 与 `requirement.detail` 共用 `computeRequirementQuality`，总览汇总卡与需求行展示同一分母/分子的「一次通过（同口径）」占比。
- **任务、派发与用量构成**：展开查看每个任务的分类依据、返工标记与逐次派发（模型、轮次、归因口径、Token 或缺失原因）；用量分列 Worker（新增输入、输出、缓存读写、命中率、不含缓存读、轮次）与协调者估算（单列、是否估算、占比），并单列未知缺口（缺日志派发、仅汇总派发、归属待定/缺时间事件、协调者缺口）。分析会话独立计费，不并入原任务。
- **分析入口与分析历史**：顶部「AI 分析 / 专项分析」对需求发起分析；每个阻塞与异常行提供「分析原因」，把脱敏问题预填到既有安全发起对话框。已关联的分析记录按当前需求过滤，支持「查看记录」（定位回既有分析回执）与「复制会话 ID / 分析 ID」。
- **数据边界**：`requirement.detail` 为只读纯本地投影，不调用模型或外部服务；Item 等待文本在发现阶段统一脱敏，详情与总览都不展示原始会话正文、密钥或本机绝对路径。面板响应保持 500 KiB 预算内。
- **未实测项**：本票以现有统计边界单测、模拟 Orca 宿主 Worker 公共请求响应（`requirement.detail` / `overview.load` / 关联分析记录）与面板离线预览验证；真实 Orca 宿主中的原生对话回看/聚焦、真实重开事件源以及受控真实环境下的端到端点击仍未实测。

### 项目排行、异常直达与项目综合分析（#16）

总览新增「项目排行」，可切换历时、Token、返工、等待、协调开销与重复调用指标，明示统计范围、口径与未知项；重复调用只作为调查线索，不直接判为浪费。异常行提供「直达证据」与「专项分析」，前者定位到对应任务/Run，后者预填脱敏问题打开安全发起对话框。总览头部提供项目级「AI 分析 / 专项分析」，以 `project` 范围固定纳入的需求、Run、任务与派发并在确认卡与摘要中列出；搜索和筛选只改变列表，不改变已确认的项目复盘范围。模拟项目离线预览实测：导航到异常可点击约 315 ms，异常「专项分析」到「确认并发起分析」共 2 次点击，从导航到回执已接收约 740 ms（不含模型生成时间）。真实 Orca 宿主中的项目分析往返与真实模型响应尚未实测。

### 同类历史基准与相对偏离排行（#21）

总览新增「同类基准排行」，按当前项目与任务类型建立可比样本，分别切换「绝对消耗」与「同类偏离」两个独立排行；每个分组明示范围、统计版本 `peer-baseline-2026-12.v1`、筛选规则、样本数、缺失数、中位数与 P90，并可展开「核查样本」查看纳入/排除原因。基线为零只给绝对变化，样本不足（最低暂定 3）、统计版本不一致或完成条件不可比时显示「受限」且不给相对百分比，也不作确定性异常判定；高于 P90 仅作描述性线索。归属待定（pending）用量不计入已确认 Token、中位数、P90 与偏离，单独标注「未计入」。离线面板预览模拟 20 个任务、5 个同类型样本与各类限制场景，切换口径与核查样本均正常；受控真实 Orca 宿主点击验收与真实历史分布样本量校准尚未验证。

### 多选或分组比较优化前后的质量与投入（#22）

总览新增「优化前后对比」：可选择两组任务（多选）、两个时段（预设或自定义左闭右开区间），并按模型、Agent（来源）、编排策略与任务类型筛选；每组的筛选条件、实际样本与纳入/排除原因都在面板可见。对比并列展示实际历时（所选派发最早开始到最晚结束）与累计派发时长（派发时长之和，两者分开计算展示）、Token 中位数/P90（按派发去重事件裁剪到各组时段，跨窗同一派发只计窗内事件；仅有会话汇总的派发在时段有界时不猜跨界、计为未知）、一次通过（复用业务交付单元口径，仅首轮验收结果可确认的单元进入分母，未验收/缺验收记录显示未知而非通过）、失败、返工与重开（缺重开事件记录显示未知）；连续指标用百分比变化（前值为零仅给绝对变化），比例差异用百分点差，未完成样本明确标记并从分布与比率排除；失败/返工质量分母不因用量缺失隐藏已确认失败，返工与协作按已确认派发分类、不因多次派发整项判返工；任一组样本不足、统计版本/口径不一致、候选组全部失败、质量恶化、验收或重开未知时质量护栏阻止「高效」判定，不合成单一效率总分。对比报告列出任务复杂度、样本选择、模型/Agent/策略变化与样本量等干扰因素，声明只描述相关差异、不将相关性写成因果，并给出控制复杂度与统计版本、预先登记质量护栏等验证建议；可一键交给 AI 解释差异与验证建议。只读 CLI 新增 `specdag-query compare --snapshot <id> --revision <n> [--a-... --b-...]`，与 Worker `comparison.load` 复用同一统计内核并复核相同分组、样本与差值。

### 构建面板

`plugin/panel/` 已包含可直接加载的构建产物；修改 `panel-src/` 后重新构建：

```bash
cd panel-src
npm ci
npm run build      # 输出到 ../plugin/panel
```

---

## 权限与配置

| Capability | 用途 |
| --- | --- |
| `storage:own` | 保存可重建的派生缓存（GitHub GraphQL 响应、终结会话数值型 Token 摘要）与 UI 偏好 |
| `settings:own` | 保存 Bot→仓库映射、返工词表正则、超高轮次阈值、GitHub 刷新周期 |
| `workspace:read` | 读取工作区状态、分支与终端列表 |
| `workspace:write` | 仅用于只读导航跳转与 `.specdag` 主标签页展开 |
| `agent:read` | 监听活跃 / 阻塞 / 等待人工的 Agent 状态 |

可选设置项：`botRepoMapJson`、`reworkPattern`、`highTurnsThreshold`、`githubRefreshIntervalMin`。

---

## 隐私与只读边界

- 不写回任何 Orca 数据库、Git 分支、GitHub 状态或 Agent 终端。
- 不展示会话正文、密钥或本机绝对路径；文本摘录统一脱敏。
- 本仓库不包含任何真实业务数据、会话日志、截图快照或本机路径。

## License

[MIT](LICENSE)
