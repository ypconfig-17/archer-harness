/** 独立直觉实验台路由：支持门控快照查询、无状态 decide / feedback、基准测试与硬件资源报告。 */
import type { FastifyInstance } from 'fastify';
import type { CognitionEngine } from '@archer/cognition';
import {
  ArcherError,
  CognitionBenchmarkInputSchema,
  CognitionDecideInputSchema,
  CognitionFeedbackInputSchema,
  CognitionGateFreezeInputSchema,
  CognitionGateResetInputSchema,
  CognitionSurfaceProbeInputSchema,
  CognitionTextInputSchema,
  type CognitionLabState,
} from '@archer/contracts';
import type { AuthHook } from '../auth.js';

export function registerCognitionRoutes(
  app: FastifyInstance,
  options: {
    auth: AuthHook;
    cognition?: CognitionEngine;
  },
): void {
  const requireCognition = (): CognitionEngine => {
    if (!options.cognition) {
      throw new ArcherError('CAPABILITY_UNAVAILABLE', '当前服务未启用直觉实验台。');
    }
    return options.cognition;
  };

  const buildState = async (engine: CognitionEngine): Promise<CognitionLabState> => {
    const gates = await engine.snapshots();
    const hardware = await engine.hardware();
    return {
      gates,
      hardware,
    };
  };

  app.get('/api/cognition/state', { preHandler: options.auth }, async () => {
    return buildState(requireCognition());
  });

  app.post('/api/cognition/decide', { preHandler: options.auth }, async (request) => {
    const input = CognitionDecideInputSchema.parse(request.body);
    return requireCognition().decide(input);
  });

  app.post('/api/cognition/feedback', { preHandler: options.auth }, async (request) => {
    const input = CognitionFeedbackInputSchema.parse(request.body);
    return requireCognition().feedback(input);
  });

  app.post('/api/cognition/benchmark', { preHandler: options.auth }, async (request) => {
    const input = CognitionBenchmarkInputSchema.parse(request.body);
    return requireCognition().runBenchmark({
      gateId: input.gateId,
      iterations: input.samples,
    });
  });

  app.post('/api/cognition/report', { preHandler: options.auth }, async () => {
    return requireCognition().report();
  });

  app.post('/api/cognition/reset', { preHandler: options.auth }, async (request) => {
    const input = CognitionGateResetInputSchema.parse(request.body);
    const engine = requireCognition();
    await engine.resetGate(input.gateId);
    return buildState(engine);
  });

  app.post('/api/cognition/freeze', { preHandler: options.auth }, async (request) => {
    const input = CognitionGateFreezeInputSchema.parse(request.body);
    const engine = requireCognition();
    await engine.setGateFrozen(input.gateId, input.frozen);
    return buildState(engine);
  });

  app.post('/api/cognition/surface', { preHandler: options.auth }, async (request) => {
    const input = CognitionSurfaceProbeInputSchema.parse(request.body);
    return requireCognition().probeSurface(input);
  });

  app.post('/api/cognition/inspect-text', { preHandler: options.auth }, async (request) => {
    const text = request.body ? CognitionTextInputSchema.parse(request.body) : undefined;
    return requireCognition().inspectText(text);
  });
}
