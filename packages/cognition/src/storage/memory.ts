import type { GateCheckpointData, ScopedStorageAdapter } from '../types.js';

export interface ArchivedCheckpointRecord {
  gateId: string;
  oldSchemaHash: string;
  archivedAt: number;
  data: GateCheckpointData;
}

/**
 * 纯内存存储适配器，用于单元测试、基准测试或无持久化场景。
 */
export class InMemoryStorageAdapter implements ScopedStorageAdapter {
  private readonly checkpoints = new Map<string, GateCheckpointData>();
  readonly archives: ArchivedCheckpointRecord[] = [];

  async loadCheckpoint(gateId: string): Promise<GateCheckpointData | null> {
    const found = this.checkpoints.get(gateId);
    return found ? structuredClone(found) : null;
  }

  async saveCheckpoint(gateId: string, data: GateCheckpointData): Promise<void> {
    this.checkpoints.set(gateId, structuredClone(data));
  }

  async archiveIncompatible(
    gateId: string,
    oldSchemaHash: string,
    data: GateCheckpointData,
  ): Promise<void> {
    this.archives.push({
      gateId,
      oldSchemaHash,
      archivedAt: Date.now(),
      data: structuredClone(data),
    });
  }

  async listGateIds(): Promise<string[]> {
    return Array.from(this.checkpoints.keys()).sort();
  }
}
