/** 第三方服务名单只暴露能用 API Key 接入的目录服务。 */
import { expect, it } from 'vitest';
import { catalogServices } from '@archer/inference-pi';

it('名单包含 DeepSeek 与 OpenCode Go，且标识不重复', () => {
  const services = catalogServices();
  const ids = services.map((service) => service.id);
  expect(ids).toContain('deepseek');
  expect(ids).toContain('opencode-go');
  expect(new Set(ids).size).toBe(ids.length);
  expect(services.every((service) => service.name.length > 0)).toBe(true);
  expect(services.map((service) => service.name)).toEqual(
    services.map((service) => service.name).sort((left, right) => left.localeCompare(right, 'en')),
  );
});
