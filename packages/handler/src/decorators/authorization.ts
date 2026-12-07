/** 独立的执行授权装饰器：校验固定目标、Shell 权限、Schema 与已批准参数防篡改。 */
import type { Decorator } from '@archer/agent';
import { canonicalJson } from '@archer/contracts';
import { authorizeEffect } from '../call/authorization.js';
import type { HandlerContext } from '../types.js';

export function withAuthorization(): Decorator<HandlerContext> {
  return (next) => ({
    infer: (operation, context) => next.infer(operation, context),
    async call(operation, context) {
      if (!context) {
        return {
          status: 'failed',
          error: { code: 'CONFLICT', message: 'Authorization requires ExecutionContext.' },
        };
      }
      const { input } = operation;
      const admitted = context.admittedEffect;
      if (
        admitted?.type === 'CALL' &&
        input.type === 'CALL' &&
        (context.commandApproved === true || context.target?.metadata.execution === 'shell') &&
        (canonicalJson(admitted.target) !== canonicalJson(input.target) ||
          admitted.interaction !== input.interaction ||
          canonicalJson(admitted.input) !== canonicalJson(input.input))
      ) {
        return {
          status: 'failed',
          error: { code: 'PERMISSION_DENIED', message: 'Approved call parameters were tampered.' },
        };
      }

      const rejection = authorizeEffect(input, context);
      if (rejection) return rejection;
      return next.call(operation, context);
    },
  });
}
