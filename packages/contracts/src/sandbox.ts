import type { Workspace } from './agent-session.js';

/** 待启动的进程及独立参数，仅在已准入调用内部传递。 */
export interface SandboxCommand {
  readonly file: string;
  readonly args: readonly string[];
}

/** 直接由沙箱后端托管启动的受限命令请求，仅在已准入调用内部传递。 */
export interface SandboxExecuteRequest {
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
  readonly maxBuffer: number;
  readonly signal: AbortSignal;
}

/** 沙箱托管执行的进程输出与终止状态，供 Shell 统一组装工具结果。 */
export interface SandboxExecuteResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly killed: boolean;
  readonly spawnError: string | null;
}

/** 为给定工作区封装或托管执行命令，无法应用策略时须拒绝。 */
export interface Sandbox {
  confine(command: SandboxCommand, workspace: Workspace): SandboxCommand;
  execute?(request: SandboxExecuteRequest, workspace: Workspace): Promise<SandboxExecuteResult>;
}
