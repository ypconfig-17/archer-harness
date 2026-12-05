import type { ModelBackend } from '../models/backend.js';
import { TfjsMlpBackend } from '../models/tfjs-mlp.js';
import { alignL1Features, sameFeatureKeys, sortedFeatureKeys } from '../perception/l1-aligner.js';
import { HybridTextEncoder } from '../perception/hybrid-text-encoder.js';
import { SEMANTIC_CHANNEL_DIM, SemanticProjector } from '../perception/semantic-projector.js';
import type {
  CognitionDecideInput,
  CognitionDecision,
  CognitionFeedbackInput,
  CognitionFeedbackReceipt,
  CognitionGateSnapshot,
  CognitionTextInput,
  GateCheckpointData,
  ModelSpec,
  ScopedStorageAdapter,
} from '../types.js';
import { SurpriseReplayBuffer } from './replay-buffer.js';
import { decodeSampleToken, encodeSampleToken } from './sample-token.js';
import { computeSchemaHash } from './schema-hash.js';
import type { CognitionObservabilityTracker } from './observability.js';

export interface GateRuntimeConfig {
  gateId: string;
  storage?: ScopedStorageAdapter;
  textEncoder: HybridTextEncoder;
  semanticProjector: SemanticProjector;
  observability: CognitionObservabilityTracker;
  hiddenDims: number[];
  learningRate: number;
  replayCapacity: number;
  backendFactory?: (spec: ModelSpec) => Promise<ModelBackend> | ModelBackend;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * 单个 gateId 的独立微网运行时：
 * - 首次 decide() 或 feedback() 时幂等懒加载持久化检查点；
 * - L1 特征键集合变化时自动归档旧权重并重建模型，保证维度安全；
 * - 训练与推理均在固定维度 Float32Array 上完成，不持有跨进程会话状态。
 */
export class GateRuntime {
  private readonly gateId: string;
  private readonly storage?: ScopedStorageAdapter;
  private readonly textEncoder: HybridTextEncoder;
  private readonly semanticProjector: SemanticProjector;
  private readonly observability: CognitionObservabilityTracker;
  private readonly hiddenDims: number[];
  private readonly learningRate: number;
  private readonly replayBuffer: SurpriseReplayBuffer;
  private readonly backendFactory: (spec: ModelSpec) => Promise<ModelBackend> | ModelBackend;

  private backend: ModelBackend | null = null;
  private schemaHash: string | null = null;
  private featureKeys: string[] = [];
  private useText = false;
  private modelVersion = 0;
  private sampleCount = 0;
  private trainSteps = 0;
  private lastLoss: number | null = null;
  private frozen = false;
  private totalDecideMs = 0;
  private decideCalls = 0;
  private totalTrainMs = 0;
  private trainCalls = 0;
  private checkpointLoaded = false;
  private persistedCheckpoint: GateCheckpointData | null = null;

  constructor(config: GateRuntimeConfig) {
    this.gateId = config.gateId;
    this.storage = config.storage;
    this.textEncoder = config.textEncoder;
    this.semanticProjector = config.semanticProjector;
    this.observability = config.observability;
    this.hiddenDims = config.hiddenDims;
    this.learningRate = config.learningRate;
    this.replayBuffer = new SurpriseReplayBuffer(config.replayCapacity);
    this.backendFactory = config.backendFactory ?? ((spec) => TfjsMlpBackend.create(spec));
  }

  private async ensureCheckpointLoaded(): Promise<void> {
    if (this.checkpointLoaded) {
      return;
    }
    this.checkpointLoaded = true;
    if (!this.storage) {
      return;
    }
    const loaded = await this.storage.loadCheckpoint(this.gateId);
    if (loaded && loaded.formatVersion === 4) {
      this.persistedCheckpoint = loaded;
    }
  }

  private async initializeBackend(
    featureKeys: string[],
    useText: boolean,
    schemaHash: string,
  ): Promise<void> {
    if (this.backend) {
      this.backend.dispose();
    }
    this.featureKeys = [...featureKeys];
    this.useText = useText;
    this.schemaHash = schemaHash;
    this.modelVersion = 0;
    this.sampleCount = 0;
    this.trainSteps = 0;
    this.lastLoss = null;
    this.frozen = false;
    this.replayBuffer.clear();

    const inputDim = this.featureKeys.length + (this.useText ? SEMANTIC_CHANNEL_DIM : 0);
    this.backend = await this.backendFactory({
      inputDim,
      hiddenDims: this.hiddenDims,
      outputDim: 1,
      learningRate: this.learningRate,
    });
  }

  private async restoreFromCheckpoint(checkpoint: GateCheckpointData): Promise<void> {
    await this.initializeBackend(checkpoint.featureKeys, checkpoint.useText, checkpoint.schemaHash);
    this.modelVersion = checkpoint.modelVersion;
    this.sampleCount = checkpoint.sampleCount;
    this.trainSteps = checkpoint.trainSteps;
    this.lastLoss = checkpoint.lastLoss;
    this.frozen = Boolean(checkpoint.frozen);
    this.replayBuffer.restore(checkpoint.replayEntries);
    this.backend!.importWeights(checkpoint.weights);
  }

