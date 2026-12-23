/** 从最终应用启动真实窗口，验证预加载、页面挂载和内置服务，不能用暂存目录代替交付产物。 */
import { spawn, spawnSync } from 'node:child_process';
import console from 'node:console';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';

const sandboxCapability = { darwin: 'seatbelt', win32: 'windows' }[process.platform];

const executable = process.argv[2] ? path.normalize(process.argv[2]) : undefined;
if (!executable || !path.isAbsolute(executable)) {
  throw new Error('请提供最终应用可执行文件的绝对路径。');
}

const directory = await mkdtemp(path.join(tmpdir(), 'archer-package-startup-'));
const profile = path.join(directory, 'profile');
const env = { ...process.env };
// 不连接开发服务、不继承模型配置和个人技能；测试数据不进入用户会话目录。
for (const name of Object.keys(env)) {
  if (/^(ARCHER_|HARNESS_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$|NODE_PATH$)/.test(name)) {
    delete env[name];
  }
}
Object.assign(env, {
  HOME: directory,
  USERPROFILE: directory,
  HARNESS_DATA_DIR: path.join(directory, 'data'),
});
const child = spawn(executable, [`--user-data-dir=${profile}`, '--remote-debugging-port=0'], {
  cwd: directory,
  env,
  detached: process.platform !== 'win32',
  stdio: ['ignore', 'pipe', 'pipe'],
});
let diagnostics = '';
let spawnError;
child.on('error', (error) => {
  spawnError = error;
});
for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', (chunk) => {
    diagnostics = `${diagnostics}${chunk}`.slice(-8192);
  });
}

// 从主窗口发请求，连同主进程的鉴权头注入一起验证；健康检查通过前不能报告启动成功。
const expression = `(async () => {
  const apiUrl = window.archerDesktop?.apiUrl;
  if (!apiUrl || !document.querySelector('#root')?.childElementCount) return false;
  const url = new URL(apiUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error('主窗口没有连接内置回环服务');
  }
  const response = await fetch(apiUrl + '/api/health');
  if (!response.ok) throw new Error('内置服务健康检查失败');
  const health = await response.json();
  if (!health.ok) throw new Error('内置服务健康检查失败');
  if (health.shellSandbox !== ${JSON.stringify(sandboxCapability ? 'os' : 'none')}) {
    throw new Error('内置服务的 Shell 沙箱模式与桌面平台不符');
  }
  if (health.shellSandbox === 'os') {
    const providers = await fetch(apiUrl + '/api/providers');
    if (!providers.ok) throw new Error('内置服务能力列表不可用');
    const entries = await providers.json();
    const sandbox = entries.find((provider) => provider.id === 'sandbox')
      ?.capabilities.find(({ ref }) => ref.capabilityId === ${JSON.stringify(sandboxCapability ?? '')})?.ref;
    const shell = entries.find((provider) => provider.id === 'shell')
      ?.capabilities.find(({ ref }) => ref.capabilityId === 'bash')?.metadata.sandbox;
    if (sandbox?.contractId !== 'archer.sandbox@1' || !shell ||
        Object.keys(sandbox).some((key) => sandbox[key] !== shell[key])) {
      throw new Error('Shell 没有绑定独立注册的沙箱引用');
    }
  }
  return true;
})()`;

async function evaluate(url) {
  const socket = new globalThis.WebSocket(url);
  try {
    return await new Promise((resolve, reject) => {
      const timer = globalThis.setTimeout(() => reject(new Error('页面检查超时')), 5000);
      const finish = (callback, value) => {
        globalThis.clearTimeout(timer);
        callback(value);
      };
      socket.addEventListener('error', () => finish(reject, new Error('调试连接失败')));
      socket.addEventListener('open', () => {
        socket.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        );
      });
      socket.addEventListener('message', ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.id !== 1) return;
        if (message.error || message.result?.exceptionDetails) {
          finish(reject, new Error(JSON.stringify(message)));
        } else {
          finish(resolve, message.result?.result?.value === true);
        }
      });
    });
  } finally {
    socket.close();
  }
}

function stopProcessTree() {
  // 只终止本次启动的进程树，不能按应用名关闭用户正在使用的其他 Archer。
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

try {
  const deadline = Date.now() + 60_000;
  let lastError;
  let ready = false;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    // 便携版启动器可能在实际应用之前退出，不能把启动器退出当作应用失败或成功。
    try {
      const [port] = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
      const response = await globalThis.fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: globalThis.AbortSignal.timeout(2000),
      });
      const pages = await response.json();
      const page = pages.find((item) => item.type === 'page' && item.url.startsWith('file:'));
      if (page && (await evaluate(page.webSocketDebuggerUrl))) {
        ready = true;
        break;
      }
    } catch (error) {
      lastError = error;
    }
    await setTimeout(250);
  }
  if (!ready) {
    throw new Error(`成品启动验收失败：${lastError ?? '没有可用主窗口'}\n${diagnostics}`);
  }
  console.log(`成品启动验收通过：${executable}（主窗口、预加载、内置服务）`);
} finally {
  stopProcessTree();
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
