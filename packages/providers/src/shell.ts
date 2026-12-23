/** Shell 工具的目录来自当前 Agent 工作环境，不捕获全局项目目录。 */
import { createHash } from 'node:crypto';
import { provider, tool } from '@archer/camp';
import { CapabilityRefSchema, OperationRejected, type CapabilityRef } from '@archer/contracts';
import { ShellProvider, type ShellProviderOptions } from './shell-provider.js';
import {
  SANDBOXED_SHELL_ROOT_DESCRIPTION,
  SHELL_ROOT_DESCRIPTION,
  SHELL_SCHEMA,
  SHELL_SUMMARY,
  WINDOWS_SANDBOXED_SHELL_DESCRIPTION,
} from './tools/prompt.js';
export function shellProvider(options: ShellProviderOptions & { sandbox?: CapabilityRef } = {}) {
  const sandbox = options.sandbox && CapabilityRefSchema.parse(options.sandbox);
  const description = sandbox
    ? process.platform === 'win32'
      ? WINDOWS_SANDBOXED_SHELL_DESCRIPTION
      : SANDBOXED_SHELL_ROOT_DESCRIPTION
    : SHELL_ROOT_DESCRIPTION;
  const environment = Object.fromEntries(
    Object.entries(options.env ?? {})
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const environmentRevision = createHash('sha256')
    .update(JSON.stringify(environment))
    .digest('hex');
  const sandboxRevision = createHash('sha256')
    .update(
      JSON.stringify({
        envMode: options.envMode ?? null,
        allowEnv: options.allowEnv ?? [],
        sandbox: sandbox ?? null,
      }),
    )
    .digest('hex');
  return provider(
    'shell',
    {
      bash: tool({
        // 告诉模型当前工具的执行边界，避免把宿主直跑的说明用于沙箱内命令。
        description,
        ...(sandbox ? { sandbox } : {}),
        summary: SHELL_SUMMARY,
        inputSchema: SHELL_SCHEMA,
        execution: 'shell',
        resultView: 'output',
        invoke: async (input, context) => {
          if (!context.workspace)
            throw new OperationRejected(
              'Shell requires an explicitly configured workspace.',
              'PERMISSION_DENIED',
            );
          const confine = sandbox ? context.confine : undefined;
          const sandboxExecute = sandbox ? context.sandboxExecute : undefined;
          if (sandbox && !confine && !sandboxExecute) {
            throw new OperationRejected('Shell sandbox is unavailable.', 'PERMISSION_DENIED');
          }
          return new ShellProvider(context.workspace.cwd, options, confine, sandboxExecute).execute(
            input,
            context.signal,
          );
        },
      }),
    },
    {
      identity: {
        implementation: 'host-shell',
        revision: 2,
        environmentRevision,
        sandboxRevision,
        timeoutMs: options.timeoutMs ?? 30_000,
        maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
      },
    },
  );
}
