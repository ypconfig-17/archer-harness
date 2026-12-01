# Archer Harness

Archer Harness 是一个用 TypeScript 编写的个人开源 Agent Harness，采用多端同源架构，提供 **Desktop 桌面端**、**HTTP/SSE 服务端** 和 **CLI 命令行工具**。它将 Agent 的纯决策、执行管线与外部能力解耦，使每一步意图可追溯、每次外部操作有边界，并在进程重启后依据已提交事实恢复。

- **最小 Generator 内核**：`kernel` 仅负责在 Generator 与 Handler 之间交接 `yield`、`next` 与 `throw`，不耦合日志、授权或恢复逻辑。
- **纯决策与事实驱动**：`agent` 只根据已提交事实、新输入与显式上下文做纯决策，执行前先提交意图，执行后再记录结果或未知状态。
- **固定管线与故障恢复**：`runtime` 按固定顺序处理人工等待、开始事实、授权与调用，重启后通过 JSONL 日志回放并恢复或对账。
- **Camp 类型化能力体系**：`camp` 统一管理 Provider 的版本化 `Contract` 声明、能力解析与资源生命周期，接入新能力无需改动内核。
- **固定引用与隔离保护**：模型调用绑定到含来源 revision 的 `CapabilityRef`，原实现失效时明确阻塞而非静默切到同名新实现。
- **受控工具与细粒度授权**：内置工作区文件读写（支持 CAS revision）、只读资源工具与按轮/按命令授权的 Shell 执行。
- **按需技能与受限子 Agent**：支持扫描本地 `SKILL.md` 技能包按需加载正文与参考资源，并支持受限子 Agent 委托。
- **上下文全链路可观测**：桌面端提供每次请求的字符占比、Token 趋势与摘要记录，支持声明式整理策略与水位预览。
- **多端同源与流式体验**：Desktop、CLI 与 Server 共享同一套 Agent / Turn 协议与 SSE 事件流，支持流式输出、中断接续与成果下载。

## 桌面端体验概览

![Archer 桌面端的新建对话页面，展示项目分组、命令授权模式、模型与推理等级选择。](showcase/images/desktop-welcome.jpg)

新建对话时可选择所属项目（或日常分组）、命令授权策略（默认每次询问、封闭规则自动放行或免逐条确认）、模型服务与推理等级；发送任务后进入会话阅读区：

![Archer 桌面端的会话页面，显示一轮任务的用时、工具活动摘要与正式答复。](showcase/images/desktop-session.jpg)

- **会话与活动视图**：顶部「会话 / 活动 / 上下文」标签页分别呈现对话正文、工具调用明细与请求上下文；支持在流式输出与正式答复间保持一致的阅读宽度，翻阅历史时可点击「回到最新」快速定位。
- **工具活动与阶段计划**：工具调用自动汇总为可读的「工具活动」摘要，点击可展开或跳转查看完整记录；复杂任务会以简短计划呈现阶段目标，常规检查归入对应目标下。
- **工作区文件交付**：使用桌面内置服务时，点击最终答复里的 PPTX、PDF 等工作区文件路径，由系统默认应用打开原件，旁边可下载副本。连接独立服务时，可从答复下载文件。

## Agent Loop 解耦与最小内核

一个 Agent Loop 会反复决定下一步、执行操作，再把结果带入下一轮。Archer 拆开了驱动、决策和执行：`agent` 用已提交事实、新输入和显式上下文做纯决策（不访问 I/O、时钟或随机数），`Effect` 表达待执行意图，`handler` 与 `runtime` 负责授权、上下文整理、能力调用与事实提交，而 `kernel` 的 `run` 只在 Generator 与 Handler 之间传递意图、结果和异常。

<img src="showcase/images/kernel-control-flow.png" width="688" alt="Generator 通过 yield 交出意图，Kernel 交给 Handler，再用 next 传回结果或用 throw 传回异常。">

下面是 Kernel 的完整 `run` 函数：

```ts
export async function run<E, T, R>(
  program: Generator<E, T, R>,
  handler: (effect: E) => R | PromiseLike<R>,
): Promise<T> {
  let step = program.next();
  while (!step.done) {
    let result: R;
    try {
      result = await handler(step.value);
    } catch (error: unknown) {
      step = program.throw(error);
      continue;
    }
    step = program.next(result);
  }
  return step.value;
}
```

