export interface SampleTokenPayload {
  v: 1;
  h: string;
  f: number[];
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(token: string): string {
  const padded = token.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLength));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

/**
 * 将特征向量与 schemaHash 编码为无状态 Base64URL sampleToken。
 * 量化到 4 位小数以压缩载荷体积，同时保持神经网络输入精度。
 */
export function encodeSampleToken(schemaHash: string, features: Float32Array): string {
  const rounded = new Array<number>(features.length);
  for (let i = 0; i < features.length; i += 1) {
    const val = Number.isFinite(features[i]) ? features[i] : 0;
    rounded[i] = Math.round(val * 10000) / 10000;
  }
  const payload: SampleTokenPayload = {
    v: 1,
    h: schemaHash,
    f: rounded,
  };
  return toBase64Url(JSON.stringify(payload));
}

/**
 * 解码并校验无状态 sampleToken；非法格式返回 null 而非抛异常。
 */
export function decodeSampleToken(token: string): SampleTokenPayload | null {
  if (!token || typeof token !== 'string') {
    return null;
  }
  try {
    const raw = JSON.parse(fromBase64Url(token)) as Partial<SampleTokenPayload>;
    if (
      raw.v !== 1 ||
      typeof raw.h !== 'string' ||
      raw.h.length === 0 ||
      !Array.isArray(raw.f) ||
      raw.f.length === 0
    ) {
      return null;
    }
    for (let i = 0; i < raw.f.length; i += 1) {
      if (typeof raw.f[i] !== 'number' || !Number.isFinite(raw.f[i])) {
        return null;
      }
    }
    return { v: 1, h: raw.h, f: raw.f };
  } catch {
    return null;
  }
}
