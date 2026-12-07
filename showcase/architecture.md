# Archer Harness 公开设计导读

Archer 用 Agent Loop 表达推理和工具调用，用 Handler 管理执行，用 Camp 解析 Provider 能力。源码按这三条边界组织。

## Agent 如何调用 Handler

`runAgent()` 使用可从已提交事实重建的计算进度，通过 `Handler.infer()` 或 `Handler.call()` 执行当前操作，再按结果计算下一步。一个 CALL 可以表达单条调用，也可以表达一次并发只读批次。Handler 可以由对象、工厂函数或类提供，三种定义在进入循环前转换成同一契约。[Agent Loop](../packages/agent/src/run-agent.ts) · [Handler 契约](../packages/agent/src/handler.ts)

## 固定管线保护执行顺序

生产会话用 `compose(base, [withDurability(session), ...decorators])` 装配执行链。装饰器接收和返回同一个 `Handler`。数组第一项包住后续执行，先完成准入，返回时再提交结果。[生产装配](../packages/runtime/src/archer/session-runtime.ts) · [持久化组合](../packages/runtime/src/archer/durability.ts)

| 组件 | 执行边界 |
| --- | --- |
| `withDurability` | 复用已提交结果，或完成资源和权限准入；开始和结果都由会话锁内提交 |
| `withAudit`、`withMemory` | 记录执行观测，控制记忆写入 |
| `createBaseHandler` | 通过本次已准入的物理端口推理或调用，复检实际参数；并发只读批次按原序聚合 |

等待人工时先提交等待事实并释放本次借用，授权后由已提交的恢复事实唤醒。开始提交未确认时停止执行，结果提交未确认时隔离该 Agent。审计只观察 I/O，订阅通知来自已确认提交。[执行测试](../tests/handler/execution-pipeline.test.ts) · [主循环回归测试](../tests/runtime/run-loop.test.ts)

## 已提交事实定义恢复的边界

Agent 根据同一批事实、新输入和显式上下文推导下一步。Runtime 用会话预期序号串行提交事实。进程在结果提交后、下一步产生前退出时，恢复直接从该结果重新计算，不再调用已核实的操作。[Runtime 执行与恢复](../docs/architecture/runtime-design.md) · [状态回放测试](../tests/agent/replay.test.ts)

这条规则在写入中断时最清楚。日志里若只有开始事实，Runtime 只能确认调用已开始，写入效果仍待核对。日志里若已有成功结果，Runtime 可以恢复结果而无需再次调用工具。恢复测试比较了这两条路径，并用真实文件写入验证结果提交确认丢失时的行为。 [文件写入恢复导读](recovery.md) · [已提交写入的恢复测试](../tests/archer/recovery.test.ts#L44)

## 计划、活动与工具调用

| 概念 | 职责 |
| --- | --- |
| Plan | 用少数几个阶段表达用户关心的目标或里程碑。任务有多个值得分别跟踪的目标时才建计划。 |
| Activity | 汇报当前主要目标和执行进展。主要目标实质变化时才开启新活动。 |
| Tool Call | 发起具体操作。调用结果记录实际发生的情况，供后续推理和界面展示。 |

例行测试、构建和类型检查随它们支持的目标推进。验证本身是用户要求的交付物或重要里程碑时，可以单列。计划完成状态来自模型声明，实际验证结果仍依据工具回执。 [计划与活动规则](../packages/agent/src/prompt/system.ts#L40) · [Plan 工具协议](../packages/providers/src/tools/prompts/plan-ask.ts#L22)

计划存于本 Turn 的已提交工具结果。更新时提交同一计划的完整快照并核对版本；新 Turn 若仍需跟踪剩余目标，创建本轮的新计划。实际操作继续走现有的执行、授权和提交管线。 [计划版本校验](../packages/providers/src/tools/plan.ts#L13) · [计划提交与恢复测试](../tests/archer/task-plans.test.ts)

桌面和 CLI 新建 Agent 默认使用 `Follow the user's request and any applicable project guidance.`。通用助手身份由系统提示词提供，已有会话继续使用创建时保存的指令。 [桌面默认指令](../apps/desktop/renderer/src/lib/agent.ts#L5) · [CLI 默认指令](../apps/cli/src/index.ts#L35) · [系统身份](../packages/agent/src/prompt/system.ts#L111)

## 能力引用与执行边界

**统一的是能力的声明和管理，调用接口各自保留语义。** `offer(contract, metadata, implementation)` 把版本化契约、可序列化元数据和进程内实现分开。工具实现 `invoke`，技能实现 `load`，推理实现 `infer`，日志提供 `ids`、`read` 和 `append`。Camp 负责验证声明、解析引用以及管理资源，调用方按所需的 Contract 使用能力。 [标准契约](../packages/camp/src/index.ts#L33) · [能力声明入口](../packages/camp/src/index.ts#L83)

本地技能 Provider 能同时说明两种接口为什么有用。每个技能贡献独立的 `Skill.load`，在被加载时读取正文。同一个 Provider 还贡献一个只读 `Tool.invoke`，供任务按需读取技能参考文件。模型获得的是用于调用的工具声明，Runtime 固定的是实际执行所需的能力引用。 [本地技能 Provider](../packages/skills/src/index.ts#L90)

这个引用带有 Provider ID、能力 ID、契约 ID 和来源 revision。同名工具换了来源后，旧调用仍按原引用解析。测试先让一次写入停在待对账状态，再换入同名的新实现；当用户显式选择重试，调用进入阻塞，新实现依然没有被调用。这样，恢复时选中哪个实现可以从事实里查清。 [同名能力换来源的恢复测试](../tests/archer/recovery.test.ts#L31)

## 刷新时保持已有调用可用

Provider 可能需要重新读取配置或发现新的技能。Camp 刷新时先创建并初始化候选。**候选全部就绪后才发布新声明**，初始化失败时当前实例仍可用。发布后的能力列表展示新声明；Camp 有未释放的借用时，仍可解析旧引用。借用排空后才释放退役资源，这给刷新窗口里的执行留出了确定的资源边界。 [刷新实现](../packages/camp/src/index.ts#L275)

测试先取得旧技能引用并保留借用，刷新后验证列表已展示新声明，同时用旧引用读到旧实例的内容。释放借用后，旧引用再被拒绝。另有测试覆盖候选初始化失败、并发刷新与关闭交接。 [刷新与借用测试](../tests/camp/refresh.test.ts#L15)

## 本地验证

在仓库根目录运行：

```bash
pnpm test tests/runtime/run-loop.test.ts tests/handler/handler-decorator.test.ts
pnpm test tests/camp/refresh.test.ts tests/agent/replay.test.ts tests/archer/recovery.test.ts tests/archer/fs-write-recovery.test.ts
pnpm test tests/agent/prompt.test.ts tests/runtime/model-tools.test.ts tests/archer/task-plans.test.ts
```
