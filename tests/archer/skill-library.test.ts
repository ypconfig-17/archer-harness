/** 宿主新增包显式发布，失败保留旧声明且支持重试。 */
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSkillLibrary } from '../../apps/server/src/skill-library';
import { buildServer } from '../../apps/server/src/app';
import { createArcher } from '@archer/runtime';
import { skillsProvider } from '@archer/skills';
import { createCamp, provider, offer, INFERENCE, JOURNAL, SKILL } from '@archer/camp';
import { MemoryAgentJournal } from '@archer/storage';

const document = '---\nname: review\ndescription: Review changes.\n---\n\nCheck correctness.\n';

it('新增必须鉴权，并发重名仅成功一次，新技能立即发布且可加载', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'archer-library-'));
  const roots = [{ source: 'archer', directory }];
  const seenTools: string[][] = [];
  const camp = await createCamp({
    providers: [
      { id: 'skills', create: () => skillsProvider({ roots }) },
      provider('journal', {
        agents: offer(JOURNAL, { description: 'Journal' }, new MemoryAgentJournal()),
      }),
      provider('ai', {
        model: offer(
          INFERENCE,
          { description: 'Model' },
          {
            infer: async (effect) => {
              seenTools.push((effect.tools ?? []).map((tool) => tool.name));
              return { content: 'Done' };
            },
          },
        ),
      }),
    ],
  });
  const archer = createArcher({ camp });
  await archer.start();
  const agent = await archer.agents.create({ id: 'existing', instructions: 'Coordinate.' });
  await agent.prompt('Before adding skills');
  expect(seenTools.at(-1)).not.toContain('load_review');
  const server = await buildServer({
    archer,
    token: 'admin',
    skillLibrary: createSkillLibrary(roots, () => camp.refreshProvider('skills')),
  });
  try {
    const request = {
      method: 'POST' as const,
      url: '/api/skills/library',
      payload: { content: document },
    };
    expect((await server.inject(request)).statusCode).toBe(401);
    const responses = await Promise.all([
      server.inject({ ...request, headers: { authorization: 'Bearer admin' } }),
      server.inject({ ...request, headers: { authorization: 'Bearer admin' } }),
    ]);
    expect(responses.map((item) => item.statusCode).sort()).toEqual([200, 409]);
    expect(responses.find((item) => item.statusCode === 200)!.json()).toMatchObject({
      name: 'review',
      activation: 'active',
    });
    expect(await readFile(join(directory, 'review', 'SKILL.md'), 'utf8')).toBe(document);
    await agent.prompt('Use the new skill');
    expect(seenTools.at(-1)).toContain('load_review');
    const entry = camp.list(SKILL).find((item) => item.ref.capabilityId === 'review')!;
    expect(entry).toBeDefined();
    expect(
      await camp.resolve(entry.ref, SKILL).implementation.load({ signal: camp.signal }),
    ).toMatchObject({ content: expect.stringContaining('Check correctness.') });
    expect((await server.inject({ method: 'POST', url: '/api/skills/refresh' })).statusCode).toBe(
      401,
    );
    // 外部文件损坏时候选不得替换当前实例；修复后显式刷新即可重新发布。
    await mkdir(join(directory, 'broken'));
    await writeFile(join(directory, 'broken', 'SKILL.md'), 'invalid');
    const refresh = () =>
      server.inject({
        method: 'POST',
        url: '/api/skills/refresh',
        headers: { authorization: 'Bearer admin' },
      });
    expect((await refresh()).statusCode).toBeGreaterThanOrEqual(400);
    expect(camp.list(SKILL).map((item) => item.ref)).toEqual([entry.ref]);
    await writeFile(
      join(directory, 'broken', 'SKILL.md'),
      document.replace('name: review', 'name: inspect'),
    );
    expect((await refresh()).statusCode).toBe(200);
    expect(
      camp
        .list(SKILL)
        .map((item) => item.ref.capabilityId)
        .sort(),
    ).toEqual(['broken', 'review']);
  } finally {
    await server.close();
    await archer.stop();
    await camp.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('拒绝非法名称、超限和保留名称，校验失败不写磁盘', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'archer-library-invalid-'));
  try {
    const library = createSkillLibrary([{ source: 'archer', directory }], async () => {});
    await expect(
      library.add(document.replace('name: review', 'name: ../escape')),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(library.add(document + 'x'.repeat(65536))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      library.add(document.replace('name: review', 'name: read-resource')),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('保存后发布失败保留文件，重试只刷新，不重复创建', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'archer-library-retry-'));
  let broken = true;
  let attempts = 0;
  const library = createSkillLibrary([{ source: 'archer', directory }], async () => {
    attempts += 1;
    if (broken) throw new Error('候选校验失败');
  });
  try {
    expect(await library.add(document)).toMatchObject({
      activation: 'refresh-failed',
      error: '候选校验失败',
    });
    expect(await readFile(join(directory, 'review', 'SKILL.md'), 'utf8')).toBe(document);
    broken = false;
    await library.refresh();
    expect(attempts).toBe(2);
    await expect(library.add(document)).rejects.toMatchObject({ code: 'CONFLICT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
