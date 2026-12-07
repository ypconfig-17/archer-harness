# 日常使用：技能、记忆与文件交接

## 技能保存与刷新

CLI 与 Server 从 `~/.agents/skills` 与 `<HARNESS_DATA_DIR>/skills` 发现技能包，每个子目录包含 SKILL.md 及可选的 references/scripts/assets。桌面「设置 → 能力来源」支持创建和导入单个 SKILL.md。保存后，宿主显式调用 Camp.refreshProvider 校验并发布候选；成功后后续模型请求可使用新技能，无需重启。已有请求与调用保持原引用。完整 references/scripts/assets 包仍需手工放入技能目录，然后点击「刷新技能」。

POST /api/skills/library 保存后返回 active 或 refresh-failed。发布失败时文件保留、当前声明不变，修复后通过 POST /api/skills/refresh 单独重试，不重复创建文件。两个接口沿用服务鉴权，管理请求串行处理，不执行技能脚本或工作区代码。

## 持久化记忆

Server、桌面内置服务与 CLI 本地模式默认接入一个 workspaceMemoryProvider。数据保存在 `<HARNESS_DATA_DIR>/memory`，Agent 删除不会删除共享记忆。桌面工作台的「打开记忆」提供明确保存、关键词检索、全文与来源查看；列表每次最多显示 20 条，更多内容需要缩小关键词范围。列表以类型、两行正文摘要及主题键或来源、更新日期分层展示，记录行随内容增高。选择条目后在同一阅读区查看全文，列表与筛选暂时收起；通过「返回列表」恢复原搜索条件。详情先展示正文和标签，再展示来源、标识与状态，避免摘要与全文重复占据阅读空间。此阅读切换不改变记忆保存、修订、遗忘与未知写入的确认边界。

| 作用域 | 范围 | 约束 |
| --- | --- | --- |
| 个人 | 当前服务的所有会话共享 | 表示当前服务的数据，不是登录用户隔离或云端同步 |
| 当前项目 | 同一个规范化绝对 workspace.cwd 的会话共享 | 不猜测 Git 根，不把父目录、子目录或不同路径别名自动合并；没有工作区不可用 |

单命名空间 memoryProvider 适合宿主固定一个数据分区；它不能在所有 Agent 共用能力集合时表达不同工作目录。workspaceMemoryProvider 因此在同一 Provider 内按显式 scope 和会话 cwd 选择存储资源，不按项目动态注册能力，也不增加权限筛选框架。作用域是数据分区，不是新的 Contract 或执行授权。

两个作用域通过同一 Camp Provider 的 append/get/search 能力表达，工具输入必须显式选择 scope。项目目录只取已提交的会话工作区，不接受调用参数指定其他目录或命名空间。宿主启动打开个人存储，项目存储按需打开并在 Camp 关闭时统一释放；不会扫描项目代码或配置。

模型可使用 memory_append、memory_search、memory_get，保存提示要求用户明确要求记住信息。不自动把聊天写成记忆，也不默认把记忆注入每次推理。检索是关键词匹配，不是语义向量搜索；命中片段可通过 get 取全文。记忆是参考数据，不提高指令优先级。

人工保存的来源为当前会话 `agent:<agentId>`；模型保存可显式提供 source，缺失时界面标为未提供来源。条目使用稳定 ID，仅追加、不覆盖；同 ID 同规范化输入幂等，不同输入冲突。正文最多 8192 字符且 UTF-8 不超过 16 KiB。

保存错误或断连不能证明没有写入。桌面不自动重试，保留原 ID 和载荷；「检查保存结果」只读取，不把“查到/未查到”冒充写入确认。人工选择重试时复用原载荷。Provider 报告 COMMIT_UNKNOWN 后冻结追加，需要关闭全部实例、重开服务后再核对；Agent 工具调用沿用现有未知写入对账，不自动重放共享写入。

### HTTP 与装配

三个接口沿用 Bearer 鉴权，并绑定当前 Agent 的工作区：

- GET /api/agents/:agentId/memory?scope=personal|project&query=...&limit=20：检索或列出近期记忆。
- GET /api/agents/:agentId/memory/:entryId?scope=personal|project：读取完整条目及来源。
- POST /api/agents/:agentId/memory：显式保存，提交 scope、id、content 和可选 tags；来源由宿主固定到当前会话。

Server 装配显式选择 memoryProviderId；未启用时拒绝接口，不猜测同名实现。人工写入直接使用 Camp 的 Tool，并持有借用至结束，维护共享记忆自身的 JSONL 事实，不补造 Agent CALL。模型调用仍走正常 CALL 的提交、执行与恢复。没有新增 Effect、Session 管理器或独立能力注册机制。

