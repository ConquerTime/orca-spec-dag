# 需求交付图（`orca-spec-dag`）· 技术架构与数据同步 Spec

> **文档状态**：已对齐共识（v1.0 设计定稿），用于指导 `plugin/` 目录的实现。
> **关联文档**：产品设计与视觉规范见 [PRODUCT.md](PRODUCT.md)。

---

## 1. 插件身份、表面与最小权限契约

### 1.1 Manifest 声明（`plugin/orca-plugin.json`）

| 字段 | 规格值 | 说明 |
| --- | --- | --- |
| `manifestVersion` | `2` | Orca v2 插件规范 |
| `id` | `orca-spec-dag` | 通用插件 ID（无项目硬编码） |
| `name` | `需求交付图` | 面向管理者的通用名称 |
| `version` | `1.0.0` | 原地重构升级版本 |
| `execution` | `trusted-worker` | 允许只读打开本机 SQLite、读取四端 JSONL 与调用本地只读 CLI |
| `engines.orca` | `>=1.4.259` | 需支持 `pluginApi: 1`、Host API `>=1.9` |
| `contributes.panels` | `[{ id: "spec-dag", title: "需求交付图", icon: "layers", entry: "panel/index.html", ui: "html" }]` | 右侧窄栏极简入口 |
| `contributes.customEditors` | `[{ id: "spec-dag-tab", title: "需求交付图", extensions: [".specdag"], entry: "panel/index.html", frame: "isolated" }]` | 宽屏主标签页完整三栏工作台 |
| `contributes.commands` | `[{ id: "spec-dag.openTab", title: "需求交付图：在标签页中展开" }]` | 命令面板一键打开主标签页 |
| `contributes.events` | `["agent.status.changed", "workspace.created", "workspace.removed", "workspace.changed"]` | 快轨实时事件订阅 |

### 1.2 权限清单与用途边界

| Capability | 必需性 | 精确用途边界 |
| --- | --- | --- |
| `storage:own` | 必需 | 仅存可随时重建的派生缓存（已完成会话的数值型 Token 汇总、GitHub GraphQL 响应缓存）与 UI 偏好（主题、左右栏折叠态）；绝不存会话正文或密钥 |
| `settings:own` | 必需 | 存放用户可选覆写项：Bot→`owner/repo` 映射、返工词表正则、超高轮次阈值、GitHub 自动刷新周期 |
| `workspace:read` | 必需 | 调用 `workspace.list({ includeStatus: true })`、`project.list` 匹配本地工作区在线状态与分支 |
| `workspace:write` | 必需 | 仅用于 `workspace.open` / `editor.open` / `project.setHidden` 实现「展开为主标签页」及「点击节点跳至对应工作区」（绝不创建/删除业务代码工作树或写入仓库文件） |
| `agent:read` | 必需 | 调用 `agents.list` 监听活跃 Agent 的 `working` / `blocked` / `waiting` 状态 |
| `terminal:read` | 可选 | 如需聚焦运行中 Worker 终端（`terminal.list` / `terminal.focus`），按宿主最小权限申请；不可用时自动降级为仅跳工作区 |
| `history:read` | 可选 | 可选核对宿主会话索引覆盖率，不作为 Token 主来源 |

---

## 2. 端到端数据同步架构（零手工快照 · 三源自动联接 · 三速增量）

```mermaid
flowchart LR
  subgraph S["只读真相源（严格零写回）"]
    BOT["Orca Bot & Items\norca bot list / item list --json"]
    AGENT["Orca 会话与项目\norca agent list / repo list / worktree list --json"]
    ODB["orchestration.db (mode=ro)\nruns / tasks / dispatch_contexts\nworker_dispatches / worker_bound_terminals"]
    SDB["agent-session-domain.db (mode=ro)\nagent_session_records (PK 查 ~18ms)"]
    LOGS["四端本地会话日志 (JSONL)\nClaude / Codex / Antigravity / OMP"]
    GH["GitHub 原生图 (gh api graphql)\n母票 / Sub-issues / blockedBy / PR"]
    HOST["Orca Host API\nworkspace.list / agents.list / events"]
  end

  subgraph W["Trusted Worker · 三速增量同步引擎"]
    DISC["1. 发现与关联器\nBot/项目会话→Repo · Item/Run→Spec · 非Spec分流"]
    FAST["2a. 快轨 (1~2s)\nHost Events + orchestration.db-wal watch\n防抖 1.5s · 面板打开才激活"]
    MID["2b. 中轨 (按文件 Tail)\n内存 byteOffset+mtime 增量解析\n终结会话聚合落盘 storage:own"]
    SLOW["2c. 慢轨 (低频缓存)\nGraphQL 批量查询 → storage:own\n明示同步时间 · 离线自动降级"]
    MERGE["3. 融合投影器\n状态主权裁决 · 跨Run去重账本\nKahn 拓扑 · 大Spec头尾自动折叠"]
  end

  subgraph UI["HTML Frame (Panel & Custom Editor)"]
    STORE["前端状态机 + 轻量增量 Patch"]
    VIEW["主标签页可折叠三栏 / 窄栏极简视图"]
  end

  BOT & AGENT & ODB & HOST --> DISC
  ODB & HOST --> FAST --> MERGE
  SDB & LOGS --> MID --> MERGE
  BOT & GH --> SLOW --> MERGE
  DISC --> MERGE
  MERGE -->|"request ≤1MiB / post ≤256KiB"| STORE --> VIEW
```

