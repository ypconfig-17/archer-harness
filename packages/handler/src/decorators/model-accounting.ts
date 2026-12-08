/**
 * Archer Handler — 物理模型请求与摘要采纳记账装饰器（withModelAccounting）
 *
 * 为 `INFER` 注入 `executeInference` 与 `commitCompaction` 事务端口，
 * 确保每次摘要和正式推理请求都先提交 `inference.requested`，响应后再提交 `inference.responded`。
 */

import { channel } from 'node:diagnostics_channel';
import { createHash } from 'node:crypto';
import type { InferEffect, InferResult } from '@archer/contracts';
import { ArcherError, canonicalJson } from '@archer/contracts';
import { DraftBuilder, type Decorator } from '@archer/agent';
import { locateEffectInState, type SessionStore } from '../ports/session-store.js';
import { ExecutionCommitError, type HandlerContext } from '../types.js';

export interface ModelAccountingEnv {
  /** Runtime 在共享原子准入内核实亲属预算并提交请求事实；不包围物理模型 I/O。 */
  readonly admitRequest?: (
    agentId: string,
    turnId: string,
    commit: () => Promise<void>,
  ) => Promise<void>;
  readonly clock: () => number;
  readonly isStopping: () => boolean;
}

export function withModelAccounting(
  store: SessionStore,
  env: ModelAccountingEnv,
): Decorator<HandlerContext> {
  return (next) => ({
    async infer(operation, context) {
      if (!context) return next.infer(operation, context);
      const assertActive = () => {
        if (context.signal.aborted || env.isStopping()) {
          throw new ArcherError('CONFLICT', '执行作用域已中止，不能继续提交模型请求');
        }
      };

      const executeInference = async (
        request: InferEffect,
        purpose: 'agent' | 'compaction',
        execute: () => Promise<InferResult>,
      ) => {
        assertActive();
        const commitFact = async (build: (builder: DraftBuilder, now: number) => void) => {
          try {
            await store.transact((state, { now }) => {
              const builder = new DraftBuilder(state);
              build(builder, now);
              return { kind: 'commit', decision: builder.finish(), result: undefined };
            });
          } catch (error) {
            throw new ExecutionCommitError(error);
          }
        };

        let requestId = '';
        const commitRequest = () =>
          commitFact((builder, now) => {
            const located = locateEffectInState(builder.state, operation.id);
            if (
              !located ||
              located.effect.status !== 'started' ||
              env.isStopping() ||
              context.signal.aborted
            ) {
              throw new Error('模型请求已失效');
            }
            requestId = `${operation.id}:request:${located.effect.inferenceRequests.length + 1}`;
            builder.turn(operation.turnId, {
              type: 'inference.requested',
              data: { effectId: operation.id, requestId, purpose, request, requestedAt: now },
            });
          });

        if (env.admitRequest)
          await env.admitRequest(context.agentId, operation.turnId, commitRequest);
        else await commitRequest();

        const diagnostics = channel('archer.stream');
        if (diagnostics.hasSubscribers) {
          diagnostics.publish({
            stage: 'Request',
            agentId: context.agentId,
            effectId: operation.id,
            requestId,
            purpose,
            responseId: createHash('sha256')
              .update(canonicalJson(JSON.parse(JSON.stringify(request))))
              .digest('hex')
              .slice(0, 16),
            messageCount: request.messages.length,
            toolCount: request.tools?.length ?? 0,
          });
        }

        let result: InferResult;
        try {
          result = await execute();
        } catch (error) {
          await commitFact((builder, now) => {
            builder.turn(operation.turnId, {
              type: 'inference.request.failed',
              data: {
                effectId: operation.id,
                requestId,
                error: {
                  code: error instanceof ArcherError ? error.code : 'PROVIDER_ERROR',
                  message: error instanceof Error ? error.message : String(error),
                },
                failedAt: now,
              },
            });
          });
          throw error;
        }

        await commitFact((builder, now) => {
          builder.turn(operation.turnId, {
            type: 'inference.responded',
            data: { effectId: operation.id, requestId, result, respondedAt: now },
          });
        });

        const latest = await store.snapshot();
        const attempt = locateEffectInState(latest.state, operation.id)!.effect.attempt;
        return {
          requestId,
          attempt,
          purpose,
          request,
          status: 'completed' as const,
          result,
        };
      };

      const commitCompaction = async (requestId: string, coveredMessageCount: number) => {
        assertActive();
        try {
          return await store.transact((state, { now }) => {
            if (env.isStopping() || context.signal.aborted) {
              throw new ArcherError('CONFLICT', '摘要准备已失效');
            }
            const effect = locateEffectInState(state, operation.id)?.effect;
            const request = effect?.inferenceRequests.find((item) => item.requestId === requestId);
            if (!request?.result) throw new ArcherError('CONFLICT', '摘要响应尚未确认');
            const existing = state.compactions.find((item) => item.requestId === requestId);
            if (existing) return { kind: 'abort', result: existing };

            const builder = new DraftBuilder(state);
            builder.turn(operation.turnId, {
              type: 'context.compacted',
              data: {
                effectId: operation.id,
                requestId,
                coveredMessageCount,
                summary: request.result.content,
                compactedAt: now,
              },
            });
            const decision = builder.finish();
            return {
              kind: 'commit',
              decision,
              result: decision.state.compactions.at(-1)!,
            };
          });
        } catch (error) {
          if (error instanceof ArcherError && error.code === 'CONFLICT') throw error;
          throw new ExecutionCommitError(error);
        }
      };

      return next.infer(operation, {
        ...context,
        executeInference,
        commitCompaction,
      });
    },
    call: (operation, context) => next.call(operation, context),
  });
}
