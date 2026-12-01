/** 安装包里的生产依赖必须脱离 pnpm 符号链接后仍能被 Node 解析。 */
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { materializeProductionModules } from '../../apps/desktop/scripts/materialize-modules.mjs';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

it('展开后能从顶层包解析传递依赖，另一版本留在引用它的包内', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'archer-modules-'));
  directories.push(root);
  const modules = path.join(root, 'node_modules');
  const virtual = path.join(modules, '.pnpm');
  const outside = path.join(root, 'outside');
  const runtimeDir = path.join(virtual, 'runtime@1.0.0/node_modules/@demo/runtime');
  writePackage(runtimeDir, {
    name: '@demo/runtime',
    version: '1.0.0',
  });
  mkdirSync(path.join(runtimeDir, 'dist'), { recursive: true });
  writeFileSync(
    path.join(runtimeDir, 'dist/index.js'),
    [
      "import { name as agentName } from '@demo/agent';",
      "import { name as contractsName } from '@demo/contracts';",
      'export const loaded = [agentName, contractsName];',
      '',
    ].join('\n'),
  );
  writePackage(
    path.join(virtual, 'agent@1.0.0/node_modules/@demo/agent'),
    { name: '@demo/agent', version: '1.0.0' },
    "export const name = 'agent';\n",
  );
  writePackage(
    path.join(virtual, 'contracts@1.0.0/node_modules/@demo/contracts'),
    { name: '@demo/contracts', version: '1.0.0' },
    "export const name = 'contracts';\n",
  );
  writePackage(path.join(virtual, 'left-pkg@1.0.0/node_modules/left-pkg'), {
    name: 'left-pkg',
    version: '1.0.0',
  });
  writePackage(path.join(virtual, 'right-pkg@1.0.0/node_modules/right-pkg'), {
    name: 'right-pkg',
    version: '1.0.0',
  });
  writePackage(
    path.join(virtual, 'fast-uri@1.0.0/node_modules/fast-uri'),
    { name: 'fast-uri', version: '1.0.0' },
    '',
  );
  writePackage(
    path.join(virtual, 'fast-uri@2.0.0/node_modules/fast-uri'),
    { name: 'fast-uri', version: '2.0.0' },
    '',
  );
  linkPackage(
    path.join(virtual, 'agent@1.0.0/node_modules/@demo/agent'),
    path.join(virtual, 'runtime@1.0.0/node_modules/@demo/agent'),
  );
  linkPackage(
    path.join(virtual, 'contracts@1.0.0/node_modules/@demo/contracts'),
    path.join(virtual, 'runtime@1.0.0/node_modules/@demo/contracts'),
  );
  linkPackage(
    path.join(virtual, 'contracts@1.0.0/node_modules/@demo/contracts'),
    path.join(virtual, 'agent@1.0.0/node_modules/@demo/contracts'),
  );
  linkPackage(
    path.join(virtual, 'fast-uri@1.0.0/node_modules/fast-uri'),
    path.join(virtual, 'left-pkg@1.0.0/node_modules/fast-uri'),
  );
  linkPackage(
    path.join(virtual, 'fast-uri@2.0.0/node_modules/fast-uri'),
    path.join(virtual, 'right-pkg@1.0.0/node_modules/fast-uri'),
  );
  linkPackage(
    path.join(virtual, 'runtime@1.0.0/node_modules/@demo/runtime'),
    path.join(modules, '@demo/runtime'),
  );
  linkPackage(
    path.join(virtual, 'contracts@1.0.0/node_modules/@demo/contracts'),
    path.join(modules, '@demo/contracts'),
  );
  linkPackage(
    path.join(virtual, 'left-pkg@1.0.0/node_modules/left-pkg'),
    path.join(modules, 'left-pkg'),
  );
  linkPackage(
    path.join(virtual, 'right-pkg@1.0.0/node_modules/right-pkg'),
    path.join(modules, 'right-pkg'),
  );
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, 'SECRET.txt'), 'secret');
  writePackage(outside, { name: '@demo/server', version: '1.0.0' });
  linkPackage(outside, path.join(virtual, 'node_modules/@demo/server'));

  materializeProductionModules(modules);

  const runtime = await import(
    pathToFileURL(path.join(modules, '@demo/runtime/dist/index.js')).href
  );
  expect(runtime.loaded).toEqual(['agent', 'contracts']);
  expect(resolvedVersion(path.join(modules, 'left-pkg/package.json'), 'fast-uri')).toBe('1.0.0');
  expect(resolvedVersion(path.join(modules, 'right-pkg/package.json'), 'fast-uri')).toBe('2.0.0');
  expect(existsSecret(modules)).toBe(false);
  expect(readdirSync(modules).some((name) => name === '.pnpm')).toBe(false);
  expect(hasSymlink(modules)).toBe(false);
});

