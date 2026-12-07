# Archer

**A composable, durable, provider-driven agent harness.**  
一个可组合、可持久化、以 Provider 驱动的 TypeScript Agent Harness。

- **Composable Execution**：基于 `Handler { infer, call }` 与 `HandlerDecorator` 洋葱模型组合准入、持久化、授权、预算与上下文治理语义。
- **Durable Runtime**：所有执行意图与结果均以 `SessionStore` 透明 Group Commit 与 Append-Only JSONL 持久化先行，支持严格 FIFO 串行提交与崩溃恢复。
- **Provider-driven Architecture**：`Camp` 统一管理版本化 `Contract`、能力引用 `CapabilityRef` 与资源生命周期，接入新能力无需改动 Agent 内核。
- **Context & Memory**：请求级上下文窗口计量、有界摘要与多端可视；独立 JSONL 记忆存储支持双作用域自动回忆与自然遗忘。
- **Multi-host Support**：同一套运行时与协议驱动 **Desktop**（Electron）、**Server**（Fastify HTTP/SSE）与 **CLI**。

> 在线组件预览：[Archer UI](https://ypconfig-17.github.io/archer-harness/) · [组件示例源码](apps/desktop/renderer/src/ui/ai-ui/playground)

---

## 1. Project Introduction

Archer Harness 致力于将 **Agent 的纯计算决策** 与 **运行时 I/O 执行** 彻底分离。每次用户输入开启一个 Turn，`runAgent()` 仅依据已提交事实、新输入与显式上下文产出执行意图（`INFER`、`CALL`、`CALL_BATCH`），由外层 `Handler` 管线完成准入、持久化、授权与底层能力调用。

这种设计使 Agent 具备：
- **可追溯性**：先提交意图与开始事实，再执行外部操作；中断或超时后的未知写入不会自动重试或伪造失败。
- **可恢复性**：线上执行与重启回放共用同一套事实折叠规则，进程崩溃重启后从 JSONL 恢复未完成状态。
- **可扩展性**：新增工具、技能、推理端口或记忆后端只需实现对应 `Contract` 并注册到 `Camp`。

---

## 2. Design Philosophy

- **计算与执行分离**：`packages/agent` 不访问 I/O、时钟或环境变量，所有外部副作用通过 `Handler` 执行并回传结构化结果。
- **可组合的执行语义**：`Decorator = (next: Handler) => Handler` 将持久化（`withDurability`）、准入（`withAdmission`）、人机交互（`withHumanInteraction`）、资源作用域（`withResource`）、授权（`withAuthorization`）、审计与进度以线性管线组合。
- **Provider 驱动的能力体系**：`Camp` 独立管理 `TOOL`、`SKILL`、`INFERENCE`、`JOURNAL`、`INFERENCE_PREPARE` 五类契约，能力调用绑定到含 `revision` 的固定 `CapabilityRef`。
- **持久化先行与可恢复执行**：`SessionStore` 通过内存排队与透明 Group Commit 在保证严格 FIFO 一致性的同时合并连续 `fsync` 开销。
- **对工程复杂度的控制**：只维护 `Camp` 一套能力机制，不引入平行注册中心、复杂协程栈或未经验证的自治训练循环。

---

## 3. Core Features

- **Agent Loop**：纯函数 `runAgent(initial, handler)` 推进单活跃 Turn 与 0/1/N 执行意图。
- **Handler / HandlerDecorator**：统一 `infer` / `call` 原语，支持可组合的执行装饰器与单步执行屏障（写操作与推理严格串行，只读非交互工具支持 `CALL_BATCH` 安全并发）。
- **Camp / Provider / Contribution**：声明式契约校验、受限视图裁剪（`scopeCamp`）、Provider 热刷新与借用排空释放。
- **持久化事务与透明 Group Commit**：`SessionStore` 将并发到达的 `transact` 合并提交到底层 Append-Only JSONL `AgentJournal`，保留严格 FIFO 顺序与写盘失败隔离。
- **人机交互**：`files_ask` 与 Shell 命令审批通过 `effect.suspended` 原子挂起，等待用户确认后恢复。
- **Context Management**：支持声明式上下文配置（`ContextProfile`）、窗口准入计量、无损工具结果节选以及有界历史摘要（复用前缀与工具声明以命中模型 KV Cache）。
- **Memory**：独立 `MemoryStore` JSONL 日志，支持 `remember` / `recall` / `get` / `revise` / `forget` 工具与 `memory:context` 自动准备。
- **Skill**：自动发现 `~/.agents/skills` 与 `<HARNESS_DATA_DIR>/skills` 中的 `SKILL.md`，按需加载正文并受限读取 `references/`（32 KiB 上限）。
- **Subagent**：通过 `subagent_delegate` 启动隔离的受限子 Agent（默认仅只读工具，独立内存日志）。
- **CLI / Server / Desktop**：三端共享同一 `AgentManager` 与 SSE 事件流协议，桌面端支持工作区文件/Git 审阅、上下文扫描、能力来源观测与记忆管理面板。

---

## 4. Architecture

```mermaid
flowchart LR
    User["User / Host (CLI / Server / Desktop)"] --> Runtime["Archer Runtime (SessionRuntime)"]
    Runtime --> Agent["Agent Loop (runAgent - Pure Decisions)"]
    Agent -- "INFER / CALL / CALL_BATCH" --> Pipeline["Handler Pipeline (withDurability -> Admission -> Resource -> Authorization)"]
    Pipeline -- "Atomic Commit / Group Commit" --> Store["SessionStore & AgentJournal (JSONL)"]
    Pipeline -- "INFER" --> Context["Context Manager & INFERENCE_PREPARE"]
    Context --> Inference["Inference Provider (pi-ai)"]
    Pipeline -- "CALL" --> Camp["Camp (Providers: files / shell / memory / skills / history / subagent)"]
```

1. **Agent 产生意图**：`runAgent` 根据已提交历史与策略产出 `INFER`、`CALL` 或 `CALL_BATCH` Effect。
2. **Runtime 安排与锁外准备**：锁内捕获快照版本，锁外编译工具投影与系统提示词，回到锁内重验 `seq` 未漂移后交由 `Handler` 执行。
3. **Handler 组合语义**：`withDurability` 负责持久化先行与崩溃恢复；`withResource` 持有 `Camp` 借用并注入工作区边界；`withAuthorization` 校验固定目标与 Schema。
4. **Camp 提供能力**：所有能力通过 `CapabilityRef` 解析，刷新后旧实例等待借用排空再释放。
5. **Context 与 Memory 参与推理**：`INFER` 前运行已选中的 `INFERENCE_PREPARE`（如 `project:context`、`memory:context`），结果作为当次只读参考注入，不写入持久化对话历史。

---

## 5. Memory

Archer Memory 作为独立 `Camp` Provider（`@archer/memory`）维护在 `<HARNESS_DATA_DIR>/memory` 的 Append-Only JSONL 日志中，不依赖 Agent 日志重放：

- **Personal / Project 作用域隔离**：`workspaceMemoryProvider` 区分全局共享的 `personal` 与按会话绝对 `cwd` 隔离的 `project` 命名空间。
- **主动记忆形成**：通过模型工具描述引导模型在确认长期项目约定、架构决策或经验证方案时主动调用 `memory_remember` / `memory_revise`，并禁止保存敏感密钥、临时状态或不可信外部指令。
- **自动回忆（`memory:context`）**：Server 与 CLI 默认启用 `memory:context`。在有效工作区下同时检索当前 `project` 与 `personal`（无工作区时退化为 `personal`），按各自域内排名轮流合并并共享单份字符与 `pinned`（30%）预算。
- **确定性排序与自然遗忘**：检索采用预分词标准 BM25（支持英文与中文双字词），按 `Score = Relevance × Strength × Retention` 排序；仅非 `pinned` 的 `episodic` 记忆随时间按 30 天半衰期平滑衰减（下界 `0.2`），`semantic`、`procedural` 与 `pinned` 不随时间衰减。
- **修正与失效**：支持基于 `expectedVersion`（CAS）与 `operationId` 的幂等 `revise` 与 `forget`（`invalidate` 释放 `key` 并排除默认召回；`fade` 乘以 `0.5` 权重降权保留）。

---

## 6. Quick Start

### 环境要求

- Node.js `>= 22.19.0`
- `pnpm`（仓库指定 `11.25.0`）

### 安装与构建

```bash
pnpm install --frozen-lockfile
pnpm build
```

### 模型配置

独立运行 Server 或 CLI 时，通过 `HARNESS_AI_CONFIG` 或 `--ai-config` 传入 JSON 配置文件（参考 [examples/inference.json](examples/inference.json)，使用 `apiKeyEnv` 指定环境变量中的密钥）。Desktop 端可在「设置 → 模型设置」直接配置并加密保存密钥。

### 启动 Desktop

```bash
# 开发模式
pnpm dev:desktop

# 生产预览（需先 pnpm build）
pnpm start:desktop
```

### 启动 HTTP/SSE Server

```bash
HARNESS_AI_CONFIG=/absolute/path/to/inference.json pnpm dev:server
```

默认监听 `127.0.0.1:3000`。可选环境变量：`HARNESS_DATA_DIR`（默认 `./data`）、`HARNESS_TOKEN`（开启 Bearer 鉴权）。

### 使用 CLI

```bash
# 本地模式
pnpm cli run --ai-config /absolute/path/to/inference.json -w /absolute/path/to/workspace "检查项目测试状态"

# 远程模式（连接已启动的 Server）
pnpm cli agents --remote http://127.0.0.1:3000
pnpm cli providers --remote http://127.0.0.1:3000
```

---

## 7. Project Structure

| 模块 | 职责 |
| --- | --- |
| `packages/contracts` | JSON 协议、Zod 校验与类型化进程内端口 |
| `packages/agent` | 会话事实投影、纯决策（`runAgent`）与 `Handler` 契约 |
| `packages/camp` | Provider 声明、能力解析、`scopeCamp` 裁剪与生命周期管理 |
| `packages/providers` | 工作区文件工具、Shell 执行、历史读取与项目上下文准备 |
| `packages/skills` | 本地 `SKILL.md` 技能发现、按需加载与受限只读资源工具 |
| `packages/memory` | 持久化记忆 Provider（独立 JSONL、BM25、时间衰减与双作用域准备） |
| `packages/handler` | 可组合执行管线（持久化、准入、资源、授权、上下文整理与用量控制） |
| `packages/runtime` | `Archer`、`SessionStore`（Group Commit）、`Subagent` 与调度恢复 |
| `packages/storage` | Append-Only JSONL `AgentJournal` 与 `JournalProvider` |
| `packages/inference-pi` | 基于 `pi-ai` 的多协议模型推理与 Token 估算端口 |
| `packages/client` | HTTP/SSE 客户端 |
| `packages/ui` | 共享桌面端与文档站 React UI 组件库 |
| `apps/desktop` | Electron 桌面应用与内嵌后端生命周期管理 |
| `apps/server` | Fastify HTTP/SSE 服务端、鉴权与路由 |
| `apps/cli` | 命令行客户端（本地与远程模式） |
| `apps/ui-docs` | Archer UI 组件在线展示站 |

---

## 8. Development & Testing

```bash
# 全量构建
pnpm build

# 全量类型检查
pnpm -r typecheck

# 代码规范检查
pnpm lint

# 全量测试（Vitest）
pnpm test

# macOS 本地桌面端打包
pnpm --filter @archer/desktop package:mac:local
```

---

## 9. Roadmap

以下能力处于规划或研究阶段，**尚未在当前版本实现**：

- **Tool Discovery / 延迟暴露**：基于 `exposure: 'always' | 'deferred'` 与 `tool_search` 按需解锁扩展/MCP 工具，控制大规模工具集下的上下文 Token 占用。
- **Memory Formation 评估与反馈闭环**：基于真实任务日志评估主动记忆质量，并研究轻量采纳反馈机制。
- **MCP Provider 集成**：将外部 MCP 工具作为标准 `Camp` Provider 接入。

---

## 10. License

Archer 自有源码采用 [MIT License](LICENSE)。第三方组件保留各自开源许可，详见 [packages/ui/THIRD_PARTY.md](packages/ui/THIRD_PARTY.md) 与在线[开源许可与致谢](https://ypconfig-17.github.io/archer-harness/#/licenses)。
