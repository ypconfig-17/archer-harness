# 受限批量并发子 Agent 委托

## 定位与调用链路

`subagent_delegate` 是标准 `Tool`（`execution: 'write'`、`recovery: 'observe'`）。模型通过非空 `tasks` 数组（单任务也是长度为 1 的数组）一次性提交一个或多个独立子任务；父 Agent 通过普通 CALL 提交意图与开始事实，再由 `AgentRegistry.delegateTool()` 依次完成原子资源准入与非阻塞 `delegate()` 提交，全部提交后通过 `Promise.all` 并发 `observe()` 等待收束并独立收集各任务结果（`{ results }`）。没有嵌套 Engine、临时 Journal、独立调度器或新增 Effect。父子共用 Journal 基础设施，历史按 `agentId` 隔离。

部分任务提交被明确拒绝（`OperationRejected`）或个别子任务执行失败时，已提交的其他任务仍继续并发观察收束并保留各自真实结果，不遗留失控计算；若提交阶段出现未确认错误（如 `COMMIT_UNKNOWN` / `UNKNOWN`），先收束已提交任务再向上保留 `UNKNOWN` 边界。`recover` 路径同时兼容新格式 `tasks` 数组与旧日志中的单任务 `{ task }` 格式。

## 模型任务组织与界面展示

`tasks[i].title` 是新版调用的必填字段，要求 4–15 字的简短任务名；`tasks[i].task` 才是子 Agent 输入，`title` 只服务界面展示，不进入子会话消息，也不参与 `requestId` 或子 ID 派生。组织责任放在 Tool 描述里：多个独立子任务应在同一次调用中提交，用户明确要求 N 个独立子 Agent 时应尽量在同一个 `tasks` 数组内提交 N 项，不要拆成多次串行委托。Runtime 不解析用户措辞、不统计任务数量，也没有新增任务数量校验、智能调度器或额外摘要请求；提示词提高遵循率，但不保证模型每次都正确拆分，遇到分批委托时执行机制仍按每次调用各自并发。

准入与恢复的宽严不同：新调用缺少 `title` 明确返回 `INVALID_ARGUMENT`；恢复不重新按当前 Schema 裁决已提交参数（`withResource` 预检与 `withAuthorization` 在 `recovering` 时跳过输入校验），由 `recover` 自行解释历史输入，兼容旧日志的单任务 `{ task, instructions? }` 结构与缺少 `title` 的 `tasks` 数组（单任务以原 `effectId` 作为 `requestId` 并标记 `legacySingle`）。这样新 Schema 只约束新的模型调用，不会因字段演进阻断旧日志重启；跨代码版本的来源仍按 CapabilityRef revision 明确 blocked，不静默改用新实现。

桌面端 `SubagentList` 把一次委托的 `tasks` 投影为紧凑任务行：

- 两行布局：首行是状态图标、任务标题（`title`，缺失时回退到 `task` 摘要）与右对齐耗时，次行是当前活动，如「正在分析与推理」「查看文件 路径」；耗时与折叠箭头同在右边界。
- 默认全部折叠；展开后展示完整 Prompt、会话与统计元数据，并用 `EventTimeline(compact)` 渲染该子 Agent 已提交事实。
- 状态与活动只来自父 CALL 事实与子 Agent 已提交事件；SSE 订阅按 `requestId` 关联，子 Turn 终态或 Agent 移除后释放，不猜测进度。
- 未创建子 Agent 的参数校验失败单独收敛为一条「派发失败」摘要，不计入真实任务数量。

## 准入、权限和稳定身份

调用身份必须来自可信 `OperationContext.call`。批量 `tasks` 第 `index` 项派生确定性 `requestId = `${effectId}:${index}``（旧单任务恢复兼容 `effectId`），子 ID 为父 `agentId`、`turnId`、`requestId` 的 SHA-256 摘要前 24 位加 `sub-`。模型不能指定来源身份；`send` 固定 `source.kind: 'agent'` 并记录父三元身份。

创建前读取父快照与已提交输入来源，确认以下边界：

