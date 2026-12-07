# Runtime 执行机制

Runtime 是 Archer 内部的 Agent 提交与执行机制，不是额外的顶级宿主。

## 串行边界

SessionRuntime 的锁覆盖输入接收、幂等检查、队列消费、纯决策、日志提交和状态读取。用户输入先单独提交接受事实，再在锁外编译 Prompt；锁内捕获版本与显式快照，提交前重验版本，通过后才消费队列并创建 Turn。过期结果重新准备。取消、移除或停止会使旧准备失效。进程在两步之间退出时，已接受的输入留在队列，恢复时再开轮。

AgentJournal.append 接受 expectedSeq 与草稿，由唯一写入方赋值信封、Agent 序号和 Turn 子序列序号。提交确认后更新内存状态并通知订阅者。持久化 Handler 以已确认的开始事实作为实际调用的前提。提交失败或确认丢失隔离 Agent。Storage 按字节块扫描 JSONL，以内容摘要复用重复消息和模型声明，向 Runtime 返回完整事件。意图和实际请求分别保留，恢复可复用已经确认的输入和响应。JSONL 的内容编码、提交锁、已确认前缀摘要缓存、外部修改边界及遗留锁处理见 [Journal 追加校验与缓存边界](../decisions/journal-append-validation.md)。

## Handler 装配与运行

生产会话在 [SessionRuntime](../../packages/runtime/src/archer/session-runtime.ts) 显式装配同一套 `Handler { infer, call }`。数组靠前的装饰器位于外层。调用方自行构造 `Handler` 实例后传入 `runAgent(initial, handler)`，Agent 不再负责 Handler 的构造与装配。[Handler 契约](../../packages/agent/src/handler.ts) · [Agent 计算循环](../../packages/agent/src/run-agent.ts)

```mermaid
flowchart TD
  A["runAgent · 计算并发出操作"] --> D["withDurability · 历史复用、retry 与结果结算"]
  D --> R["withResource · Camp 解析、借用与作用域守卫"]
  R --> M["withModelAccounting · 模型请求与摘要记账"]
  M --> H["withHumanInteraction · 人工/Shell 审批挂起"]
  H --> AD["withAdmission · 版本重验与开始提交"]
  AD --> AU["withAuthorization · 授权与防篡改校验"]
  AU --> EX["withAudit / withMemory / withProgress · 扩展观测"]
  EX --> B["Base Handler · 真实 I/O 执行"]
  B --> D
  D -->|已有确定结果| A
  H -->|等待审批| S["受控挂起"]
```

`AgentOperation.plannedFacts` 是纯策略产出的操作意图、消息、复核标记等领域事实。它们与待执行的 `input` 一起传给统一协议。`@archer/handler` 定义 `SessionStore` 事务端口，各独立装饰器通过显式 `HandlerContext` 逐层传递作用域与借用，由 `withResource` 在退出时吊销作用域并归还借用。`SessionRuntime` 只负责实现 `SessionStore`、装配装饰器链及调度恢复。[持久化组合](../../packages/handler/src/decorators/durability.ts) · [Base Handler](../../packages/handler/src/execute.ts)

- **恢复计算位置**。`buildAgentComputation` 从已提交的 `SessionState` 定位最后一个 Effect。待执行意图直接继续；若只写入了上一操作的结果，就按结算事实及其中的 `finishedAt` 重新计算下一步。正常运行从 `withDurability` 返回的已提交投影走同一计算路径。
- **准入与结果复用**。`withDurability` 查询本次明确请求的操作，在同一 Turn 内核对 ID、固定意图和执行状态。已确认结果直接返回；等待和未知停止推进；其余操作固定 Camp 能力与借用。再次加锁检查 Turn、取消、`steer` 和配置修订，开始事实确认后才开放一次 Base 调用。Base 复检固定引用和最终参数。只读批次的子项共享父操作的借用和提交，按原序聚合。
- **提交和继续**。`withDurability` 锁内结算并在退出时释放借用。Agent 在结果确认后纯计算下一步，Turn 终态由 `SessionRuntime.finishTurn()` 提交。提交错误隔离 Agent；`WAIT`、`UNKNOWN`、`CANCELLED` 和依据失效通过受控中断返回 Runtime。
- **只读重演**。`createReplayHandler` 从历史投影按 Turn、ID 和完整意图返回已确认结果。它可从相同的计算入口重演已记录的 I/O。遇到缺失或请求变化时报告冲突，遇到等待和未知则挂起。生产恢复从最新投影定位，保留输入、配置和人工决定等已提交事实。[回放 Handler](../../packages/handler/src/replay.ts)

