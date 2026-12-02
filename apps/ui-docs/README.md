# Archer UI

面向 AI Agent 的界面组件与交互示例。公开地址：<https://ypconfig-17.github.io/archer-harness/>。

## 使用与范围

访问者直接用浏览器体验，无需启动项目、安装桌面端、登录或提供模型密钥。组件数据与交互仅为固定演示，不执行真实命令、不连接 Agent、不写入业务配置。组件页提供 Preview、Code、Usage、Source；完整场景展示计划、工具、人工确认和终态。公开目录中的组件入口包含组合子部件，不代表同等数量的独立组件家族。

代码保留在 Archer Harness 仓库。此目录负责独立 HTML 入口和静态构建，直接复用 `apps/desktop/renderer/src/ui/ai-ui/playground` 与 `packages/ui`，不维护第二套组件实现。完整场景复用桌面纯投影，需要先构建 contracts、client 与 ui；`build:ui-docs` 按工作区依赖顺序完成，适用于没有任何 dist 的全新 checkout。展示站当前沿用桌面主题与样式入口，尚未提供独立 npm 接入方案。第三方来源和许可见 [UI 来源说明](../../packages/ui/THIRD_PARTY.md) 与 [官方样板来源](../desktop/renderer/src/ui/ai-ui/playground/reference/README.md)。

## 本地运行与验证

在仓库根目录执行：

```bash
pnpm install --frozen-lockfile
pnpm dev:ui-docs
```

打开 `http://127.0.0.1:5174/`。已有桌面开发入口 `/agent-ui.html` 继续可用。

```bash
pnpm build:ui-docs
pnpm --filter @archer/ui-docs preview
pnpm exec vitest run tests/ai-ui --maxWorkers=2
```

构建产物仅位于 `apps/ui-docs/dist`，包含首页、官方对照 iframe 与静态资源，不包含桌面主进程、preload、后端及本机数据；构建不会清空 Desktop 产物。品牌资源复用桌面 public 目录，资源地址由 Vite 按发布目录转换。使用相对资源路径与 hash 导航，支持 GitHub Pages 仓库子路径和直接打开组件链接，例如 `#/ai/plan`。浏览器验收应覆盖搜索、状态切换、代码页签、官方对照 iframe、明暗切换以及窄屏。

## GitHub Pages 发布

`.github/workflows/ui-pages.yml` 在相关文件合入 `main` 后独立构建并部署，也支持从 Actions 手动运行。首次启用需在仓库 Settings → Pages 将 Source 设为 GitHub Actions。工作流只上传展示站的 `dist`，构建使用只读仓库权限；部署 Job 使用 Pages 写入与 OIDC 权限，目标为 `github-pages` 环境，不需要额外密钥。

访问地址由 GitHub Pages 部署返回；仓库名或所有者变更时需同步公开链接。部署失败可以在 Actions 的 Archer UI Pages 任务查看原因；同一时刻只保留一次发布，后续提交替换尚未完成的发布。

## 开源许可与致谢

`#/licenses` 从仓库中的许可证原文直接渲染，区分 Archer 自有代码、shadcn/ui MIT 源码与 AI Elements Apache-2.0 输入框。原 registry 的精确 revision 未保存，页面明确区分取用日期与许可核查基准，不补造原始快照。

构建插件从 Vite 模块图收集依赖，随产物输出 `licenses/dependencies.txt`，保留包名、版本及许可和 NOTICE 原文；同时输出 Archer、shadcn/ui、AI Elements 的声明、Apache-2.0 全文与来源说明。字体及内嵌子目录的独立许可同样收集。已进入构建图的依赖没有许可正文时明确阻止发布，不能仅用 package.json 的 license 标签替代许可全文。该收集不判断许可兼容性，也不将进入图但最终被 tree-shaking 删除的依赖误作精确运行清单。

验证运行 `pnpm exec vitest run tests/ai-ui --maxWorkers=2`、`pnpm build:ui-docs`；检查 `dist/licenses`、许可证页的展开与复制，以及公开站上 `licenses/dependencies.txt` 可直接访问。

许可证原文在 `.gitattributes` 中固定 LF 换行，保证 Windows 与 Linux checkout 的补充许可哈希一致。模块来源检测兼容两种路径分隔符。
