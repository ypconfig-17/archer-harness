import { DEFAULT_ZH_EN_LEXICON } from '../lexicons/zh-en-default.js';
import type { ModelBackend } from '../models/backend.js';
import { HybridTextEncoder } from '../perception/hybrid-text-encoder.js';
import {
  SEMANTIC_CHANNEL_DIM,
  SemanticProjector,
  type SemanticProjectorWeights,
} from '../perception/semantic-projector.js';
import {
  COGNITIVE_SEMANTIC_CHANNELS,
  type CognitionCapability,
  type CognitionDecideInput,
  type CognitionDecision,
  type CognitionFeedbackInput,
  type CognitionFeedbackReceipt,
  type CognitionGateSnapshot,
  type CognitionHardwareMetrics,
  type CognitionReport,
  type CognitionSurfaceProbeInput,
  type CognitionSurfaceProbeResult,
  type CognitionTextInput,
  type CognitionTextInspectResult,
  type LexiconEntry,
  type ModelSpec,
  type ScopedStorageAdapter,
} from '../types.js';
import { GateRuntime } from './gate-runtime.js';
import { CognitionObservabilityTracker } from './observability.js';

export interface CognitionEngineOptions {
  storage?: ScopedStorageAdapter;
  lexicon?: LexiconEntry[];
  semanticWeights?: SemanticProjectorWeights;
  hiddenDims?: number[];
  learningRate?: number;
  replayCapacity?: number;
  backendFactory?: (spec: ModelSpec) => Promise<ModelBackend> | ModelBackend;
}

/**
 * @archer/cognition 核心直觉引擎：
 * - 零业务语义：仅按 gateId 隔离微网，不感知具体业务域；
 * - 幂等懒加载：首次 decide(gateId, ...) 自动装配并恢复检查点；
 * - 无状态 sampleToken 闭环：feedback() 凭 token 即可跨进程、跨重启触发在线学习。
 */
export class CognitionEngine implements CognitionCapability {
  private readonly storage?: ScopedStorageAdapter;
  private readonly textEncoder: HybridTextEncoder;
  private readonly semanticProjector: SemanticProjector;
  private readonly observability = new CognitionObservabilityTracker();
  private readonly hiddenDims: number[];
  private readonly learningRate: number;
  private readonly replayCapacity: number;
  private readonly backendFactory?: (spec: ModelSpec) => Promise<ModelBackend> | ModelBackend;
  private readonly gates = new Map<string, GateRuntime>();

  constructor(options: CognitionEngineOptions = {}) {
    this.storage = options.storage;
    const lexicon = options.lexicon ?? DEFAULT_ZH_EN_LEXICON;
    this.textEncoder = new HybridTextEncoder(lexicon);
    this.semanticProjector = new SemanticProjector(lexicon, options.semanticWeights);
    this.hiddenDims = options.hiddenDims ?? [16];
    this.learningRate = options.learningRate ?? 0.005;
    this.replayCapacity = options.replayCapacity ?? 128;
    this.backendFactory = options.backendFactory;
  }

  private getOrCreateGate(gateId: string): GateRuntime {
    let runtime = this.gates.get(gateId);
    if (!runtime) {
      runtime = new GateRuntime({
        gateId,
        storage: this.storage,
        textEncoder: this.textEncoder,
        semanticProjector: this.semanticProjector,
        observability: this.observability,
        hiddenDims: this.hiddenDims,
        learningRate: this.learningRate,
        replayCapacity: this.replayCapacity,
        backendFactory: this.backendFactory,
      });
      this.gates.set(gateId, runtime);
    }
    return runtime;
  }

  async decide(input: CognitionDecideInput): Promise<CognitionDecision> {
    return this.getOrCreateGate(input.gateId).decide(input);
  }

  async feedback(input: CognitionFeedbackInput): Promise<CognitionFeedbackReceipt> {
    return this.getOrCreateGate(input.gateId).feedback(input);
  }

