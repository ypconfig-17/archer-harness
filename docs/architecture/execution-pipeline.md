# Effect 执行管线

Agent Loop 把逻辑操作交给持久化 Handler。Runtime 固定装配准入、提交和 I/O，扩展观察回调只观察调用。

## 包与依赖边界

`@archer/handler` 依赖 camp、agent 和 contracts，提供 Base Handler、全部通用执行装饰器（持久化、准入、资源、审批、授权、模型记账、审计、记忆、进度）、`SessionStore` 端口与上下文治理。`@archer/runtime` 实现 `SessionStore` 并完成装配与调度，不承载通用执行策略。

管线类型、组合函数和包装器从 `@archer/handler` 导出；`@archer/runtime` 只导出应用生命周期接口，不转发 Handler API。准备参考提示词集中在 `packages/handler/src/prompt`；上下文选择与窗口策略均集中在 Handler，Agent 提供完整历史意图。

## 职责与调用顺序

`SessionRuntime` 初始化时使用 `compose` 装配 `withDurability`、`withResource`、`withModelAccounting`、`withHumanInteraction`、`withAdmission`、`withAuthorization`、可选装饰器、`withProgress` 与 `createBaseHandler()`。实时下一步和启动恢复统一由 `buildAgentComputation` 推进。

| 顺序 | 文件 / 入口 | 作用与短路条件 |
| --- | --- | --- |
| 1 | `withDurability` / `withResource` | 复用历史结果或解析借用 Camp 能力并构造受保护上下文 |
| 2 | `withHumanInteraction` / `withAdmission` | 判定人工审批挂起，或原子重验并提交 `effect.started` |
| 3 | `withAuthorization` / `Decorator` | 校验授权与防篡改参数，执行审计、记忆门控与流式进度 |
| 4 | `createBaseHandler()` / `withDurability` | 分发 INFER/CALL/CALL_BATCH，结算提交并在 `withResource` `finally` 中吊销作用域 |

正常 INFER 的调用顺序为：开始确认 → 用量准入 → 准备参考 → 构造原文上下文 → 按 Profile 评估窗口并按需摘要 → 实际请求提交 → Inference.infer → 响应提交 → 观测回调 → 外层结果提交。准备参考由 `infer/preparation.ts` 执行，仅处理已固定的 preparations。

`infer/infer-handler.ts` 组织推理，`context/context-manager.ts` 负责投影、策略循环、摘要复用与采用。缺失已提交 Profile 时明确拒绝。无可用摘要或无收益结果只阻塞当前步骤，后续步骤仍可补救。提交异常、预算拒绝和计量变化直接中止。

正常 CALL 的调用顺序为：开始确认 → 授权校验 → Tool.invoke 或适配后的 Skill.load → 结果校验与归类 → 观测回调 → 结果提交。outcome.ts 仅复用错误、取消和未知结果的归类规则。

`CALL_BATCH` 并发执行同一模型回复中的独立只读调用，子调用共用执行前捕获的历史快照。读取前一调用提交结果的 Tool 声明 `serial: true`。Runtime 从可合批的工具投影中排除该能力，Handler 依据解析出的能力元数据拒绝把它放进批次。其单条 CALL 仍使用 `execution: 'read'` 的工作区权限与失败语义。运行 `pnpm test tests/archer/read-batch.test.ts` 验证阶段和计划声明逐次提交、独立读取继续合批。

观测回调发生在结果提交之前，授权拒绝不会进入观测包装。订阅通知由 SessionRuntime 在提交确认后发出。人工等待在开始前提交，停止造成的未确认结果保留开始事实，按恢复规则处理。

## 上下文与用量的归属

Agent 固定完整历史意图，Handler 包统一负责 Context、Preparation、ContextWindow、Compaction、Usage 和 Infer 阶段。每个实际模型请求先经 Runtime 提交 inference.requested，返回后提交 inference.responded；摘要校验后追加 context.compacted，随后才能用于普通请求。摘要与普通请求共用预算，外层结果不重复计数。实际输入与估算方法保留在请求及响应事实中，桌面上下文面板和用量投影据此展示。

完整的 11 项职责、顺序、核心算法、收益和限制见 [Handler 设计](handlers.md)。

人工交互和命令审批通过已提交等待恢复。授权凭证只绑定指定 Agent、Turn 和 Effect，重签或消费后失效，明文不进入日志。结果提交未确认时，Runtime 隔离会话并保留此次调用的不确定性。Shell 权限和运行环境见 [安全说明](../../SECURITY.md)。

Shell 声明可以固定一个沙箱能力引用。资源装饰器在准入前解析该引用，来源缺失时先阻断 CALL。已提交开始事实后，Shell 使用绑定到当前工作区的端口配置或托管受限进程，执行和结算仍属于原 CALL。 [Shell 沙箱契约](capability-contracts.md#shell-沙箱)

## 末端接口

| Effect | 执行接口 | 结果 |
| --- | --- | --- |
| INFER | 已固定 Inference.infer | 模型内容、工具调用、usage、准备结果 |
| CALL / Tool | 已固定 Tool.invoke | 可序列化 value，可选 modelContent |
| CALL / Skill | 已固定 Skill.load | 正文和可选内容 revision |
| CALL_BATCH | 已固定的独立只读能力 | 按调用顺序记录各子项结果 |

Skill 正文最多 64 KiB。CALL 输入先校验；Tool 的 resultView: output 只将显式 output 文本投影给模型，完整结果仍提交日志。该投影允许显式布尔 isError 表示已知的操作失败；Runtime 校验后写入 CALL 结果及模型工具消息。Shell 非零退出使用此标记，进程结果仍为已完成而非副作用未知。没有投影声明时序列化完整 value，不猜测第三方字段。

OperationRejected 表示能力确认拒绝且无不确定副作用，可记录 failed。read 接口异常记 failed；write/shell 进入调用窗口后的异常、无效返回或确认丢失记 unknown。停止流程中无法收束的结果返回 null，保留 started 供恢复判定。

确定失败的 INFER 会结束当前 Turn。执行协议支持 INFER、CALL 和 CALL_BATCH。

## 摘要与历史证据

Handler 以 ContextHandoffSchema 和原始消息快照验证交接，Agent 在 context.compacted 回放时复用同一纯校验。Runtime 在执行时从已提交状态捕获有界参考所需的事实与只读历史结果，Handler 构造数据参考并把完整请求交回 Runtime 提交；不会自行读取或写入 Journal。history.read 按普通只读 CALL 执行，端口仅绑定当前 Agent、当前快照的已确认模型正文。详见 [证据边界](../decisions/context-evidence-boundary.md)。
