import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

test('macOS 发布凭据缺失时明确拒绝打包', () => {
  const script = fileURLToPath(
    new URL('../../apps/desktop/scripts/package-app.mjs', import.meta.url),
  );
  const result = spawnSync(process.execPath, [script, '--mac'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CSC_LINK: '',
      APPLE_ID: '',
      APPLE_APP_SPECIFIC_PASSWORD: '',
      APPLE_TEAM_ID: '',
    },
  });

  expect(result.status).toBe(1);
  const expectedMessage =
    process.platform === 'darwin'
      ? '缺少 macOS 发布凭据：CSC_LINK, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID。'
      : 'macOS 发布包必须在 macOS 上签名和公证。';
  expect(result.stderr).toContain(expectedMessage);
});
