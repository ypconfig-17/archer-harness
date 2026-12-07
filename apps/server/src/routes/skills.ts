/**
 * Archer Harness — 技能管理与只读预览
 *
 * 预览固定已注册引用；管理操作显式刷新 Camp，不产生 Agent Effect。
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ArcherError } from '@archer/contracts';
import type { Archer } from '@archer/contracts';
import { SKILL, TOOL } from '@archer/camp';
import {
  SKILL_READ_CAPABILITY_ID,
  SKILL_RESOURCE_MAX_BYTES,
  SKILL_RESOURCE_PAGE_BYTES,
} from '@archer/skills';
import type { SkillLibrary } from '../skill-library.js';
import type { AuthHook } from '../auth.js';

const RefParams = z.object({
  providerId: z.string().min(1),
  capabilityId: z.string().min(1),
  revision: z.string().min(1),
});
const ResourceQuery = z.object({ path: z.string().min(1) });
const ResourcePage = z.object({
  output: z.string(),
  path: z.string(),
  revision: z.string(),
  nextOffset: z.int().positive().optional(),
});

export interface SkillRoutesOptions {
  archer: Archer;
  auth: AuthHook;
  library?: SkillLibrary;
}

function registered(camp: Archer['camp'], params: z.infer<typeof RefParams>) {
  const entry = camp
    .list(SKILL)
    .find(
      (item) =>
        item.ref.providerId === params.providerId &&
        item.ref.capabilityId === params.capabilityId &&
        item.ref.revision === params.revision,
    );
  if (!entry) throw new ArcherError('NOT_FOUND', '该技能声明已变化或不再注册，请刷新能力来源。');
  return entry;
}

export function registerSkillRoutes(app: FastifyInstance, options: SkillRoutesOptions): void {
  app.get('/api/skills/library', { preHandler: options.auth }, async () => ({
    canAdd: !!options.library,
  }));
  app.post('/api/skills/refresh', { preHandler: options.auth }, async () => {
    if (!options.library) throw new ArcherError('INVALID_ARGUMENT', '当前宿主未启用技能管理。');
    await options.library.refresh();
    return { activation: 'active' as const };
  });
  app.post('/api/skills/library', { preHandler: options.auth }, async (request) => {
    if (!options.library) throw new ArcherError('INVALID_ARGUMENT', '当前宿主未启用技能管理。');
    const input = z
      .object({ content: z.string().min(1) })
      .strict()
      .parse(request.body);
    return options.library.add(input.content);
  });

  app.get(
    '/api/skills/:providerId/:capabilityId/:revision',
    { preHandler: options.auth },
    async (request) => {
      const params = RefParams.parse(request.params);
      const camp = options.archer.camp;
      const entry = registered(camp, params);
      const { implementation } = camp.resolve(entry.ref, SKILL);
      // HTTP 预览独立于 Agent 生命周期，读取结束前保留 Camp 借用。
      const release = camp.acquire();
      try {
        const value = await implementation.load({ signal: camp.signal });
        return {
          content: value.content,
          ...(value.revision === undefined ? {} : { revision: value.revision }),
        };
      } finally {
        release();
      }
    },
  );

  // 资源预览复用普通 Tool；来源未提供读取工具时明确不可用，不退化为静默空结果。
  app.get(
    '/api/skills/:providerId/:capabilityId/:revision/resource',
    { preHandler: options.auth },
    async (request) => {
      const params = RefParams.parse(request.params);
      const query = ResourceQuery.parse(request.query);
      registered(options.archer.camp, params);
      const reader = options.archer.camp
        .list(TOOL)
        .find(
          (item) =>
            item.ref.providerId === params.providerId &&
            item.ref.capabilityId === SKILL_READ_CAPABILITY_ID,
        );
      if (!reader) throw new ArcherError('NOT_FOUND', '该技能来源不支持资源预览。');
      const { implementation } = options.archer.camp.resolve(reader.ref, TOOL);
      const release = options.archer.camp.acquire();
      try {
        // 模型按页取得有界输入，设置页预览合并同一 revision 的完整资源。
        const pages: string[] = [];
        let offset = 0;
        let revision: string | undefined;
        let resourcePath: string | undefined;
        // 多字节字符不可跨页，一份达到上限的资源可能比整除计算多一页。
        const pageLimit = Math.ceil(SKILL_RESOURCE_MAX_BYTES / (SKILL_RESOURCE_PAGE_BYTES - 3));
        for (let page = 0; page < pageLimit; page++) {
          const result = await implementation.invoke(
            {
              skill: params.capabilityId,
              path: query.path,
              ...(revision === undefined ? {} : { offset, revision }),
            },
            { signal: options.archer.camp.signal },
          );
          const parsed = ResourcePage.safeParse(result);
          if (!parsed.success) {
            throw new ArcherError('INTERNAL', '技能资源读取返回了无法识别的结果。');
          }
          const value = parsed.data;
          if (
            revision !== undefined &&
            (value.revision !== revision || value.path !== resourcePath)
          ) {
            throw new ArcherError('CONFLICT', '技能资源已变更，请重新打开。');
          }
          const end = offset + Buffer.byteLength(value.output, 'utf8');
          if (end > SKILL_RESOURCE_MAX_BYTES)
            throw new ArcherError('INVALID_ARGUMENT', '技能资源超出预览上限。');
          pages.push(value.output);
          if (value.nextOffset === undefined)
            return { content: pages.join(''), path: value.path, revision: value.revision };
          if (value.nextOffset !== end || end <= offset) {
            throw new ArcherError('INTERNAL', '技能资源分页位置无效。');
          }
          offset = end;
          revision = value.revision;
          resourcePath = value.path;
        }
        throw new ArcherError('INTERNAL', '技能资源分页超过上限。');
      } finally {
        release();
      }
    },
  );
}
