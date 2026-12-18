/**
 * Archer Handler — 能力资源与作用域生命周期装饰器（withResource）
 *
 * 负责 Camp 能力解析、借用获取、构建带 `assertActive()` 吊销守卫的 `HandlerContext`，
 * 并在退出时中止控制器、吊销所有底层能力端口及释放 Camp 借用。
 * 不直接依赖 `@archer/providers` 或 `@archer/memory`。
 */

import type {
  Camp,
  CapabilityRef,
  FileAccess,
  InferEffect,
  Inference,
  KernelError,
  Sandbox,
  Workspace,
} from '@archer/contracts';
import { ArcherError, assertJsonValue, freezeSnapshot, validateInput } from '@archer/contracts';
import {
  ExecutionSuspended,
  type AgentOperation,
  type Decorator,
  type HandlerOutcome,
} from '@archer/agent';
import { INFERENCE, INFERENCE_PREPARE } from '@archer/camp';
import { resolveCall } from '../call/targets.js';
import { committedHistory } from '../context/history.js';
import type { EffectTarget, HandlerContext } from '../types.js';

interface Preflight extends EffectTarget {
  release: () => void;
}

export interface ResourceEnv {
  /** 沙箱引用在准入前从宿主 Camp 解析，工具裁剪仍由会话 Camp 决定。 */
  readonly resolveSandbox?: (ref: CapabilityRef) => Sandbox;
  readonly delegate?: (
    request: {
      readonly tasks: readonly import('@archer/contracts').DelegateTaskRequest[];
      readonly legacySingle?: boolean;
    },
    parent: import('@archer/contracts').DelegateInput['parent'],
    signal: AbortSignal,
    recovery: boolean,
  ) => Promise<import('@archer/contracts').JsonValue>;
  readonly openFiles?: (workspace: Workspace, signal: AbortSignal) => FileAccess;
  readonly clock: () => number;
  readonly isStopping: () => boolean;
  readonly registerInFlight: (controller: AbortController) => () => void;
  readonly markBlocked: (turnId: string) => void;
  readonly clearBlocked: (turnId: string) => void;
}

