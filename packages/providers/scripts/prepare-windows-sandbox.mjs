/** 构建 Windows Provider 时随包部署版本固定的官方 MXC 启动器。 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, URL } from 'node:url';

if (process.platform !== 'win32') process.exit(0);

const version = '1.2.0';
const archiveHash =
  '8WxW0V+vEEMhINVF5/qxKqIwSPk97QoqMRYHiFfTDp5MiFG1RUVPufFpik1elGchxxZQpYKe+8gqz2l8ZDTdAg==';
const binaries = {
  x64: '9c2b91cee2a44e11b0b34a625effdbdfc241352385f720f2b309309289425f81',
  arm64: 'e068714a4de7d7e1a865cad18b523641e4bd11d383e9bafdd5196b0a094987ac',
};
const binaryHash = binaries[process.arch];
if (!binaryHash) throw new Error(`没有适用于 Windows ${process.arch} 的 MXC 启动器。`);
const target = fileURLToPath(new URL('../dist/windows-sandbox/', import.meta.url));
const executable = path.join(target, 'wxc-exec.exe');
const license = path.join(target, 'LICENSE.md');

async function hash(file, algorithm, encoding) {
  return createHash(algorithm)
    .update(await readFile(file))
    .digest(encoding);
}

const installed = await Promise.all([
  hash(executable, 'sha256', 'hex').catch(() => undefined),
  readFile(license).catch(() => undefined),
]);
if (installed[0] === binaryHash && installed[1]) process.exit(0);

const scratch = await mkdtemp(path.join(tmpdir(), 'archer-mxc-build-'));
try {
  const url = `https://registry.npmjs.org/@microsoft/mxc-sdk/-/mxc-sdk-${version}.tgz`;
  const response = await globalThis.fetch(url, { signal: globalThis.AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw new Error(`MXC 下载失败（HTTP ${response.status}）。`);
  const archive = path.join(scratch, 'mxc.tgz');
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archive, { flags: 'wx' }));
  if ((await hash(archive, 'sha512', 'base64')) !== archiveHash) {
    throw new Error('MXC 下载包的完整性校验失败。');
  }

  const source = `package/bin/${process.arch}/wxc-exec.exe`;
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw new Error('Windows SystemRoot 无效。');
  const tar = path.join(systemRoot, 'System32', 'tar.exe');
  // 只提取固定路径的启动器和许可证，校验成功后才发布到生产构建目录。
  execFileSync(tar, ['-xzf', archive, '-C', scratch, source, 'package/LICENSE.md']);
  const staged = path.join(scratch, source);
  if ((await hash(staged, 'sha256', 'hex')) !== binaryHash) {
    throw new Error('MXC 启动器的完整性校验失败。');
  }
  await mkdir(target, { recursive: true });
  const candidate = path.join(target, `wxc-exec.${process.pid}.exe`);
  try {
    await copyFile(path.join(scratch, 'package', 'LICENSE.md'), license);
    await copyFile(staged, candidate);
    await rename(candidate, executable);
  } finally {
    await rm(candidate, { force: true });
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