已确认的操作结果可按操作标识和固定输入复用。待执行操作按固定 `CapabilityRef` 从 Camp 解析。基准能力不可用时，当前 Turn 进入 `blocked`，普通唤醒不会反复解析。执行仅在开始事实确认后进行，后续意图基于已提交结果计算。

未应用的 `steer` 会使旧的成功结论失效，Agent 从最新事实继续。模型请求等确定失败仍按策略结束 Turn，剩余 `steer` 随 `turn.failed` 同批记录为 `steering.unapplied`，供订阅和回放观察。取消请求优先走取消结算，未知写入继续等待对账。

运行 `pnpm exec vitest run tests/runtime/run-loop.test.ts tests/handler tests/archer/recovery.test.ts`，验证同一协议的基础、持久化、只读回放与 Mock 执行，覆盖装饰顺序、批次、未知和审批。故障注入在真实 CALL 的结果提交之后拒绝下一步追加，换用不同时钟重启，确认恢复生成同一操作 ID 和计划时间，已完成的写入只执行一次。

CALL 解析 Tool.invoke 或 Skill.load；技能适配仅存在于 Runtime，不要求 Skill 实现 Tool。连续多个 `execution: 'read'` 且非人工交互的调用可由策略聚合成单个 `CALL_BATCH` Effect 在一次借用窗口内并发执行，并按原 `toolCallId` 顺序折叠结果；`write`、`shell` 与人工交互保持单条 `CALL` 串行与独立对账。INFER 使用固定 Inference.infer。Journal 由 Context 解析后直接提供提交端口，绝不通过 CALL 自我记录。

Archer 生命周期借用保护共享 Camp，CALL 额外持有本次借用。停止等待实际任务和执行收束后才释放借用与共享资源。关闭预算不改变执行结果分类。

## 准备与模型投影

compileModelTools 读取 Tool 与 Skill 声明，产生工具定义和内部目标映射，没有外部 I/O。全体 Agent 共用 Archer 的工具集合。单个投影超过 256 项或名称冲突明确拒绝，宿主需收窄 Provider 组成。

Archer.preparations 是明确选择，不自动触发所有 prepare 契约。按元数据 order 再按稳定引用排序，输入与引用固定到首次 INFER。准备只获得只读文件端口和本次推理快照；返回 JSON 并受单项 64 KiB、总计 256 KiB 限制。它是可信 Provider 接口，只读端口不能限制实现自行执行 Node I/O。

新 Turn 在首个 INFER 提交时固定推理能力的完整引用，同一 Turn 的后续 INFER 沿用该引用。Runtime 单次解析端口，窗口测量、摘要和正式请求使用这个端口。Server 保存模型设置时先校验候选，持久化成功再通过 Camp 发布；已开始的 Turn 使用原版本，新 Turn 选择同一能力当前发布的版本。排队任务在成为活跃 Turn 时固定能力版本，任务提交时指定的模型选项仍来自各自的输入事实。

CLI 和 Server 的 Pi 推理来源指纹由解析后的模型配置生成，覆盖默认选择、端点、协议、窗口和请求配置。能力声明只公开摘要，实际凭据由端口在请求前解析。重启时只有当前配置生成的模型能力可用，仍需发送请求的旧版本会进入 blocked；已确认模型响应可以直接用于收束。运行 `pnpm exec vitest run tests/archer/model-settings.test.ts tests/archer/recovery.test.ts tests/inference-pi/inference.test.ts`，覆盖测量和发送之间保存设置、后续任务切换、同文件配置变化和重启恢复。

## 恢复

启动时从 JSONL 全量回放，不请求模型重建历史。未知写入、人工等待、取消请求和排队输入保留明确事实。已提交成功操作不重新执行；started CALL 转入对账，started INFER 按执行契约可安全重试；已有确认的普通模型响应时直接复用，不再次请求。摘要响应和采用事实分别恢复，实际请求及摘要用量不因重启清零。来源缺失或变化不能按名称替换实现。

