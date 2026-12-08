# Changelog

All notable changes to Archer Harness are documented in this file.

## [0.5.0] - 2026-12-08

### Added
- **并发子 Agent 协作**：主 Agent 通过一次 `subagent_delegate` 调用批量派发独立子任务，各子 Agent 在独立会话中并发执行，向父 Agent 返回结果与真实用量统计，由父 Agent 整合。
- **桌面端子任务列表**：父会话内展示各子任务的标题、已提交活动、状态与耗时，展开后可查看任务输入和执行时间线；侧栏和会话管理隐藏受委托子 Agent。

### Changed
- **委托权限与资源边界**：子 Agent 继承父级能力权限、工作区及有效 Shell 授权，不继承单条命令的临时批准。会话历史独立，工作区可以共享；并发写入需要安排任务边界。当前禁止递归委托。
- **执行限制**：推理步数与观察超时默认不限制，可显式配置；委托受 `maxDelegatedTurns` 并发名额、可选 `tokenBudget` 和父子取消传播约束。取消后的收束等待有界，不保证底层操作已经停止。
- **统一委托与观察**：父子共用 Archer 的 AgentRegistry、执行机制和持久化 Journal 基础设施，历史按 Agent 隔离；提交、权限、取消及 UNKNOWN 对账沿用事实与恢复边界。

### Fixed
- **CI 测试并发限制**：直接向 Vitest 传入 `--maxWorkers=2`，避免通过包脚本多传一层 `--` 导致限制未生效、并行构建时界面测试超时。

### Known Limitations
- 同步委托遇到子任务等待人工审批时会中止并收束，程序化委托可单独处理审批。
- 崩溃后的父 CALL 仍需 UNKNOWN 对账，不支持自动续接；不提供跨宿主分布式调度或共享工作区的并发写入隔离。
- 已完成的子 Agent 保留事实与运行实例，不自动归档或卸载。

### Verification
- 运行 `pnpm typecheck`（含全仓构建）、`pnpm lint` 和 `pnpm exec vitest run --maxWorkers=2` 验证类型、构建及行为。
- 委托权限、并发、取消与恢复边界见 `tests/archer/subagent.test.ts`、`tests/archer/subagent-boundaries.test.ts`；桌面任务列表见 `tests/desktop/renderer/subagent-timeline.test.ts`。
- 桌面分发包通过 GitHub Actions `Package Desktop` 构建与验收；macOS 正式分发需要签名和公证凭据。离线测试不证明真实模型服务、强制取消或 UNKNOWN 自动恢复。

## [0.4.0] - 2026-12-07

### Added
- **HandlerDecorator 组合管线**：统一 `Handler { infer, call }` 与 `Decorator = (next: Handler) => Handler`，将持久化（`withDurability`）、准入（`withAdmission`）、人机交互（`withHumanInteraction`）、资源作用域（`withResource`）、授权（`withAuthorization`）、模型记账、审计与进度以洋葱模型组合。
- **SessionStore 透明 Group Commit**：并发事务通过严格 FIFO 队列与透明批量合并减少 `fsync` 次数，同时保证写盘失败隔离与停机队列排空。
- **Memory 领域模型与双作用域自动回忆**：
  - 全新 `MemoryTrace` 契约与独立 Append-Only JSONL 存储（format 3），支持 `remember` / `revise` / `forget` / `get` / `recall` 工具与 `memory:context` 推理准备。
  - `Score = Relevance × Strength × Retention` 确定性排序，对非 `pinned` 的 `episodic` 记忆启用 30 天半衰期平滑衰减（下界 `0.2`），`semantic`、`procedural` 与 `pinned` 不自然衰减。
  - Server（含 Desktop 内嵌服务）默认装配 `memory:context`，在有效工作区下同时检索当前 `project` 与 `personal` 并共享单份预算（无工作区退化为 `personal`）。
  - 在 `packages/memory/src/prompt.ts` 引入主动项目记忆形成引导、类型选择规范与安全禁止项。
