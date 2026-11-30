/** 组装独立的 Electron 桌面端与 Server 运行目录，并调用 electron-builder 生成 Windows / macOS 安装包。 */
import { execFileSync, spawnSync } from 'node:child_process';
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

if (target === 'mac') {
  // 在清理旧产物前检查发布凭据，避免打出能上传却无法通过 Gatekeeper 的安装包。
  if (process.platform !== 'darwin') {
    throw new Error('macOS 发布包必须在 macOS 上签名和公证。');
  }
  const required = ['CSC_LINK', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];
  const missing = required.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`缺少 macOS 发布凭据：${missing.join(', ')}。`);
  }
}

function runPnpm(commandArgs, cwd = repoRoot) {
  execFileSync('pnpm', commandArgs, {
    cwd,
    stdio: 'inherit',
    shell: useShell,
  });
}

function notarizeDmg(dmgPath) {
  // 打包器已公证应用本身，供 ZIP 解压后使用。再公证并附票到签名后的外层 DMG。
  execFileSync('codesign', ['--verify', '--strict', dmgPath], { stdio: 'inherit' });
  const result = spawnSync(
    'xcrun',
    [
      'notarytool',
      'submit',
      dmgPath,
      '--apple-id',
      process.env.APPLE_ID,
      '--password',
      process.env.APPLE_APP_SPECIFIC_PASSWORD,
      '--team-id',
      process.env.APPLE_TEAM_ID,
      '--wait',
    ],
    { stdio: 'inherit' },
  );
  // 子进程失败时只报告状态，避免异常消息包含命令行里的公证凭据。
  if (result.status !== 0) {
    throw new Error(`DMG 公证失败：${result.error?.code ?? result.signal ?? result.status}。`);
  }
  execFileSync('xcrun', ['stapler', 'staple', dmgPath], { stdio: 'inherit' });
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
  const clientPkg = JSON.parse(
    readFileSync(path.join(repoRoot, 'packages/client/package.json'), 'utf8'),
  );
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
          forceCodeSigning: true,
          hardenedRuntime: true,
          notarize: true,
          target: ['dmg', 'zip'],
        },
        dmg: {
          sign: true,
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
      ...(target === 'mac' ? ['--mac', '--arm64'] : ['--win']),
      '--config',
      'electron-builder.json',
    ],
    {
      cwd: stagingDir,
      stdio: 'inherit',
      shell: useShell,
    },
  );
  if (target === 'mac') {
    const dmgPath = path.join(outputDir, `Archer-${desktopPkg.version}-arm64.dmg`);
    notarizeDmg(dmgPath);
  }
  console.log(`桌面端安装包（${target}）已生成到：${outputDir}`);
} finally {
  rmSync(stagingDir, { recursive: true, force: true });
}
