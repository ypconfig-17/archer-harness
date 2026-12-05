export {
  COGNITIVE_SEMANTIC_CHANNELS,
  type CognitionBudgetCheck,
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
  type CognitiveSemanticChannel,
  type GateCheckpointData,
  type LexiconEntry,
  type ModelSpec,
  type ScopedStorageAdapter,
  type SerializedModelWeights,
  type SerializedReplayEntry,
  type TrainBatch,
} from './types.js';

export type { ModelBackend } from './models/backend.js';
export { TfjsMlpBackend, tfMemoryStats } from './models/tfjs-mlp.js';
export { alignL1Features, l1Signature, sameFeatureKeys, sortedFeatureKeys } from './perception/l1-aligner.js';
export {
  DIRECT_LEXICON_DIM,
  HASH_NGRAM_DIM,
  HYBRID_TEXT_DIM,
  HybridTextEncoder,
} from './perception/hybrid-text-encoder.js';
export {
  SEMANTIC_CHANNEL_DIM,
  SemanticProjector,
  type SemanticProjectionResult,
  type SemanticProjectorWeights,
} from './perception/semantic-projector.js';
export { computeSchemaHash } from './engine/schema-hash.js';
export { decodeSampleToken, encodeSampleToken, type SampleTokenPayload } from './engine/sample-token.js';
export { SurpriseReplayBuffer, type ReplayItem } from './engine/replay-buffer.js';
export { CognitionObservabilityTracker } from './engine/observability.js';
export { CognitionEngine, type CognitionEngineOptions } from './engine/cognition-engine.js';
export { InMemoryStorageAdapter, type ArchivedCheckpointRecord } from './storage/memory.js';
