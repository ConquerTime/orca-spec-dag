# 需求交付图 · `orca-spec-dag`

面向多 Agent 并行研发场景的通用 Orca 只读插件：自动联接 **Orca Bot & Items**、**GitHub 原生图（Sub-issues / `blockedBy` / PR）** 与 **本机只读 SQLite / 四端会话日志**，为管理者提供双层拓扑 DAG、项目级时间轴与精确 Token 归因工作台。

- **零项目硬编码、零手工快照**：不依赖任何手工交接 JSON，自动从任意 Bot 推导 GitHub 仓库与 Spec 泳道；无 GitHub 仓库时自动降级为纯本地 Run/Task 视图。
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
│   ├── discovery.ts           # Bot / Item / Repo 自动发现与 Spec 分流
│   ├── githubSync.ts          # 慢轨：gh api graphql 批量拉取、分页、缓存与离线降级
│   ├── localOrchestration.ts  # 快轨：只读 orchestration.db + WAL watcher + Host API 聚合
│   ├── tokenTailer.ts         # 中轨：四端 JSONL 增量 tail + storage:own L2 缓存 + 全局去重
│   ├── timeStats.ts           # 时间内核：区间归一化 / 裁剪 / 并集 / 并行峰值 / 返工耗时
│   ├── timeline.ts            # 时间轴投影：Spec 分组、任务 / Dispatch 行、窗口裁剪汇总
│   ├── projection.ts          # 状态主权融合、双层 DAG 构建、返工规则、大 Spec 折叠、告警
│   ├── nav.ts                 # 主标签页展开与只读宿主跳转
│   └── worker.ts              # activate() 入口、生命周期管理、RPC 注册与增量推送
├── panel/                     # 面板构建产物（Vite 输出，相对路径、离线可用）
└── tests/                     # discovery / projection / tokenTailer / timeline / worker 单测

panel-src/                     # React + React Flow 面板前端源码（Vite + TypeScript）
├── index.html
├── package.json
├── vite.config.ts
└── src/
    ├── main.tsx / App.tsx
    ├── bridge/orcaBridge.ts   # Orca worker IPC 桥接
    ├── store/                 # 状态机与 sync.patch 合并
    ├── components/            # 三栏布局、DAG、时间轴、窄栏、图标
    ├── hooks/ / lib/ / styles/ / types/
```

---

## 数据来源与架构

```mermaid
flowchart LR
  subgraph S["只读真相源（严格零写回）"]
    BOT["Orca Bot & Items<br/>orca bot list / item list"]
    ODB["orchestration.db (mode=ro)<br/>runs / tasks / dispatches"]
    SDB["agent-session-domain.db (mode=ro)<br/>agent_session_records"]
    LOGS["四端本地会话日志 (JSONL)<br/>Claude / Codex / Antigravity / OMP"]
    GH["GitHub 原生图 (gh api graphql)<br/>母票 / Sub-issues / blockedBy / PR"]
    HOST["Orca Host API<br/>workspace.list / agents.list / events"]
  end

  subgraph W["Trusted Worker"]
    DISC["发现与关联<br/>Bot→Repo · Item→母票/Run"]
    FAST["快轨：事件 + WAL 监听"]
    MID["中轨：JSONL 增量 Tail + L2 缓存"]
    SLOW["慢轨：GraphQL 缓存 + 离线降级"]
    MERGE["融合投影<br/>双层 DAG · 时间轴 · Token 归因"]
  end

  BOT & ODB & HOST --> DISC
  ODB & HOST --> FAST --> MERGE
  SDB & LOGS --> MID --> MERGE
  BOT & GH --> SLOW --> MERGE
  DISC --> MERGE
```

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
