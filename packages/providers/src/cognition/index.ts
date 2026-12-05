/** 认知直觉 Provider：通过 Camp 暴露一等公民 COGNITION 契约（decide / feedback / snapshots），不向 LLM 暴露任何 Tool。 */
import { createHash } from 'node:crypto';
import { COGNITION, offer, provider } from '@archer/camp';
import { OperationRejected } from '@archer/contracts';
import { CognitionEngine } from '@archer/cognition';
import { NodeFsStorageAdapter } from '@archer/cognition/storage/node';

export interface CognitionProviderOptions {
  /** 可选：注入外部共享引擎实例；不传则按目录自动创建 */
  engine?: CognitionEngine;
  /** 持久化绝对路径（未传 engine 且未传 directory 时退化为纯内存模式） */
  directory?: string;
  /** 允许控制平面执行反馈学习（默认开启） */
  allowFeedback?: boolean;
}

export function cognitionProvider(options: CognitionProviderOptions = {}, id = 'cognition') {
  const ownsEngine = !options.engine;
  let engine: CognitionEngine | null = options.engine ?? null;

  const ensureEngine = (): CognitionEngine => {
    if (!engine) {
      engine = new CognitionEngine({
        ...(options.directory ? { storage: new NodeFsStorageAdapter(options.directory) } : {}),
      });
    }
    return engine;
  };

  const configRevision = createHash('sha256')
    .update(
      JSON.stringify({
        directory: options.directory ?? 'memory',
        allowFeedback: options.allowFeedback ?? true,
      }),
    )
    .digest('hex');

  return provider(
    id,
    {
      cognition: offer(
        COGNITION,
        {
          description: '零业务耦合的微网直觉引擎（decide / feedback / snapshots），仅限控制平面调用。',
          backend: 'tfjs-core-cpu',
        },
        {
          decide: async (input) => ensureEngine().decide(input),
          feedback: async (input) => {
            if (options.allowFeedback === false) {
              throw new OperationRejected(
                'Cognition feedback is disabled by host configuration.',
                'REJECTED',
              );
            }
            return ensureEngine().feedback(input);
          },
          snapshots: async () => ensureEngine().snapshots(),
          closeSession: async (sessionId) => ensureEngine().closeSession(sessionId),
        },
      ),
    },
    {
      identity: {
        source: '@archer/providers/cognition',
        revision: configRevision,
      },
      open: async () => {
        ensureEngine();
      },
      close: async () => {
        if (ownsEngine && engine) {
          await engine.close();
          engine = null;
        }
      },
    },
  );
}