- 父 Agent 存在且未隔离；读取失败只拒绝新的委托，不采用全局权限补齐。
- 当前父 scope 允许调用这个委托能力。`OperationContext.workspace` 必须与父快照一致，不能借创建新 Agent 扩大文件边界。
- 父 Turn 确实对应一个已接受输入，且输入来源不是 `agent`。按事实来源禁止递归，覆盖不同 ID 的委托 Provider，不依赖工具名黑名单或提示词。
- 子 scope 的 allowProviders / allowCapabilities 取交集，denyCapabilities 取并集，readOnlyTools / hideSkills 只收紧。空数组明确表示禁止全部能力。
- 默认继承父 Agent 的 `scope` 与 `workspace`（不强制 `readOnlyTools: true`，不把 `workspace.access` 强制降级为 `read`），同时继承父 Turn 当前有效 `allowShell` 与 `commandMode` 并写入持久化 `AgentAllocation`。不继承父 Turn 单条命令的临时批准（`commandApproved`）；同步 `subagent_delegate` 因 `stopOnWaiting: true` 在子任务挂起等待审批时会立即中止，而程序化 `agents.delegate()` + `observe()` 可通过 `issueHumanToken()` / `reply()` 完成独立人工审批。`InputSource.kind === 'agent'` 仅表示输入来源，只有在受委托 Agent 且输入授权与持久化 `allocation` 完全匹配时才允许继承的 `allowShell` / `commandMode`。
- Skills、Memory 工具及 inference.prepare 都经过同一 scope。未被允许的准备项不执行；若显式收紧 `readOnlyTools: true`，会屏蔽写入、Shell 和人工交互工具。Provider 仍是可信代码，`CampScopePolicy` 与 `workspace.access: 'read'` 都不是操作系统沙箱，不限制非沙箱 Shell 的写入。

scope 随 `agent.created` 持久化，恢复时重建受限 Camp 视图，Provider 刷新不移除过滤规则。旧 read 引用不会因刷新自动绑定到新的 write 实现。

每次重入均重验当前父权限、来源、workspace 和路由，并调用 `create` 校验创建声明、`send` 校验包含输入、来源、限制的请求签名。已有 Turn 不构成跳过校验的理由。已有子 Agent 不得含其他 requestId 的输入。只有 Agent、尚未提交输入时，可以沿相同创建声明完成首次提交；不匹配时拒绝，不提交另一份签名。配置变化导致冲突时不会偷偷采用旧声明或换任务。这些进程内幂等调用不等于 UNKNOWN 的自动恢复授权。

## 严格模型继承

优先采用父 Turn 最近一次已提交响应的完整 provider / model 对，同时保留有效 InferConfig 和实际 reasoning。没有解析路由时，只有 config 自身给出完整 provider / model 对才允许委托。部分解析路由不会与另一服务的配置拼接；缺少明确路由时创建前拒绝，绝不省略配置以回退全局默认模型。

模型可用性和凭据准入仍由原 Inference Provider 校验；不存在的服务、模型或未获授权的凭据会明确失败，不切换服务。不传递 API Key。当前没有新增服务级权限框架。真实账户是否欠费需在相应部署环境验证，离线 pi HTTP 集成测试只证明路由选择与无默认回退。

## 执行分类、异常与取消

委托会创建持久化 Agent / Turn 并产生模型费用，固定 `execution: 'write'`，没有 read 覆盖选项。Authorization 拒绝其进入只读 CALL_BATCH；同一父 Turn 的多个委托按普通 CALL 串行推进，当前不能通过一个批次并行委托。不同父 Agent 可以独立调用。

| 事实依据 | 父 CALL 语义 |
| --- | --- |
| 新委托执行前参数、身份、权限或完整路由校验不通过 | OperationRejected，确定失败 |
| 已有 Agent 创建声明或已有请求签名明确冲突 | 确定拒绝，不复用不匹配结果 |
| 子 Turn 已确认 failed / cancelled，且终态事件读取完整 | 确定失败，details 包含子 ID、Turn ID 和真实统计 |
| 等待被取消或超时，但子 Turn 已确认终态 | 确定失败，统计仍保留真实 completed / failed / cancelled，不把父取消伪造成子取消 |
| 创建、提交、状态或结果读取产生无法确认的异常 | 原异常传播，write CALL 由现有 call-handler 记 UNKNOWN |
| 清理期限内无法确认子 Turn 终态 | UNKNOWN，不宣称子任务停止，不自动重试 |

没有兜底将所有异常转换为 OperationRejected。停止 Archer 时仍沿用既有 stopping / started 边界，不能凭中止信号补造结果。

`observationTimeoutMs` 默认不限制，允许显式配置；父级取消通过 `AbortSignal` 与 `cancelOnAbort: true` 传播。中断后请求 `abort`，以 `cancellationTimeoutMs`（默认 5 秒）有限等待取消收束，再给状态与完整结果读取一个独立观察期限。底层 Promise、模型和工具不因此被强制终止。abort 自身失败或一直不返回也不会延长这些观察期限。迟到的创建/提交回执仍会收到取消请求。

订阅 `effect.suspended`、`effect.unknown` 和 waiting 状态事实，立即进入收束，不等待主期限耗尽；不请求或冒充 HumanToken。未知写操作的 abort 不能代替人工对账，无法收束时父 CALL 也保持 UNKNOWN。

## 并发名额与生命周期限制

