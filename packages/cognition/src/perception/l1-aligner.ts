/** L1 数值特征对齐器：按字典序固定键列表、清洗非有限值并生成确定性特征签名。 */
export function sortedFeatureKeys(features: Record<string, number>): string[] {
  return Object.keys(features).sort();
}

export function sameFeatureKeys(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function l1Signature(keys: readonly string[]): string {
  return `l1:${keys.length}:${keys.join(',')}`;
}

/** 按固定键顺序对齐特征向量，NaN / Infinity 归 0，并附带显著数值归因。 */
export function alignL1Features(
  keys: readonly string[],
  features: Record<string, number>,
): { vector: Float32Array; reasons: string[] } {
  const vector = new Float32Array(keys.length);
  const reasons: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const raw = features[key];
    const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
    vector[i] = value;
    if (Math.abs(value) >= 0.8 && reasons.length < 4) {
      reasons.push(`l1:${key}=${value.toFixed(2)}`);
    }
  }
  return { vector, reasons };
}