---

## 3. 自动发现与关联规则（彻底零硬编码）

### 3.1 项目（Bot 与 Orca 项目）与 GitHub 仓库映射

1. 通过 `orca bot list --json` 获取全部 Bot 列表作为「项目」候选项；同时从 `orchestration.db` 的 `runs` 表支持切换到「全部底层 Run」视图。
2. 每个 Bot 对应的默认 `owner/repo` 按以下优先级自动推导：
   - **P1**：用户在 `settings:own` 中显式配置的 `botRepoMap[botName]`；
   - **P2**：该 Bot 旗下 Item 的 `links[].ref` 中出现频次最高的 `https://github.com/<owner>/<repo>/issues/<n>`；
   - **P3**：Bot `specialty` 文本或活跃 Item 标题/描述中匹配到的 `<owner>/<repo>`；
   - **P4**：无 GitHub 仓库的纯本地 Bot → 标记 `githubMode: "none"`，自动降级为纯本地 Run/Task 视图，不报错。
3. 通过 `orca repo list --json` 获取 Orca 项目列表作为「项目（可选）」候选项：项目 key 取 `repo.id`，展示名取 `displayName`，GitHub slug 取 `gitRemoteIdentity.canonicalKey` 去掉 `github.com/`；无 GitHub 远程时同样降级为 `githubMode: "none"`。

### 3.2 Spec 泳道自动识别与非 Spec 分流

对选定 Bot 执行 `orca bot item list --bot <name> --json`，逐条 Item 按以下规则分类：

1. **提取 GitHub 母票号 `parentIssue`**（按顺序匹配）：
   - `links` 中 `kind === "url"` 且匹配 `/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/`；
   - `title` 或 `description` 匹配 `母票\s*#(\d+)`、`([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#(\d+)` 或 `Spec\s*#(\d+)`（结合 Bot 默认仓库）。
2. **关联 Orca Run 列表**：
   - **当前活跃 Run**：通过 `item.chat.id` 匹配 `runs.coordinator_orca_session_id`（取最新 `updated_at` 且非 `run_unbound` 的 Run），或从 `item.description` 中提取显式 `run_[a-f0-9]+` 校验存在后绑定；
   - **历史关联 Run**：通过 `item.links` 中 `kind === "dispatch"` 的 `dispatch_id` 集合反查 `dispatch_contexts.run_id`，得到该 Spec 历史执行过的所有 Run ID（与当前 Run 明确区分，绝不混同）。
3. **分流规则**：
   - 命中 `parentIssue` **或** 关联 Run 下存在 `taskCount > 0` → 归入**中栏交付 Spec 泳道**；
   - 既无 `parentIssue` 也无任何 Run Task（如总督办、复盘、纯运营事项）→ 自动分流至**右栏「协调与待办」区**，保留状态图标与一键跳 Item 能力。

### 3.3 子任务 ↔ 执行步骤自动联接

- **有 GitHub Sub-issues 的 Spec**：
  - 第一层节点 = GitHub 母票下的全部 Sub-issues，边 = GitHub 原生 `blockedBy`（同 Spec 内为泳道内 DAG 边，跨 Spec 为青色虚线外部跳转桩）。
  - 执行步骤归属匹配：将当前 Run 及历史关联 Run 中的 `tasks` 按以下优先级归属到某张子票 `#N`：① `task.title` / `task.spec` 显式包含 `#N`（如 `#100@fix2`、`100 · 修复 #110` 且 PR `#110` 关联到子票 `#101/#102`）；② `dispatch` 产出的 PR 链接反查子票；③ 无法归属到具体子票的 Run Task 归入该 Spec 的「Spec 级/集成步骤」槽位。
