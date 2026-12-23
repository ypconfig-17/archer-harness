/** 组装独立的 Electron 桌面端与 Server 运行目录，并调用 electron-builder 生成 Windows / macOS 安装包。 */
import { execFileSync, spawnSync } from 'node:child_process';
import console from 'node:console';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { materializeProductionModules } from './materialize-modules.mjs';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(currentDir, '..');
const repoRoot = path.resolve(appRoot, '../..');
const useShell = process.platform === 'win32';

const args = process.argv.slice(2);
const localMac = args.includes('--mac-local');
const target =
  localMac || args.includes('--mac')
    ? 'mac'
    : args.includes('--win')
      ? 'win'
      : process.platform === 'darwin'
        ? 'mac'
        : 'win';
const outputName = localMac ? 'release-local' : 'release';
const outputDir = path.join(appRoot, outputName);
const stagingDir = path.join(appRoot, `${outputName}-staging`);
const macArch = localMac ? process.arch : 'arm64';

if (target === 'mac') {
  // 在清理旧产物前检查发布凭据，避免打出能上传却无法通过 Gatekeeper 的安装包。
  if (process.platform !== 'darwin') {
    throw new Error('macOS 打包必须在 macOS 上进行。');
  }
  if (!localMac) {
    const required = ['CSC_LINK', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];
    const missing = required.filter((name) => !process.env[name]?.trim());
    if (missing.length > 0) {
      throw new Error(`缺少 macOS 发布凭据：${missing.join(', ')}。`);
    }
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
if (
  target === 'win' &&
  !existsSync(path.join(repoRoot, 'packages/providers/dist/windows-sandbox/wxc-exec.exe'))
) {
  throw new Error('缺少 Windows MXC 启动器，请在 Windows 上运行 pnpm build 后再打包。');
}

// Electron 在首次使用时会准备二进制；本机打包复用它，避免打包器再下载一份。
const localElectronDist = localMac
  ? path.resolve(createRequire(import.meta.url)('electron'), '../../../..')
  : undefined;

rmSync(stagingDir, { recursive: true, force: true });
rmSync(outputDir, { recursive: true, force: true });
mkdirSync(stagingDir, { recursive: true });

try {
  // 1. 复制桌面主进程、预加载脚本、前端构建产物及图标资源
  cpSync(path.join(appRoot, 'dist'), path.join(stagingDir, 'dist'), { recursive: true });
  cpSync(path.join(appRoot, 'assets'), path.join(stagingDir, 'assets'), { recursive: true });

  // 2. 按工作区锁文件部署内置服务及其生产依赖。
  const serverTarget = path.join(stagingDir, 'resources/server');
  const workspaceStatePath = path.join(repoRoot, 'node_modules/.pnpm-workspace-state-v1.json');
  const workspaceState = existsSync(workspaceStatePath)
    ? readFileSync(workspaceStatePath)
    : undefined;
  try {
    runPnpm(['--filter', '@archer/server', 'deploy', '--prod', '--legacy', serverTarget]);
  } finally {
    // pnpm 11 的 legacy deploy 会把 --prod 写回源码工作区状态。
    // 恢复原记录，避免下次运行脚本时自动执行 install --prod 并删除开发依赖。
    // 部署失败也必须恢复，生产依赖仍只属于 serverTarget。
    if (workspaceState) {
      writeFileSync(workspaceStatePath, workspaceState);
    } else {
      rmSync(workspaceStatePath, { force: true });
    }
  }

  // 服务以 dist/index.js 启动，不需要 pnpm 为服务自身生成的链接。
  // 该链接指向部署产物之外，保留它会让 macOS 严格签名校验失败。
  const serverSelfLink = path.join(serverTarget, 'node_modules/.pnpm/node_modules/@archer/server');
  if (lstatSync(serverSelfLink, { throwIfNoEntry: false })?.isSymbolicLink()) {
    unlinkSync(serverSelfLink);
  }
  // Windows 安装包不保留目录符号链接，传递依赖必须展开到 Node 能向上找到的真实目录。
  materializeProductionModules(path.join(serverTarget, 'node_modules'));
  if (
    target === 'win' &&
    !existsSync(
      path.join(serverTarget, 'node_modules/@archer/providers/dist/windows-sandbox/wxc-exec.exe'),
    )
  ) {
    throw new Error('桌面生产依赖缺少 Windows MXC 启动器。');
  }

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
        ...(localElectronDist ? { electronDist: localElectronDist } : {}),
        npmRebuild: false,
        directories: {
          output: `../${outputName}`,
        },
        files: ['dist/**/*', 'assets/**/*', 'node_modules/**/*', 'package.json'],
        extraResources: [
          { from: 'resources/server', to: 'server' },
          // electron-builder 会跳过资源根下的 node_modules，单独映射才能保留后端依赖。
          { from: 'resources/server/node_modules', to: 'server/node_modules' },
        ],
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
          ...(localMac
            ? { identity: null, notarize: false }
            : {
                forceCodeSigning: true,
                hardenedRuntime: true,
                notarize: true,
                target: ['dmg', 'zip'],
              }),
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
      ...(target === 'mac' ? ['--mac', `--${macArch}`] : ['--win']),
      ...(localMac ? ['--dir', '--publish', 'never'] : []),
      '--config',
      'electron-builder.json',
    ],
    {
      cwd: stagingDir,
      stdio: 'inherit',
      shell: useShell,
    },
  );
  if (localMac) {
    const appPath = path.join(outputDir, macArch === 'arm64' ? 'mac-arm64' : 'mac', 'Archer.app');
    // 必须先签名再制作镜像，确保 DMG 中包含完整且可校验的临时签名。
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
    execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
    const imageSource = path.dirname(appPath);
    symlinkSync('/Applications', path.join(imageSource, 'Applications'));
    const dmgPath = path.join(outputDir, `Archer-${desktopPkg.version}-${macArch}-local.dmg`);
    execFileSync(
      'hdiutil',
      ['create', '-volname', 'Archer', '-srcfolder', imageSource, '-format', 'UDZO', dmgPath],
      { stdio: 'inherit' },
    );
    execFileSync('hdiutil', ['verify', dmgPath], { stdio: 'inherit' });
  } else if (target === 'mac') {
    const dmgPath = path.join(outputDir, `Archer-${desktopPkg.version}-arm64.dmg`);
    notarizeDmg(dmgPath);
  }
  console.log(`桌面端安装包（${target}）已生成到：${outputDir}`);
} finally {
  rmSync(stagingDir, { recursive: true, force: true });
}
