/** 沙箱随已提交的 Shell 能力解析，等待审批或来源缺失时均不能启动进程。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { capabilityRef, offer, provider, SANDBOX } from '@archer/camp';
import type { Archer, Provider } from '@archer/contracts';
import { shellProvider } from '@archer/providers';
import { createArcher } from '@archer/runtime';
import { testCamp } from '../helpers/application';
import { toolReply } from '../helpers/inference';

const running: Archer[] = [];
const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((archer) => archer.stop()));
  await Promise.all(workspaces.splice(0).map((cwd) => rm(cwd, { recursive: true, force: true })));
});

function testSandbox(revision: number) {
  // 用固定输出替身观察当前调用是否经过所选后端，无需在测试中启动系统沙箱。
  const confine = vi.fn(() => ({ file: process.execPath, args: ['-p', '"sandboxed"'] }));
  const source = provider(
    'sandbox',
    { local: offer(SANDBOX, { description: 'Test sandbox.' }, { confine }) },
    { identity: { revision } },
  );
  return { source, confine };
}

async function startSandboxAgent(selected: Provider, registered?: Provider) {
  const cwd = await mkdtemp(join(tmpdir(), 'archer-sandbox-agent-'));
  workspaces.push(cwd);
  const sandbox = await capabilityRef(selected, 'local');
  const archer = createArcher({
    camp: testCamp({
      builtins: false,
      providers: [shellProvider({ sandbox }), ...(registered ? [registered] : [])],
      inference: {
        infer: async (effect) => {
          expect(effect.tools?.map(({ target }) => target.providerId)).toEqual(['shell']);
          return effect.messages.some((message) => message.role === 'tool')
            ? { content: 'Done.' }
            : toolReply(effect, 'shell.bash', { command: 'printf host-shell' });
        },
      },
    }),
  });
  running.push(archer);
  await archer.start();
  const workspace = { cwd, access: 'edit' as const };
  const agent = await archer.agents.create({
    id: 'sandboxed',
    instructions: 'Run the command.',
    workspace,
    scope: { allowProviders: ['shell', 'inference'] },
  });
  return { archer, agent, workspace };
}

it('审批后调用持有固定沙箱引用的 Shell，受限工具视图仍使用宿主沙箱', async () => {
  const sandbox = testSandbox(1);
  const { archer, agent, workspace } = await startSandboxAgent(sandbox.source, sandbox.source);
  const turn = await agent.send('Run.', { allowShell: true, commandMode: 'ask' });
  await expect.poll(async () => (await agent.getState()).activeTurn?.pending?.kind).toBe('human');
  expect(sandbox.confine).not.toHaveBeenCalled();
  const pending = (await agent.getState()).activeTurn!.pending!;
  const target = { turnId: turn.turnId, effectId: pending.effectId };
  const token = await archer.agents.issueHumanToken(agent.id, target);
  await archer.agents.reply(agent.id, {
    ...target,
    token: token.token,
    approved: true,
    response: '',
  });
  await agent.wait(turn.turnId);
  expect(sandbox.confine).toHaveBeenCalledExactlyOnceWith(
    { file: '/bin/sh', args: ['-c', 'printf host-shell'] },
    workspace,
  );
  const events = await agent.turns.events(turn.turnId);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'effect.completed',
      data: expect.objectContaining({
        effectType: 'CALL',
        result: expect.objectContaining({ modelContent: expect.stringContaining('sandboxed') }),
      }),
    }),
  );
});

it.each(['缺失', '换版'])('已选沙箱%s时，免逐条确认的命令也进入 blocked', async (mode) => {
  const selected = testSandbox(1);
  const replacement = testSandbox(2);
  const { agent } = await startSandboxAgent(
    selected.source,
    mode === '换版' ? replacement.source : undefined,
  );
  const turn = await agent.send('Run.', { allowShell: true, commandMode: 'full' });
  await expect.poll(async () => (await agent.getState()).execution).toBe('blocked');
  expect(replacement.confine).not.toHaveBeenCalled();
  expect(await agent.turns.events(turn.turnId)).not.toContainEqual(
    expect.objectContaining({
      type: 'effect.started',
      data: expect.objectContaining({ effectType: 'CALL' }),
    }),
  );
});

it('直接托管执行的沙箱后端（如 Windows）通过 sandboxExecute 接收固定工作区与最小环境变量', async () => {
  const execute = vi.fn(async () => ({
    stdout: 'win-sandboxed\n',
    stderr: '',
    exitCode: 0,
    killed: false,
    spawnError: null,
  }));
  const confine = vi.fn(() => {
    throw new Error('should not call confine when execute is provided');
  });
  const source = provider(
    'sandbox',
    { local: offer(SANDBOX, { description: 'Execute sandbox.' }, { confine, execute }) },
    { identity: { revision: 1 } },
  );
  const { archer, agent, workspace } = await startSandboxAgent(source, source);
  const turn = await agent.send('Run.', { allowShell: true, commandMode: 'full' });
  await agent.wait(turn.turnId);
  expect(confine).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      command: 'printf host-shell',
      cwd: expect.any(String),
    }),
    workspace,
  );
  const events = await agent.turns.events(turn.turnId);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'effect.completed',
      data: expect.objectContaining({
        effectType: 'CALL',
        result: expect.objectContaining({ modelContent: expect.stringContaining('win-sandboxed') }),
      }),
    }),
  );
  void archer;
});
