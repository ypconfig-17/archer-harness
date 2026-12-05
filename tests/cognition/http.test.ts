/** 独立直觉实验台 HTTP 路由测试：鉴权、decide / feedback 无状态闭环、基准测试与硬件报告。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createArcher } from '@archer/runtime';
import { ArcherClient } from '@archer/client';
import { CognitionEngine } from '@archer/cognition';
import { NodeFsStorageAdapter } from '@archer/cognition/storage/node';
import { testCamp } from '../helpers/application';
import { buildServer } from '../../apps/server/src/app';

it('直觉实验台路由支持鉴权、懒加载门控 decide、sampleToken feedback 与基准报告', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'archer-cognition-http-'));
  const archer = createArcher({ camp: testCamp({ builtins: false }) });
  const cognition = new CognitionEngine({
    storage: new NodeFsStorageAdapter(join(dir, 'cognition')),
  });
  await archer.start();

  const server = await buildServer({ archer, token: 'admin', cognition });
  const address = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new ArcherClient({ baseUrl: address, token: 'admin' });

  try {
    expect((await server.inject({ method: 'GET', url: '/api/cognition/state' })).statusCode).toBe(
      401,
    );

    const initial = await client.getCognitionState();
    expect(initial.gates).toEqual([]);

    const decision = await client.decideCognition({
      gateId: 'http.demo',
      sessionId: 'http-s1',
      features: { pressure: 0.88, streak: 0.1, ratio: 0.7 },
      text: { userText: '请记住这个偏好' },
    });
    expect(decision.modelVersion).toBe(0);
    expect(decision.sampleToken.length).toBeGreaterThan(10);

    const receipt = await client.feedbackCognition({
      gateId: 'http.demo',
      sampleToken: decision.sampleToken,
      actual: 1,
    });
    expect(receipt.applied).toBe(true);
    expect(receipt.modelVersion).toBe(1);

    const report = await client.benchmarkCognitionGate({
      gateId: 'http.demo',
      samples: 40,
      epochs: 1,
    });
    expect(report.gates.some((g) => g.gateId === 'http.demo')).toBe(true);
    expect(report.markdown).toContain('@archer/cognition 硬件与直觉门控报告');

    const afterReset = await client.resetCognitionGate({ gateId: 'http.demo' });
    const resetGate = afterReset.gates.find((g) => g.gateId === 'http.demo');
    expect(resetGate?.modelVersion).toBe(0);

    const surface = await client.probeCognitionSurface({
      gateId: 'http.demo',
      gridSize: 5,
    });
    expect(surface.scores).toHaveLength(5);

    const inspected = await client.inspectCognitionText({ userText: '记住，以后必须用中文' });
    expect(inspected.hasLexiconMatch).toBe(true);

    const frozenState = await client.freezeCognitionGate({ gateId: 'http.demo', frozen: true });
    expect(frozenState.gates.find((g) => g.gateId === 'http.demo')?.frozen).toBe(true);
  } finally {
    await server.close();
    await archer.stop();
    await cognition.close();
    await rm(dir, { recursive: true, force: true });
  }
});
