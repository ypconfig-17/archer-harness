import * as tf from '@tensorflow/tfjs-core';

let registered = false;

function asTensor(dy: tf.Tensor | tf.Tensor[]): tf.Tensor {
  return Array.isArray(dy) ? dy[0]! : dy;
}

/**
 * 将广播后的梯度张量沿广播维度求和归约回原始输入形状。
 */
function unbroadcast(grad: tf.Tensor, targetShape: number[]): tf.Tensor {
  if (
    grad.shape.length === targetShape.length &&
    grad.shape.every((dim, i) => dim === targetShape[i])
  ) {
    return grad;
  }

  const axes: number[] = [];
  const offset = grad.shape.length - targetShape.length;
  for (let i = 0; i < grad.shape.length; i += 1) {
    if (i < offset || targetShape[i - offset] === 1) {
      if (grad.shape[i] !== 1 || i < offset) {
        axes.push(i);
      }
    }
  }

  const reduced = axes.length > 0 ? tf.sum(grad, axes, true) : grad;
  return tf.reshape(reduced, targetShape);
}

function registerIfMissing(config: tf.GradConfig): void {
  if (!tf.getGradient(config.kernelName)) {
    tf.registerGradient(config);
  }
}

/**
 * 为 TfjsMlpBackend（MLP 前向 + 数值稳定 Logit BCE 损失）显式注册最小梯度算子集。
 * 规避 @tensorflow/tfjs-core@4.22.0 在 Node 原生 ESM 下导入 register_all_gradients.js 缺扩展名报错的问题。
 */
export function ensureMlpGradientsRegistered(): void {
  if (registered) {
    return;
  }
  registered = true;

  registerIfMissing({
    kernelName: 'Add',
    inputsToSave: ['a', 'b'],
    gradFunc: (dy, saved) => {
      const g = asTensor(dy);
      const [a, b] = saved;
      return {
        a: () => unbroadcast(g, a.shape),
        b: () => unbroadcast(g, b.shape),
      };
    },
  });

  registerIfMissing({
    kernelName: 'Sub',
    inputsToSave: ['a', 'b'],
    gradFunc: (dy, saved) => {
      const g = asTensor(dy);
      const [a, b] = saved;
      return {
        a: () => unbroadcast(g, a.shape),
        b: () => unbroadcast(tf.neg(g), b.shape),
      };
    },
  });

  registerIfMissing({
    kernelName: 'Multiply',
    inputsToSave: ['a', 'b'],
    gradFunc: (dy, saved) => {
      const g = asTensor(dy);
      const [a, b] = saved;
      return {
        a: () => unbroadcast(tf.mul(g, b), a.shape),
        b: () => unbroadcast(tf.mul(g, a), b.shape),
      };
    },
  });

  const matMulGrad: tf.GradConfig['gradFunc'] = (dy, saved, attrs) => {
    const g = asTensor(dy);
    const [a, b] = saved;
    const transposeA = Boolean((attrs as { transposeA?: boolean } | undefined)?.transposeA);
    const transposeB = Boolean((attrs as { transposeB?: boolean } | undefined)?.transposeB);
    return {
      a: () =>
        transposeA
          ? tf.matMul(b, g, transposeB, true)
          : tf.matMul(g, b, false, !transposeB),
      b: () =>
        transposeB
          ? tf.matMul(g, a, true, transposeA)
          : tf.matMul(a, g, !transposeA, false),
    };
  };

  registerIfMissing({
    kernelName: 'BatchMatMul',
    inputsToSave: ['a', 'b'],
    gradFunc: matMulGrad,
  });

  registerIfMissing({
    kernelName: 'MatMul',
    inputsToSave: ['a', 'b'],
    gradFunc: matMulGrad,
  });

  registerIfMissing({
    kernelName: 'Relu',
    inputsToSave: ['x'],
    gradFunc: (dy, saved) => {
      const g = asTensor(dy);
      const [x] = saved;
      return {
        x: () => tf.mul(g, tf.cast(tf.greater(x, 0), 'float32')),
      };
    },
  });

  registerIfMissing({
    kernelName: 'Maximum',
    inputsToSave: ['a', 'b'],
    gradFunc: (dy, saved) => {
      const g = asTensor(dy);
      const [a, b] = saved;
      const mask = tf.cast(tf.greaterEqual(a, b), 'float32');
      return {
        a: () => unbroadcast(tf.mul(g, mask), a.shape),
        b: () => unbroadcast(tf.mul(g, tf.sub(1, mask)), b.shape),
      };
    },
  });

  registerIfMissing({
    kernelName: 'Abs',
    inputsToSave: ['x'],
    gradFunc: (dy, saved) => {
      const g = asTensor(dy);
      const [x] = saved;
      return {
        x: () => tf.mul(g, tf.sign(x)),
      };
    },
  });

  registerIfMissing({
    kernelName: 'Neg',
    inputsToSave: [],
    gradFunc: (dy) => {
      const g = asTensor(dy);
      return {
        x: () => tf.neg(g),
      };
    },
  });

  registerIfMissing({
    kernelName: 'Exp',
    inputsToSave: [],
    outputsToSave: [true],
    gradFunc: (dy, saved) => {
      const g = asTensor(dy);
      const [y] = saved;
      return {
        x: () => tf.mul(g, y),
      };
    },
  });

  registerIfMissing({
    kernelName: 'Log1p',
    inputsToSave: ['x'],
    gradFunc: (dy, saved) => {
      const g = asTensor(dy);
      const [x] = saved;
      return {
        x: () => tf.div(g, tf.add(x, 1)),
      };
    },
  });

  registerIfMissing({
    kernelName: 'Sum',
    inputsToSave: ['x'],
    gradFunc: (dy, saved) => {
      const g = asTensor(dy);
      const [x] = saved;
      return {
        x: () => tf.broadcastTo(g, x.shape),
      };
    },
  });
}