- **无 GitHub Sub-issues 的新 Spec（或纯本地 Run）**：
  - 第一层节点直接投影自该 Spec 当前活跃 Run 的 `tasks` DAG（按 `tasks.parent_id` 或小规模 ≤15 节点直接平铺），第二层展示选中节点的局部上下游与 Dispatch 详情。

---

### 3.4 会话发现与项目会话接入（Bot 优先 / 项目可选）

所有会话发现均通过 `orca agent list --json`、`orca repo list --json`、`orca worktree list --json` 只读获取；旧会话可回退查询 `agent-session-domain.db` 的 `location.workspaceId / workspaceKind / launchDirectory`。

1. **会话归属优先级（命中即停止，单一归属）**：

| 优先级 | 条件 | 归类 |
| :---: | --- | --- |
| 1 | `orcaSessionId` 命中 Bot Item 的 `chat.id` | Bot（Item 会话） |
| 2 | `agent.workspace` 等于 Bot 名称，或 folder 工作区可由 Bot 工作区映射反查 | Bot（普通会话） |
| 3 | `agent.worktreeId` 为 `<repoId>::<path>` 或会话记录 `workspaceKind = git-worktree`，且 `repoId` 命中 `repo list` | 项目会话 |
| 4 | 非 Bot 的 folder 工作区 / 未注册 repoId | 未归属（仅 Run 视角可见） |
| 5 | 找不到会话记录 | 未知 |

同一仓库可同时以 Bot 和项目两种身份出现，但两者数据集合严格按协调者来源分区，不合并、不重复。

2. **Run 归属**：
   - 仅接受 `coordinator_orca_session_id_generation == consumer_generation` 的协调者会话（任一为空视为旧数据兼容）；
   - `run_unbound`、`run_legacy_local` 不进入任何视图；
   - 无协调者 Run 仅用于项目视角兜底：当该 Run 所有 dispatch 的 `worker_dispatches.worktree_id` 前缀 repoId 唯一一致时归入该项目，否则仅 Run 视角可见；
   - 同一 Spec 下按 `updated_at` 倒序，当前 Run 取最新的有任务 Run，其余进入 `historicalRunIds`。

3. **Spec 识别与推断**（项目会话与 Bot 普通会话共用）：
   - 候选来源优先级：协调者 worktree `linkedIssue` → dispatch worktree `linkedIssue` → Run `objective` / task `display_name`·`spec`·`result` 文本引用；
   - 文本正则优先级：显式标记（`母票` / `父 Spec` / `Spec #N` / `Issue #N`）→ 完整 slug（`owner/repo#N`）→ 裸 `#N`（需排除 `pull request` / `PR` / `MR` 语境并先剔除 URL）；
   - 候选 Issue 通过 GitHub GraphQL 校验存在性并向上解析 `parent` 至同仓库根节点作为 Spec 母票（跨仓库父票不跟随）；
   - 多个根候选按「显式标记 → 协调者 worktree linkedIssue → objective 优先 → 来源优先级 → 顺序 → 编号」裁定；
   - GitHub 不可用时仅接受显式标记与 `linkedIssue` 候选；未验证的裸编号丢弃；
   - 无母票时：项目会话 Run 生成 `run-<runId>` 本地 Spec（有任务时），Bot 普通会话无母票 Run 不进入 Spec 视图（仅 Run 视角）。
   - 有 `linkedIssue` 但尚无 Run 的项目 worktree 会话生成 `pending` 母票 Spec；其余无 Run 的活跃 / 24h 内结束项目会话进入「沟通中」列表（按 `updatedAt` 倒序，最多 20 条，不参与 DAG / 时间轴 / Token 统计）。

4. **Bot 会话补挂**：Bot Item 仍是 Bot 视图的 Spec 主账本；未绑定 Item 的 Bot 普通会话 Run 若推断出经 GitHub 校验的母票，命中已有 `repo#N` Spec 时补挂为当前/历史 Run，未命中时新建 `origin: bot_session` 的 `github_parent` 泳道；无母票的临时 Run 仅 Run 视角可见。

5. **Spec 字段派生**：会话来源的 `itemStatus` 由当前 Run 任务状态推导（全部完成 → `completed`；存在失败/阻塞 → `blocked`；存在进行中/待派发 → `in_progress`；其余 → `pending`）；`itemWaitText` 仅对 `blocked/waiting` 会话填固定文案，绝不读取或展示会话正文；`itemQuestion` 固定为 `null`。

