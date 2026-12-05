/** 认知直觉（@archer/cognition）纯 JSON 契约与实验台硬件观测协议 */
import { z } from 'zod';

export const CognitionTextInputSchema = z.strictObject({
  userText: z.string().max(2048).optional(),
  toolErrorText: z.string().max(2048).optional(),
  toolName: z.string().max(128).optional(),
});
export type CognitionTextInput = z.infer<typeof CognitionTextInputSchema>;

export const CognitionDecideInputSchema = z.strictObject({
  gateId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128).default('default-session'),
  features: z.record(z.string(), z.number()),
  text: CognitionTextInputSchema.optional(),
});
export type CognitionDecideInput = z.infer<typeof CognitionDecideInputSchema>;
export type CognitionDecideRequest = z.input<typeof CognitionDecideInputSchema>;

export interface CognitionDecision {
  gateId: string;
  score: number;
  modelVersion: number;
  sampleCount: number;
  reasons: string[];
  sampleToken: string;
  latencyMs: number;
}

export const CognitionFeedbackInputSchema = z.strictObject({
  gateId: z.string().min(1).max(128),
  sampleToken: z.string().min(1).max(16_384),
  actual: z.union([z.literal(0), z.literal(1)]),
});
export type CognitionFeedbackInput = z.infer<typeof CognitionFeedbackInputSchema>;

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

export const CognitionBenchmarkInputSchema = z.strictObject({
  gateId: z.string().min(1).max(128),
  samples: z.number().int().min(20).max(500).default(120),
  epochs: z.number().int().min(1).max(20).default(6),
});
export type CognitionBenchmarkRequest = z.input<typeof CognitionBenchmarkInputSchema>;

export const CognitionGateResetInputSchema = z.strictObject({
  gateId: z.string().min(1).max(128),
});
export type CognitionGateResetRequest = z.infer<typeof CognitionGateResetInputSchema>;

export const CognitionGateFreezeInputSchema = z.strictObject({
  gateId: z.string().min(1).max(128),
  frozen: z.boolean(),
});
export type CognitionGateFreezeRequest = z.infer<typeof CognitionGateFreezeInputSchema>;

export const CognitionSurfaceProbeInputSchema = z.strictObject({
  gateId: z.string().min(1).max(128),
  xKey: z.string().min(1).max(64).default('pressure'),
  yKey: z.string().min(1).max(64).default('ratio'),
  gridSize: z.number().int().min(4).max(20).default(10),
  fixedFeatures: z.record(z.string(), z.number()).default({}),
  text: CognitionTextInputSchema.optional(),
});
export type CognitionSurfaceProbeRequest = z.input<typeof CognitionSurfaceProbeInputSchema>;

export interface CognitionSurfaceProbeResult {
  gateId: string;
  xKey: string;
  yKey: string;
  gridSize: number;
  /** scores[row][col]，其中 row 对应 y 从高到低（1 -> 0），col 对应 x 从左到右（0 -> 1） */
  scores: number[][];
}

export interface CognitionTextInspectResult {
  matchedTokens: string[];
  hasLexiconMatch: boolean;
  channels: Array<{ channel: string; value: number }>;
  projectionMode: 'mlp' | 'lexicon-fallback';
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

export interface CognitionReport {
  generatedAt: number;
  gates: CognitionGateSnapshot[];
  hardware: CognitionHardwareMetrics;
  budgets: CognitionBudgetCheck[];
  markdown: string;
}

export interface CognitionLabState {
  gates: CognitionGateSnapshot[];
  hardware: CognitionHardwareMetrics;
  lastReport?: CognitionReport;
}
