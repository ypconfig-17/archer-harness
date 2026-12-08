# 本地技能包的来源、格式与资源

个人技能由宿主接入同一 Camp。模型按需读取正文和参考资源，桌面可在能力来源预览对应内容。

## 来源

Server（含桌面内置服务） 声明两个个人技能根目录：

| 来源标识 | 目录 | 用途 |
| --- | --- | --- |
| `standard` | `~/.agents/skills` | 复用 Agent Skills 生态中的个人技能 |
| `archer` | `<HARNESS_DATA_DIR>/skills` | Archer 自管的数据目录 |

Provider 不扫描工作区，也没有未声明的默认路径。工作区技能需要 per-Agent 工具投影与工作区信任，属于独立架构改动；当前所有 Agent 共用同一 Archer 工具集，因此首版不做。

两个来源内的能力 ID 与 `name` 必须全局唯一。重名、能力 ID 冲突、重复声明同一目录或使用保留能力 ID `read-resource` 时，Provider 构造失败并列出冲突路径，不按扫描顺序覆盖。

## 技能包格式

每个子目录是一个技能包，必须包含 `SKILL.md`。前置元数据声明 `name` 与 `description`，正文即加载内容。目录名作为 Camp 中的本地能力 ID；`name` 遵循 Agent Skills 规范（小写字母开头，只含小写字母、数字和连字符），用于模型工具说明与界面展示。其他前置字段（如 `license`、`allowed-tools`）保留但不解释，避免拒绝生态中已有的合法技能包。

`SKILL.md` 必须为普通文件，整个文件上限为 64 KiB。缺少目录表示没有技能；非法 frontmatter、名称重复、无效目录名或超限文件使 Provider 构造失败，服务启动明确报错。Runtime 按正文的 UTF-8 字节校验 64 KiB 的限制，内容 revision 另限 1 KiB。引号、换行等 JSON 转义字符不占用正文额度。

## 声明与内容分离

技能实例的能力集合与元数据固定。宿主可以通过 `{ id: 'skills', create: () => skillsProvider(options) }` 接入，再显式调用 `camp.refreshProvider('skills')` 重新发现并发布技能集合。已提交的模型声明不改写；后续准备读取当前集合。Server 使用可重建定义接入技能 Provider；GUI 的「刷新技能」显式触发候选校验与发布，失败保留当前声明并显示原因。

模型只收到 `load_<name>` 的名称与描述，不把技能全集拼进系统提示。`load` 每次读取最新正文，返回正文和内容 SHA-256 revision；正文变化不需要重启即可生效。能力引用中的 revision 仍然只表示来源身份，不代替内容 revision。

用户可在对话中直接指定技能。模型遇到指向另一份已注册 `SKILL.md` 的链接时，调用对应技能的加载函数。参考文件与脚本正文使用资源读取工具和目标包相对路径。目录 ID 与 frontmatter 名称不同时，资源参数声明列出两者的对应关系。

## 资源

技能包可包含 `references/`、`scripts/` 和 `assets/`。这三个目录中的普通文件清单进入技能声明（最多 100 项，超出时标记截断），供界面展示；清单不预读文件内容。

资源读取通过 Provider 贡献的普通 Tool `read-resource`：

- 只允许 `references/` 与 `scripts/` 下的相对路径，拒绝绝对路径、上级目录、反斜杠和空段。
- 读取前用 realpath 校验目标仍在请求对应的 `references/` 或 `scripts/` 目录内。资源清单只纳入真实目录下的普通文件。
- 单个文件上限 256 KiB。模型每次读取最多 32 KiB 的 UTF-8 正文，较长文件按完整字符分页。返回 `nextOffset` 时可用同一 `revision` 读取下一页，文件变更后从头读取。
- 每次读取都是 `archer.tool@1` 的 CALL，经过 Runtime 的授权、日志与恢复；它不享有额外权限。

脚本不会被自动执行，模型需要运行脚本时仍使用现有 Shell 工具和当前 Turn 的审批。Skill 中声明的 `allowed-tools` 不授予任何权限。`assets/` 只列出，不作为文本预览。

## 设置中的只读预览

设置的能力来源复用同一组注册声明。打开技能详情时，桌面通过只读接口读取正文或单个资源；固定到完整 CapabilityRef，刷新后引用失效会明确提示。服务器合并同一内容 revision 的页面，桌面可预览完整资源。宿主读取不产生 Agent Effect，也不写事实。

这改变了“设置不加载 Skill 正文”的旧边界：正文和资源只在用户打开详情或资源时读取，仍不执行技能、不保存配置、不代表授权。

## 影响与限制

设置中的 `skills` 来源会同时显示技能与资源读取工具；空目录时显示 0 项能力。手工 `/` 技能选择、工作区技能、在线市场和远程安装不在当前范围。

## 重新评估条件

需要工作区技能、按 Agent 筛选技能、界面内删除、自动触发能力刷新或手工选择时，先说明对 per-Agent 投影、固定引用、日志恢复和来源信任的影响，再扩展当前模型。

## 设置中的创建与导入

Server 显式装配宿主技能文件管理服务，桌面通过 Client 的管理接口新增技能，不通过 Agent、CALL 或 Camp 注册端口。创建页填写名称、用途和 Markdown 指导；导入页选择并检查单个 SKILL.md。两者复用 Provider 的实际解析器，限制 64 KiB、保留名称和跨根目录的 ID/name 冲突，不覆盖已有技能。导入不携带附属资源，界面明确说明完整资源包需手动放入技能目录。

目标固定为显式装配的 Archer 数据目录，名称校验后才构建路径。宿主串行校验并排他创建目录；写入完成后显式调用 Camp.refreshProvider 发布候选。成功回执为 active，后续模型请求可读取新集合，已提交的请求和调用保持原引用。发布失败返回 refresh-failed、实际保存路径与错误；文件保留，当前声明不变，修复目录后可单独重试刷新，不重复创建文件。新增与刷新在同一宿主队列串行执行，避免管理请求交错发布。未装配文件管理服务的宿主不显示添加操作，管理 POST 明确拒绝。

GET /api/skills/library 返回管理可用性；POST /api/skills/library 接收 content；POST /api/skills/refresh 显式重新发现技能并发布声明。三个接口遵循宿主现有鉴权；未启用管理服务时两个 POST 均拒绝。桌面保存或刷新成功后使能力来源缓存失效。它不是动态代码安装或技能市场，不执行脚本、不导入工作区代码。验证覆盖鉴权、并发同名只成功一次、原包不覆盖、非法输入不落盘、保存后立即加载、无效候选保留旧声明，以及修复后的刷新重试。界面行为测试为 tests/desktop/renderer/skill-library-editor.test.ts。

运行 `pnpm exec vitest run tests/skills/skills.test.ts tests/archer/skills-http.test.ts tests/archer/skill-library.test.ts` 可验证端到端技能调用、名称与目录 ID 对应、大正文、资源越界和宿主预览。第三方 CLI 的安装与账号权限需在宿主单独验证。
