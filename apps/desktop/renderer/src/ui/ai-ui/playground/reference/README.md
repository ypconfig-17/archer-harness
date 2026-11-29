# 官方样式对照样板

此目录仅用于 Component Explorer 的 `#/reference` 页面，不导出为 `@archer/ui`，不接入正式对话、Agent 或权限流程。

## 来源与本地改动

固定来源：shadcn-ui/ui，revision `e62c9435fff729a175f38983dee73b2cb4f6a069`。选择 Rhea 样式及 Neutral 明暗配色，不声称还原官网全部展示页面。

`upstream/*.tsx` 复制自 `apps/v4/registry/bases/base/ui/` 的同名文件。保留官方组件结构、类名、Props 与 Base UI 交互；仅调整本地 import、图标入口、中文注释与格式。`provenance.json` 记录原始路径和修改前文件 SHA-256，MIT 许可全文在 `LICENSE-shadcn-ui.txt`。

`upstream/rhea.css` 从 `apps/v4/registry/styles/style-rhea.css` 提取已使用组件的 103 条规则，规则内容不变。`upstream/neutral.css` 来自官方 Neutral 的 `inlineColors.light/dark` 色值。图标入口统一映射到 Phosphor regular。

`Specimen.tsx` 是左侧固定交互样例。Tool 和 Plan 组合官方 Trace。右侧 `ArcherSpecimen.tsx` 从 `@archer/ui` 导入正式组件，并复用 Tool、Plan、Message、Code Block 的目录示例。

## 样式边界

左侧 iframe 加载独立的 Neutral 色值和官方样式，隔离 Desktop 的全局规则。右侧直接在组件目录文档中渲染，使用和 Desktop 相同的样式入口。父文档只同步明暗和示范状态到同源样板，主题和强调色选项只应用在 Archer 侧。

顶部状态同时更新两侧；局部输入、折叠、弹窗各自独立。外观控制仅影响预览文档，不持久化业务设置。小于 1000px 时对照列上下排列。入口当前用于 Vite 开发预览，不包含在正式桌面生产构建入口中。

## 验证

运行 Desktop Vite 开发服务器后打开 `/agent-ui.html#/reference`。检查明暗、强调色、运行/完成/失败状态、搜索清空后的焦点、弹窗与 Escape、Popover、Trace 折叠和代码复制。Archer 一侧按桌面 Token 验收控件尺寸与间距。自动检查使用 `pnpm exec vitest run tests/ai-ui`、Desktop typecheck 和 ESLint。

界面主题、强调色和明暗三个维度分别选择，来源说明直接链接固定 revision 的每个上游文件。完成态额外展示公开最终答复。工具失败样例中的未完成计划保持未完成声明，不由工具状态推断计划失败。编辑弹窗维护临时草稿，取消丢弃、保存应用，作用范围仅限本地样例。
