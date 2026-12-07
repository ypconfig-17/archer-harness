# Changelog

All notable changes to Archer Harness are documented in this file.

## [0.4.0] - 2026-12-07

### Added
- **HandlerDecorator 组合管线**：统一 `Handler { infer, call }` 与 `Decorator = (next: Handler) => Handler`，将持久化（`withDurability`）、准入（`withAdmission`）、人机交互（`withHumanInteraction`）、资源作用域（`withResource`）、授权（`withAuthorization`）、模型记账、审计与进度以洋葱模型组合。
- **SessionStore 透明 Group Commit**：并发事务通过严格 FIFO 队列与透明批量合并减少 `fsync` 次数，同时保证写盘失败隔离与停机队列排空。
- **Memory 领域模型与双作用域自动回忆**：
  - 全新 `MemoryTrace` 契约与独立 Append-Only JSONL 存储（format 3），支持 `remember` / `revise` / `forget` / `get` / `recall` 工具与 `memory:context` 推理准备。
  - `Score = Relevance × Strength × Retention` 确定性排序，对非 `pinned` 的 `episodic` 记忆启用 30 天半衰期平滑衰减（下界 `0.2`），`semantic`、`procedural` 与 `pinned` 不自然衰减。
  - Server 与 CLI 默认装配 `memory:context`，在有效工作区下同时检索当前 `project` 与 `personal` 并共享单份预算（无工作区退化为 `personal`）。
  - 在 `packages/memory/src/prompt.ts` 引入主动项目记忆形成引导、类型选择规范与安全禁止项。
- **Windows 与跨平台打包支持**：新增 Windows / macOS Electron 打包脚本、CI 矩阵与启动验收脚本（`verify-desktop-startup.mjs`）。
- **Archer UI 展示站**：新增 `apps/ui-docs` 与第三方开源许可展示。

### Changed
- **线性主循环与执行屏障**：收敛 `runAgent` 执行循环，严格保证单 Agent 单活跃 Turn、单在途 Effect、写操作与推理执行屏障，以及只读非交互工具的 `CALL_BATCH` 安全并发。
- **版本统一**：将根包及 `apps/desktop`、`apps/server`、`apps/cli` 版本统一对齐至 `0.4.0`。

### Improved
- **上下文整理与稳定性**：优化 `compaction` 复用主请求前缀与工具声明以命中 KV Cache；修复嵌套依赖遮蔽、Windows 短路径与目录 `fsync` 兼容性、启动桌面端时清理 `ELECTRON_RUN_AS_NODE` 等问题。

### Removed
- **移除实验性 Cognition / Intuition 模块**：彻底移除 `packages/cognition`、`compaction-gate`、`memory-gate`、`cognition-gate-service`、`IntuitionLab` 及 `/api/cognition/*` 路由，生产运行链路与神经网络/实验门控完全解耦。

### Breaking Changes
- **移除 Cognition / Intuition 公开接口与配置**：原 `@archer/cognition`、`CognitionEngine` 与 `/api/cognition/*` 接口已删除，依赖这些实验接口的外部脚本将无法使用。
- **Memory 日志格式升级至 format 3**：`MemoryProvider` 要求独立 `MemoryTrace` format 3 日志，不再兼容更早实验格式（历史日志中仅保留 `cognitionToken` 只读解析兼容，不注入模型上下文）。
- **Handler 契约收敛**：自定义扩展若直接依赖旧内部 `CallHook` 或未收敛的 `Handler` 接口，需迁移至 `HandlerDecorator` 组合模式。

### Migration Notes
- 升级至 `0.4.0` 后请重新执行 `pnpm install --frozen-lockfile && pnpm build`。
- 若此前存在实验性 `data/experiments/cognition` 目录，可安全清理，不影响 Agent 会话与 Memory 数据。

### Known Limitations
- 当前环境仅完成 macOS (`arm64`) 本地 Electron 打包与启动验收，Windows 安装包与签名公证包需由 GitHub Actions `Package Desktop` 工作流在对应平台Runner执行。
- 尚未配置在线模型密钥的环境下，主动记忆形成的真实模型长程交互指标需在接入 `inference.json` 后进一步观测。

---

## [0.3.0] - 2026-11-30
- 桌面端阅读排版、工作区文件与 Git 差异面板优化、流式输出与成果下载体验完善。

## [0.2.0] - 2026-11-18
- 多端同源架构与基础运行链路确立。

## [0.1.0] - 2026-10-25
- 初始版本。