it.each(['shared', '@demo/shared'])(
  '嵌套包引用 %s 时保留自己的版本，不被父级局部版本遮蔽',
  async (sharedName) => {
    const root = await mkdtemp(path.join(tmpdir(), 'archer-nested-modules-'));
    directories.push(root);
    const modules = path.join(root, 'node_modules');
    const virtual = path.join(modules, '.pnpm');
    const packageDir = (name: string, version: string) =>
      path.join(virtual, `${name.replace('/', '+')}@${version}`, 'node_modules', name);
    const sharedV1 = packageDir(sharedName, '1.0.0');
    const sharedV2 = packageDir(sharedName, '2.0.0');
    const innerV1 = packageDir('inner', '1.0.0');
    const innerV2 = packageDir('inner', '2.0.0');
    const outerV1 = packageDir('outer', '1.0.0');
    const outerV2 = packageDir('outer', '2.0.0');
    const entry = packageDir('entry', '1.0.0');
    writePackage(sharedV1, { name: sharedName, version: '1.0.0' }, "export default 'v1';");
    writePackage(sharedV2, { name: sharedName, version: '2.0.0' }, "export default 'v2';");
    writePackage(
      innerV1,
      { name: 'inner', version: '1.0.0' },
      `import value from '${sharedName}'; export default value;`,
    );
    writePackage(innerV2, { name: 'inner', version: '2.0.0' }, 'export default {};');
    writePackage(
      outerV1,
      { name: 'outer', version: '1.0.0' },
      `import own from '${sharedName}'; import inner from 'inner'; export default { own, inner };`,
    );
    writePackage(outerV2, { name: 'outer', version: '2.0.0' }, 'export default {};');
    writePackage(entry, { name: 'entry', version: '1.0.0' }, "export { default } from 'outer';");

    // 顶层固定 v2，entry 强制走嵌套的 outer v1；父子需要的 shared 版本相反。
    // outer 内部的 inner 也必须嵌套，才能覆盖跨两层目录查找造成的遮蔽。
    linkPackage(sharedV1, path.join(path.dirname(outerV1), sharedName));
    linkPackage(sharedV2, path.join(path.dirname(innerV1), sharedName));
    linkPackage(innerV1, path.join(path.dirname(outerV1), 'inner'));
    linkPackage(outerV1, path.join(path.dirname(entry), 'outer'));
    for (const [name, directory] of [
      ['entry', entry],
      ['outer', outerV2],
      ['inner', innerV2],
      [sharedName, sharedV2],
    ]) {
      linkPackage(directory!, path.join(modules, name!));
    }

    materializeProductionModules(modules);

    // 读取真实展开产物，让 Node 的 ESM 解析结果证明父级和子级各自使用正确版本。
    const loaded = await import(pathToFileURL(path.join(modules, 'entry/index.js')).href);
    expect(loaded.default).toEqual({ own: 'v1', inner: 'v2' });
    expect(hasSymlink(modules)).toBe(false);
  },
);

function writePackage(
  directory: string,
  manifest: { name: string; version: string },
  source?: string,
): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      ...manifest,
      type: 'module',
      ...(source === undefined ? {} : { exports: { '.': './index.js' } }),
    }),
  );
  if (source !== undefined) writeFileSync(path.join(directory, 'index.js'), source);
}

function linkPackage(target: string, linkPath: string): void {
  mkdirSync(path.dirname(linkPath), { recursive: true });
  if (process.platform === 'win32') {
    symlinkSync(path.resolve(target), linkPath, 'junction');
    return;
  }
  symlinkSync(path.relative(path.dirname(linkPath), target), linkPath);
}

function resolvedVersion(fromPackageJson: string, name: string): string {
  const resolved = createRequire(fromPackageJson).resolve(name);
  const manifest = JSON.parse(
    readFileSync(path.join(path.dirname(resolved), 'package.json'), 'utf8'),
  ) as { version: string };
  return manifest.version;
}

function existsSecret(directory: string): boolean {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.name === 'SECRET.txt') return true;
    if (entry.isDirectory() && !entry.isSymbolicLink() && existsSecret(fullPath)) return true;
  }
  return false;
}

function hasSymlink(directory: string): boolean {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return true;
    if (entry.isDirectory() && hasSymlink(path.join(directory, entry.name))) return true;
  }
  return false;
}
