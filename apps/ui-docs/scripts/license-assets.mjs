import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, parse, relative } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createHash } from 'node:crypto';

const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const supplementsRoot = join(workspace, 'packages/ui/licenses/dependencies');
const supplements = JSON.parse(readFileSync(join(supplementsRoot, 'sources.json'), 'utf8'));
const copiedLicenses = {
  'Archer-MIT.txt': 'LICENSE',
  'shadcn-ui-MIT.txt': 'packages/ui/licenses/shadcn-ui.txt',
  'AI-Elements-copyright.txt': 'packages/ui/licenses/ai-elements.txt',
  'Apache-2.0.txt': 'packages/ui/licenses/Apache-2.0.txt',
  'SOURCES.md': 'packages/ui/THIRD_PARTY.md',
};

/** 只读取实际进入构建图的依赖，不把构建工具或整个工作区依赖误列为网页分发内容。 */
export function dependencyNotices(moduleIds) {
  const packages = new Map();
  for (const id of moduleIds) {
    const file = id.split('?')[0];
    if (!file.replaceAll('\\', '/').includes('/node_modules/') || file.includes('\0')) continue;
    let directory = dirname(file);
    while (directory !== parse(directory).root) {
      const manifest = join(directory, 'package.json');
      if (existsSync(manifest)) {
        const data = JSON.parse(readFileSync(manifest, 'utf8'));
        if (data.name && data.version) {
          packages.set(directory, data);
          break;
        }
      }
      directory = dirname(directory);
    }
  }
  const missing = [];
  const sections = [...packages.entries()]
    .sort(([, a], [, b]) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`))
    .map(([directory, data]) => {
      const texts = [];
      // 依赖可在字体或内嵌第三方目录放置独立许可；保留这些声明，不只读取包根 LICENSE。
      function collect(folder) {
        for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )) {
          if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
            collect(join(folder, entry.name));
          } else if (
            entry.isFile() &&
            /^(licen[cs]e|notice|copying|ofl)([.\-_]|$)/i.test(entry.name)
          ) {
            const path = join(folder, entry.name);
            texts.push(`File: ${relative(directory, path)}\n\n${readFileSync(path, 'utf8')}`);
          }
        }
      }
      collect(directory);
      // 部分 npm 包把完整 MIT 许可放在 README；只接受含版权、授权与免责正文的原文，不接受仅有链接的说明。
      if (!texts.length && data.license === 'MIT') {
        for (const entry of readdirSync(directory).filter((name) =>
          /^readme(?:\.|$)/i.test(name),
        )) {
          const readme = readFileSync(join(directory, entry), 'utf8');
          const sections = readme.split(/(?=^#{1,6} )/m);
          const license = sections.find(
            (section) =>
              /^#{1,6} (?:MIT )?licen[cs]e\b/i.test(section) &&
              /copyright/i.test(section) &&
              /Permission is hereby granted/.test(section) &&
              /The above copyright notice and this permission notice/i.test(section) &&
              /AS IS/.test(section) &&
              /LIABILITY/.test(section),
          );
          if (license) texts.push(`File: ${entry} (license section)\n\n${license}`);
        }
      }
      // 发布包漏带许可时，仅使用按精确版本核查并固定哈希的上游正文；升级依赖必须重新核查。
      if (!texts.length) {
        const supplement = supplements.find(
          (entry) => entry.package === `${data.name}@${data.version}`,
        );
        if (supplement) {
          const text = readFileSync(join(supplementsRoot, supplement.file), 'utf8');
          if (createHash('sha256').update(text).digest('hex') !== supplement.sha256) {
            throw new Error(`补充许可证哈希不匹配：${supplement.package}`);
          }
          texts.push(`Source: ${supplement.source}\n\n${text}`);
        }
      }
      if (!texts.length) missing.push(`${data.name}@${data.version}`);
      return [
        `${data.name}@${data.version}`,
        `License: ${typeof data.license === 'string' ? data.license : JSON.stringify(data.license)}`,
        ...texts,
      ].join('\n\n');
    });
  return { text: sections.join('\n\n====================\n\n'), missing };
}

/** 许可随静态产物发布；不依赖用户跳转到 GitHub 才能取得第三方许可全文。 */
export function licenseAssets() {
  return {
    name: 'archer-license-assets',
    generateBundle() {
      for (const [name, source] of Object.entries(copiedLicenses)) {
        this.emitFile({
          type: 'asset',
          fileName: `licenses/${name}`,
          source: readFileSync(join(workspace, source)),
        });
      }
      const notices = dependencyNotices(this.getModuleIds());
      if (notices.missing.length) {
        this.error(`以下已打包依赖缺少许可正文，需要补齐后发布：${notices.missing.join(', ')}`);
      }
      this.emitFile({ type: 'asset', fileName: 'licenses/dependencies.txt', source: notices.text });
    },
  };
}
