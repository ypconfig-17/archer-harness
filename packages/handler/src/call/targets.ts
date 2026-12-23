/** 将已提交能力引用解析为本次操作，不按名称选择替代实现。 */
import { SANDBOX, TOOL, SKILL } from '@archer/camp';
import {
  ArcherError,
  OperationRejected,
  SkillContentSchema,
  SKILL_CONTENT_MAX_BYTES,
} from '@archer/contracts';
import type {
  Camp,
  CallEffect,
  CapabilityRef,
  OperationContext,
  JsonValue,
  Sandbox,
  ToolMetadata,
} from '@archer/contracts';
import type { EffectTarget } from '../types.js';
export function resolveCall(
  camp: Camp,
  effect: CallEffect,
  resolveSandbox: (ref: CapabilityRef) => Sandbox = (ref) =>
    camp.resolve(ref, SANDBOX).implementation,
): EffectTarget {
  const ref = effect.target;
  if (ref.contractId === TOOL.id) {
    // 参数与授权必须按原实现的声明检查，刷新后的同名声明可能已变更执行类型。
    const { metadata, implementation } = camp.resolve(ref, TOOL);
    // 准入前解析固定沙箱引用。缺失或换版沿用 CALL 的 blocked 处理，不能退回宿主直跑。
    const sandbox = metadata.sandbox ? resolveSandbox(metadata.sandbox) : undefined;
    return {
      ref,
      metadata,
      invoke: sandbox
        ? (input, context) => {
            const workspace = context.workspace && { ...context.workspace };
            const requireWorkspace = () => {
              // 执行端口只在此调用有效，工具不能替换工作区或继续使用已吊销的端口。
              context.signal.throwIfAborted();
              if (!workspace) {
                throw new OperationRejected('Sandbox requires a workspace.', 'PERMISSION_DENIED');
              }
              return workspace;
            };
            return implementation.invoke(input, {
              ...context,
              confine: (command) => sandbox.confine(command, requireWorkspace()),
              ...(sandbox.execute
                ? {
                    sandboxExecute: (request) =>
                      sandbox.execute!({ ...request, signal: context.signal }, requireWorkspace()),
                  }
                : {}),
            });
          }
        : implementation.invoke,
      ...(implementation.recover ? { recover: implementation.recover } : {}),
    };
  }
  if (ref.contractId === SKILL.id) {
    const resolved = camp.resolve(ref, SKILL);
    const metadata: ToolMetadata = {
      description: resolved.metadata.description,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execution: 'read',
    };
    return {
      ref,
      metadata,
      invoke: async (_input: JsonValue, context: OperationContext) => {
        const value = SkillContentSchema.parse(await resolved.implementation.load(context));
        // 正文上限按 UTF-8 内容计量；JSON 转义会放大换行和引号，不能因此拒绝已通过文件校验的技能。
        const encoder = new TextEncoder();
        if (encoder.encode(value.content).length > SKILL_CONTENT_MAX_BYTES) {
          throw new OperationRejected('Skill content exceeds 64 KiB.', 'INVALID_ARGUMENT');
        }
        // 内容 revision 是独立元数据，正文大小不会因是否携带 revision 而改变。
        if (value.revision !== undefined && encoder.encode(value.revision).length > 1024) {
          throw new OperationRejected('Skill content revision exceeds 1 KiB.', 'INVALID_ARGUMENT');
        }
        return value;
      },
    };
  }
  throw new ArcherError('INVALID_ARGUMENT', 'CALL only supports tool invocation or skill loading.');
}