`maxDelegatedTurns` 默认 4，由同一 Archer 的 AgentRegistry 在创建子任务前串行校验。非终态委托占用名额，达到上限时明确拒绝，不排队等待许可；Tool 和程序化 `agents.delegate()` 共用这条准入边界。

委托身份、父子归属与限制写入 `AgentAllocation`，恢复后从事实重建。仍运行、结果未知或提交尚未确认的任务不会因为父调用返回而被视为已经停止。名额不是跨 Archer 的分布式资源账本，共享 Camp 也不提供同一 Agent 的跨宿主调度。

`maxInferenceSteps` 默认不限制，允许在 `ExecutionPolicy.defaultLimits` 或单次委托 `limits` 中显式配置，作为单个 Turn 的独立防死循环上限；子 Agent 与普通 Agent 采用一致语义，不再从父级推理步数中切割分配。父子之间仅共享 `tokenBudget` 成本约束，未设置 `tokenBudget` 时通过 `maxDelegatedTurns`（默认 4）、权限审批、取消传播及可选显式上限控制资源。

持久化事实、运行实例和 Turn 是三个不同对象。Turn 结束不删除历史；受委托实例在空闲、无借用且未隔离时可以卸载为包含摘要、归属与用量的内存记录，后续访问再从 Journal 重建。卸载不删除事实，也不等于自动归档或无限制的资源回收。共享 Camp 的关闭仍需等待真实借用排空，有限等待不授权提前关闭正在使用的资源。

程序化委托与模型 Tool 共用 AgentRegistry 的归属、权限、并发名额和父子预算边界。未知写操作仍需依据证据对账；不能通过重建实例或刷新 Provider 绕过这些限制。

## 完整 Turn 结果与复用边界

仅在确认指定 Turn 终态后，用 turns.events 的严格递增 afterSeq 分页读到空页；验证序号连续，读取失败保留 UNKNOWN。TurnSnapshot.seq 来自 Agent 事实序号，不能作为 Turn 事件分页游标。父来源检查则按父 Agent 快照 seq 固定读取上界，避免持续追加导致无穷分页。

`@archer/agent` 的 `projectTurnOutcome` 是通用纯事实投影，接收完整指定 Turn 事件，提取最终正文、终态、耗时、推理步数、真实请求数、工具开始次数和用量。普通 Agent 的结果观察也可复用，不包含 I/O、时钟或调度。

- 最终输出来自该 Turn 的 summary 或最后 assistant 正文，不读取 Agent 全局最后一条消息。
- inferenceRequests 包括摘要与普通请求；工具次数按实际 effect.started 统计，批次按项计数。
- usage 是已报告请求的累计值，同时明确 reportedRequests / unknownRequests。缺失或未确认请求不视为零；缓存包含在输入量中，不重复累计，不估算无来源费用。
- `summarizeTurnUsage` 服务 Handler 的预算准入，输入是已折叠请求，存在未知时返回 null；结果投影保留“已报告小计 + 未知请求数”。两者用途与返回语义不同，不以小计替代预算可确认性。

scope 合并目前只有委托一处使用，保留局部纯函数；模型继承、等待、配额也未冒充通用 Runtime 调度能力。只抽取已有明确复用价值的纯 Turn 投影，不增加 Manager 或 Coordinator。

## 验证方法

- `tests/archer/subagent.test.ts`：共享 Engine / Journal、模型路由继承与实际 pi 路由错误、幂等、步数失败、取消传播、即时人工挂起、write 与 CALL_BATCH 授权、批量真并发、`tasks[i].title` 必填、旧日志单任务输入的重启恢复与恢复期 Schema 宽严边界。
- `tests/archer/subagent-boundaries.test.ts`：创建/输入已提交后丢失确认、结果读取故障、abort 失败/卡住、忽略取消、子 UNKNOWN、保守名额与迟到释放、缺失模型路由、父身份/workspace 失败、签名和来源冲突、跨 Provider 禁递归、空交集、超过 200 条事实的统计、重启与 Provider 刷新后的权限、Shell/工作区权限同构继承与防提权校验。
- `tests/desktop/renderer/subagent-timeline.test.ts`：子任务列表投影（标题、状态、计数、默认折叠）、`requestId` 关联与有界重查、SSE 订阅在终态后释放、旧日志单任务输入与 PARAM 校验失败的区分。
- `tests/archer/agent-scope.test.ts`、`tests/camp/scope.test.ts`：Camp 视图 list / resolve、准备项、共享资源、持久化恢复与刷新边界。
- 执行 `pnpm typecheck`、`pnpm build`、`pnpm test` 验证全仓类型检查、构建与测试。离线验证不证明真实账户余额、进程级强制取消或 UNKNOWN 自动恢复。
