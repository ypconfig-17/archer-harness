/**
 * Archer Runtime — 认知门控服务（CognitionGateService）
 *
 * 在 camp.acquire() 保护期内动态解析 COGNITION 契约（天然兼容 refreshProvider 热刷新），
 * 统一托管 Shadow（冷启动影子期）/ Auto（达标转正）/ Fallback（未挂载或异常静默降级）策略，
 * 并通过独立 diagnostics_channel 发布观测事件，绝不写入 AgentJournal。
 */

import { channel } from 'node:diagnostics_channel';
import { COGNITION } from '@archer/camp';
import { ArcherError, type Camp, type CapabilityRef, type CognitionCapability } from '@archer/contracts';
import type {
  CognitionDecisionSource,
  CognitionGateDecideInput,
  CognitionGateDecision,
  CognitionGateFeedbackInput,
  CognitionGateFeedbackReceipt,
  CognitionGatePort,
} from '@archer/handler';

export const cognitionDiagnosticsChannel = channel('archer:cognition');

export type CognitionGateMode = 'auto' | 'shadow' | 'fallback';

export interface CognitionGatePolicy {
  readonly mode: CognitionGateMode;
  readonly warmupSamples: number;
  readonly threshold: number;
}

export interface CognitionDecideObservation {
  readonly kind: 'decide';
  readonly gateId: string;
  readonly sessionId: string;
  readonly allow: boolean;
  readonly fallbackAllow: boolean;
  readonly source: CognitionDecisionSource;
  readonly score?: number;
  readonly sampleToken: string | null;
}

export interface CognitionFeedbackObservation {
  readonly kind: 'feedback';
  readonly gateId: string;
  readonly actual: 0 | 1;
  readonly applied: boolean;
  readonly reason?: string;
  readonly modelVersion?: number;
}

export interface CognitionErrorObservation {
  readonly kind: 'error';
  readonly gateId: string;
  readonly operation: 'decide' | 'feedback';
  readonly message: string;
}

export interface CognitionGateServiceOptions {
  readonly camp: Camp;
  readonly ref?: CapabilityRef;
  readonly defaultPolicy?: Partial<CognitionGatePolicy>;
  readonly gatePolicies?: Readonly<Record<string, Partial<CognitionGatePolicy>>>;
  readonly onDecide?: (event: CognitionDecideObservation) => void;
  readonly onFeedback?: (event: CognitionFeedbackObservation) => void;
  readonly onError?: (
    error: unknown,
    context: { readonly gateId: string; readonly operation: 'decide' | 'feedback' },
  ) => void;
}

const DEFAULT_POLICY: CognitionGatePolicy = {
  mode: 'auto',
  warmupSamples: 40,
  threshold: 0.5,
};

function publishDiagnostics(
  payload: CognitionDecideObservation | CognitionFeedbackObservation | CognitionErrorObservation,
): void {
  if (cognitionDiagnosticsChannel.hasSubscribers) {
    cognitionDiagnosticsChannel.publish(payload);
  }
}

export class CognitionGateService implements CognitionGatePort {
  private readonly camp: Camp;
  private readonly ref?: CapabilityRef;
  private readonly defaultPolicy: CognitionGatePolicy;
  private readonly gatePolicies: Readonly<Record<string, Partial<CognitionGatePolicy>>>;
  private readonly onDecide?: (event: CognitionDecideObservation) => void;
  private readonly onFeedback?: (event: CognitionFeedbackObservation) => void;
  private readonly onError?: (
    error: unknown,
    context: { readonly gateId: string; readonly operation: 'decide' | 'feedback' },
  ) => void;

  constructor(options: CognitionGateServiceOptions) {
    this.camp = options.camp;
    this.ref = options.ref;
    this.defaultPolicy = {
      mode: options.defaultPolicy?.mode ?? DEFAULT_POLICY.mode,
      warmupSamples: options.defaultPolicy?.warmupSamples ?? DEFAULT_POLICY.warmupSamples,
      threshold: options.defaultPolicy?.threshold ?? DEFAULT_POLICY.threshold,
    };
    this.gatePolicies = options.gatePolicies ?? {};
    this.onDecide = options.onDecide;
    this.onFeedback = options.onFeedback;
    this.onError = options.onError;
  }

  private policyFor(gateId: string): CognitionGatePolicy {
    const override = this.gatePolicies[gateId];
    if (!override) return this.defaultPolicy;
    return {
      mode: override.mode ?? this.defaultPolicy.mode,
      warmupSamples: override.warmupSamples ?? this.defaultPolicy.warmupSamples,
      threshold: override.threshold ?? this.defaultPolicy.threshold,
    };
  }