这里的 `try` 只包住 Handler 调用。Handler 失败时，Kernel 用 `program.throw(error)` 把异常交回 Generator，由流程决定是否捕获；流程在 `program.next(result)` 中抛出的异常直接向调用方传播。 [Kernel 源码](packages/kernel/src/run.ts) · [异常与清理测试](tests/kernel/run.test.ts)

Runtime 通过 `runCommands` 接入驱动，由执行管线处理授权与提交。每个 Agent 最多同时推进一个活跃 Turn，每个 Turn 最多一个在途 Effect，保持串行一致；重启时，Runtime 从 Journal 回放已提交事实，再重建待执行工作。 [Runtime 调用点](packages/runtime/src/archer/session-runtime.ts#L990) · [固定执行管线导读](showcase/architecture.md#固定管线保护执行顺序)

## Camp、Contract 与 Provider 的能力体系

Contract 声明版本、可序列化元数据和进程内接口。Provider 通过 `offer(contract, metadata, implementation)` 贡献能力，Camp 校验声明、按引用解析实现并管理资源生命周期。调用方通过对应契约使用能力，接入同一契约的新实现通常无需改动 Kernel。 [标准契约与注册实现](packages/camp/src/index.ts#L33) · [公开设计导读](showcase/architecture.md)

| 能力      | 接口                    | 用途                                                         |
| --------- | ----------------------- | ------------------------------------------------------------ |
| Tool      | `invoke`                | 执行工作区文件读写、只读资源读取、Shell 命令、记忆检索等操作 |
| Skill     | `load`                  | 按需加载本地技能包的正文与内容 revision                      |
| Inference | `infer`                 | 发起模型推理（支持普通推理与思考分块回传）                   |
| Journal   | `ids`、`read`、`append` | 枚举日志、读取事实与追加提交事件                             |

例如，本地技能 Provider 为每个技能声明一个 `Skill.load`，同时提供一个受限的只读资源 `Tool.invoke`（单文件上限 32 KiB、路径受限）读取 `references/`。两种能力由同一个 Provider 提供，各自保留调用语义。 [本地技能 Provider 源码](packages/skills/src/index.ts#L90)

![Archer 设置中的能力来源页，按 Provider 显示工具、技能、子 Agent、推理准备、推理和日志能力。](showcase/images/desktop-capability-sources.jpg)

- **能力来源观测**：桌面端「设置 → 能力来源」只读展示当前宿主已接入的 Provider、能力数量与用途，区分「已声明」与「当次已授权」。
- **本地技能发现与加载**：CLI 与 Server 启动时扫描 `~/.agents/skills` 与 `<HARNESS_DATA_DIR>/skills`，每个子目录放置一个 `SKILL.md` 及可选的 `references/`、`scripts/`、`assets/`。对话中可直接点名使用技能（如「用 code-review 技能审查这次改动」），模型按需加载正文；在桌面端新建或导入技能后，重启即可生效。
- **固定引用与热刷新保护**：模型按 Function Calling 名称发起调用，Runtime 将其绑定到含 Provider ID、能力 ID、Contract ID 和来源 revision 的 `CapabilityRef`。执行与恢复沿用该引用，原来源失效时明确阻塞。Camp 刷新 Provider 时先初始化候选实例，成功后才发布新声明，旧实例在已有借用排空后释放。 [能力引用与执行边界](showcase/architecture.md#能力引用与执行边界) · [刷新与借用导读](showcase/architecture.md#刷新时保持已有调用可用)

## 文件写入中断后的恢复验证

Agent 作出调用决策后，Runtime 先提交意图与开始事实，再按固定 `CapabilityRef` 调用文件 Provider（支持通过 `expectedRevision` 做内容 CAS 校验）。执行结果提交后，桌面端据此展示调用活动与文件变更回执。

```mermaid
flowchart TD
    A["已提交事实与新输入"] --> B["Agent 产出调用意图"]
    B --> C["Runtime 提交意图与开始事实"]
    C --> D["Provider 执行文件写入"]
    D --> E["结果已确认，提交结果"]
    D --> F["进程中断，结果无法确认"]
    F --> G["恢复为未知，检查文件后对账"]
```

恢复时，已提交的结果直接从 JSONL append-only 日志读取；只有开始事实而无结束事实的写入进入「结果未知」，等待检查磁盘后对账，不自动重试也不猜测外部副作用是否发生。测试覆盖了结果尚未追加到日志以及结果已追加但确认丢失两种场景，验证重启时不会重写文件，且线上执行与重启回放共用同一套事实折叠规则。 [文件写入恢复测试](tests/archer/fs-write-recovery.test.ts#L238) · [恢复验证导读](showcase/recovery.md) · [回放一致性验证](showcase/recovery.md#从同一批事实得到同一状态)

## 上下文观测与整理

长会话中，桌面端「上下文」面板提供每次模型请求的完整快照透视：

![Archer 桌面端的上下文扫描视图，显示字符占用、Token 趋势、请求概览与上下文整理记录。](showcase/images/desktop-context.jpg)

- **请求级快照与趋势**：顶部汇总输入 Token、消息数量、工具声明数与缓存 Token；下方展示系统指令、推理参考、工具声明、工具结果与会话消息的字符占比、按请求序号变化的 Token 趋势图，以及右侧的请求概览和已采用的摘要替换记录。
- **可配置的整理策略与水位预览**：

![Archer 设置中的上下文整理策略、效果预览与水位设置。](showcase/images/desktop-context-settings.jpg)

在「设置 → 上下文」中可选择预设整理模式或自定义参数：设置大窗口工作区封顶（如 100K）、容量触发水位与近期原文保护比例，实时预览不同窗口档位（128K / 200K / 256K / 1M）下的安全区、免费裁剪区与 LLM 摘要线，并独立开关「自动摘要」与「工具结果裁剪」。窗口充足时保留历史原文，触发整理后将实际命中的版本与步骤记录到会话事件中，原始事实始终保留在日志里。

## 仓库结构

| 模块                    | 职责                                                   |
| ----------------------- | ------------------------------------------------------ |
| `packages/contracts`    | JSON 协议、Zod 校验与类型化进程内端口                  |
| `packages/kernel`       | 无依赖的最小 Generator Runner                          |
| `packages/agent`        | 会话、Turn、消息、队列与纯决策                         |
| `packages/camp`         | Provider 声明、解析与资源生命周期                      |
| `packages/providers`    | Node 环境的文件工具、Shell 与工作环境后端              |
| `packages/skills`       | 本地技能包 `SKILL.md` 发现、按需加载与只读资源工具     |
| `packages/memory`       | 持久化记忆 Provider（独立日志）                        |
| `packages/handler`      | Effect 固定执行管线、上下文整理、摘要与用量处理        |
| `packages/runtime`      | Archer、上下文装配、串行提交与恢复                     |
| `packages/storage`      | JSONL append-only 日志与 Journal Provider              |
| `packages/inference-pi` | 模型推理端口                                           |
| `packages/client`       | HTTP/SSE 客户端                                        |
| `apps/desktop`          | 独立桌面端界面、Electron 窗口与本地后端生命周期        |
| `apps/server`           | Fastify HTTP/SSE 服务、Bearer 鉴权与路由映射           |
| `apps/cli`              | 命令行入口（支持进程内本地模式与 `--remote` 远程模式） |

## 从源码运行

需要 Node.js ≥22.19.0 和 [package.json](package.json) 指定版本的 pnpm。在仓库根目录安装依赖并构建：

```bash
pnpm install --frozen-lockfile
pnpm build
```

先用 `node --version` 和 `pnpm --version` 确认当前终端版本符合要求。首次启动桌面时，Electron 可能下载对应平台的运行文件，需要能访问 Electron 下载源。安装、构建和启动不需要模型密钥；实际对话需要先配置可用模型服务。干净源码验证应在新目录重新安装与构建，不复制旧的 `node_modules`、`dist`、`.env` 或个人模型配置。全量验证使用 `pnpm test`，组件文档目录及各状态示例也属于检查范围。

### 1. 启动桌面应用（Desktop）

```bash
pnpm dev:desktop
```

- 桌面开发模式会热更新渲染进程。修改桌面主进程、preload 或内置 Server 接口后，完全退出 Archer 并重新运行 `pnpm dev:desktop`；内置服务目录由后端接口返回，未重启时「添加模型服务」里不会出现内置服务。
- 首次启动若未配置模型服务，可在「设置 → 模型设置」点击「添加模型服务」，选择内置服务（协议与地址由目录提供）或自定义服务（自行填写协议、地址和模型 ID）。使用桌面内置服务时可将 API Key 存入本机系统加密存储；连接独立服务时填写服务端的密钥环境变量名。添加只创建草稿，仍需保存模型设置后生效。
- 内置目录支持搜索，已添加的服务不再出现；全部添加与搜索无匹配分别提示。弹窗仅正文滚动，切换到目录时聚焦搜索，返回时聚焦服务选项；服务列表与详情切换时回到正文顶部。
- 保存模型设置后，新 Turn 使用新配置，进行中的 Turn 保持原版本；进程内通过 `camp.resolve(ref, contract)` 固定同一版本的引用、元数据与实现。

### 2. 启动独立服务（HTTP/SSE Server）

```bash
HARNESS_AI_CONFIG=/absolute/path/to/inference.json pnpm dev:server
```

- 默认监听 `127.0.0.1:3000`，模型配置格式可参考 [模型配置示例](examples/inference.json)（通过 `apiKeyEnv` 引用密钥环境变量）。
- 可选环境变量：`HARNESS_DATA_DIR`（数据与技能存储目录，默认 `./data`）、`HARNESS_TOKEN`（启用后接口校验 `Authorization: Bearer <token>`，原生 `EventSource` 场景回退查询参数）。
- 核心路由：Agent 与 Turn 管理（`/api/agents`、`/api/agents/:agentId/prompt`、`/api/agents/:agentId/turns`）、实时事件流（`/api/agents/:agentId/events/stream`、`/api/agents/:agentId/turns/:turnId/events`）、能力与技能查询（`/api/providers`、`/api/skills/library`）。Shell 与服务安全边界见 [安全说明](SECURITY.md)。

### 3. 使用命令行（CLI）

```bash
# 本地模式：直接以当前仓库进程内运行
pnpm cli run --ai-config /absolute/path/to/inference.json -w /absolute/path/to/workspace "任务描述"

# 远程模式：连接已启动的 Server
pnpm cli agents --remote http://127.0.0.1:3000
```

还提供 `send <agentId> [task...]`、`turns <agentId>`、`show <agentId>`、`follow <agentId> <turnId>`、`abort <agentId> [turnId]` 与 `providers` 等子命令，与桌面端共享同一套 Agent / Turn 协议与 SSE 事件流。

对话中的工具波标题（例如「修改文件」）表示调用动作；是否成功以具体调用结果为准。失败与结果未知保留独立提示，不由动作标题推断外部副作用已完成。

## 打包 Windows 桌面端

在 Windows 上运行 `pnpm build`，再运行 `pnpm --filter @archer/desktop package:win`。`apps/desktop/release/` 下的 `Archer Setup <version>.exe` 是安装包，`Archer <version>.exe` 是便携版；便携版会先解包到临时目录再运行。

GitHub Actions 的 **Package Desktop** 选择 `windows` 或 `both` 后，在 Windows Runner 中安装最终安装包，并分别启动安装后的应用与便携版。验收使用独立用户目录和数据目录，检查主窗口加载、预加载桥接、React 挂载，以及通过桌面鉴权访问内置服务 `/api/health`；任一检查失败都不上传产物。验收不会发送模型任务，也不代表所有桌面功能或 SmartScreen 信任已通过。下载附件中的 `build-info.json` 记录源码提交、构建链接与两个 EXE 的 SHA-256，用于确认实际运行的文件来源。

本机可运行 `node apps/desktop/scripts/verify-desktop-startup.mjs "C:\\安装目录\\Archer.exe"` 检查已安装应用；也可传入便携版 EXE 的绝对路径。检查只开启本次进程的本机调试端口，结束后关闭本次进程树并清理测试数据。启动服务时出现 `ERR_MODULE_NOT_FOUND`（例如 `dotenv`）表示成品资源中的服务依赖无法解析，需要检查该 EXE 对应的构建与 `resources/server/node_modules`，不能通过在用户机器上安装 Node 或手动补包完成发布验收。

## 打包 macOS 桌面端

没有 Apple 开发者账号或签名证书时，可以生成临时签名的 DMG。在仓库根目录运行：

```bash
pnpm build
pnpm --filter @archer/desktop package:mac:local
```

DMG 位于 `apps/desktop/release-local/Archer-<version>-<arch>-local.dmg`。打开后，将 `Archer.app` 拖到 `Applications` 即可安装。可以将 DMG 发给使用相同架构 Mac 的人，Apple Silicon 对应 `arm64`，Intel 对应 `x64`。

命令复用工作区的 Electron，首次使用时会准备二进制。应用按当前 Node.js 架构生成，先验证临时签名，再创建和校验镜像。产物使用独立输出目录，并保留原始 `.app`。临时签名的包未通过 Apple 公证，接收者下载后可能被 Gatekeeper 拦截，需要在「系统设置 → 隐私与安全性」中按系统提示允许打开。希望使用 Developer ID 签名和公证时，请使用下方正式发布流程。

桌面包按工作区锁文件部署内置服务的生产依赖，并将依赖目录单独复制，避免打包器过滤目录。部署后的依赖会展开成不含符号链接的真实目录，每个包都落在 Node 从该包文件向上能找到的 `node_modules` 中。Windows 安装包不保留目录符号链接，传递依赖不能只留在 pnpm 虚拟仓库里。展开时按每层实际可见的依赖版本决定是否复制；父级的局部旧版本不能遮蔽子包需要的新版本，也不能只与顶层提升版本比较。指向打包目录之外的链接不进入产物，避免 macOS 签名校验失败。验证时从 Finder 打开成品，确认能进入主界面并连接内置服务。

依赖展开回归运行 `pnpm exec vitest run tests/desktop/materialize-modules.test.ts tests/desktop/mac-packaging.test.ts --maxWorkers=2`，通过真实 ESM 导入验证顶层传递依赖、嵌套多版本与 scoped 包，不代替 Windows 成品启动验收。

生产依赖部署会保留源码工作区原有的 pnpm 依赖状态，避免后续启动自动删除开发依赖。验证时比较部署前后的 `node_modules/.pnpm-workspace-state-v1.json`，并确认开发环境仍能运行 `tsc`。若本机已出现 `tsc: command not found`，先运行 `pnpm install --prod=false --frozen-lockfile` 恢复开发依赖，再启动桌面端。

### 正式发布

在 GitHub Actions 手动运行 **Package Desktop**，选择 `macos` 或 `both`，可生成 Apple Silicon 的 DMG 和 ZIP。仓库需要配置以下 Actions Secrets：

- `MAC_CSC_LINK` 和 `MAC_CSC_KEY_PASSWORD` 提供 Base64 编码的 `Developer ID Application` 证书及私钥（`.p12`）和导出密码。
- `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD` 和 `APPLE_TEAM_ID` 提供用于 Apple 公证的账号、App 专用密码和开发者团队 ID。

打包器为应用启用 Hardened Runtime，签名、公证并附加票据，再生成两种分发包。外层 DMG 也独立签名、公证并附票。工作流验证 DMG 的完整性、签名和票据，再分别从 DMG 和 ZIP 检查应用签名、公证票据及 Gatekeeper 评估结果。任何一步失败都不会上传 macOS 产物。

本机发布需要 macOS 和可用的 Xcode 命令行工具。在 `pnpm build` 后，设置相同的公证变量，并以 `CSC_LINK`（证书文件路径或 Base64）和 `CSC_KEY_PASSWORD` 提供签名证书。运行：

```bash
pnpm --filter @archer/desktop package:mac
bash apps/desktop/scripts/verify-mac-package.sh \
  apps/desktop/release/*-arm64.dmg \
  apps/desktop/release/*-arm64-mac.zip
```

从源码调试桌面端使用 `pnpm dev:desktop`，无需发布凭据。

## 开发与验证

桌面对话回归可运行 `pnpm exec vitest run tests/desktop/renderer/execution-timeline.test.ts tests/desktop/renderer/model-service-add.test.ts tests/desktop/renderer/diff-layout.test.ts --maxWorkers=2`。时间线测试保留真实代码预览渲染，并检查展开后的正文；JSDOM 中的 `ResizeObserver` 与 `getAnimations` 仅补齐接口，不代表真实布局验证。

```bash
pnpm typecheck
pnpm test
pnpm lint
```

提交问题或改动前请阅读 [贡献指南](CONTRIBUTING.md)。

## 许可证

[MIT](LICENSE)。第三方源码保留各自的来源和许可，见 [第三方组件说明](packages/ui/THIRD_PARTY.md)。
