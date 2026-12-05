import { l1Signature } from '../perception/l1-aligner.js';

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * 计算确定性 64 位（16 位十六进制）Schema 指纹。
 * 零 `node:crypto` 依赖，确保纯前端与 Worker 环境同构一致。
 * 当 gateId、L1 特征键集合或文本通道开关任一变化时，指纹立即改变。
 */
export function computeSchemaHash(
  gateId: string,
  featureKeys: readonly string[],
  useText: boolean,
): string {
  const canonical = `${gateId}|${l1Signature(featureKeys)}|text=${useText ? 1 : 0}`;
  const hi = fnv1a32(canonical, 0x811c9dc5).toString(16).padStart(8, '0');
  const lo = fnv1a32(`v2:${canonical}`, 0x9e3779b9).toString(16).padStart(8, '0');
  return `${hi}${lo}`;
}
