# Archer

**A composable, durable, provider-driven agent harness.**  
一个可组合、可持久化、以 Provider 驱动的 TypeScript Agent Harness。

Archer 为 Agent 提供模型推理、工具调用、上下文管理与执行恢复。它将决策、执行和能力管理分开，围绕三个核心目标设计：**执行逻辑可组合，任务状态可恢复，新能力易接入。**

项目同时提供 Electron 桌面应用与 HTTP/SSE 服务。你可以直接发起任务、操作工作区，也可以检查模型请求、工具结果、上下文整理和能力来源。

![Archer 桌面：选择项目并开始会话](showcase/images/desktop-welcome.jpg)

[核心设计](#核心设计) · [功能预览](#功能预览) · [快速开始](#快速开始) · [架构文档](docs/architecture/overview.md) · [Archer UI](https://ypconfig-17.github.io/archer-harness/)

## 核心设计

### Agent Loop：根据事实计算下一步

一个 Agent 是一个持续会话，一次用户输入产生一个 Turn。`runAgent(initial, handler)` 根据会话事实计算下一步，通过 Handler 发起模型推理或工具调用。

纯决策不做 I/O，模型输出、工具结果、时间与人工输入由外部提供。固定这些输入后，可以重复验证决策与回放的一致性。

```mermaid
flowchart LR
    Host["Desktop / HTTP"] --> Archer["Archer<br/>应用生命周期与会话管理"]
    Archer --> Loop["Agent Loop<br/>计算下一步"]
    Loop -->|执行意图| Handler["Runtime / Handler<br/>提交与执行"]
    Handler -->|已提交结果| Loop
    Handler -->|解析与借用| Camp["Camp<br/>管理 Provider 能力"]
    Camp --> Providers["Providers<br/>模型 · 工具 · 技能 · 记忆"]
    Handler -->|提交事实| Journal[("AgentJournal")]
    Journal -.->|回放恢复| Loop
```

推理与调用分别使用 `INFER`、`CALL` 表达，通过 `infer / call` 执行。同一 Agent 的 Turn 串行推进，独立、非交互的只读调用可以组成 `CALL_BATCH` 并发批次。

### Handler：可组合的洋葱模型

Handler 的装饰器接收一个 Handler，再返回一个 Handler：

```ts
type Decorator = (next: Handler) => Handler;
```

调用向内进入，结果向外返回。每层可以在进入时检查条件、准备资源，在返回时记录结果、释放资源，也可以提前返回或挂起等待。

![Handler 洋葱模型：调用逐层进入 Base Handler，结果沿相反顺序返回 Agent Loop](showcase/images/handler-onion.svg)

图中展示四层的相对顺序，省略资源、模型记账、开始准入与进度层；Audit 为可选观测层。

- **Durability**：复用历史结果，提交本次执行结果。
- **Human Interaction**：记录人工输入或审批的等待状态，挂起执行。
- **Authorization**：校验调用目标、授权与参数。
- **Audit**：观察执行结果。

最内层 **Base Handler** 调用模型或工具。生产 Runtime 固定以 `withDurability` 包裹执行链：执行意图与开始事实提交确认后才能调用能力，结果提交确认后才继续决策。

[完整执行顺序](docs/architecture/execution-pipeline.md) · [各 Handler 的职责与边界](docs/architecture/handlers.md)

### Durability：中断后依据证据恢复

会话状态由 append-only JSONL 日志重建，执行与回放共用同一套事实折叠规则。一次调用遵循 **提交意图与开始事实 → 执行操作 → 提交结果** 的顺序。

例如，文件已经修改，进程却在结果确认前退出。重启后需要检查日志中是否已有结果：

| 日志中有什么 | 恢复时做什么 |
| --- | --- |
| 已提交成功结果 | 复用结果，继续任务，不再次执行该操作 |
| 写入已开始，结果未确认 | 保留未知状态，等待核对实际文件并对账 |

提交失败或确认未知时，Runtime 隔离会话、停止推进。取消、超时和断连不证明外部操作未发生，未知写入不会自动重试；Archer 不承诺任意外部操作的 exactly-once。

[文件写入恢复验证](showcase/recovery.md) · [Runtime 设计](docs/architecture/runtime-design.md)

### Camp：统一能力管理，保留接口语义

Camp 独立管理 Provider 能力与资源生命周期。一个 Provider 可以贡献多个能力；实现已有 Contract 的新 Provider，通常无需修改 Agent 纯计算循环与持久化边界。

| 概念 | 职责 |
| --- | --- |
| **Provider** | 提供能力实现，声明来源与版本 |
| **Contract** | 定义版本化元数据、校验规则与类型化接口 |
| **CapabilityRef** | 固定本次使用的 Provider、能力、Contract 与来源 revision |
| **Camp** | 校验声明、解析引用、管理借用与释放 |

各能力保留自己的接口语义：Tool 使用 `invoke`，Skill 使用 `load`，Inference 使用 `infer`，Journal 提供日志端口。模型接收标准 Function Calling 声明与上下文，Runtime 按固定引用解析实际能力；来源变化时明确阻塞。

Provider 支持显式刷新，正在执行的调用保持原引用，旧资源在使用结束后释放。

[能力契约与资源生命周期](docs/architecture/capability-contracts.md)

## 功能预览

### 会话、工具与工作区

在会话中发起任务，查看回复与工具执行过程，结合工作区文件和 Git 差异审阅变更。需要人工输入或 Shell 审批时，可以在界面中回应后继续任务。

![Archer 会话：任务回复、工具操作与后续输入](showcase/images/desktop-session.jpg)

### 并发子 Agent 协作

通过 `subagent_delegate` 批量派发多个隔离的子 Agent 并发执行独立子任务，在父会话时间线中实时查看各子任务的推理状态与耗时，并在完成后统一汇总结果。

这是由主 Agent 拆分任务、派发并整合结果的多 Agent 协作。子 Agent 会话历史独立，继承父级能力权限与工作区边界；工作区可以共享，并发写入仍需由主 Agent 安排任务边界。

默认不限制推理步数与观察超时，受 `maxDelegatedTurns` 并发名额、可选 `tokenBudget` 与父子取消传播约束。

![Archer 子 Agent：批量派发、实时状态与耗时追踪](showcase/images/desktop-subagent.png)

### 可检查的上下文

查看每次模型请求的消息、工具声明、参考内容和已报告用量，了解上下文由什么组成、何时进行了整理。面板依据已提交请求与结果展示历史记录。

![Archer 上下文：请求结构、用量趋势与整理记录](showcase/images/desktop-context.jpg)

### 声明式上下文管理

通过 Profile 配置整理步骤、触发条件与参数。窗口充足时保留原文，需要时进行工具结果节选或有界摘要，原始历史始终保留。配置在任务提交时固定，后续设置变更只影响新任务。

![Archer 设置：上下文整理策略与预算配置](showcase/images/desktop-context-settings.jpg)

摘要与普通推理共用用量预算。窗口估算与摘要的适用边界见 [上下文策略设计](docs/decisions/context-profile-engine.md)。

### 能力来源与技能

查看接入的 Provider、能力用途与契约声明，管理本地技能的创建、导入与显式刷新。

![Archer 设置：Provider 与能力来源](showcase/images/desktop-capability-sources.jpg)

从 `~/.agents/skills` 与 `<HARNESS_DATA_DIR>/skills` 加载技能包，每个子目录以 `SKILL.md` 为入口。模型按需加载正文、读取参考文件；脚本仍需经过 Shell 审批。

[本地技能设计](docs/decisions/local-skills.md)

### 持久化记忆与受限委托

- **记忆**：支持个人与项目作用域，以及保存、召回、修订和遗忘。Server 与桌面内置服务默认在推理前召回相关记忆作为参考，数据由独立日志保存。[记忆配置](packages/memory/README.md)
- **子 Agent**：通过 `subagent_delegate` 批量委托多个子 Agent 并发执行独立任务，向主 Agent 返回结果与统计。子 Agent 继承父级能力权限、工作区边界及有效 Shell 授权，不继承单条命令的临时批准；可在授权范围内读写文件、执行 Shell。父子由同一 Archer 的 AgentRegistry 管理，共享持久化 Journal 基础设施并隔离会话历史；子 Agent 之间由父 Agent 协调，当前禁止递归委托。观察超时默认不限制，取消后的收束等待有界；崩溃后的父 CALL 仍需 UNKNOWN 对账，不支持自动续接。[委托边界](docs/decisions/subagent.md)

## 快速开始

需要 Node.js `>= 22.19.0`，仓库使用 `pnpm 11.25.0`。在仓库根目录安装并构建：

```bash
pnpm install --frozen-lockfile
pnpm build
```

### 桌面应用

```bash
pnpm dev:desktop
```

启动后，在「设置 → 模型设置」添加并保存模型服务，再选择工作区、创建会话。桌面内置服务支持将 API Key 加密保存在本机。

macOS 与 Windows 的桌面内置服务默认配置 Shell 沙箱。输入框左下角的命令授权菜单显示「已配置系统 Shell 沙箱」。Windows 需要支持 MXC 原生 PSEC 的 Windows 11 24H2 或更新系统，启动器随 Windows 安装包分发。在可编辑的临时工作区试用时，可以让 Agent 用 Shell 写一个本地测试文件，再尝试在工作区外创建文件。预期工作区内写入成功，外部写入被系统拒绝。 [安全说明](SECURITY.md)

构建后也可以运行 `pnpm start:desktop` 启动生产预览。

### HTTP/SSE 服务

参考 [examples/inference.json](examples/inference.json) 配置模型协议、地址与模型 ID，通过 `apiKeyEnv` 引用保存密钥的环境变量，然后启动：

```bash
HARNESS_AI_CONFIG=/absolute/path/to/inference.json pnpm dev:server
```

默认监听 `127.0.0.1:3000`。数据保存在 `./data`，可通过 `HARNESS_DATA_DIR` 指定；设置 `HARNESS_TOKEN` 后启用 Bearer 鉴权。

独立 Server 默认使用宿主 Shell。在 macOS 与 Windows 上可通过 `HARNESS_SHELL_SANDBOX=os` 启用沙箱。权限与部署边界见 [安全说明](SECURITY.md)。

## 项目结构

核心实现位于 `packages/`，应用入口位于 `apps/`。Agent、Camp 与 Runtime 不依赖 React、Fastify 等应用框架。

| 模块 | 职责 |
| --- | --- |
| `packages/contracts` | JSON 协议、校验与类型化进程内端口 |
| `packages/agent` | 会话事实、Turn、纯决策与计算循环 |
| `packages/camp` | Provider 声明、能力解析与资源生命周期 |
| `packages/handler` | 执行装饰器、上下文治理与 SessionStore 端口 |
| `packages/runtime` | Archer、SessionStore 实现、装配与调度恢复 |
| `packages/providers` | 文件、Shell、进程沙箱、历史与项目参考能力 |
| `packages/skills` | 技能包发现、加载与只读资源工具 |
| `packages/memory` | 独立持久化记忆与推理前召回 |
| `packages/storage` | JSONL AgentJournal 与 Journal Provider |
| `packages/inference-pi` | pi-ai 模型推理与 Token 估算 |
| `packages/client` | HTTP/SSE 客户端 |
| `packages/ui` | 共享 React UI 组件 |
| `apps/desktop` | Electron 界面与内嵌后端生命周期 |
| `apps/server` | Fastify HTTP/SSE 服务、鉴权与路由 |
| `apps/ui-docs` | UI 组件展示站 |

## 开发与验证

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm test
```

macOS 本地桌面打包：

```bash
pnpm --filter @archer/desktop package:mac:local
```

README 引用的架构、设计决策和使用指南随源码发布，公开文件在 `.gitignore` 中逐项声明；新增相对链接时，应一并提交目标及其链接依赖，并检查目标已被 Git 跟踪。其他本地设计资料继续忽略。

测试覆盖事实回放、提交边界、未知写入、能力来源与资源生命周期，真实任务效果仍需单独评估。验证入口见 [架构总览](docs/architecture/overview.md)，组件用法见 [组件指南](docs/guides/ui-component-explorer.md)。

## 当前范围与后续方向

当前使用 JSONL 全量回放，不提供同 Agent 的分布式调度。Provider 是可信代码，能力与权限管理不能替代操作系统隔离。

以下方向尚未实现：

- **工具按需发现**：按需暴露扩展工具，控制大规模工具集合的上下文占用。
- **记忆质量评估**：依据真实任务记录评估记忆形成与召回，并研究采纳反馈。
- **MCP Provider**：将外部 MCP 工具接入 Camp。

## License

Archer 自有源码采用 [MIT License](LICENSE)。第三方组件保留各自开源许可，详见 [第三方许可清单](packages/ui/THIRD_PARTY.md) 与 [开源许可及致谢](https://ypconfig-17.github.io/archer-harness/#/licenses)。
