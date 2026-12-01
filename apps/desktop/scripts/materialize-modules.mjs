/**
 * 把 pnpm 隔离安装展开成真实目录。
 * Windows 安装包不保留目录符号链接，只留下链接目标的副本。
 * Node 从该副本向上查找 node_modules，传递依赖必须出现在这条路径上。
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export function materializeProductionModules(nodeModulesDir) {
  const pnpmDir = path.join(nodeModulesDir, '.pnpm');
  if (!existsSync(pnpmDir)) {
    throw new Error('部署目录缺少 node_modules/.pnpm，无法展开生产依赖。');
  }
  const { instances, groups } = collectInstances(pnpmDir);
  for (const group of groups) {
    const owner = instances.get(group.ownerReal);
    for (const dep of group.deps) {
      if (dep.realDir === owner.realDir) continue;
      const previous = owner.deps.get(dep.name);
      if (previous !== undefined && previous !== dep.realDir) {
        throw new Error(`包 ${owner.name} 的依赖 ${dep.name} 指向了两个不同目录。`);
      }
      if (!instances.has(dep.realDir)) {
        throw new Error(`缺少依赖 ${dep.name} 的包目录。`);
      }
      owner.deps.set(dep.name, dep.realDir);
    }
  }
  const hoisted = chooseHoisted(instances, readDirect(nodeModulesDir));
  const parent = path.dirname(nodeModulesDir);
  const staging = path.join(parent, `.node_modules-flat-${process.pid}`);
  const backup = path.join(parent, `.node_modules-pnpm-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  try {
    writeFlat(staging, instances, hoisted);
    assertNoSymlinks(staging);
    renameSync(nodeModulesDir, backup);
    try {
      renameSync(staging, nodeModulesDir);
    } catch (error) {
      rmSync(nodeModulesDir, { recursive: true, force: true });
      renameSync(backup, nodeModulesDir);
      throw error;
    }
    rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function collectInstances(pnpmDir) {
  const instances = new Map();
  const groups = [];
  const pnpmRoot = realpathSync(pnpmDir);
  for (const entry of readdirSync(pnpmDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.') || !entry.isDirectory()) {
      continue;
    }
    const idDir = realpathSync(path.join(pnpmDir, entry.name));
    const packages = listPackages(path.join(idDir, 'node_modules'));
    if (packages.length === 0) continue;
    const owners = [];
    const deps = [];
    for (const item of packages) {
      const kind = linkKind(item.entryPath, idDir, pnpmRoot);
      if (kind === 'skip') continue;
      const realDir = realpathSync(item.entryPath);
      const manifest = readManifest(realDir);
      const record = { name: manifest.name, realDir };
      if (kind === 'owner') owners.push(record);
      else deps.push(record);
    }
    if (owners.length !== 1) {
      throw new Error(`部署包 ${entry.name} 没有唯一的本体目录。`);
    }
    const owner = owners[0];
    if (!instances.has(owner.realDir)) {
      const manifest = readManifest(owner.realDir);
      instances.set(owner.realDir, {
        name: manifest.name,
        version: manifest.version ?? '0.0.0',
        realDir: owner.realDir,
        deps: new Map(),
      });
    }
    groups.push({ ownerReal: owner.realDir, deps });
  }
  return { instances, groups };
}

function linkKind(entryPath, idDir, pnpmDir) {
  const stat = lstatSync(entryPath);
  if (stat.isSymbolicLink()) {
    // 只解析第一层目标。传递依赖会再链到内容仓库，整链 realpath 会落到 .pnpm 之外。
    const target = firstLinkTarget(entryPath);
    if (isInside(idDir, target)) return 'owner';
    if (isInside(pnpmDir, target)) return 'dep';
    return 'owner';
  }
  if (stat.isDirectory()) return 'owner';
  return 'skip';
}

function firstLinkTarget(entryPath) {
  let target = readlinkSync(entryPath);
  if (!path.isAbsolute(target)) target = path.resolve(path.dirname(entryPath), target);
  const parent = path.dirname(target);
  if (!existsSync(parent)) throw new Error(`依赖链接失效：${entryPath}。`);
  return path.join(realpathSync(parent), path.basename(target));
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function listPackages(directory) {
  if (!existsSync(directory)) return [];
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const entryPath = path.join(directory, entry.name);
    if (entry.name.startsWith('@') && isScopeDirectory(entryPath)) {
      for (const child of readdirSync(entryPath, { withFileTypes: true })) {
        if (child.name.startsWith('.')) continue;
        result.push({ entryPath: path.join(entryPath, child.name) });
      }
      continue;
    }
    result.push({ entryPath });
  }
  return result;
}

function isScopeDirectory(entryPath) {
  const stat = lstatSync(entryPath);
  if (!stat.isDirectory() && !stat.isSymbolicLink()) return false;
  return !existsSync(path.join(entryPath, 'package.json'));
}

function readDirect(nodeModulesDir) {
  const direct = new Map();
  for (const item of listPackages(nodeModulesDir)) {
    const manifest = readManifest(realpathSync(item.entryPath));
    direct.set(manifest.name, realpathSync(item.entryPath));
  }
  return direct;
}

function chooseHoisted(instances, direct) {
  const byName = new Map();
  for (const instance of instances.values()) {
    const versions = byName.get(instance.name) ?? [];
    versions.push(instance);
    byName.set(instance.name, versions);
  }
  const incoming = new Map();
  for (const instance of instances.values()) {
    for (const realDir of instance.deps.values()) {
      incoming.set(realDir, (incoming.get(realDir) ?? 0) + 1);
    }
  }
  const hoisted = new Map();
  for (const [name, versions] of byName) {
    const directReal = direct.get(name);
    if (directReal) {
      const match = versions.find((instance) => instance.realDir === directReal);
      if (!match) throw new Error(`直接依赖 ${name} 不在部署目录中。`);
      hoisted.set(name, match);
      continue;
    }
    const [chosen] = versions.sort((left, right) => {
      const weight = (incoming.get(right.realDir) ?? 0) - (incoming.get(left.realDir) ?? 0);
      if (weight !== 0) return weight;
      const version = compareVersion(right.version, left.version);
      if (version !== 0) return version;
      return left.realDir.localeCompare(right.realDir);
    });
    hoisted.set(name, chosen);
  }
  return hoisted;
}

function compareVersion(left, right) {
  const parse = (version) =>
    version.split(/[.-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  const a = parse(left);
  const b = parse(right);
  const count = Math.max(a.length, b.length);
  for (let index = 0; index < count; index += 1) {
    if (a[index] === undefined) return -1;
    if (b[index] === undefined) return 1;
    if (a[index] === b[index]) continue;
    if (typeof a[index] === 'number' && typeof b[index] === 'number') {
      return a[index] < b[index] ? -1 : 1;
    }
    return String(a[index]) < String(b[index]) ? -1 : 1;
  }
  return 0;
}

function writeFlat(staging, instances, hoisted) {
  mkdirSync(staging, { recursive: true });
  const placed = new Map();
  const visible = new Map([...hoisted].map(([name, instance]) => [name, instance.realDir]));
  for (const instance of hoisted.values()) {
    place(instance, packagePath(staging, instance.name), placed, instances, visible, []);
  }
}

function place(instance, destination, placed, instances, visible, ancestry) {
  const existing = placed.get(destination);
  if (existing === instance.realDir) return;
  if (existing) throw new Error(`目录 ${destination} 对应了两个不同的包。`);
  if (ancestry.includes(instance.realDir)) {
    throw new Error(`生产依赖成环，无法展开 ${instance.name}。`);
  }
  placed.set(destination, instance.realDir);
  mkdirSync(path.dirname(destination), { recursive: true });
  cpSync(instance.realDir, destination, {
    recursive: true,
    dereference: true,
    filter: (source) => {
      const relative = path.relative(instance.realDir, source);
      return relative === '' || !relative.split(path.sep).includes('node_modules');
    },
  });
  const chain = [...ancestry, instance.realDir];
  const local = [...instance.deps].filter(([name, realDir]) => visible.get(name) !== realDir);
  // Node 总是先命中最近一层 node_modules，不能只比较顶层提升版本。
  // 先公布本层全部局部依赖，再递归复制，避免兄弟包的版本遮蔽受遍历顺序影响。
  const nextVisible = new Map(visible);
  for (const [name, realDir] of local) nextVisible.set(name, realDir);
  for (const [name, realDir] of local) {
    const dependency = instances.get(realDir);
    if (!dependency) throw new Error(`缺少依赖 ${name} 的包目录。`);
    place(
      dependency,
      packagePath(path.join(destination, 'node_modules'), name),
      placed,
      instances,
      nextVisible,
      chain,
    );
  }
}

function packagePath(nodeModulesRoot, name) {
  return path.join(nodeModulesRoot, ...name.split('/'));
}

function readManifest(directory) {
  const manifestPath = path.join(directory, 'package.json');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error(`无法读取包清单 ${manifestPath}。`);
  }
  if (!manifest || typeof manifest.name !== 'string' || !manifest.name) {
    throw new Error(`包清单缺少 name：${manifestPath}。`);
  }
  return manifest;
}

function assertNoSymlinks(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`展开后仍有符号链接 ${fullPath}。`);
    }
    if (entry.isDirectory()) assertNoSymlinks(fullPath);
  }
}
