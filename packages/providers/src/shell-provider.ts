/**
 * Archer Harness — Node Shell provider
 *
 * 初始工作目录位于工作区内，执行支持 AbortSignal 与超时。
 * 宿主可选择系统沙箱，并为命令提供最小环境变量集合。
 */

import { exec, execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';
import type { JsonValue, OperationContext, SchemaDescriptor } from '@archer/contracts';
import { OperationRejected } from '@archer/contracts';
import {
  SHELL_CANCELLED_OR_TIMEOUT,
  SHELL_COMMAND_EMPTY,
  SHELL_OPERATION_CANCELLED,
  SHELL_PAYLOAD_INVALID,
  SHELL_SCHEMA,
  SHELL_TIMEOUT_INVALID,
  shellCwdEscapesRoot,
  shellCwdNotDirectory,
  shellCwdNotFound,
  shellCwdSymlinkEscape,
  shellExitCodeLine,
} from './tools/prompt.js';

export type ShellEnvMode = 'inherit' | 'minimal';

const MINIMAL_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TZ',
] as const;

const WIN32_MINIMAL_ENV_KEYS = [
  'ComSpec',
  'SystemRoot',
  'WINDIR',
  'SystemDrive',
  'PATHEXT',
  'USERPROFILE',
  'OS',
  'TEMP',
  'TMP',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
  'CommonProgramFiles',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
] as const;

/** 最小环境只透传基础变量与宿主显式授权的变量，不随具体沙箱后端变化。 */
export function buildShellEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraEnv: NodeJS.ProcessEnv,
  envMode: ShellEnvMode,
  allowEnv: readonly string[] = [],
): NodeJS.ProcessEnv {
  if (envMode === 'inherit') return { ...baseEnv, ...extraEnv };

  const platformKeys = process.platform === 'win32' ? WIN32_MINIMAL_ENV_KEYS : [];
  const filtered: NodeJS.ProcessEnv = {};
  for (const key of [...MINIMAL_ENV_KEYS, ...platformKeys, ...allowEnv]) {
    if (baseEnv[key] !== undefined) filtered[key] = baseEnv[key];
  }
  return { ...filtered, ...extraEnv };
}

export interface ShellProviderOptions {
  /** 默认超时，毫秒 */
  timeoutMs?: number;
  /** 最大输出缓冲，字节 */
  maxBuffer?: number;
  /** 覆盖继承的宿主进程环境变量 */
  env?: NodeJS.ProcessEnv;
  /** 环境变量透传模式；开启 OS 沙箱时默认 `'minimal'`，否则默认 `'inherit'` */
  envMode?: ShellEnvMode;
  /** 在 `'minimal'` 模式下额外允许从宿主继承的环境变量名 */
  allowEnv?: readonly string[];
}

interface ShellPayload {
  command: string;
  cwd?: string;
  timeout?: number;
}

function parsePayload(payload: unknown): ShellPayload {
  if (typeof payload === 'string') {
    const command = payload.trim();
    if (command.length === 0) throw new Error(SHELL_COMMAND_EMPTY);
    return { command };
  }
  if (payload && typeof payload === 'object' && 'command' in payload) {
    const record = payload as Record<string, unknown>;
    const command = String(record.command ?? '').trim();
    if (command.length === 0) throw new Error(SHELL_COMMAND_EMPTY);
    const cwd = record.cwd === undefined ? undefined : String(record.cwd);
    const timeout = record.timeout === undefined ? undefined : Number(record.timeout);
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
      throw new Error(SHELL_TIMEOUT_INVALID);
    }
    return {
      command,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    };
  }
  throw new Error(SHELL_PAYLOAD_INVALID);
}