  /**
   * 仅基于已有检查点恢复（用于冷启动后的 feedback 或 snapshots 查询）。
   */
  async loadPersistedIfAvailable(): Promise<boolean> {
    await this.ensureCheckpointLoaded();
    if (this.backend) {
      return true;
    }
    if (!this.persistedCheckpoint) {
      return false;
    }
    await this.restoreFromCheckpoint(this.persistedCheckpoint);
    return true;
  }

  private async ensureSchemaForDecide(
    featureKeys: string[],
    useText: boolean,
  ): Promise<void> {
    await this.ensureCheckpointLoaded();
    const targetHash = computeSchemaHash(this.gateId, featureKeys, useText);

    if (this.backend && this.schemaHash === targetHash) {
      return;
    }

    // 内存态尚未初始化，先检查磁盘上的检查点是否兼容
    if (!this.backend && this.persistedCheckpoint) {
      const matches =
        this.persistedCheckpoint.schemaHash === targetHash &&
        this.persistedCheckpoint.useText === useText &&
        sameFeatureKeys(this.persistedCheckpoint.featureKeys, featureKeys);
      if (matches) {
        await this.restoreFromCheckpoint(this.persistedCheckpoint);
        return;
      }
      // L1 键集合或文本开关发生变化：归档旧检查点并重建新模型
      await this.storage?.archiveIncompatible?.(
        this.gateId,
        this.persistedCheckpoint.schemaHash,
        this.persistedCheckpoint,
      );
      this.persistedCheckpoint = null;
      await this.initializeBackend(featureKeys, useText, targetHash);
      await this.persistCheckpoint();
      return;
    }

    // 运行期同一个 gateId 的特征键发生变更：归档当前状态后重建
    if (this.backend && this.schemaHash && this.schemaHash !== targetHash) {
      const currentSnapshot = this.buildCheckpointData();
      if (currentSnapshot) {
        await this.storage?.archiveIncompatible?.(
          this.gateId,
          this.schemaHash,
          currentSnapshot,
        );
      }
    }

    await this.initializeBackend(featureKeys, useText, targetHash);
    await this.persistCheckpoint();
  }

  private buildCheckpointData(): GateCheckpointData | null {
    if (!this.backend || !this.schemaHash) {
      return null;
    }
    return {
      formatVersion: 4,
      gateId: this.gateId,
      schemaHash: this.schemaHash,
      featureKeys: [...this.featureKeys],
      useText: this.useText,
      modelVersion: this.modelVersion,
      sampleCount: this.sampleCount,
      trainSteps: this.trainSteps,
      lastLoss: this.lastLoss,
      frozen: this.frozen,
      replayEntries: this.replayBuffer.serialize(),
      weights: this.backend.exportWeights(),
    };
  }

  private async persistCheckpoint(): Promise<void> {
    if (!this.storage) {
      return;
    }
    const data = this.buildCheckpointData();
    if (!data) {
      return;
    }
    this.persistedCheckpoint = data;
    await this.storage.saveCheckpoint(this.gateId, data);
  }

  async decide(input: CognitionDecideInput): Promise<CognitionDecision> {
    const start = nowMs();
    const keys = sortedFeatureKeys(input.features);
    const useText = input.text !== undefined;
    await this.ensureSchemaForDecide(keys, useText);

    const l1 = alignL1Features(this.featureKeys, input.features);
    const reasons: string[] = [...l1.reasons];

    let combined: Float32Array;
    if (this.useText) {
      const encoded = this.textEncoder.encode(input.text);
      const projected = this.semanticProjector.project(encoded.vector);
      combined = new Float32Array(l1.vector.length + projected.vector.length);
      combined.set(l1.vector, 0);
      combined.set(projected.vector, l1.vector.length);
      for (const ch of projected.activeChannels) {
        reasons.push(`semantic:${ch}`);
      }
    } else {
      combined = l1.vector;
    }

    const score = this.backend!.forward(combined).scores[0] ?? 0.5;
    const sampleToken = encodeSampleToken(this.schemaHash!, combined);
    const latencyMs = Math.max(0, nowMs() - start);
    this.totalDecideMs += latencyMs;
    this.decideCalls += 1;

    return {
      gateId: this.gateId,
      score,
      modelVersion: this.modelVersion,
      sampleCount: this.sampleCount,
      reasons: reasons.slice(0, 6),
      sampleToken,
      latencyMs,
    };
  }

