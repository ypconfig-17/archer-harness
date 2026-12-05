import * as tf from '@tensorflow/tfjs-core';
import '@tensorflow/tfjs-backend-cpu';
import type { ModelSpec, SerializedModelWeights, TrainBatch } from '../types.js';
import type { ModelBackend } from './backend.js';
import { ensureMlpGradientsRegistered } from './register-mlp-gradients.js';

let backendReadyPromise: Promise<void> | null = null;

export function ensureTfjsCpuReady(): Promise<void> {
  if (!backendReadyPromise) {
    backendReadyPromise = (async () => {
      ensureMlpGradientsRegistered();
      if (tf.getBackend() !== 'cpu') {
        await tf.setBackend('cpu');
      }
      await tf.ready();
    })();
  }
  return backendReadyPromise;
}

export function tfMemoryStats(): { tensorCount: number; tensorBytes: number } {
  const mem = tf.memory();
  return {
    tensorCount: mem.numTensors,
    tensorBytes: mem.numBytes,
  };
}

interface DenseLayerVars {
  w: tf.Variable;
  b: tf.Variable;
}

/** 基于 tfjs-core CPU 的单输出 MLP（inputDim -> [16] ReLU -> 1 Sigmoid，BCE + Adam） */
export class TfjsMlpBackend implements ModelBackend {
  readonly name = 'tfjs-core-cpu-mlp';
  readonly spec: ModelSpec;
  readonly parameterCount: number;
  readonly weightBytes: number;

  private readonly layers: DenseLayerVars[] = [];
  private readonly optimizer: tf.Optimizer;

  private constructor(spec: ModelSpec) {
    this.spec = spec;
    const dims = [spec.inputDim, ...spec.hiddenDims, spec.outputDim];
    let params = 0;

    for (let i = 0; i < dims.length - 1; i++) {
      const fanIn = dims[i]!;
      const fanOut = dims[i + 1]!;
      const limit = Math.sqrt(6 / (fanIn + fanOut));
      const w = tf.variable(tf.randomUniform([fanIn, fanOut], -limit, limit));
      const b = tf.variable(tf.zeros([fanOut]));
      this.layers.push({ w, b });
      params += fanIn * fanOut + fanOut;
    }

    this.parameterCount = params;
    this.weightBytes = params * 4;
    this.optimizer = tf.train.adam(spec.learningRate ?? 0.005);
  }

  static async create(spec: ModelSpec, weights?: SerializedModelWeights): Promise<TfjsMlpBackend> {
    await ensureTfjsCpuReady();
    const instance = new TfjsMlpBackend(spec);
    if (weights) {
      instance.importWeights(weights);
    }
    return instance;
  }

  private forwardLogits(x: tf.Tensor2D): tf.Tensor2D {
    let cur: tf.Tensor2D = x;
    for (let i = 0; i < this.layers.length; i++) {
      const { w, b } = this.layers[i]!;
      const linear = tf.add(tf.matMul(cur, w), b) as tf.Tensor2D;
      const isLast = i === this.layers.length - 1;
      cur = isLast ? linear : (tf.relu(linear) as tf.Tensor2D);
    }
    return cur;
  }

  forward(input: Float32Array): { scores: Float32Array } {
    const out = tf.tidy(() => {
      const x = tf.tensor2d(input, [1, this.spec.inputDim]);
      const logits = this.forwardLogits(x);
      return tf.sigmoid(logits).dataSync() as Float32Array;
    });
    return { scores: new Float32Array(out) };
  }

  trainBatch(batch: TrainBatch): number {
    const n = batch.inputs.length;
    if (n === 0) return 0;

    const { inputDim, outputDim } = this.spec;
    const flatX = new Float32Array(n * inputDim);
    for (let i = 0; i < n; i++) {
      flatX.set(batch.inputs[i]!, i * inputDim);
    }

    const invCount = 1 / Math.max(1, n * outputDim);
    const x = tf.tensor2d(flatX, [n, inputDim]);
    const y = tf.tensor2d(batch.targets, [n, outputDim]);

    // 数值稳定的 Logit BCE；分母为常数，使用乘法避免 RealDiv 梯度问题。
    const { value: lossTensor, grads } = tf.variableGrads(() => {
      const logits = this.forwardLogits(x);
      const bce = tf.add(
        tf.sub(tf.relu(logits), tf.mul(logits, y)),
        tf.log1p(tf.exp(tf.neg(tf.abs(logits)))),
      );
      return tf.mul(tf.sum(bce), invCount) as tf.Scalar;
    });

    try {
      this.optimizer.applyGradients(grads);
      return lossTensor.dataSync()[0] ?? 0;
    } finally {
      tf.dispose([x, y, lossTensor, ...Object.values(grads)]);
    }
  }

  exportWeights(): SerializedModelWeights {
    const tensors: SerializedModelWeights['tensors'] = [];
    this.layers.forEach((layer, idx) => {
      tensors.push({
        name: `w_${idx}`,
        shape: [...layer.w.shape],
        data: Array.from(layer.w.dataSync()),
      });
      tensors.push({
        name: `b_${idx}`,
        shape: [...layer.b.shape],
        data: Array.from(layer.b.dataSync()),
      });
    });
    return {
      format: 'float32-flat-v1',
      spec: { ...this.spec, hiddenDims: [...this.spec.hiddenDims] },
      tensors,
    };
  }

  importWeights(weights: SerializedModelWeights): void {
    const tensorMap = new Map(weights.tensors.map((t) => [t.name, t]));
    tf.tidy(() => {
      this.layers.forEach((layer, idx) => {
        const wData = tensorMap.get(`w_${idx}`);
        const bData = tensorMap.get(`b_${idx}`);
        if (wData) layer.w.assign(tf.tensor(wData.data, wData.shape));
        if (bData) layer.b.assign(tf.tensor(bData.data, bData.shape));
      });
    });
  }

  dispose(): void {
    const vars = this.layers.flatMap((l) => [l.w, l.b]);
    tf.dispose(vars);
    this.optimizer.dispose();
  }
}
