# @archer/memory

记忆是 Camp Provider，数据维护在独立的 JSONL 日志中，不依赖 Agent 日志回放重建。

- `memoryProvider({ directory, namespace }, id?)`：宿主固定一个命名空间。
- `workspaceMemoryProvider({ directory, namespace }, id?)`：同一能力集合支持显式 `scope: 'personal' | 'project'`。

directory 必须为绝对路径，namespace 必须显式提供。workspaceMemoryProvider 将个人数据放入 `${namespace}:personal`，项目数据放入 `${namespace}:project:${resolve(context.workspace.cwd)}`；项目路径必须由调用上下文明示为绝对路径，不接受输入指定其他目录，不猜测 Git 根。不同 cwd 或路径别名不自动合并。能力 identity 包含 directory、namespace、format，作用域版本还包含 scopeFormat。

两个工厂提供 remember/revise/forget/get/recall Tool 和 context 推理准备 Contract，复用同一存储与检索实现；不增加能力注册机制。Server 和 CLI 默认装配 workspaceMemoryProvider，使用 `<HARNESS_DATA_DIR>/memory` 和 `archer` 前缀。Provider 在启动时打开个人存储，项目存储按需打开，Camp 借用排空后关闭全部资源。

remember 接收稳定条目 ID、正文，可选 kind（episodic/semantic/procedural，默认 semantic）、key（同作用域仅保留一条 valid 记忆）、context、origins、pinned、tags 与 operationId；同 ID 同首次载荷或同 operationId 同载荷幂等，不同内容冲突；仅追加事件，不覆盖历史。revise 与 forget 通过 expectedVersion（CAS）与前置 operationId 幂等回执修正或遗忘记忆，forget 区分 invalidate（失效并释放 key）与 fade（淡化权重）。正文最多 8192 字符且 UTF-8 不超过 16 KiB。回忆使用预分词标准 BM25 与 kind/tags 过滤，按 `Score = Relevance × Strength × Retention` 排序：仅非 `pinned` 的 `episodic` 记忆随距 `updatedAt` 的时间按半衰期平滑衰减并保留正下界（`semantic`、`procedural` 与 `pinned` 强度恒为 1，`faded` 仅乘一次 0.5 权重）；每次最多 20 条片段，get 读取完整 MemoryTrace（含 origins 与 recallHistory）；缺失 origins 不冒充已知来源。

Tool 由 Runtime 投影和执行。context 必须由宿主通过 Archer.preparations 显式选择，Server 与 CLI 默认装配会选择 `project` 与 `memory` 准备能力；`memory:context` 未显式指定 `scope` 时，在有效工作区中同时召回当前 `project` 与 `personal` 作用域（按各域内排名轮流合并，不直接混合跨命名空间 BM25 原始分数，且共享同一 `limit`、`maxChars` 与 pinned 30% 配额），无工作区时退化为 `personal`；仅纳入 valid 且 active 的记忆，不自动保存对话，也不将准备结果写入持久化对话历史。内容是参考数据，不提升指令优先级。

Provider identity 的 format 为 3；旧格式日志明确拒绝。同步确认丢失后，存储冻结写入并报告 COMMIT_UNKNOWN；关闭全部实例并重开后才能再次确认。查到或未查到条目不等于确认先前写入，未知写入不自动重试。只有调用者显式重试才复用原 ID/operationId 和载荷；Agent 恢复不重放已成功的共享写入。删除 Agent 不删除记忆。

完整桌面操作、HTTP 端口与验证说明见 [日常使用](../../showcase/daily-use.md)。自动测试为 tests/memory、tests/archer/memory-http.test.ts 与 memory-tool.test.ts。
