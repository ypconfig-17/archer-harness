# Windows Shell 沙箱

Windows 桌面内置服务选择 `sandbox/windows`，由 Camp 固定该 Provider 的完整能力引用。Windows 后端把已准入的命令、目录和环境传给 Microsoft MXC 的原生 `processcontainer` 启动器。MXC 的文件、网络和进程树限制由系统应用，工作区无需预设低完整性标签或持久化 ACL。 [Microsoft 平台支持](https://learn.microsoft.com/en-us/windows/apps/develop/mxc/platform-support)

`confine` 表达 macOS 的参数封装。Windows 还需要为完全确定的一次调用生成临时的原生策略、管理启动器生命周期，并在启动器退出后清理策略。因此同一 Sandbox Contract 通过可选的 `execute` 表达托管执行。Handler 将工作区和取消信号固定在同一 CALL 的执行作用域内。启动器失败会报告给 Shell，超时或取消后的写入结果仍按原有未知边界处理。

可编辑工作区和宿主显式授权的目录可写。只读工作区、Windows 系统目录和仍存在的 Program Files 目录按策略只读。命令使用最小环境，默认禁止连接外部网络和宿主回环服务。配置文件写在宿主临时目录中，位置须位于所有可写根之外。Shell 命令仍按 `cmd.exe` 语义执行。 [MXC 策略规范](https://github.com/microsoft/mxc/blob/main/docs/containment-policy/1.0.0/policy.md)

Windows x64 和 ARM64 源码构建从 Microsoft 发布的 `@microsoft/mxc-sdk` 包提取对应的 `wxc-exec.exe` 及许可证，校验包和执行器的固定摘要后放进 Provider 构建目录。桌面包包含该执行器。运行需要具备原生 PSEC 的 Windows 11 24H2 或更新系统及所需更新。系统无法执行指定策略时直接失败。 [MXC 发布说明](https://learn.microsoft.com/en-us/windows/apps/develop/mxc/releases)

运行 `pnpm build` 后，在支持 PSEC 的 Windows 主机用 `pnpm test tests/providers/shell-sandbox.test.ts tests/archer/sandbox.test.ts` 验证正常输出、工作区读写、环境隔离和回环网络限制。桌面成品的启动验收另行检查内置服务发布的 Windows 沙箱能力引用。
