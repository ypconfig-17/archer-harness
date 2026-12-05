/** @archer/cognition 纯 JSON 契约与内部类型（零业务语义、零宿主依赖） */
export const COGNITIVE_SEMANTIC_CHANNELS = [
  'confirmation',
  'rejection',
  'correction',
  'instruction',
  'constraint',
  'preference',
  'retention',
  'forgetting',
  'recall',
  'uncertainty',
  'tool_hard_error',
  'tool_soft_warn',
] as const;

export type CognitiveSemanticChannel = (typeof COGNITIVE_SEMANTIC_CHANNELS)[number];

export interface CognitionTextInput {
  userText?: string;
  toolErrorText?: string;
  toolName?: string;
}

export interface CognitionDecideInput {
  gateId: string;
  sessionId: string;
  features: Record<string, number>;
  text?: CognitionTextInput;
}

export interface CognitionDecision {
  gateId: string;
  score: number;
  modelVersion: number;
  sampleCount: number;
  reasons: string[];
  sampleToken: string;
  latencyMs: number;
}

export interface CognitionFeedbackInput {
  gateId: string;
  sampleToken: string;
  actual: 0 | 1;
}

export interface CognitionFeedbackReceipt {
  applied: boolean;
  reason?: 'schema_mismatch' | 'invalid_token' | 'frozen';
  loss?: number;
  surprise?: number;
  modelVersion?: number;
}

export interface CognitionGateSnapshot {
  gateId: string;
  schemaHash: string;
  backend: string;
  inputDim: number;
  parameterCount: number;
  weightBytes: number;
  modelVersion: number;
  sampleCount: number;
  trainSteps: number;
  replayBufferSize: number;
  lastLoss: number | null;
  avgDecideMs: number;
  avgTrainMs: number;
  frozen?: boolean;
}

export interface CognitionCapability {
  decide(input: CognitionDecideInput): Promise<CognitionDecision>;
  feedback(input: CognitionFeedbackInput): Promise<CognitionFeedbackReceipt>;
  snapshots(): Promise<CognitionGateSnapshot[]>;
  closeSession?(sessionId: string): Promise<void>;
}

export interface LexiconEntry {
  token: string;
  slot: number;
  channel: CognitiveSemanticChannel;
  polarity?: 1 | -1;
}

export interface ModelSpec {
  inputDim: number;
  hiddenDims: number[];
  outputDim: number;
  learningRate?: number;
}

export interface TrainBatch {
  inputs: Float32Array[];
  targets: Float32Array;
}

export interface SerializedModelWeights {
  format: 'float32-flat-v1';
  spec: ModelSpec;
  tensors: Array<{ name: string; shape: number[]; data: number[] }>;
}

export interface SerializedReplayEntry {
  features: number[];
  target: 0 | 1;
  priority: number;
}

export interface GateCheckpointData {
  formatVersion: 4;
  gateId: string;
  schemaHash: string;
  featureKeys: string[];
  useText: boolean;
  modelVersion: number;
  sampleCount: number;
  trainSteps: number;
  lastLoss: number | null;
  frozen?: boolean;
  replayEntries: SerializedReplayEntry[];
  weights: SerializedModelWeights;
}

export interface ScopedStorageAdapter {
  loadCheckpoint(gateId: string): Promise<GateCheckpointData | null>;
  saveCheckpoint(gateId: string, data: GateCheckpointData): Promise<void>;
  archiveIncompatible?(
    gateId: string,
    oldSchemaHash: string,
    data: GateCheckpointData,
  ): Promise<void>;
  listGateIds?(): Promise<string[]>;
}

export interface CognitionBudgetCheck {
  name: string;
  actual: string;
  target: string;
  passed: boolean;
}

export interface CognitionHardwareMetrics {
  tensorCount: number;
  tensorBytes: number;
  processMemory: {
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    externalBytes: number;
    arrayBuffersBytes: number;
  };
  memoryDeltaBytes: {
    rssDeltaBytes: number;
    heapUsedDeltaBytes: number;
  };
  cpuUsage: {
    userMs: number;
    systemMs: number;
    eluUtilization: number;
  };
  recentAccuracy: number | null;
  baselineAccuracy: number | null;
}

export interface CognitionSurfaceProbeInput {
  gateId: string;
  xKey?: string;
  yKey?: string;
  gridSize?: number;
  fixedFeatures?: Record<string, number>;
  text?: CognitionTextInput;
}

export interface CognitionSurfaceProbeResult {
  gateId: string;
  xKey: string;
  yKey: string;
  gridSize: number;
  scores: number[][];
}

export interface CognitionTextInspectResult {
  matchedTokens: string[];
  hasLexiconMatch: boolean;
  channels: Array<{ channel: CognitiveSemanticChannel; value: number }>;
  projectionMode: 'mlp' | 'lexicon-fallback';
}

export interface CognitionReport {
  generatedAt: number;
  gates: CognitionGateSnapshot[];
  hardware: CognitionHardwareMetrics;
  budgets: CognitionBudgetCheck[];
  markdown: string;
}