6. **UI 区分与记忆**：选择器分「Bot（优先）」与「项目（可选）」两组，Bot 组置顶；首次默认 Bot，之后按 `storage:own` 偏好恢复上次 `entityKind + botName/projectKey`；项目视图无 Spec 时展示空状态与沟通中会话。

## 4. 三速增量同步引擎规格

### 4.1 生命周期与激活作用域

- Worker 维护 `activePanels: Set<string>`（通过面板打开时发 `panel.hello` / 定期心跳或 `PanelRequestContext.signal` 维护活跃状态）。
- **仅当 `activePanels.size > 0` 时启动快轨监听**；所有面板/标签页关闭超过 10 秒后，自动停止 `fs.watch` 与定时器，保证后台零 CPU/I/O 占用。

### 4.2 快轨（1~2s 准实时 · 纯本地状态与告警）

- **触发源**：
  1. 宿主事件：`orca.events.on('agent.status.changed')`、`workspace.created`、`workspace.removed`；
  2. 文件监听：`fs.watch` 监听 `<orcaAppDir>` 目录下 `orchestration.db-wal` 与 `orchestration.db` 的变更事件（统一防抖 **1500ms**，避免 SQLite 高频写事务引发抖动）。
- **增量查询**：
  - 仅以 `{ readOnly: true }` 打开 `orchestration.db`，对比 `MAX(updated_at)` / `COUNT(*)` / `MAX(rowid)` 指纹；
  - 指纹未变化则直接跳过；变化时在 Spec 视角重新执行当前实体的会话 / Run / Spec 发现（`agent/repo/worktree` CLI 结果在 worker 内存缓存并带 ≥5s 最小刷新间隔；GitHub Issue 元数据缓存 60s），使新建项目 Run 或新会话可自动出现；`沟通中` 会话列表变化时推送 `{ reloadRequired: true }`；
  - Run 视角仅重查当前 Run 涉及的 `runs`、`tasks`、`dispatch_contexts`、`worker_dispatches` 与 `worker_bound_terminals`，并刷新宿主 `agents.list` / `workspace.list`。
- **推送策略**：计算轻量 `SyncPatch`（仅变更的节点状态、活跃 Worker、告警列表与汇总计数），校验序列化字节数 **≤ 200 KiB**（预留安全边际低于 Orca 256 KiB 上限）后通过 `orca.panels.post('sync.patch', patch)` 推送；若结构变更超过阈值，则推送 `{ kind: 'reload_required', rev }` 通知前端拉取完整投影。

### 4.3 中轨（按文件 Tail · 四端精确 Token 增量归因）

- **会话句柄解析**：通过 `dispatch_contexts.assignee_orca_session_id` 主键批量查询 `agent-session-domain.db` 的 `agent_session_records`（主键批量查询约 18ms，严禁扫描 `journal_items` 等大表）。
- **文件路径索引**：懒加载并缓存四端日志路径表（仅在遇到未命中索引的新 `sessionId` 时增量补扫对应目录）：
  - **Claude**：`~/.claude/projects/**/<sessionId>.jsonl`（按 `message.id[:requestId]` 终态去重）
  - **Codex**：`~/.codex/{sessions,archived_sessions}/**/*<threadId>.jsonl` 或 `codexRolloutSuffix`（按 `total_token_usage` 签名去重）
  - **Antigravity**：`<orcaAppDir>/agy-sessions/*/brain/<nativeId>/.system_generated/logs/transcript.jsonl` 及 `~/.gemini/antigravity-cli/...`（按 `step_index` 覆盖去重，`output + thinking_tokens` 合并）
  - **OMP**：`~/.omp/agent/sessions/**/*_<nativeId>.jsonl`（提取 `message.usage`）
- **两级可重建缓存**：
  1. **L1 内存增量 Tail 器**：按 `filePath` 维护 `{ size, mtimeMs, byteOffset, events, dedupMap }`。若 `size > prevSize && mtimeMs >= prevMtimeMs`，仅 `open + read` 从 `byteOffset` 起的新增字节追加解析；若文件被截断或重写（`size < prevSize`），自动从 0 重算。
  2. **L2 持久化摘要缓存（`storage:own`，key: `tokenCache.v1`）**：仅对**已终结会话**（所有引用该会话的 Dispatch 均已 `completed`/`failed`/`cancelled` 且文件超过 2 分钟未修改）写入紧凑数值摘要 `{ [sessionId]: { pathHash, size, mtimeMs, model, bucket, eventsCompact? } }`（严禁写入任何消息正文或路径原文），单条仅 ~120 字节，总大小限制在 2 MiB 内（按 LRU 淘汰最旧会话）。重启 Orca 后命中 `size + mtimeMs` 即可毫秒级直出历史账单，未命中或缓存缺失自动回源解析。