export function withResource(camp: Camp, env: ResourceEnv): Decorator<HandlerContext> {
  async function withScope(
    operation: AgentOperation,
    context: HandlerContext | undefined,
    run: (ctx: HandlerContext) => Promise<HandlerOutcome>,
  ) {
    const state = context?.snapshotState;
    const effect = operation.input;
    const turn = state?.turns.get(operation.turnId);
    const existing = turn?.effects.find((item) => item.effectId === operation.id);

    let preflight: Preflight | null = null;
    let preflightError: KernelError | null = null;
    let inference: Inference | undefined;
    let batchTargets: (EffectTarget | null)[] | undefined;
    let batchErrors: (KernelError | null)[] | undefined;
    let batchRelease: (() => void) | undefined;
    let unregisterInFlight: (() => void) | undefined;
    const controller = new AbortController();
    let released = false;

    const releaseOnce = (releaseFn: (() => void) | undefined): void => {
      if (!releaseFn) return;
      releaseFn();
    };

    try {
      try {
        if (effect.type === 'CALL') {
          const target = resolveCall(camp, effect, env.resolveSandbox);
          preflight = { ...target, release: camp.acquire() };
          // 观察恢复沿用已提交的历史参数，不能按当前 Schema 重新裁决原意图；
          // 旧参数的解释由目标能力的 recover 负责，新调用的参数仍在下方严格校验。
          if (!context?.recovering) {
            try {
              validateInput(preflight.metadata.inputSchema, effect.input);
            } catch (error) {
              preflightError = {
                code: 'PROVIDER_ERROR',
                message: error instanceof Error ? error.message : String(error),
              };
            }
          }
        } else if (effect.type === 'CALL_BATCH') {
          batchTargets = [];
          batchErrors = [];
          batchRelease = camp.acquire();
          for (const item of effect.calls) {
            try {
              const target = resolveCall(
                camp,
                { type: 'CALL', target: item.target, input: item.input },
                env.resolveSandbox,
              );
              batchTargets.push(target);
              batchErrors.push(null);
            } catch (error) {
              if (error instanceof ArcherError && error.code === 'CAPABILITY_UNAVAILABLE') {
                env.markBlocked(operation.turnId);
                throw new ExecutionSuspended('stop');
              }
              batchTargets.push(null);
              batchErrors.push({
                code: 'PROVIDER_ERROR',
                message: error instanceof Error ? error.message : String(error),
              });
            }
          }
        } else if (effect.type === 'INFER') {
          const recorded =
            existing?.inferenceRequests.some(
              (request) =>
                request.purpose === 'agent' && request.status === 'completed' && request.result,
            ) ?? false;
          if (!recorded) inference = camp.resolve(effect.target, INFERENCE).implementation;
        }
      } catch (error) {
        if (error instanceof ExecutionSuspended) throw error;
        if (error instanceof ArcherError && error.code === 'CAPABILITY_UNAVAILABLE') {
          env.markBlocked(operation.turnId);
          throw new ExecutionSuspended('stop');
        }
        if (effect.type === 'INFER') throw error;
        preflightError = {
          code: 'PROVIDER_ERROR',
          message: error instanceof Error ? error.message : String(error),
        };
      }

      env.clearBlocked(operation.turnId);

      unregisterInFlight = env.registerInFlight(controller);
      const assertActive = (): void => {
        if (released) {
          throw new ArcherError('CONFLICT', '执行作用域已释放，不能继续调用底层能力');
        }
      };

      const guardTarget = <T extends EffectTarget | null>(target: T): T => {
        if (!target) return target;
        return {
          ...target,
          ...(target.recover
            ? {
                recover: async (
                  input: import('@archer/contracts').JsonValue,
                  ctx: import('@archer/contracts').OperationContext,
                ) => {
                  assertActive();
                  return target.recover!(input, ctx);
                },
              }
            : {}),
          invoke: async (input, ctx) => {
            assertActive();
            return target.invoke(input, ctx);
          },
        } as T;
      };

      const guardFiles = (raw: FileAccess | undefined): FileAccess | undefined => {
        if (!raw) return undefined;
        return {
          inspect: async (path: string) => {
            assertActive();
            return raw.inspect(path);
          },
          list: async (path: string) => {
            assertActive();
            return raw.list(path);
          },
          write: async (path: string, content: string, expectedRevision?: string | null) => {
            assertActive();
            return raw.write(path, content, expectedRevision);
          },
        };
      };

      const workspace = state?.workspace ?? context?.workspace;
      const guardedFiles = guardFiles(
        workspace && env.openFiles ? env.openFiles(workspace, controller.signal) : undefined,
      );

      const historySnap = state ? committedHistory(state) : undefined;
      const resolvedInference = inference;
      const scopedContext: HandlerContext = {
        ...(env.delegate
          ? {
              delegate: (request) => {
                assertActive();
                return env.delegate!(
                  request,
                  { agentId: state!.agentId, turnId: operation.turnId, effectId: operation.id },
                  controller.signal,
                  context?.recovering === true,
                );
              },
            }
          : {}),
        ...(context ?? {}),
        ...(historySnap ? { history: historySnap.history, executionFacts: historySnap.facts } : {}),
        agentId: state?.agentId ?? context?.agentId ?? '',
        turnId: operation.turnId,
        effectId: operation.id,
        tokenBudget: turn?.limits.tokenBudget ?? context?.tokenBudget,
        inferenceHistory:
          turn?.effects.flatMap((item) => item.inferenceRequests) ??
          context?.inferenceHistory ??
          [],
        effectRequests: existing?.inferenceRequests ?? context?.effectRequests ?? [],
        compactions: state?.compactions ?? context?.compactions ?? [],
        executeInference:
          context?.executeInference ??
          (async () => {
            throw new ArcherError('CONFLICT', '缺少模型记账端口');
          }),
        commitCompaction:
          context?.commitCompaction ??
          (async () => {
            throw new ArcherError('CONFLICT', '缺少摘要提交端口');
          }),
        signal: controller.signal,
        now: env.clock,
        inference: resolvedInference
          ? {
              ...resolvedInference,
              infer: async (...args: Parameters<Inference['infer']>) => {
                assertActive();
                return resolvedInference.infer(...args);
              },
              ...(resolvedInference.measure
                ? {
                    measure: (eff: InferEffect) => {
                      assertActive();
                      return resolvedInference.measure!(eff);
                    },
                  }
                : {}),
            }
          : (undefined as unknown as Inference),
        allowShell: turn?.allowShell === true || context?.allowShell === true,
        workspace,
        files: guardedFiles,
        prepare: async (request) => {
          assertActive();
          const { implementation } = camp.resolve(request.ref, INFERENCE_PREPARE);
          const prepFiles = guardFiles(
            workspace && env.openFiles ? env.openFiles(workspace, controller.signal) : undefined,
          );
          const value = await implementation.prepare(structuredClone(request.input), {
            signal: controller.signal,
            workspace,
            inference:
              effect.type === 'INFER'
                ? freezeSnapshot({
                    messages: effect.messages,
                    ...(effect.config ? { config: effect.config } : {}),
                  })
                : undefined,
            files: prepFiles
              ? {
                  ...prepFiles,
                  write: async () => {
                    throw new Error('Read-only preparation cannot write files.');
                  },
                }
              : undefined,
          });
          assertActive();
          assertJsonValue(value, 'Preparation result');
          return freezeSnapshot(value);
        },
        target: guardTarget(preflight),
        targetError: preflightError,
        ...(batchTargets ? { batchTargets: batchTargets.map((item) => guardTarget(item)) } : {}),
        ...(batchErrors ? { batchErrors } : {}),
        isStopping: env.isStopping,
      };

      return await run(scopedContext);
    } finally {
      // 无论预检、上下文构造还是执行阶段抛出异常，均只释放一次 Camp 借用并吊销全部能力端口。
      released = true;
      if (!controller.signal.aborted) controller.abort();
      const preflightRelease = preflight?.release;
      preflight = null;
      releaseOnce(preflightRelease);
      const batchRel = batchRelease;
      batchRelease = undefined;
      releaseOnce(batchRel);
      const unregister = unregisterInFlight;
      unregisterInFlight = undefined;
      unregister?.();
    }
  }

  return (next) => ({
    infer: (operation, context) =>
      withScope(operation, context, (ctx) => next.infer(operation, ctx)),
    call: (operation, context) => withScope(operation, context, (ctx) => next.call(operation, ctx)),
  });
}