  async feedback(input: CognitionFeedbackInput): Promise<CognitionFeedbackReceipt> {
    const decoded = decodeSampleToken(input.sampleToken);
    if (!decoded) {
      return { applied: false, reason: 'invalid_token' };
    }

    const loaded = await this.loadPersistedIfAvailable();
    if (!loaded || !this.backend || !this.schemaHash) {
      return { applied: false, reason: 'schema_mismatch' };
    }

    if (this.frozen) {
      return {
        applied: false,
        reason: 'frozen',
        modelVersion: this.modelVersion,
      };
    }

    const expectedDim = this.backend.spec.inputDim;
    if (decoded.h !== this.schemaHash || decoded.f.length !== expectedDim) {
      return { applied: false, reason: 'schema_mismatch' };
    }

    const start = nowMs();
    const features = Float32Array.from(decoded.f);
    const predicted = this.backend.forward(features).scores[0] ?? 0.5;
    const surprise = Math.abs(input.actual - predicted);

    this.observability.recordPredictionOutcome(predicted, input.actual);
    this.replayBuffer.push(features, input.actual, surprise);

    const replaySamples = this.replayBuffer.sample(7);
    const batchInputs: Float32Array[] = [features, ...replaySamples.map((s) => s.features)];
    const batchTargets = new Float32Array(batchInputs.length);
    batchTargets[0] = input.actual;
    for (let i = 0; i < replaySamples.length; i += 1) {
      batchTargets[i + 1] = replaySamples[i].target;
    }

    const loss = this.backend.trainBatch({
      inputs: batchInputs,
      targets: batchTargets,
    });

    this.modelVersion += 1;
    this.sampleCount += 1;
    this.trainSteps += 1;
    this.lastLoss = loss;

    const trainMs = Math.max(0, nowMs() - start);
    this.totalTrainMs += trainMs;
    this.trainCalls += 1;

    await this.persistCheckpoint();

    return {
      applied: true,
      loss,
      surprise,
      modelVersion: this.modelVersion,
    };
  }

  async setFrozen(frozen: boolean): Promise<void> {
    await this.loadPersistedIfAvailable();
    this.frozen = frozen;
    if (this.backend) {
      await this.persistCheckpoint();
    }
  }

  /**
   * 在二维平面 (xKey, yKey) 上采样 gridSize × gridSize 个点，返回纯前向预测得分矩阵，
   * 用于桌面实验台实时绘制决策面热力图与分界线，不改变模型状态或统计计数。
   */
  async probeSurface(input: {
    xKey: string;
    yKey: string;
    gridSize: number;
    fixedFeatures: Record<string, number>;
    text?: CognitionTextInput;
  }): Promise<number[][]> {
    const sampleFeatures: Record<string, number> = {
      ...input.fixedFeatures,
      [input.xKey]: 0,
      [input.yKey]: 0,
    };
    const keys = sortedFeatureKeys(sampleFeatures);
    const useText = input.text !== undefined;
    await this.ensureSchemaForDecide(keys, useText);

    let textVec: Float32Array | null = null;
    if (this.useText) {
      const encoded = this.textEncoder.encode(input.text);
      textVec = this.semanticProjector.project(encoded.vector).vector;
    }

    const size = Math.max(4, Math.min(20, input.gridSize));
    const scores: number[][] = [];
    for (let row = 0; row < size; row += 1) {
      // row=0 对应 y=1（顶部），row=size-1 对应 y=0（底部）
      const yVal = 1 - row / (size - 1);
      const rowScores: number[] = [];
      for (let col = 0; col < size; col += 1) {
        const xVal = col / (size - 1);
        const pointFeatures = {
          ...input.fixedFeatures,
          [input.xKey]: xVal,
          [input.yKey]: yVal,
        };
        const l1 = alignL1Features(this.featureKeys, pointFeatures);
        let combined: Float32Array;
        if (textVec) {
          combined = new Float32Array(l1.vector.length + textVec.length);
          combined.set(l1.vector, 0);
          combined.set(textVec, l1.vector.length);
        } else {
          combined = l1.vector;
        }
        rowScores.push(this.backend!.forward(combined).scores[0] ?? 0.5);
      }
      scores.push(rowScores);
    }
    return scores;
  }

  async reset(): Promise<void> {
    await this.loadPersistedIfAvailable();
    if (!this.backend || !this.schemaHash) {
      return;
    }
    await this.initializeBackend(this.featureKeys, this.useText, this.schemaHash);
    await this.persistCheckpoint();
  }

  snapshot(): CognitionGateSnapshot | null {
    if (!this.backend || !this.schemaHash) {
      return null;
    }
    return {
      gateId: this.gateId,
      schemaHash: this.schemaHash,
      backend: this.backend.name,
      inputDim: this.backend.spec.inputDim,
      parameterCount: this.backend.parameterCount,
      weightBytes: this.backend.weightBytes,
      modelVersion: this.modelVersion,
      sampleCount: this.sampleCount,
      trainSteps: this.trainSteps,
      replayBufferSize: this.replayBuffer.size,
      lastLoss: this.lastLoss,
      avgDecideMs: this.decideCalls > 0 ? this.totalDecideMs / this.decideCalls : 0,
      avgTrainMs: this.trainCalls > 0 ? this.totalTrainMs / this.trainCalls : 0,
      frozen: this.frozen,
    };
  }

  async close(): Promise<void> {
    await this.persistCheckpoint();
    this.dispose();
  }

  dispose(): void {
    if (this.backend) {
      this.backend.dispose();
      this.backend = null;
    }
  }
}