- **跨 Run 全局去重与口径分级**：
  - 同一 Spec 汇总「当前 Run + 历史累计」Token 时，先按 `dispatch_id` 去重，再按 `(sessionId, timeWindow)` 去重，严禁把同一个共享会话计算两次；
  - 严格保留 5 级数据口径标识：`exact_exclusive`（独占直连）、`exact_window_split`（共享会话时间窗切分）、`interval_approx`（协调者主聊天区间估算，永不混入 Worker 账单）、`unknown_missing`（日志缺失）、`unassigned`（未派发/人工验收）。

### 4.4 慢轨（GitHub GraphQL 批量同步与离线降级）

- **单次批量查询**：通过本机 `gh api graphql` 按项目下发现的全部母票号打包查询（含自动分页处理 >50 张子票），单次取回：
  - 母票元数据（`number`, `title`, `state`, `url`, `updatedAt`）；
  - `subIssues` 列表（`number`, `title`, `state`, `url`, `labels`）；
  - 每张子票的 `blockedBy`（含跨母票/跨仓库的 `repository.nameWithOwner` + `number` + `state`）；
  - 关联 PR（`closedByPullRequestsReferences` 与按分支/标题/引用关联的 Open Draft/Ready PR：`number`, `isDraft`, `state`, `mergeable`, `headRefOid`, `headRefName`, `baseRefName`, `url`）。
- **缓存与刷新策略**：
  - 结果写入 `storage:own`（key: `ghGraphCache.v1.<owner>/<repo>`），记录 `syncedAt`（ISO 时间戳）与 `schemaVersion`；
  - **秒开 + 静默刷新**：打开面板时若缓存存在（无论是否过期），**立即返回缓存数据渲染完整 Spec DAG**，同时若距上次同步超过阈值（默认 5 分钟，可在设置调整）则在后台静默执行一次 GraphQL 刷新并在完成后通过 `sync.patch` 更新前端；
  - **手动强刷**：顶栏刷新按钮同时触发快轨 + 中轨 + 慢轨强制同步；
  - **离线 / 未认证降级**：`gh` 未安装、未登录、限流或断网时，保留旧缓存并在顶栏以琥珀色同步图标提示（tooltip 显示具体原因与缓存时点）；若无任何缓存，自动降级展示本地 Orca Item + Run Task DAG，永不白屏或伪装为实时。

---

## 5. 字段主权、状态融合与告警规则

### 5.1 子任务节点五态裁决表（Single Source of Truth per Field）

对每个子任务节点，按以下确定性优先级裁决主状态（同时在左栏保留 GitHub 原态与本地执行态原值）：

| 优先级 | 裁决状态 | 判定条件 | 图标 / 颜色 |
| :---: | --- | --- | --- |
| 1 | `completed`（已完成/已合入） | GitHub Issue 为 `CLOSED` **或** 关联主干 PR 为 `MERGED`（纯无票内部 Task 以本地 `status === "completed"` 为准） | 绿 · `check-circle` |
| 2 | `failed`（执行失败） | 当前活跃 Run 中关联到该子任务的最新 Task 状态为 `failed` | 红 · `x-octagon` |
| 3 | `in_progress`（进行中） | 当前活跃 Run 中存在 `dispatched` / `in_progress` Task，或关联工作区有 `working` Agent | 蓝 · 呼吸脉动圆点 |
| 4 | `blocked`（上游阻塞） | GitHub 原生 `blockedBy` 中存在未关闭的外部/同 Spec 前置，或本地 `deps` 存在未完成且阻塞的前置（且当前无活跃执行） | 红/灰区分：跨 Spec 或明确卡点标红 `ban`，普通未解锁排期归为 `pending` 灰 `lock` |
| 5 | `ready`（待验收/就绪） | 前置已全部满足，且存在 Open PR（Draft/Ready）或本地存在 `ready` 待派发/待验收 Task | 黄 · `clock` / `eye` |
| 6 | `pending`（等待前置/未开工） | 其余尚未开始或等待普通前置的计划节点 | 灰 · `lock` / `circle-dashed` |

> **区分「红·阻塞」与「灰·等待前置」**：只有当节点被**跨 Spec 未完前置**、**上游 `failed` 节点**或 **PR 冲突/人工阻塞**卡住时显示红色阻塞图标；正常的下游顺序排队归为灰色 `pending` 并参与尾队列自动折叠，避免整张图一片红造成视觉噪声。

