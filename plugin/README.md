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

## 本地校验命令

```bash
tsc -p plugin --noEmit
orca plugin types ./plugin --json
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
orca plugin check ./plugin --json
orca plugin test ./plugin --json
```