  /**
   * 在 camp.acquire() 保护期内解析 COGNITION 能力：
   * 仅单候选时可省略 ref；多候选且未显式指定 ref 时拒绝猜测并触发降级。
   */
  private resolveCapability(
    gateId: string,
    operation: 'decide' | 'feedback',
  ): CognitionCapability | null {
    if (this.ref) {
      return this.camp.resolve(this.ref, COGNITION).implementation;
    }
    const candidates = this.camp.list(COGNITION);
    if (candidates.length === 0) {
      return null;
    }
    if (candidates.length > 1) {
      this.emitError(
        new ArcherError(
          'INVALID_ARGUMENT',
          `存在 ${candidates.length} 个 COGNITION 能力提供方，未显式指定 ref，拒绝按扫描顺序猜测。`,
        ),
        { gateId, operation },
      );
      return null;
    }
    return this.camp.resolve(candidates[0]!.ref, COGNITION).implementation;
  }

  private emitDecide(event: CognitionDecideObservation): void {
    publishDiagnostics(event);
    try {
      this.onDecide?.(event);
    } catch {
      /* 观测回调异常不得影响主循环。 */
    }
  }

  private emitFeedback(event: CognitionFeedbackObservation): void {
    publishDiagnostics(event);
    try {
      this.onFeedback?.(event);
    } catch {
      /* 观测回调异常不得影响主循环。 */
    }
  }

  private emitError(
    error: unknown,
    context: { readonly gateId: string; readonly operation: 'decide' | 'feedback' },
  ): void {
    publishDiagnostics({
      kind: 'error',
      gateId: context.gateId,
      operation: context.operation,
      message: error instanceof Error ? error.message : String(error),
    });
    try {
      this.onError?.(error, context);
    } catch {
      /* 错误观测回调异常不得影响主循环。 */
    }
  }

  async decide(input: CognitionGateDecideInput): Promise<CognitionGateDecision> {
    const policy = this.policyFor(input.gateId);
    if (policy.mode === 'fallback') {
      const decision: CognitionGateDecision = {
        allow: input.fallbackAllow,
        source: 'fallback',
        sampleToken: null,
      };
      this.emitDecide({
        kind: 'decide',
        gateId: input.gateId,
        sessionId: input.sessionId,
        allow: decision.allow,
        fallbackAllow: input.fallbackAllow,
        source: decision.source,
        sampleToken: null,
      });
      return decision;
    }

    try {
      const release = this.camp.acquire();
      try {
        const implementation = this.resolveCapability(input.gateId, 'decide');
        if (!implementation) {
          const decision: CognitionGateDecision = {
            allow: input.fallbackAllow,
            source: 'fallback',
            sampleToken: null,
          };
          this.emitDecide({
            kind: 'decide',
            gateId: input.gateId,
            sessionId: input.sessionId,
            allow: decision.allow,
            fallbackAllow: input.fallbackAllow,
            source: decision.source,
            sampleToken: null,
          });
          return decision;
        }

        const raw = await implementation.decide({
          gateId: input.gateId,
          sessionId: input.sessionId,
          features: input.features,
          ...(input.text ? { text: input.text } : {}),
        });

        const isShadow = policy.mode === 'shadow' || raw.sampleCount < policy.warmupSamples;
        const decision: CognitionGateDecision = isShadow
          ? {
              allow: input.fallbackAllow,
              score: raw.score,
              source: 'shadow',
              sampleToken: raw.sampleToken,
            }
          : {
              allow: raw.score >= policy.threshold,
              score: raw.score,
              source: 'neural',
              sampleToken: raw.sampleToken,
            };

        this.emitDecide({
          kind: 'decide',
          gateId: input.gateId,
          sessionId: input.sessionId,
          allow: decision.allow,
          fallbackAllow: input.fallbackAllow,
          source: decision.source,
          score: decision.score,
          sampleToken: decision.sampleToken,
        });
        return decision;
      } finally {
        release();
      }
    } catch (error) {
      this.emitError(error, { gateId: input.gateId, operation: 'decide' });
      const decision: CognitionGateDecision = {
        allow: input.fallbackAllow,
        source: 'fallback',
        sampleToken: null,
      };
      this.emitDecide({
        kind: 'decide',
        gateId: input.gateId,
        sessionId: input.sessionId,
        allow: decision.allow,
        fallbackAllow: input.fallbackAllow,
        source: decision.source,
        sampleToken: null,
      });
      return decision;
    }
  }

  async feedback(input: CognitionGateFeedbackInput): Promise<CognitionGateFeedbackReceipt> {
    if (!input.sampleToken) {
      return { applied: false };
    }

    try {
      const release = this.camp.acquire();
      try {
        const implementation = this.resolveCapability(input.gateId, 'feedback');
        if (!implementation) {
          return { applied: false };
        }
        const receipt = await implementation.feedback({
          gateId: input.gateId,
          sampleToken: input.sampleToken,
          actual: input.actual,
        });
        this.emitFeedback({
          kind: 'feedback',
          gateId: input.gateId,
          actual: input.actual,
          applied: receipt.applied,
          ...(receipt.reason ? { reason: receipt.reason } : {}),
          ...(receipt.modelVersion !== undefined ? { modelVersion: receipt.modelVersion } : {}),
        });
        return receipt;
      } finally {
        release();
      }
    } catch (error) {
      this.emitError(error, { gateId: input.gateId, operation: 'feedback' });
      return { applied: false };
    }
  }
}
