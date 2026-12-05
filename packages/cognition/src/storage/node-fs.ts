import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GateCheckpointData, ScopedStorageAdapter } from '../types.js';

function toSafeGateId(gateId: string): string {
  return gateId.replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * Node.js 文件系统存储适配器：
 * - 写入采用 `.tmp -> rename` 原子替换，防止进程中断损坏检查点；
 * - Schema 变更时自动将旧权重归档为 `{safeGateId}.{oldHash}.{timestamp}.bak.json`。
 */
export class NodeFsStorageAdapter implements ScopedStorageAdapter {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  private checkpointPath(gateId: string): string {
    return join(this.baseDir, `${toSafeGateId(gateId)}.json`);
  }

  async loadCheckpoint(gateId: string): Promise<GateCheckpointData | null> {
    try {
      const raw = await readFile(this.checkpointPath(gateId), 'utf8');
      const parsed = JSON.parse(raw) as Partial<GateCheckpointData>;
      if (parsed.formatVersion !== 4 || typeof parsed.schemaHash !== 'string') {
        return null;
      }
      return parsed as GateCheckpointData;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  async saveCheckpoint(gateId: string, data: GateCheckpointData): Promise<void> {
    await mkdir(this.baseDir, { recursive: true });
    const target = this.checkpointPath(gateId);
    const tmp = `${target}.tmp`;
    await writeFile(tmp, JSON.stringify(data), 'utf8');
    await rename(tmp, target);
  }

  async archiveIncompatible(
    gateId: string,
    oldSchemaHash: string,
    data: GateCheckpointData,
  ): Promise<void> {
    await mkdir(this.baseDir, { recursive: true });
    const safeId = toSafeGateId(gateId);
    const archivePath = join(
      this.baseDir,
      `${safeId}.${oldSchemaHash}.${Date.now()}.bak.json`,
    );
    const tmp = `${archivePath}.tmp`;
    await writeFile(tmp, JSON.stringify(data), 'utf8');
    await rename(tmp, archivePath);
  }

  async listGateIds(): Promise<string[]> {
    try {
      const entries = await readdir(this.baseDir, { withFileTypes: true });
      const gateIds: string[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) {
          continue;
        }
        const name = entry.name;
        if (!name.endsWith('.json') || name.endsWith('.bak.json')) {
          continue;
        }
        try {
          const raw = await readFile(join(this.baseDir, name), 'utf8');
          const parsed = JSON.parse(raw) as Partial<GateCheckpointData>;
          if (parsed.formatVersion === 4 && typeof parsed.gateId === 'string') {
            gateIds.push(parsed.gateId);
          }
        } catch {
          // 跳过损坏或非检查点文件
        }
      }
      return gateIds.sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }
}