日志损坏或格式不兼容只隔离该会话并返回诊断，数据文件不自动删除或修复。诊断包含会话 ID、日志行号与未通过协议校验的字段；读取或操作被隔离的会话返回恢复错误，不作为会话不存在处理，也不能复用该 ID 创建会话。进程内锁与句柄均可丢弃；Journal 提交锁文件不自动抢占，异常退出或未知提交后的遗留锁需要显式核查。该锁只保护协作写入者的一次存储提交，系统不提供跨 Archer 实例的同 Agent 分布式调度。

## 项目参考

CLI 与 Server 显式装配 projectContextProvider 并选择其准备引用，SDK 仍由宿主选择 preparations。准备只读取工作目录根部 AGENTS.md、README.md、package.json 和有限根目录索引，不导入或执行代码，也不递归扫描源码。单文件内容按 JSON 编码后的 UTF-8 限制为 16 KiB，根索引最多 64 项且最多 4 KiB，结果最多 56 KiB；省略内容和读取失败明确返回。

单文档预算保证根约定与 README 通常全文进入本次参考；AGENTS.md 自身保持在 16 KiB 内，新增细节写入 docs 并在其中链接。总预算等于三份文档上限加 8 KiB 索引与告警余量，并低于 Handler 单次准备结果的 64 KiB 上限，因此不改变推理侧准入边界。参考是每次 INFER 的固定前缀成本：完整注入两份根文档约 1 万 token，内容稳定时可命中模型前缀缓存，编辑根文档后缓存重新建立。

准备在每次 INFER 执行时重新读取，以反映本轮实际观察；来源 revision 与内容保存在结果事实中。参考插入固定前缀之后、会话历史之前，不能替代当前请求或拆开工具调用配对。项目文件作为参考数据，不提升为系统消息，也不授予权限。

### 会话移除与异常日志管理

正常会话由 Runtime 在串行边界内提交 `agent.removed`，不删除已提交日志或工作区文件。
桌面端的侧栏、会话页和会话管理共用确认与成功清理流程，不在列表里预先禁用删除；是否可删除以及拒绝原因由 Runtime 返回。
执行中或取消中的 Turn 以及排队输入仍拒绝删除；仅有等待人工确认或未知结果对账的 Turn 时可以直接移除，删除只提交 `agent.removed`，不补写 Turn 收束、不重试未知操作，日志仍保留该 Turn 的未完成事实。
停止请求不代表任务已结束，最终可删除性始终由 Runtime 判定。删除当前会话回到新对话页，删除其他会话不改变当前导航。
`tests/archer/session-removal.test.ts` 验证等待人工确认与重启后等待对账的会话可直接删除、删除后旧凭证失效且不补写 `turn.failed`，并验证执行中与排队输入仍拒绝删除。

启动恢复校验失败的日志无法可靠折叠，不能通过补造 `agent.removed` 来清理。
Server 针对本次启动报告的失败标识保存原因，提供受管理令牌保护的诊断、原始日志导出和移出加载范围接口。
移出操作将 `agents/<agentId>.jsonl` 原文件移动到 `isolated-agents` 下独立目录，避免覆盖既有记录；不解析、改写日志或重试外部副作用。
移动成功后才移除诊断并更新健康检查计数，失败保留处理入口。批量操作逐条提交，已成功的记录不会因后续失败回滚。

这是入口对自己装配的文件存储执行的管理操作，不扩展 Camp 能力机制、Agent Effect 或 Journal 提交协议。
只允许处理启动时已确认恢复失败的记录；正常会话不能通过这个接口绕过 Runtime 删除。
隔离文件保留供人工核查未知执行结果，不提供自动恢复或永久销毁入口。当前进程仍拒绝复用这些失败会话的 ID。
验证覆盖接口鉴权、原始记录保留、移动失败、非法标识与非失败会话拒绝、健康计数刷新及 Journal 启动枚举。

## 计划声明的提交边界

计划使用普通 CALL 和结果元数据。[计划 Provider](../../packages/providers/src/tools/plan.ts) 从已提交历史重建本轮声明，以 `planId` 和 `expectedRevision` 校验创建、修订及顺序切换。计划进度来自工具结果事实，Runtime 以普通 CALL 的方式提交这些结果。