  async snapshots(): Promise<CognitionGateSnapshot[]> {
    if (this.storage?.listGateIds) {
      const persistedIds = await this.storage.listGateIds();
      for (const gateId of persistedIds) {
        const runtime = this.getOrCreateGate(gateId);
        await runtime.loadPersistedIfAvailable();
      }
    }
    const result: CognitionGateSnapshot[] = [];
    for (const runtime of this.gates.values()) {
      const snap = runtime.snapshot();
      if (snap) {
        result.push(snap);
      }
    }
    return result.sort((a, b) => a.gateId.localeCompare(b.gateId));
  }

  async closeSession(_sessionId: string): Promise<void> {
    // 无状态 sampleToken 闭环不持有会话内存表，保留钩子用于契约对称
  }

  async resetGate(gateId: string): Promise<void> {
    const runtime = this.gates.get(gateId);
    if (runtime) {
      await runtime.reset();
      return;
    }
    if (this.storage?.listGateIds) {
      const persisted = await this.storage.listGateIds();
      if (persisted.includes(gateId)) {
        const loaded = this.getOrCreateGate(gateId);
        await loaded.reset();
      }
    }
  }

  async setGateFrozen(gateId: string, frozen: boolean): Promise<void> {
    await this.getOrCreateGate(gateId).setFrozen(frozen);
  }

  async probeSurface(input: CognitionSurfaceProbeInput): Promise<CognitionSurfaceProbeResult> {
    const xKey = input.xKey ?? 'pressure';
    const yKey = input.yKey ?? 'ratio';
    const gridSize = input.gridSize ?? 10;
    const fixedFeatures = input.fixedFeatures ?? {};
    const scores = await this.getOrCreateGate(input.gateId).probeSurface({
      xKey,
      yKey,
      gridSize,
      fixedFeatures,
      text: input.text,
    });
    return {
      gateId: input.gateId,
      xKey,
      yKey,
      gridSize,
      scores,
    };
  }

  inspectText(text?: CognitionTextInput): CognitionTextInspectResult {
    const encoded = this.textEncoder.encode(text);
    const projected = this.semanticProjector.project(encoded.vector);
    const channels: CognitionTextInspectResult['channels'] = [];
    for (let i = 0; i < SEMANTIC_CHANNEL_DIM; i += 1) {
      const val = projected.vector[i] ?? 0;
      if (Math.abs(val) >= 0.05) {
        channels.push({
          channel: COGNITIVE_SEMANTIC_CHANNELS[i]!,
          value: val,
        });
      }
    }
    channels.sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
    return {
      matchedTokens: Array.from(new Set(encoded.matchedTokens)),
      hasLexiconMatch: encoded.matchedTokens.length > 0,
      channels,
      projectionMode: projected.mode,
    };
  }

  async hardware(): Promise<CognitionHardwareMetrics> {
    return this.observability.collectHardware();
  }

  async report(): Promise<CognitionReport> {
    const snaps = await this.snapshots();
    return this.observability.buildReport(snaps);
  }

  async runBenchmark(options?: {
    gateId?: string;
    iterations?: number;
  }): Promise<CognitionReport> {
    const gateId = options?.gateId ?? 'benchmark.synthetic';
    const iterations = Math.max(10, Math.min(500, options?.iterations ?? 40));

    for (let i = 0; i < iterations; i += 1) {
      const highSignal = i % 2 === 0;
      const decision = await this.decide({
        gateId,
        sessionId: 'benchmark',
        features: {
          pressure: highSignal ? 0.85 : 0.15,
          streak: highSignal ? 0.75 : 0.1,
          ratio: highSignal ? 0.9 : 0.2,
        },
        text: {
          userText: highSignal ? '请记住这个偏好，上次失败报错' : '继续正常执行',
        },
      });
      await this.feedback({
        gateId,
        sampleToken: decision.sampleToken,
        actual: highSignal ? 1 : 0,
      });
    }

    return this.report();
  }

  async close(): Promise<void> {
    await Promise.all([...this.gates.values()].map((runtime) => runtime.close()));
    this.gates.clear();
  }
}
