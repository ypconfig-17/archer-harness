/** 本机 Shell 沙箱 Provider，根据宿主平台封装或托管执行命令。 */
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { SANDBOX, offer, provider } from '@archer/camp';
import { OperationRejected, type SandboxCommand, type Workspace } from '@archer/contracts';
import { executeWindowsSandboxed } from './sandbox-windows.js';

export interface SandboxProviderOptions {
  /** 是否允许网络访问，默认关闭。 */
  allowNetwork?: boolean;
  /** 宿主显式授予的额外可写目录。 */
  allowWritePaths?: readonly string[];
}

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveExistingRealpath(target: string): string {
  return existsSync(target) ? realpathSync.native(target) : target;
}

/** 保留宿主读取权限，通过 Seatbelt 写入白名单和网络规则约束子进程。 */
function buildDarwinSeatbeltProfile(options: {
  rootDir: string;
  readOnly: boolean;
  allowNetwork: boolean;
  allowWritePaths: readonly string[];
}): string {
  const rules: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty"))',
  ];

  const writablePaths: string[] = [];
  if (!options.readOnly) {
    writablePaths.push(resolveExistingRealpath(options.rootDir));
  }
  for (const extra of options.allowWritePaths) {
    writablePaths.push(resolveExistingRealpath(extra));
  }

  for (const subpath of writablePaths) {
    rules.push(`(allow file-write* (subpath "${escapeSbplString(subpath)}"))`);
  }

  if (!options.allowNetwork) {
    rules.push('(deny network*)');
  }

  return rules.join('\n');
}

export type SandboxCapabilityName = 'seatbelt' | 'windows';

/** 按宿主平台返回默认的沙箱能力名；macOS 保持 seatbelt，Windows 使用 windows。 */
export function defaultSandboxCapabilityName(
  platform: NodeJS.Platform = process.platform,
): SandboxCapabilityName {
  return platform === 'win32' ? 'windows' : 'seatbelt';
}

export function sandboxProvider(options: SandboxProviderOptions = {}) {
  const allowNetwork = options.allowNetwork === true;
  const allowWritePaths = [...(options.allowWritePaths ?? [])];
  const policyRevision = createHash('sha256')
    .update(JSON.stringify({ allowNetwork, allowWritePaths }))
    .digest('hex');

  if (process.platform === 'win32') {
    return provider(
      'sandbox',
      {
        windows: offer(
          SANDBOX,
          { description: 'Windows MXC native process sandbox.' },
          {
            confine(): SandboxCommand {
              throw new OperationRejected(
                'Windows sandbox executes processes directly via execute() rather than command wrapping.',
                'PERMISSION_DENIED',
              );
            },
            execute(request, workspace) {
              return executeWindowsSandboxed(request, workspace, { allowNetwork, allowWritePaths });
            },
          },
        ),
      },
      {
        identity: {
          implementation: 'windows-mxc',
          revision: 1,
          runnerVersion: '1.2.0',
          policyRevision,
        },
      },
    );
  }

  return provider(
    'sandbox',
    {
      seatbelt: offer(
        SANDBOX,
        { description: 'macOS Seatbelt process sandbox.' },
        {
          confine(command: SandboxCommand, workspace: Workspace): SandboxCommand {
            // 已选择沙箱时，平台或系统入口不可用应拒绝启动原命令。
            if (process.platform !== 'darwin') {
              throw new OperationRejected(
                `OS-level shell sandbox is not supported on platform "${process.platform}".`,
                'PERMISSION_DENIED',
              );
            }
            const sandboxExecPath = '/usr/bin/sandbox-exec';
            if (!existsSync(sandboxExecPath)) {
              throw new OperationRejected(
                'macOS sandbox-exec binary (/usr/bin/sandbox-exec) is unavailable.',
                'PERMISSION_DENIED',
              );
            }
            const profile = buildDarwinSeatbeltProfile({
              rootDir: workspace.cwd,
              readOnly: workspace.access === 'read',
              allowNetwork,
              allowWritePaths,
            });
            return {
              file: sandboxExecPath,
              args: ['-p', profile, '--', command.file, ...command.args],
            };
          },
        },
      ),
    },
    // 影响策略的宿主选项进入能力版本，避免旧 CALL 悄悄使用另一份沙箱策略。
    { identity: { implementation: 'macos-seatbelt', revision: 1, policyRevision } },
  );
}
