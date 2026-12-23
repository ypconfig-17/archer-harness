# 安全说明

Archer 当前为实验性源码项目，没有长期支持版本或安全更新时限承诺。使用前请评估模型服务、Provider 和 Shell 对宿主资源的访问范围。

## 信任边界

Provider 是可信代码。Runtime 执行命令审批，Shell 通过 Camp 中固定的 Sandbox Provider 引用取得系统沙箱策略。沙箱来源缺失或版本不符时阻断该命令。

macOS 桌面内置服务使用 Seatbelt 执行 Shell。`edit` 工作区允许在工作区内写入，`read` 工作区禁止写入。Shell 默认禁止网络访问，仅继承基础环境变量，文件读取沿用宿主用户权限。免逐条确认也继续应用同一沙箱。应用自身及其他 Provider 的操作由各自的权限边界约束。

Windows 桌面内置服务使用 Microsoft MXC ProcessContainer 执行 Shell，需要支持原生 PSEC 的 Windows 11 24H2 或更新系统及所需系统更新。读取范围由 MXC 策略决定，`edit` 工作区可写，`read` 工作区只读。命令使用最小环境变量集合，默认禁止访问外部网络和宿主回环地址。MXC 持有受限进程树，Archer 在取消或超时时向执行器发出终止请求，结果未获确认时仍沿用未知结果的处理规则。平台无法应用策略时 Shell 调用失败。 [MXC 平台支持](https://learn.microsoft.com/en-us/windows/apps/develop/mxc/platform-support)

其他平台（如 Linux）的桌面内置服务和独立 Server 默认使用宿主 Shell。此时 `workspace.access` 只约束文件工具。独立 Server 可设置 `HARNESS_SHELL_SANDBOX=os` 启用对应平台的 OS 沙箱。平台不支持或系统沙箱入口不可用时，Shell 调用明确拒绝。连接外部 Server 的桌面界面遵循该服务的配置。

独立 Server 默认监听回环地址；未设置 HARNESS_TOKEN 时关闭鉴权。不要把未鉴权接口暴露到公网。远程使用还需要部署者提供传输保护与访问控制。

会话事实可能保存输入、工具参数、文件内容和模型输出。桌面本机模型凭据使用系统加密存储，按服务标识和实际请求地址区分。独立 Server 的凭据通过环境变量提供。配置中的私有请求头同样属于敏感数据。运行数据、故障导出与截图都需检查后才能分享。

## 报告漏洞

如仓库提供 GitHub 私密漏洞报告入口，请使用 Security 页面中的 Report a vulnerability。若入口不可用，请先开一个不含漏洞细节的 Issue 请求私密联系渠道；在建立渠道前，不公开攻击载荷、凭据、用户数据或可直接利用的复现步骤。

普通缺陷可按贡献指南提交 Issue。发现密钥泄漏时应先在签发方撤销密钥，仅删除文件不能消除已泄漏凭据的风险。