### 5.2 独立警示角标（叠加，不覆盖主状态）

- **PR 冲突**：任一关联 Open PR 的 `mergeable === "CONFLICTING"` → 红色 `git-merge` 角标；
- **本地 ≠ 远端 SHA**：匹配到本地工作区分支 HEAD（通过轻量本地 `git rev-parse` 或工作区状态）与 GitHub PR `headRefOid` 不一致 → 琥珀色 `git-compare` 角标；
- **高频返工 / 超高轮次**：返工/同步步骤 ≥ 3 或单步轮次 > 80 → 橙色 `flame` 角标 + 数值；
- **等待人工**：关联 Item 有 `question`/`waiting` 或 Agent 为 `blocked`/`waiting` → 黄色 `hand` 角标。

### 5.3 右栏管理者告警聚合规范

按严重度排序输出四组紧凑告警行（每行仅显示：严重度图标 + 类别图标 + 短锚点 `#123` + ≤18 字摘要 + 快捷动作图标）：
1. **P0 · 执行失败与跨 Spec 硬阻塞**：当前 Run `failed` 节点 + 跨 Spec 活跃 `blockedBy` 阻塞边；
2. **P1 · 待人工介入（4 类信号聚合）**：① Item `waiting` / `question`；② 宿主 `agents.list` 中 `blocked`/`waiting` Agent；③ 当前 Run 中悬空 `ready`（`@accept` 或超 30min 未派发）；④ GitHub PR `CONFLICTING` 或检查就绪待合入；
3. **P2 · 成本与返工异常**：返工/同步 ≥ 3 轮的异常子任务、单步超高轮次或超高非缓存消耗；
4. **协调与待办（非 Spec Item）**：同 Bot 下无母票且无 Run Task 的督办/复盘/运营 Item。

### 5.4 时间统计与时间轴口径（纯本地只读）

- 所有时间戳来自 `runs` / `tasks` / `dispatch_contexts`，无时区时间戳按 UTC 解析、UI 按本机时区展示；`now` 由 worker 在请求时取当前时间。
- **活跃执行**：Dispatch 区间 `[dispatched_at, completed_at]` 并集（并行不重复计时）；**总历时**为首个派发到最后一个完成的包络；**等待空窗** = 总历时 − 活跃执行；**返工耗时**为返工/同步类别（沿用 `classifyStep`）Dispatch 活跃并集。
- **窗口裁剪**：`7d / 30d / all` 三种范围；除平均周期外，所有指标、活跃段与每日完成带严格按窗口裁剪；平均周期仅纳入「最后完成时间落在窗口内」的已完成子任务，周期本身取原始首次派发 → 最后完成。
- **边界规则**：`completed_at` 为空视为进行中并以 `now` 收尾；起始时间戳缺失/非法不入活跃时长；完成标记存在但时间戳非法仅展示已知起点；`end < start` 截断为 0 并标 `anomalous`；同一 Dispatch 重复下发按 `dispatchId` 去重。
- **展示结构**：`TimelinePayload` 用 `lanes[].nodes[].taskKeys` 引用共享 `tasks` 池（key = `${runId}::${taskId}`），避免跨子票匹配导致的任务重复下发。

---

## 6. 双层拓扑排版与大 Spec 自动折叠算法

第一层（Spec 泳道内子任务图）与第二层（展开后的执行步骤图）复用同一纯函数布局内核 `layoutTopoDag()`：

1. **Kahn 最长路径分层**：计算入度与最长前置链 `layer[v] = max(layer[u] + 1)`；若外部数据源出现意外环路，通过最小反馈边打破环并显式标出环路警告图标，保证永不死循环。
2. **重心排序（Barycenter Heuristic）**：逐层按父节点在上一层的平均 X 坐标排序，减少边交叉。
3. **跨泳道 / 组外端口剥离**：不画跨泳道长穿线，将跨 Spec 入边与出边抽离为节点上的青色虚线跳转桩（或画布顶部/底部外部端口节点），悬停高亮整条跨泳道因果链，点击滚动定位至对端节点并脉冲高亮。
4. **大 Spec 头尾自动折叠（可一键切换全展开）**：
   - 当某 Spec 子任务数 > 12 且处于默认「紧凑模式」时：
     - 所有 `completed` 且无下游异常传导的节点合并为 1 张**已合基线汇总卡**（绿色进度条 + 数量图标，保留对外汇总边）；
     - 所有无活跃执行、无草稿 PR 且上游未就绪的纯 `pending` 节点合并为 1 张**下游待开工队列卡**（灰色队列图标 + 数量）；
   - 点击任意汇总卡或工具栏展开图标，立即无缝切换为该 Spec 的完整平铺 DAG。

