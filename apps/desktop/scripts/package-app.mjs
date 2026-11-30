/** 组装独立的 Electron 桌面端与 Server 运行目录，并调用 electron-builder 生成 Windows / macOS 安装包。 */
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(currentDir, '..');
const repoRoot = path.resolve(appRoot, '../..');
const stagingDir = path.join(appRoot, 'release-staging');
const outputDir = path.join(appRoot, 'release');
const useShell = process.platform === 'win32';

const args = process.argv.slice(2);
const target = args.includes('--mac')
  ? 'mac'
  : args.includes('--win')
    ? 'win'
    : process.platform === 'darwin'
      ? 'mac'
      : 'win';

function runPnpm(commandArgs, cwd = repoRoot) {
  execFileSync('pnpm', commandArgs, {
    cwd,
    stdio: 'inherit',
    shell: useShell,
  });
}

const desktopPkg = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
const electronPkg = JSON.parse(
  readFileSync(path.join(appRoot, 'node_modules/electron/package.json'), 'utf8'),
);

if (
  !existsSync(path.join(appRoot, 'dist/main.js')) ||
  !existsSync(path.join(repoRoot, 'apps/server/dist/index.js'))
) {
  throw new Error('缺少构建产物，请先在仓库根目录运行 pnpm build。');
}

rmSync(stagingDir, { recursive: true, force: true });
rmSync(outputDir, { recursive: true, force: true });
mkdirSync(stagingDir, { recursive: true });

try {
  // 1. 复制桌面主进程、预加载脚本、前端构建产物及图标资源
  cpSync(path.join(appRoot, 'dist'), path.join(stagingDir, 'dist'), { recursive: true });
  cpSync(path.join(appRoot, 'assets'), path.join(stagingDir, 'assets'), { recursive: true });

  // 2. 使用 pnpm deploy --legacy 展开服务端工作区依赖与生产 node_modules，避免软链接在打包后失效
  const serverTarget = path.join(stagingDir, 'resources/server');
  runPnpm(['--filter', '@archer/server', 'deploy', '--prod', '--legacy', serverTarget]);

  // 3. 桌面主进程仅在运行时引用 @archer/client -> @archer/contracts -> zod；扁平复制避免 pnpm 软链接并确保被 electron-builder 收录
  const stagingModules = path.join(stagingDir, 'node_modules');
  mkdirSync(path.join(stagingModules, '@archer'), { recursive: true });
  for (const pkgName of ['client', 'contracts']) {
    const src = path.join(repoRoot, 'packages', pkgName);
    const dest = path.join(stagingModules, '@archer', pkgName);
    mkdirSync(dest, { recursive: true });
    cpSync(path.join(src, 'package.json'), path.join(dest, 'package.json'));
    cpSync(path.join(src, 'dist'), path.join(dest, 'dist'), { recursive: true });
  }
  const zodSrc = path.join(serverTarget, 'node_modules/zod');
  cpSync(zodSrc, path.join(stagingModules, 'zod'), { recursive: true, dereference: true });

  // 4. 写入精简版 package.json（必须声明 dependencies，否则 electron-builder 会过滤掉 node_modules）与 electron-builder 配置
  const clientPkg = JSON.parse(readFileSync(path.join(repoRoot, 'packages/client/package.json'), 'utf8'));
  writeFileSync(
    path.join(stagingDir, 'package.json'),
    JSON.stringify(
      {
        name: 'archer-desktop',
        version: desktopPkg.version,
        productName: 'Archer',
        description: desktopPkg.description,
        author: 'Archer Harness',
        type: 'module',
        main: './dist/main.js',
        dependencies: {
          '@archer/client': clientPkg.version,
        },
      },
      null,
      2,
    ),
  );

  writeFileSync(
    path.join(stagingDir, 'electron-builder.json'),
    JSON.stringify(
      {
        appId: 'com.archer.harness',
        productName: 'Archer',
        electronVersion: electronPkg.version,
        npmRebuild: false,
        directories: {
          output: '../release',
        },
        files: ['dist/**/*', 'assets/**/*', 'node_modules/**/*', 'package.json'],
        extraResources: [{ from: 'resources/server', to: 'server' }],
        win: {
          icon: 'assets/icon.ico',
          target: ['nsis', 'portable'],
        },
        nsis: {
          oneClick: false,
          allowToChangeInstallationDirectory: true,
          createDesktopShortcut: true,
        },
        mac: {
          icon: 'assets/icon.icns',
          category: 'public.app-category.developer-tools',
          identity: null,
          target: ['dmg', 'zip'],
        },
      },
      null,
      2,
    ),
  );

  // pnpm 11 默认拦截 git 子依赖（electron-builder 依赖 @electron/node-gyp）；通过 npm exec 调用打包器，不放宽仓库的 pnpm 供应链策略。
  execFileSync(
    'npm',
    [
      'exec',
      '--yes',
      'electron-builder@26.0.12',
      '--',
      target === 'mac' ? '--mac' : '--win',
      '--config',
      'electron-builder.json',
    ],
    {
      cwd: stagingDir,
      stdio: 'inherit',
      shell: useShell,
    },
  );
  console.log(`桌面端安装包（${target}）已生成到：${outputDir}`);
} finally {
  rmSync(stagingDir, { recursive: true, force: true });
}