SDK 的 memoryProvider 适合宿主固定单一命名空间；workspaceMemoryProvider 则通过同一能力集合支持个人与当前项目。配置目录与命名空间前缀必须显式提供。两者的 context 准备能力都需要宿主显式选择；workspaceMemoryProvider 的准备输入还需声明 scope，默认宿主不选择它。

## 文件与差异交接

对话中的工具波标题（例如「修改文件」）表示调用动作；是否成功以具体调用结果为准。失败与结果未知保留独立提示，不由动作标题推断外部副作用已完成。

工作区文件、历史审阅和 Git 差异的工具栏提供「针对文件发起任务」菜单：

- 「继续修改」把目标与来源加入当前会话草稿，留出具体修改要求。
- 「检查与验证」加入检查及验证要求，用户仍需自行发送。

草稿保留已有输入，并携带完整路径、工作目录、已知行号，以及历史 Turn / 模型调用 ID 或 Git 比较范围。历史引用只指向已提交的写入，模型可按调用 ID 重读历史；不会把整份旧文件自动复制进输入。文件名按 JSON 编码，换行与特殊字符不会冒充新的引用字段。

引用只说明用户当时阅读的对象，不固定磁盘快照；提交后要求先重新读取当前内容。Git 改动可能包含其他来源，历史回执不代表当前磁盘。界面返回会话并聚焦输入区，不自动提交、不提高文件或 Shell 权限，也不把“检查与验证”当作已经通过验证。发送准备中、提交未确认或会话不可执行时禁用菜单，避免异步发送清空新加入的草稿。执行中的任务仍使用原有补充或排队入口。

## 子 Agent 的结果与取消

Server 默认提供只读子 Agent 委托。结果与失败详情保存子任务终态、结束原因、推理步数、工具调用次数和已报告 Token；统计来自已提交事实，随父 CALL 结果或错误保存。子 Turn 耗时不包含容器启动与清理；批次按子项计数，次数不代表成功数。缺失用量明确标为未知，不据此推算完整消耗或费用。

取消父调用后会等待子任务实际清理完成；不响应取消的能力可能延迟返回。子任务随后完成不等于父调用成功。默认子日志仅在内存中，不支持跨进程续接。

## 模型设置

桌面开发模式热更新 Renderer；修改主进程、preload 或内置 Server 后需完全退出并重新启动。内置模型服务目录由后端返回，后端未重启时新目录项不会出现。

首次使用时，在「设置 → 模型设置 → 添加模型服务」选择内置服务或自定义服务。内置服务提供协议和地址；自定义服务填写协议、地址和模型 ID。桌面内置服务可将 API Key 存入本机系统加密存储；连接独立服务时填写服务端密钥环境变量名。添加只创建草稿，保存模型设置后才生效。

内置目录支持搜索，已添加服务不再出现；全部添加与搜索无匹配分别提示。弹窗仅正文滚动，切换目录时聚焦搜索，返回时聚焦服务选项；列表与详情切换时回到顶部。保存后新 Turn 使用新配置，运行中 Turn 保持原版本。

## 验证

桌面对话回归可运行 `pnpm exec vitest run tests/desktop/renderer/execution-timeline.test.ts tests/desktop/renderer/model-service-add.test.ts tests/desktop/renderer/diff-layout.test.ts --maxWorkers=2`。时间线测试保留真实代码预览渲染，并检查展开后的正文；JSDOM 中的 `ResizeObserver` 与 `getAnimations` 仅补齐接口，不代表真实布局验证。

- tests/memory/provider.test.ts、write-boundaries.test.ts、workspace.test.ts：幂等、未知写入、作用域隔离、关闭与重开。
- tests/archer/memory-http.test.ts、memory-tool.test.ts：人工接口鉴权、来源、模型 CALL 与恢复不重写共享记忆。
- tests/desktop/renderer/memory-panel.test.ts：作用域选择、保存、来源与显式重试。
- tests/desktop/renderer/file-task.test.ts、file-task-menu.test.ts：来源引用、特殊路径、保留草稿与不自动发送。
- tests/archer/skill-library.test.ts、tests/desktop/renderer/skill-library-editor.test.ts：技能发布与失败重试。

工程测试不代表模型一定遵守保存指引，也不证明任意文件任务的修改和验证语义正确。界面在 Electron 中的窄窗口、明暗主题与焦点表现需要实际核对。