Handler 为 Tool.invoke 的 OperationContext 提供当前调用的 turnId 与固定 CapabilityRef。已有 HistoryReader 增加精确 Turn、精确来源的只读分页 list，单页最多 128 项；read 仍提供有界结果正文。只列举成功收束且有模型调用身份的 CALL，不包含失败、未知或尚未提交的执行。来源版本不同不能借用旧结果推进新计划版本。该端口不暴露 Journal、写入或执行能力。

历史快照和下一份声明的提交仍服从同 Agent 串行执行及每 Turn 单在途 Effect 不变量。结果提交失败或未知时沿用隔离规则；恢复不重放已成功计划调用。普通人工回答恢复同一 Turn，计划版本继续来自原事实；后续新 Turn 不自动继承当前计划。GUI 的输入区计划入口、分段工作记录与活动视图的修订记录仅投影事实，不承担授权、版本仲裁或调度。

## 受限子 Agent 委托

Server 默认在 `createCamp` 中装配 `createSubagentProvider`（桌面端「能力来源」自动展示 `subagent` 及其 `delegate` 工具）；CLI 第一版暂不默认接入。

- **能力形态**：`subagent` 通过标准 Tool（`delegate`）暴露给模型，走普通 `CALL` Effect。
- **延迟引用**：`SubagentProviderOptions.camp` 支持 `Camp | (() => Camp)`，在工具 `invoke` 时解析父容器，避免宿主装配时的循环代理代码。
- **隔离边界**：默认通过 `scopeCamp` 裁剪为只读且非人工交互的 Tool，工作区降为只读，自动禁止递归调用 `${providerId}:delegate`，禁用 Shell（`allowShell: false`），单次最多 12 步推理，并使用独立内存日志（不污染父会话日志）。
- **验证方法**：`tests/archer/subagent.test.ts` 与 `tests/camp/scope.test.ts` 验证只读能力裁剪、防递归屏蔽与父子日志隔离；`pnpm typecheck` 验证全仓构建与类型检查。

## 认知门控服务（CognitionGateService）

Runtime 通过 `CognitionGateService` 实现 `CognitionGatePort`，经 `HandlerContext.cognition` 注入 `@archer/handler`。门控用于推理上下文整理和记忆写入。

- **动态解析与热刷新兼容**：每次 `decide` / `feedback` 均在 `camp.acquire()` 保护期内动态查询 `COGNITION` (`archer.cognition@1`)，天然兼容 `camp.refreshProvider('cognition')` 热刷新与借用排空。仅单候选时可省略 `ref`；多候选且未显式指定 `ref` 时拒绝按扫描顺序猜测，显式上报错误并降级为 `fallback`。Server 入口已将共享 `CognitionEngine` 通过 `cognitionProvider` 挂载进 `Camp`。
- **路由与静默降级**：支持 `auto` / `shadow` / `fallback` 策略。`sampleCount < warmupSamples`（默认 40）或 `mode === 'shadow'` 时对外返回 `fallbackAllow` 但保留 `sampleToken`；未挂载 `cognitionProvider` 或内部异常时静默回落 `fallbackAllow`（`source: 'fallback'`），绝不阻塞主循环。
- **观测隔离**：决策、反馈与错误观测通过 `node:diagnostics_channel`（`archer:cognition`）发布，绝不写入 `AgentJournal`。
- **记忆写入门控与延迟反馈（`memory.write`）**：`MemoryCognitionTracker` 通过 `withMemory`拦截 `memory:remember`（按 `CapabilityRef` 识别），拒绝时返回 `skipped` 成功回执，放行时将 `sampleToken` 内部注入持久化，并在模型 `CALL` 返回及 `INFERENCE_PREPARE` 注入上下文中严格剥离 `cognitionToken`；后续会话召回该记忆后，宿主侧读取内部 `cognitionToken`，若当轮触发 `forget`/`revise` 则上报负反馈 `0`，若无错完成 Turn 则上报正反馈 `1`。
- **验证方法**：`tests/runtime/cognition-gate.test.ts` 与 `tests/runtime/memory-cognition-gate.test.ts` 验证降级、多候选显式 `ref`、`memory.write` 拦截隔离及 `camp.refreshProvider('cognition')` 热刷新延迟训练闭环。
