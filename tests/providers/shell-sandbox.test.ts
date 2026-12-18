/** Shell 沙箱与环境变量隔离：白名单过滤、非支持平台显式拒绝、macOS Seatbelt 写入边界验证。 */
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperationRejected, type Camp, type Workspace } from '@archer/contracts';
import { capabilityRef, createCamp, SANDBOX, TOOL } from '@archer/camp';
import { resolveCall } from '@archer/handler';
import { ShellProvider, buildShellEnv, sandboxProvider, shellProvider } from '@archer/providers';

const tempDirs: string[] = [];
const camps: Camp[] = [];
afterEach(async () => {
  await Promise.all(camps.splice(0).map((camp) => camp.close()));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function sandboxedShell(workspace: Workspace) {
  const sandbox = sandboxProvider();
  const ref = await capabilityRef(sandbox, 'seatbelt');
  const camp = await createCamp({ providers: [shellProvider({ sandbox: ref }), sandbox] });
  camps.push(camp);
  const target = camp.list(TOOL)[0]!.ref;
  return (command: string) => {
    const input = { command };
    const call = resolveCall(camp, { type: 'CALL', target, input });
    return call.invoke(input, { workspace, signal: new AbortController().signal });
  };
}

describe('Shell 环境变量隔离与平台守卫', () => {
  it('minimal 模式剥离敏感宿主变量，只透传基础白名单与显式 allowEnv', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/Users/tester',
      OPENAI_API_KEY: 'sk-secret',
      CUSTOM_ALLOWED: 'yes',
    };
    const result = buildShellEnv(baseEnv, { EXTRA: '1' }, 'minimal', ['CUSTOM_ALLOWED']);
    expect(result.PATH).toBe('/usr/bin');
    expect(result.HOME).toBe('/Users/tester');
    expect(result.OPENAI_API_KEY).toBeUndefined();
    expect(result.CUSTOM_ALLOWED).toBe('yes');
    expect(result.EXTRA).toBe('1');
  });

  it('显式开启 os 沙箱但在不支持的平台运行时直接拒绝，不静默降级', () => {
    const implementation = sandboxProvider().capabilities.seatbelt!.implementation;
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    try {
      expect(() =>
        implementation.confine(
          { file: '/bin/sh', args: ['-c', 'pwd'] },
          {
            cwd: '/tmp',
            access: 'edit',
          },
        ),
      ).toThrowError(OperationRejected);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('独立注册沙箱能力，沙箱策略换版会改变 Shell 的完整引用', async () => {
    async function register(allowNetwork: boolean) {
      const sandbox = sandboxProvider({ allowNetwork });
      const ref = await capabilityRef(sandbox, 'seatbelt');
      const camp = await createCamp({ providers: [sandbox, shellProvider({ sandbox: ref })] });
      camps.push(camp);
      expect(camp.list(SANDBOX).map((sandbox) => sandbox.ref)).toEqual([ref]);
      const tools = camp.list(TOOL);
      expect(tools.map(({ ref }) => ref.providerId)).toEqual(['shell']);
      expect(tools[0]?.metadata.sandbox).toEqual(ref);
      return tools[0]!.ref;
    }
    const offline = await register(false);
    const online = await register(true);
    expect(offline.revision).not.toBe(online.revision);
  });
});

describe.skipIf(process.platform !== 'darwin')('macOS sandbox-exec 真实隔离边界', () => {
  it('允许工作区内写入，并从 OS 内核层面阻止工作区外写入及敏感环境变量泄露', async () => {
    const workspace = makeTempDir('archer-sb-ws-');
    const outside = makeTempDir('archer-sb-out-');
    const outsideFile = path.join(outside, 'escape.txt');

    const prevSecret = process.env.ARCHER_TEST_SECRET_KEY;
    process.env.ARCHER_TEST_SECRET_KEY = 'top-secret-token';
    try {
      const invoke = await sandboxedShell({ cwd: workspace, access: 'edit' });

      // 1. 工作区内写入允许
      expect(await invoke('echo inside > ok.txt')).toMatchObject({ isError: false });
      expect(existsSync(path.join(workspace, 'ok.txt'))).toBe(true);

      // 2. 工作区外写入被 macOS Seatbelt 拒绝
      expect(await invoke(`touch "${outsideFile}"`)).toMatchObject({ isError: true });
      expect(existsSync(outsideFile)).toBe(false);

      // 3. minimal 环境变量策略下读不到宿主敏感变量
      expect(await invoke('printf "%s" "$ARCHER_TEST_SECRET_KEY"')).toMatchObject({
        isError: false,
        metadata: { command: { stdout: '' } },
      });
    } finally {
      if (prevSecret === undefined) delete process.env.ARCHER_TEST_SECRET_KEY;
      else process.env.ARCHER_TEST_SECRET_KEY = prevSecret;
    }
  });

  it('工作区的 read 配置限制 Shell 在工作区内写入', async () => {
    const workspace = makeTempDir('archer-sb-ro-');
    const invoke = await sandboxedShell({ cwd: workspace, access: 'read' });
    expect(await invoke('touch denied.txt')).toMatchObject({ isError: true });
    expect(existsSync(path.join(workspace, 'denied.txt'))).toBe(false);
  });

  it('默认网络策略阻止访问本机测试服务', async () => {
    const workspace = makeTempDir('archer-sb-network-');
    const server = createServer((_request, response) => response.end('reachable'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('测试服务没有监听端口。');
      const command = `/usr/bin/curl --noproxy '*' --max-time 2 http://127.0.0.1:${address.port}`;
      const signal = new AbortController().signal;
      const invoke = await sandboxedShell({ cwd: workspace, access: 'edit' });
      // 先确认监听端口可达，避免把测试服务自身的问题当作沙箱拦截。
      expect(await new ShellProvider(workspace).execute(command, signal)).toMatchObject({
        isError: false,
        metadata: { command: { stdout: 'reachable' } },
      });
      expect(await invoke(command)).toMatchObject({ isError: true });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
