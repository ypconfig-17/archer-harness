import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { dependencyNotices, licenseAssets } from '../../apps/ui-docs/scripts/license-assets.mjs';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function dependency() {
  const directory = mkdtempSync(join(tmpdir(), 'archer-license-'));
  directories.push(directory);
  const root = join(directory, 'node_modules', 'sample');
  mkdirSync(join(root, 'fonts'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'sample', version: '1.0.0', license: 'MIT' }),
  );
  return root;
}

it('发布声明保留包版本、NOTICE 和嵌套字体许可，重复模块只收集一次', () => {
  const root = dependency();
  writeFileSync(join(root, 'LICENSE'), 'Copyright sample author');
  writeFileSync(join(root, 'NOTICE'), 'Required upstream attribution');
  writeFileSync(join(root, 'fonts', 'OFL.txt'), 'Font copyright and license');
  const result = dependencyNotices([
    join(root, 'a.js'),
    `${join(root, 'b.js')}?raw`,
    '/workspace/app.ts',
  ]);
  expect(result.missing).toEqual([]);
  expect(result.text.match(/sample@1.0.0/g)).toHaveLength(1);
  expect(result.text).toContain('Copyright sample author');
  expect(result.text).toContain('Required upstream attribution');
  expect(result.text).toContain('Font copyright and license');
});

it('只有 license 元数据而缺少正文时阻止发布', () => {
  const root = dependency();
  const id = join(root, 'a.js');
  expect(dependencyNotices([id]).missing).toEqual(['sample@1.0.0']);
  expect(() =>
    licenseAssets().generateBundle.call({
      getModuleIds: () => [id],
      emitFile() {},
      error(message: string) {
        throw new Error(message);
      },
    }),
  ).toThrow('sample@1.0.0');
});

it('README 中的完整许可可以分发，仅有许可链接仍视为缺失', () => {
  const root = dependency();
  const path = join(root, 'README.md');
  writeFileSync(path, '# License\n[MIT](https://example.com/LICENSE)\n');
  expect(dependencyNotices([join(root, 'a.js')]).missing).toEqual(['sample@1.0.0']);
  writeFileSync(
    path,
    '# MIT license\n' + readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8'),
  );
  const result = dependencyNotices([join(root, 'a.js')]);
  expect(result.missing).toEqual([]);
  expect(result.text).toContain('Archer Harness contributors');
});

it('缺失正文的补充只匹配已核查的精确包版本', () => {
  const root = dependency();
  const manifest = join(root, 'package.json');
  writeFileSync(
    manifest,
    JSON.stringify({ name: 'remark-math', version: '6.0.0', license: 'MIT' }),
  );
  const checked = dependencyNotices([join(root, 'a.js')]);
  expect(checked.missing).toEqual([]);
  expect(checked.text).toContain('d5d0660b150810a535bbb07eac6cc96a4510aa24');
  writeFileSync(
    manifest,
    JSON.stringify({ name: 'remark-math', version: '6.0.1', license: 'MIT' }),
  );
  expect(dependencyNotices([join(root, 'a.js')]).missing).toEqual(['remark-math@6.0.1']);
});