---

## 7. Worker ↔ Panel IPC 协议规范

所有 IPC 请求严格控制在 **≤ 1 MiB**，事件推送控制在 **≤ 256 KiB**；文本摘录（`spec`/`result`）统一脱敏（脱敏 Token/Cookie/本机 `/Users/...` 路径）并仅通过 `task.detail` 懒加载。

| RPC / Event | 方向 | 负载要点 | 体积预算 |
| --- | --- | --- | --- |
| `panel.hello` / `panel.bye` | Panel → Worker | `{ surface: 'panel' \| 'editor' }`，驱动快轨监听生命周期 | < 1 KiB |
| `projects.list` | Panel → Worker | 返回 `bots`（Bot 优先排序）、`projects`（Orca 项目列表）、仓库映射状态、活跃 Run / 会话数量、默认选中项与 `defaultProjectKey` | < 20 KiB |
| `dashboard.load` | Panel → Worker | 入参 `{ mode: 'spec' \| 'run', entityKind?, botName?, projectKey?, runId?, forceRefresh? }`；返回精简投影（`entityKind`、`projectKey`、Spec 泳道、子任务节点、跨 Spec 边、当前/历史去重 Token 汇总、右栏告警、`communicationSessions`、同步时点，**不含大段 spec/result 正文**） | < 300 KiB |
| `timeline.load` | Panel → Worker | 懒加载时间轴视角：入参 `{ entityKind?, botName?, projectKey?, runId?, range: '7d' \| '30d' \| 'all' }`；返回窗口裁剪后的行结构、汇总指标、每日完成时间戳与共享任务池；`runId` 为空表示项目全部 Run，指定时限定到该 Run | ≤ 500 KiB |
| `spec.steps` | Panel → Worker | 入参 `{ specKey, scope: 'current' \| 'history', issueNumber?, entityKind?, botName?, projectKey? }`；按需拉取第二层执行步骤 DAG（节点、语义边、外部端口、单步 Token 紧凑指标） | < 150 KiB |
| `task.detail` | Panel → Worker | 入参 `{ runId, taskId }`；懒加载单步脱敏后的 `spec`、`result`、每次 Dispatch 明细与归因口径 | < 30 KiB |
| `sync.refresh` | Panel → Worker | 入参 `{ scope: 'local' \| 'github' \| 'all' }`；手动触发对应轨道刷新 | < 2 KiB |
| `nav.openTab` | Panel → Worker | 在 Orca 主编辑区展开 `.specdag` 主标签页（可附带目标聚焦 `{ specKey?, issueNumber? }`） | < 2 KiB |
| `nav.openTarget` | Panel → Worker | `{ kind: 'workspace' \| 'terminal' \| 'item', ... }` 只读宿主导航跳转 | < 2 KiB |
| `settings.update` | Panel → Worker | 更新 Bot→Repo 覆写、返工词表、阈值或刷新周期 | < 5 KiB |
| `sync.patch`（Event） | Worker → Panel | 快/中/慢轨增量推送 `{ rev, freshness, changedNodes?, changedAlerts?, reloadRequired? }` | ≤ 200 KiB |

---

## 8. 工程目录规划

