# 桌面打包与成品验收

## 打包 Windows 桌面端

在 Windows 上运行 `pnpm build`，再运行 `pnpm --filter @archer/desktop package:win`。`apps/desktop/release/` 下的 `Archer Setup <version>.exe` 是安装包，`Archer <version>.exe` 是便携版；便携版会先解包到临时目录再运行。

Windows 构建校验并提取固定版本的 MXC 启动器。安装包和便携版将它保存在内置服务的 `@archer/providers/dist/windows-sandbox/` 中。启动验收核对内置服务注册的沙箱引用。实际隔离测试在支持 PSEC 的 Windows 上运行。 [Windows Shell 沙箱](../decisions/windows-shell-sandbox.md)

GitHub Actions 的 **Package Desktop** 选择 `windows` 或 `both` 后，在 Windows Runner 中安装最终安装包，并分别启动安装后的应用与便携版。验收使用独立用户目录和数据目录，检查主窗口加载、预加载桥接、React 挂载，以及通过桌面鉴权访问内置服务 `/api/health`；任一检查失败都不上传产物。验收不会发送模型任务，也不代表所有桌面功能或 SmartScreen 信任已通过。下载附件中的 `build-info.json` 记录源码提交、构建链接与两个 EXE 的 SHA-256，用于确认实际运行的文件来源。

本机可运行 `node apps/desktop/scripts/verify-desktop-startup.mjs "C:\安装目录\Archer.exe"` 检查已安装应用；也可传入便携版 EXE 的绝对路径。检查只开启本次进程的本机调试端口，结束后关闭本次进程树并清理测试数据。启动服务时出现 `ERR_MODULE_NOT_FOUND`（例如 `dotenv`）表示成品资源中的服务依赖无法解析，需要检查该 EXE 对应的构建与 `resources/server/node_modules`，不能通过在用户机器上安装 Node 或手动补包完成发布验收。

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