/** 使用 relative 判断路径是否位于 root 内，兼容 Windows 盘符根目录（如 C:\）。 */
function within(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

export class ShellProvider {
  readonly rootDir: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxBuffer: number;
  private readonly extraEnv: NodeJS.ProcessEnv;
  private readonly envMode: ShellEnvMode;
  private readonly allowEnv: readonly string[];
  constructor(
    rootDir: string,
    options: ShellProviderOptions = {},
    private readonly confine?: OperationContext['confine'],
    private readonly sandboxExecute?: OperationContext['sandboxExecute'],
  ) {
    if (!path.isAbsolute(rootDir)) {
      throw new Error(`ShellProvider 工作目录必须是绝对路径：${rootDir}`);
    }
    this.rootDir = realpathSync.native(rootDir);
    if (!statSync(this.rootDir).isDirectory()) {
      throw new Error(`ShellProvider 工作目录不是目录：${rootDir}`);
    }
    this.defaultTimeoutMs = options.timeoutMs ?? 30_000;
    this.maxBuffer = options.maxBuffer ?? 10 * 1024 * 1024;
    this.extraEnv = options.env ?? {};
    this.envMode = options.envMode ?? (this.confine || this.sandboxExecute ? 'minimal' : 'inherit');
    this.allowEnv = options.allowEnv ?? [];
  }

  /** 提供给 Tool Contract 的载荷 schema */
  get schema(): SchemaDescriptor {
    return SHELL_SCHEMA;
  }

  private environment(): NodeJS.ProcessEnv {
    return buildShellEnv(process.env, this.extraEnv, this.envMode, this.allowEnv);
  }

  async execute(input: unknown, signal: AbortSignal): Promise<JsonValue> {
    if (signal.aborted) throw new OperationRejected(SHELL_OPERATION_CANCELLED, 'INTERNAL');
    let payload: ShellPayload;
    try {
      payload = parsePayload(input);
    } catch (error: unknown) {
      throw new OperationRejected(
        error instanceof Error ? error.message : String(error),
        'PROVIDER_ERROR',
      );
    }

    let cwd = this.rootDir;
    if (payload.cwd !== undefined) {
      const candidate = path.resolve(this.rootDir, payload.cwd);
      if (!within(this.rootDir, candidate)) {
        throw new OperationRejected(shellCwdEscapesRoot(payload.cwd), 'PATH_INVALID');
      }
      try {
        if (!statSync(candidate).isDirectory()) {
          throw new OperationRejected(shellCwdNotDirectory(payload.cwd), 'NOT_A_FILE');
        }
        const real = realpathSync.native(candidate);
        if (!within(this.rootDir, real)) {
          throw new OperationRejected(shellCwdSymlinkEscape(payload.cwd), 'PATH_INVALID');
        }
        cwd = real;
      } catch (error) {
        if (error instanceof OperationRejected) throw error;
        throw new OperationRejected(shellCwdNotFound(payload.cwd), 'NOT_FOUND');
      }
    }

    const timeout = Math.max(1, Math.min(payload.timeout ?? this.defaultTimeoutMs, 5 * 60 * 1000));

    const result = this.sandboxExecute
      ? await this.sandboxExecute({
          command: payload.command,
          cwd,
          env: this.environment(),
          timeoutMs: timeout,
          maxBuffer: this.maxBuffer,
          signal,
        })
      : await new Promise<{
          stdout: string;
          stderr: string;
          exitCode: number;
          killed: boolean;
          spawnError: string | null;
        }>((resolve) => {
          const execOptions = {
            cwd,
            timeout,
            maxBuffer: this.maxBuffer,
            env: this.environment(),
            signal,
          };
          const handleCallback = (error: Error | null, stdout: string, stderr: string) => {
            const execError = error as
              | (Error & { code?: number | string; killed?: boolean })
              | null;
            if (execError && execError.killed) {
              resolve({
                stdout: stdout ?? '',
                stderr: stderr ?? '',
                exitCode: 124,
                killed: true,
                spawnError: null,
              });
              return;
            }
            if (execError && typeof execError.code === 'number') {
              resolve({
                stdout: stdout ?? '',
                stderr: stderr ?? '',
                exitCode: execError.code,
                killed: false,
                spawnError: null,
              });
              return;
            }
            if (execError) {
              resolve({
                stdout: stdout ?? '',
                stderr: stderr ?? '',
                exitCode: 1,
                killed: false,
                spawnError: execError.message,
              });
              return;
            }
            resolve({
              stdout: stdout ?? '',
              stderr: stderr ?? '',
              exitCode: 0,
              killed: false,
              spawnError: null,
            });
          };

          if (this.confine) {
            // 沙箱只封装启动参数；已选择后端时，封装失败不能转为宿主直跑。
            const command = this.confine({ file: '/bin/sh', args: ['-c', payload.command] });
            execFile(command.file, command.args, execOptions, handleCallback);
          } else {
            exec(payload.command, execOptions, handleCallback);
          }
        });

    if (result.killed) {
      throw new Error(SHELL_CANCELLED_OR_TIMEOUT);
    }
    if (result.spawnError !== null) {
      throw new Error(result.spawnError);
    }

    const output = [
      `$ ${payload.command}`,
      result.stdout,
      result.stderr,
      shellExitCodeLine(result.exitCode),
    ]
      .filter((part) => part.length > 0)
      .join('\n');

    return {
      output,
      isError: result.exitCode !== 0,
      metadata: {
        command: {
          command: payload.command,
          cwd,
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
        },
      },
    };
  }
}
