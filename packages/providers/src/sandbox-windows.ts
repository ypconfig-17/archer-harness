/** Windows Shell 沙箱将每次调用交给 Microsoft 原生 ProcessContainer 执行器。 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OperationRejected,
  type SandboxExecuteRequest,
  type SandboxExecuteResult,
  type Workspace,
} from '@archer/contracts';

const runner = fileURLToPath(new URL('../dist/windows-sandbox/wxc-exec.exe', import.meta.url));

/** 封装调用参数和显式环境，不把请求或凭据放进启动器的命令行。 */
export function windowsSandboxPolicy(
  request: Pick<SandboxExecuteRequest, 'command' | 'cwd' | 'env'>,
  workspace: Workspace,
  host: { systemRoot: string; localAppData: string; programDirectories: readonly string[] },
  options: { allowNetwork: boolean; allowWritePaths: readonly string[] },
) {
  const cmd = path.win32.join(host.systemRoot, 'System32', 'cmd.exe');
  const env = Object.entries(request.env).filter(
    ([key, value]) =>
      value !== undefined && !/^(systemroot|localappdata|comspec|electron_run_as_node)$/i.test(key),
  );
  if (
    request.command.includes('\0') ||
    env.some(([key, value]) => !key || /[=\0]/.test(key) || value?.includes('\0'))
  ) {
    throw new OperationRejected(
      'Windows sandbox command or environment contains an invalid value.',
      'INVALID_ARGUMENT',
    );
  }
  const writable = [...options.allowWritePaths];
  const readable = [host.systemRoot, ...host.programDirectories];
  if (workspace.access === 'edit') writable.push(workspace.cwd);
  else readable.push(workspace.cwd);

  return {
    version: '1.0.0',
    containment: 'processcontainer',
    filesystem: { readonlyPaths: [...new Set(readable)], readwritePaths: [...new Set(writable)] },
    process: {
      // 保留 Windows Shell 的 cmd 语义，只在受限环境内解释原始命令。
      commandLine: `"${cmd}" /d /s /c "${request.command}"`,
      cwd: request.cwd,
      env: [
        `SystemRoot=${host.systemRoot}`,
        `LOCALAPPDATA=${host.localAppData}`,
        `ComSpec=${cmd}`,
        ...env.map(([key, value]) => `${key}=${value}`),
      ],
      inheritDefaultEnv: false,
      timeout: 0,
    },
    network: {
      egress: { default: options.allowNetwork ? 'allow' : 'deny' },
      ingress: { default: 'deny', hostLoopback: 'deny' },
    },
    // 允许命令行工具加载 Win32 库，保留剪贴板与输入注入限制。
    ui: { disable: false, clipboard: 'none', injection: false },
    processContainer: { ui: { isolation: 'desktop' } },
    lifecycle: { destroyOnExit: true },
  };
}

/** 启动器持有受限进程树；无法载入策略时不会再次尝试运行原命令。 */
export async function executeWindowsSandboxed(
  request: SandboxExecuteRequest,
  workspace: Workspace,
  options: { allowNetwork: boolean; allowWritePaths: readonly string[] },
): Promise<SandboxExecuteResult> {
  if (process.platform !== 'win32' || !existsSync(runner)) {
    throw new OperationRejected(
      'Windows MXC sandbox executor is unavailable.',
      'PERMISSION_DENIED',
    );
  }
  if (Number(release().split('.')[2]) < 26100) {
    throw new OperationRejected(
      'Windows MXC sandbox requires Windows 11 24H2 or later with PSEC support.',
      'PERMISSION_DENIED',
    );
  }
  const {
    SystemRoot,
    LOCALAPPDATA,
    ProgramFiles,
    'ProgramFiles(x86)': programFilesX86,
  } = process.env;
  if (
    !SystemRoot ||
    !LOCALAPPDATA ||
    !path.isAbsolute(SystemRoot) ||
    !path.isAbsolute(LOCALAPPDATA)
  ) {
    throw new OperationRejected(
      'Windows sandbox host directories are unavailable.',
      'PERMISSION_DENIED',
    );
  }
  request.signal.throwIfAborted();

  const policy = windowsSandboxPolicy(
    request,
    workspace,
    {
      systemRoot: SystemRoot,
      localAppData: LOCALAPPDATA,
      programDirectories: [ProgramFiles, programFilesX86].filter(
        (directory): directory is string =>
          !!directory && path.isAbsolute(directory) && existsSync(directory),
      ),
    },
    options,
  );

  // 配置只保存在宿主临时目录，不写入工作区或会话事实。限制过程目录避免工作区覆盖策略。
  const tempRoot = await realpath(tmpdir());
  for (const root of policy.filesystem.readwritePaths) {
    const relative = path.relative(await realpath(root), tempRoot);
    if (
      !relative ||
      (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
    ) {
      throw new OperationRejected(
        'Windows sandbox policy directory must be outside writable roots.',
        'PERMISSION_DENIED',
      );
    }
  }

  const directory = await mkdtemp(path.join(tempRoot, 'archer-mxc-'));
  try {
    const config = path.join(directory, 'request.json');
    await writeFile(config, JSON.stringify(policy), { flag: 'wx' });
    request.signal.throwIfAborted();
    return await new Promise<SandboxExecuteResult>((resolve) => {
      const child = execFile(
        runner,
        [config],
        {
          // 启动器使用已知目录和基础环境，受限命令的实际 cwd 和 env 由策略决定。
          cwd: directory,
          env: { SystemRoot, LOCALAPPDATA, WINDIR: SystemRoot },
          windowsHide: true,
          maxBuffer: request.maxBuffer,
          timeout: request.timeoutMs,
          signal: request.signal,
        },
        (error, stdout, stderr) => {
          const failure = error as (Error & { code?: string | number; killed?: boolean }) | null;
          // abort 可能先回调，再关闭进程句柄。清理配置前等待启动器收束。
          void closed.then(() =>
            resolve({
              stdout,
              stderr,
              exitCode: typeof failure?.code === 'number' ? failure.code : failure ? 1 : 0,
              killed: failure?.killed === true || request.signal.aborted,
              // Node 的错误文案会包含完整启动命令，工具结果只保留错误码。
              spawnError:
                failure && typeof failure.code !== 'number'
                  ? `Windows sandbox executor failed (${failure.code ?? 'unknown error'}).`
                  : null,
            }),
          );
        },
      );
      const closed = new Promise<void>((resolveClose) => child.once('close', () => resolveClose()));
    });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}