```text
plugin/                        # Orca 插件目录（可直接加载）
├── orca-plugin.json           # id: "orca-spec-dag", panel + .specdag customEditor + events
├── tsconfig.json
├── src/
│   ├── protocol.ts            # 前后端共享 TypeScript 契约与 IPC 类型
│   ├── discovery.ts           # Bot/Item/Repo/Agent/Worktree 自动发现、Issue 引用提取与会话分类
│   ├── sessions.ts            # 会话归属、项目会话 Spec 推断、沟通中会话、Bot 会话补挂
│   ├── githubSync.ts          # 慢轨：gh api graphql 批量拉取、分页、缓存与离线降级
│   ├── localOrchestration.ts  # 快轨：只读 orchestration.db + WAL watcher + Host API 聚合
│   ├── tokenTailer.ts         # 中轨：四端 JSONL 增量 tail + storage:own L2 缓存 + 全局去重
│   ├── timeStats.ts           # 时间内核：区间归一化/裁剪/并集/并行峰值/等待/返工耗时指标
│   ├── timeline.ts            # 时间轴投影：Spec 分组、子任务/任务/Dispatch 行、窗口裁剪汇总
│   ├── projection.ts          # 字段主权融合、双层 DAG 构建、返工规则、大 Spec 折叠、告警聚合
│   ├── nav.ts                 # 主标签页展开（.specdag 载体）与只读宿主跳转
│   └── worker.ts              # activate() 入口、生命周期管理、RPC 注册与增量推送
├── panel/
│   ├── index.html             # Vite 构建入口（相对路径引用 assets/）
│   └── assets/                # 面板 JS/CSS 构建产物（离线可用）
└── tests/
    ├── discovery.test.ts      # 三级母票识别、非 Spec 分流、无 GitHub 降级单测
    ├── sessions.test.ts       # 会话分类、项目 Spec 推断、Bot 会话补挂与沟通中会话单测
    ├── projectWorker.test.ts  # 项目视角 Worker 集成测试（projects.list / dashboard / timeline / steps）
    ├── projection.test.ts     # 状态主权裁决、跨 Run 去重、大 Spec 折叠与环路容错单测
    ├── tokenTailer.test.ts    # 四端日志增量 tail、截断重算、L2 缓存失效单测
    ├── timeline.test.ts       # 时间口径、窗口裁剪、Spec/Run 时间轴投影与汇总单测
    └── worker.test.ts         # mountWorker 集成测试、IPC 体积预算与面板关闭释放监听校验

panel-src/                     # React + React Flow 面板前端源码
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts             # base: './'，构建输出至 ../plugin/panel
└── src/
    ├── main.tsx / App.tsx
    ├── bridge/orcaBridge.ts
    ├── store/useDashboardStore.ts
    ├── components/            # layout / dag / rails / timeline / narrow / icons
    ├── hooks/
    ├── lib/                   # dagLayout / format / timelineMath
    ├── styles/                # tokens.css / reactflow-theme.css
    └── types/
```

## 9. 验收标准

1. **零硬编码与零手工快照**：全插件源码中不出现特定仓库/票号/Run ID 硬编码，切换任意 Bot 或本地 Run 均可正常工作。
2. **三源自动联接与降级**：在真实 Bot 上实测可自动发现多条交付 Spec 泳道 + 右栏非 Spec 协调项，自动拉齐 Sub-issues、`blocked_by`、当前/历史 Run 步骤与四端去重 Token；断网或禁用 `gh` 时可保留缓存并无缝降级。
3. **三速增量性能与 IPC 预算**：关闭全部面板后零 watcher 残留；快轨防抖 1.5s 增量推送；中轨二次加载命中 L2 缓存 < 100ms；所有单次 RPC 响应 < 500 KiB、推送事件 < 200 KiB。
4. **UI 视觉与交互验收**：
   - 主标签页完整呈现初版深色三栏分屏 DAG，左右两栏可独立收起/展开，支持触控板缩放平移、上下游高亮与深/浅主题切换；
   - 右侧窄栏（440px）极简清晰、无横向溢出、一键展开主标签页；
   - 卡片与节点遵循「少文字、强 Icon 与语义色」规范，五态、类别、异常与口径均可一眼凭图标和颜色识别。
   - 顶栏第三视角「时间轴」：项目级 Spec 分组可视化、`7天/30天/全部` 裁剪、汇总条 + 每日完成带、默认展开到子任务并可下钻 Dispatch、缩放平移、左栏时间明细卡联动；窄栏不出现时间轴。
   - `timeline.load` 响应满足 RPC 体积预算（当前真实数据约 288 KiB < 500 KiB）。
5. **工具链门禁**：`tsc --noEmit`、`orca plugin validate`、`orca plugin inspect`、`orca plugin check`、`orca plugin test` 全部 0 错误通过。
6. **会话发现与项目接入**：
   - `projects.list` 同时返回 `bots` 与 `projects`；选择器 Bot 组置顶、项目组可选，首次默认 Bot 并恢复上次选择；
   - 项目 worktree 会话协调的 Run 可按母票 / `linkedIssue` / 本地 Run 规则形成 Spec 泳道；无协调者但 dispatch 同仓的 Run 归入项目；活跃 / 24h 内无 Run 会话进入「沟通中」（≤20 条）且不参与 DAG / 时间轴 / Token 统计；
   - Bot Item 视图不回归；Bot 普通会话仅在 GitHub 校验通过时补挂或新建 Spec，无母票临时 Run 仅 Run 视角可见；
   - 快轨在 `orchestration.db` 变化时能重新发现会话/新增 Run，并保持只读与非敏感路径脱敏边界。