- **Windows 与跨平台打包支持**：新增 Windows / macOS Electron 打包脚本、CI 矩阵与启动验收脚本（`verify-desktop-startup.mjs`）。
- **Archer UI 展示站**：新增 `apps/ui-docs` 与第三方开源许可展示。

### Changed
- **线性主循环与执行屏障**：收敛 `runAgent` 执行循环，严格保证单 Agent 单活跃 Turn、单在途 Effect、写操作与推理执行屏障，以及只读非交互工具的 `CALL_BATCH` 安全并发。
- **版本统一**：将根包及 `apps/desktop`、`apps/server` 版本统一对齐至 `0.4.0`。

### Improved
- **上下文整理与稳定性**：优化 `compaction` 复用主请求前缀与工具声明以命中 KV Cache；修复嵌套依赖遮蔽、Windows 短路径与目录 `fsync` 兼容性、启动桌面端时清理 `ELECTRON_RUN_AS_NODE` 等问题。

### Removed
- **移除实验性 Cognition / Intuition 模块**：彻底移除 `packages/cognition`、`compaction-gate`、`memory-gate`、`cognition-gate-service`、`IntuitionLab` 及 `/api/cognition/*` 路由，生产运行链路与神经网络/实验门控完全解耦。
- **收敛产品范围，移除独立 CLI**：移除 `apps/cli` 及其专属脚本，产品入口收敛为 **Desktop** 与支撑其后端的 **Server**；全部核心 Harness 能力完整保留。

### Breaking Changes
- **移除独立 CLI 与 Cognition 实验接口**：`apps/cli`、`@archer/cognition`、`CognitionEngine` 与 `/api/cognition/*` 接口已删除。
- **Memory 日志格式升级至 format 3（不自动迁移 `v0.3.0` `format: 1`）**：
  - `MemoryProvider` 要求独立 `MemoryTrace` format 3 日志，不兼容 `v0.3.0` 实验性 `format: 1` 数据，旧版记忆**不会自动迁移**到 `v0.4.0`。
  - 默认 Desktop / Server 使用 `workspaceMemoryProvider`（`:personal` / `:project:<cwd>` 命名空间），升级后可正常启动，不会删除、覆盖或修改旧版 `v0.3.0` 记忆文件。
  - 若直接使用 `memoryProvider({ directory, namespace })` 读取 `format: 1` 旧格式日志文件，系统将明确拒绝并抛出 `EVENT_LOG_CORRUPT` 错误，不会静默吞掉或篡改旧数据。
- **Handler 契约收敛**：自定义扩展若直接依赖旧内部 `CallHook` 或未收敛的 `Handler` 接口，需迁移至 `HandlerDecorator` 组合模式。

### Migration Notes
- 升级至 `v0.4.0` 后请重新执行 `pnpm install --frozen-lockfile && pnpm build`。
- **旧版 Memory 数据备份建议**：若您在 `v0.3.0` 中曾保存过实验性记忆并希望保留存档，升级前请先将 `<HARNESS_DATA_DIR>/memory` 完整备份至安全目录（例如 `cp -R data/memory data/memory.v0.3.0.bak`），无需无条件删除旧文件；默认 Desktop 升级后将使用新的作用域命名空间文件正常启动。
- 若此前存在实验性 `data/experiments/cognition` 目录，可安全备份后清理，不影响 Agent 会话与 Memory 数据。

### Known Limitations
- 当前环境仅完成 macOS (`arm64`) 本地 Electron 打包与启动验收，Windows 安装包与签名公证包需由 GitHub Actions `Package Desktop` 工作流在对应平台 Runner 执行。
- 尚未配置在线模型密钥的环境下，主动记忆形成的真实模型长程交互指标需在接入 `inference.json` 后进一步观测。

---

## [0.3.0] - 2026-11-30
- 桌面端阅读排版、工作区文件与 Git 差异面板优化、流式输出与成果下载体验完善。

## [0.2.0] - 2026-11-18
- 多端同源架构与基础运行链路确立。

## [0.1.0] - 2026-10-25
- 初始版本。
