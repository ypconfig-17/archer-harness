import type { Workspace } from './agent-session.js';

/** 待启动的进程及独立参数，仅在已准入调用内部传递。 */
export interface SandboxCommand {
  readonly file: string;
  readonly args: readonly string[];
}

/** 为给定工作区封装命令，无法应用策略时须拒绝。命令仍由调用方启动。 */
export interface Sandbox {
  confine(command: SandboxCommand, workspace: Workspace): SandboxCommand;
}
