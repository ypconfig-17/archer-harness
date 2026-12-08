/** Agent 能力范围（CampScopePolicy）统一装配、持久化恢复与本地/远程契约兼容测试。 */
import { afterEach, describe, expect, it } from 'vitest';
import { defaultContextProfile, type AgentEvent, type Archer, type Inference } from '@archer/contracts';
import {
  createCamp,
  INFERENCE,
  INFERENCE_PREPARE,
  JOURNAL,
  offer,
  provider,
  skill,
  tool,
} from '@archer/camp';
import { createArcher } from '@archer/runtime';
import { MemoryAgentJournal } from '@archer/storage';
import { ArcherClient } from '@archer/client';
import { buildServer } from '../../apps/server/src/app.js';
import { createModelSettings } from '../../apps/server/src/model-settings.js';
import { RecoveryRecords } from '../../apps/server/src/recovery-records.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const running: Archer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Agent 能力范围（scope）统一运行环境装配', () => {
  it('同容器内不同 Agent 拥有独立能力视图，且未授权准备项与工具不可发现、不可解析、不可执行', async () => {
    const journal = new MemoryAgentJournal();
    const seenTools = new Map<string, string[]>();
    const writeCalls: string[] = [];
    const shellCalls: string[] = [];
    const prepCalls: string[] = [];
    let closedCount = 0;

    const inference: Inference = {
      infer: async (effect) => {
        const agentHint = effect.messages.find((m) => m.role === 'system')?.content ?? '';
        const tools = (effect.tools ?? []).map((t) => t.name);
        if (agentHint.includes('FULL_AGENT')) {
          seenTools.set('full', tools);
          if (!effect.messages.some((m) => m.role === 'tool')) {
            return {
              content: '',
              stopReason: 'toolUse',
              toolCalls: [{ id: 'w-1', name: 'fs_write', input: { path: 'a.txt' } }],
            };
          }
          return { content: 'full done' };
        }
        if (agentHint.includes('REVIEW_AGENT')) {
          seenTools.set('reviewer', tools);
          // 即使模型尝试幻觉调用未授权的写工具或 Shell，Handler 也会在 Camp.resolve 边界拒绝。
          if (!effect.messages.some((m) => m.role === 'tool')) {
            return {
              content: '',
              stopReason: 'toolUse',
              toolCalls: [{ id: 'r-1', name: 'fs_read', input: { path: 'a.txt' } }],
            };
          }
          return { content: 'reviewer done' };
        }
        seenTools.set('strict', tools);
        return { content: 'strict done' };
      },
    };

    const camp = await createCamp({
      providers: [
        provider('fs', {
          read: tool({
            description: 'Read file.',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
            execution: 'read',
            invoke: async (input) => `read:${(input as { path?: string }).path ?? ''}`,
          }),
          write: tool({
            description: 'Write file.',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
            execution: 'write',
            invoke: async (input) => {
              writeCalls.push(String((input as { path?: string }).path ?? ''));
              return 'written';
            },
          }),
        }),
        provider('sh', {
          exec: tool({
            description: 'Run shell.',
            inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
            execution: 'shell',
            invoke: async (input) => {
              shellCalls.push(String((input as { command?: string }).command ?? ''));
              return 'ran';
            },
          }),
        }),
        provider('guide', {
          review: skill({
            name: 'review-guide',
            description: 'Review guide.',
            load: async () => ({ content: 'Guide body' }),
          }),
        }),
        provider('memory', {
          recall: offer(
            INFERENCE_PREPARE,
            { description: 'Memory recall', input: { q: 'all' } },
            {
              prepare: async () => {
                prepCalls.push('memory');
                return { note: 'mem' };
              },
            },
          ),
        }),
        provider('journal', { agents: offer(JOURNAL, { description: 'Journal' }, journal) }),
        provider('ai', { model: offer(INFERENCE, { description: 'Model' }, inference) }),
      ],
    });
    const origClose = camp.close.bind(camp);
    camp.close = async () => {
      closedCount += 1;
      await origClose();
    };

    const prepRef = camp.list(INFERENCE_PREPARE)[0]!.ref;
    const app = createArcher({ camp, preparations: [prepRef] });
    running.push(app);
    await app.start();

    const full = await app.agents.create({ id: 'full', instructions: 'FULL_AGENT' });
    const reviewer = await app.agents.create({
      id: 'reviewer',
      instructions: 'REVIEW_AGENT',
      scope: { readOnlyTools: true, hideSkills: true },
    });
    const strict = await app.agents.create({
      id: 'strict',
      instructions: 'STRICT_AGENT',
      scope: { allowProviders: ['ai', 'fs'], readOnlyTools: true },
    });

    // 并发运行三个不同能力边界的 Agent
    await Promise.all([
      full.prompt('go', { allowShell: true }),
      reviewer.prompt('go', { allowShell: true }),
      strict.prompt('go'),
    ]);

    expect(seenTools.get('full')).toEqual(['fs_read', 'fs_write', 'sh_exec', 'load_review_guide']);
    expect(seenTools.get('reviewer')).toEqual(['fs_read']);
    expect(seenTools.get('strict')).toEqual(['fs_read']);
    expect(writeCalls).toEqual(['a.txt']);
    expect(shellCalls).toEqual([]);
    // full 与 reviewer 各经历 2 次推理（含工具结果回传）共触发 4 次，strict 排除了 memory 不应触发
    expect(prepCalls).toEqual(['memory', 'memory', 'memory', 'memory']);

    // 删除单个受限 Agent 不得关闭共享 Camp/Provider
    await app.agents.remove('reviewer');
    expect(closedCount).toBe(0);
    await full.prompt('second run');
    expect((await full.getState()).messages.at(-1)?.content).toBe('full done');
  });

  it('幂等创建、冲突校验、旧格式日志兼容加载与重启后能力边界重建', async () => {
    const journal = new MemoryAgentJournal();

    // 预先写入一条不含 scope 字段的旧版 agent.created 事实，验证向后兼容。
    await journal.append({
      agentId: 'legacy-agent',
      expectedSeq: 0,
      drafts: [
        {
          scope: 'agent',
          event: {
            type: 'agent.created',
            data: {
              id: 'legacy-agent',
              instructions: 'LEGACY',
              inference: { contextProfile: defaultContextProfile() },
              capabilityFormat: 'provider',
              createKey: `{"inference":{"contextProfile":${JSON.stringify(defaultContextProfile())}},"instructions":"LEGACY"}`,
              policyId: 'function-call',
              createdAt: 1,
            },
          },
        } as AgentEvent['fact'],
      ],
    });

    const seenAfterRestart: string[][] = [];
    const makeCamp = () =>
      createCamp({
        providers: [
          provider('fs', {
            read: tool({
              description: 'Read.',
              inputSchema: { type: 'object', properties: {} },
              execution: 'read',
              invoke: async () => 'ok',
            }),
            write: tool({
              description: 'Write.',
              inputSchema: { type: 'object', properties: {} },
              execution: 'write',
              invoke: async () => 'ok',
            }),
          }),
          provider('journal', { agents: offer(JOURNAL, { description: 'Journal' }, journal) }),
          provider('ai', {
            model: offer(
              INFERENCE,
              { description: 'Model' },
              {
                infer: async (effect) => {
                  seenAfterRestart.push((effect.tools ?? []).map((t) => t.name));
                  return { content: 'ok' };
                },
              },
            ),
          }),
        ],
      });

    const camp1 = await makeCamp();
    const app1 = createArcher({ camp: camp1 });
    await app1.start();

    // 旧会话兼容加载成功
    const legacy = await app1.agents.get('legacy-agent');
    expect(legacy).not.toBeNull();
    expect((await legacy!.getState()).scope).toBeUndefined();

    // 幂等创建与不同 scope 冲突
    const scoped1 = await app1.agents.create({
      id: 'scoped-agent',
      instructions: 'SCOPED',
      scope: { readOnlyTools: true },
    });
    const scopedSame = await app1.agents.create({
      id: 'scoped-agent',
      instructions: 'SCOPED',
      scope: { readOnlyTools: true },
    });
    expect(scopedSame.id).toBe(scoped1.id);
    await expect(
      app1.agents.create({
        id: 'scoped-agent',
        instructions: 'SCOPED',
        scope: { readOnlyTools: false },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      app1.agents.create({
        id: 'scoped-agent',
        instructions: 'SCOPED',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await app1.stop();
    await camp1.close();

    // 使用新 Archer 实例从持久化 Journal 恢复，验证 scope 边界依然生效
    const camp2 = await makeCamp();
    const app2 = createArcher({ camp: camp2 });
    running.push(app2);
    await app2.start();

    const restoredScoped = await app2.agents.get('scoped-agent');
    const restoredLegacy = await app2.agents.get('legacy-agent');
    expect((await restoredScoped!.getState()).scope).toEqual({ readOnlyTools: true });
    await restoredScoped!.prompt('check');
    await restoredLegacy!.prompt('check');
    expect(seenAfterRestart).toEqual([['fs_read'], ['fs_read', 'fs_write']]);
    await app2.stop();
    await camp2.close();
  });

  it('Provider 刷新后受限 Agent 仍然遵守能力范围，且兼容远程 ArcherClient 契约', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'archer-scope-'));
    tempDirs.push(dir);
    let version = 1;
    const seenTools: string[][] = [];

    const camp = await createCamp({
      providers: [
        {
          id: 'fs',
          create: () => {
            const currentVersion = version;
            return provider(
              'fs',
              {
                read: tool({
                  description: `Read v${currentVersion}`,
                  inputSchema: { type: 'object', properties: {} },
                  execution: 'read',
                  invoke: async () => `v${currentVersion}`,
                }),
                write: tool({
                  description: `Write v${currentVersion}`,
                  inputSchema: { type: 'object', properties: {} },
                  execution: 'write',
                  invoke: async () => 'write',
                }),
              },
              { identity: { version: currentVersion } },
            );
          },
        },
        provider('journal', {
          agents: offer(JOURNAL, { description: 'Journal' }, new MemoryAgentJournal()),
        }),
        provider('ai', {
          model: offer(
            INFERENCE,
            { description: 'Model' },
            {
              infer: async (effect) => {
                seenTools.push((effect.tools ?? []).map((t) => t.name));
                return { content: 'remote ok' };
              },
            },
          ),
        }),
      ],
    });

    const app = createArcher({ camp });
    running.push(app);
    await app.start();

    const modelSettings = await createModelSettings(path.join(dir, 'model-settings.json'));
    const server = await buildServer({
      archer: app,
      memoryProviderId: 'memory',
      modelSettings,
      recoveryRecords: new RecoveryRecords(dir),
      skillLibrary: { canAdd: false, add: async () => ({ name: '', path: '', activation: 'active' }) },
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    try {
      const client = new ArcherClient({ baseUrl });
      const remote = await client.create({
        id: 'remote-reviewer',
        instructions: 'REMOTE_REVIEW',
        scope: { readOnlyTools: true },
      });
      expect((await remote.getState()).scope).toEqual({ readOnlyTools: true });

      // 刷新 Provider 到 v2 后，受限远程 Agent 仍然只能看到 fs_read
      version = 2;
      await camp.refreshProvider('fs');
      await remote.prompt('check after refresh');
      expect(seenTools).toEqual([['fs_read']]);
    } finally {
      await server.close();
      await app.stop();
      await camp.close();
    }
  });
});
