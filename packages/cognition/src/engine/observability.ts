import * as tf from '@tensorflow/tfjs-core';
import type {
  CognitionBudgetCheck,
  CognitionGateSnapshot,
  CognitionHardwareMetrics,
  CognitionReport,
} from '../types.js';

interface AccuracySample {
  predicted: number;
  actual: 0 | 1;
}

/**
 * 硬件资源与直觉收敛可观测性追踪器：
 * 采集 TensorFlow.js 张量计数/显存占用、Node 进程内存增量、CPU 时间、
 * 以及在线学习准确度与预算达标情况，并生成 Markdown 报告。
 */
export class CognitionObservabilityTracker {
  private readonly baselineRss: number;
  private readonly baselineHeap: number;
  private readonly baselineCpu: { user: number; system: number } | null;
  private readonly accuracyWindow: AccuracySample[] = [];
  private readonly maxAccuracyWindow = 200;

  constructor() {
    const mem = this.readProcessMemory();
    this.baselineRss = mem.rssBytes;
    this.baselineHeap = mem.heapUsedBytes;
    this.baselineCpu =
      typeof process !== 'undefined' && typeof process.cpuUsage === 'function'
        ? process.cpuUsage()
        : null;
  }

  recordPredictionOutcome(predicted: number, actual: 0 | 1): void {
    this.accuracyWindow.push({ predicted, actual });
    if (this.accuracyWindow.length > this.maxAccuracyWindow) {
      this.accuracyWindow.shift();
    }
  }

  private readProcessMemory(): CognitionHardwareMetrics['processMemory'] {
    if (typeof process === 'undefined' || typeof process.memoryUsage !== 'function') {
      return {
        rssBytes: 0,
        heapUsedBytes: 0,
        heapTotalBytes: 0,
        externalBytes: 0,
        arrayBuffersBytes: 0,
      };
    }
    const mem = process.memoryUsage();
    return {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      externalBytes: mem.external,
      arrayBuffersBytes: mem.arrayBuffers,
    };
  }

  private computeAccuracies(): {
    recentAccuracy: number | null;
    baselineAccuracy: number | null;
  } {
    if (this.accuracyWindow.length === 0) {
      return { recentAccuracy: null, baselineAccuracy: null };
    }
    let modelCorrect = 0;
    let ones = 0;
    for (const sample of this.accuracyWindow) {
      const predLabel = sample.predicted >= 0.5 ? 1 : 0;
      if (predLabel === sample.actual) {
        modelCorrect += 1;
      }
      if (sample.actual === 1) {
        ones += 1;
      }
    }
    const total = this.accuracyWindow.length;
    const majorityCount = Math.max(ones, total - ones);
    return {
      recentAccuracy: modelCorrect / total,
      baselineAccuracy: majorityCount / total,
    };
  }

  collectHardware(): CognitionHardwareMetrics {
    const tfMem = tf.memory();
    const processMemory = this.readProcessMemory();
    const cpuDelta =
      this.baselineCpu && typeof process !== 'undefined' && typeof process.cpuUsage === 'function'
        ? process.cpuUsage(this.baselineCpu)
        : { user: 0, system: 0 };
    const { recentAccuracy, baselineAccuracy } = this.computeAccuracies();

    return {
      tensorCount: tfMem.numTensors,
      tensorBytes: tfMem.numBytes,
      processMemory,
      memoryDeltaBytes: {
        rssDeltaBytes: processMemory.rssBytes - this.baselineRss,
        heapUsedDeltaBytes: processMemory.heapUsedBytes - this.baselineHeap,
      },
      cpuUsage: {
        userMs: cpuDelta.user / 1000,
        systemMs: cpuDelta.system / 1000,
        eluUtilization: 0,
      },
      recentAccuracy,
      baselineAccuracy,
    };
  }

  buildReport(gates: CognitionGateSnapshot[]): CognitionReport {
    const hardware = this.collectHardware();
    const totalWeightBytes = gates.reduce((sum, gate) => sum + gate.weightBytes, 0);
    const maxDecideMs = gates.reduce((max, gate) => Math.max(max, gate.avgDecideMs), 0);
    const maxTrainMs = gates.reduce((max, gate) => Math.max(max, gate.avgTrainMs), 0);

    const budgets: CognitionBudgetCheck[] = [
      {
        name: '单门控前向延迟',
        actual: `${maxDecideMs.toFixed(3)} ms`,
        target: '<= 5.000 ms',
        passed: maxDecideMs <= 5,
      },
      {
        name: '单批在线训练延迟',
        actual: `${maxTrainMs.toFixed(3)} ms`,
        target: '<= 25.000 ms',
        passed: maxTrainMs <= 25,
      },
      {
        name: '模型权重总占用',
        actual: `${(totalWeightBytes / 1024).toFixed(2)} KiB`,
        target: '<= 512.00 KiB',
        passed: totalWeightBytes <= 512 * 1024,
      },
      {
        name: 'TF 张量驻留数',
        actual: `${hardware.tensorCount}`,
        target: '<= 256',
        passed: hardware.tensorCount <= 256,
      },
    ];

    const lines: string[] = [
      '# @archer/cognition 硬件与直觉门控报告',
      '',
      `- 活跃门控数量: ${gates.length}`,
      `- 活跃张量数: ${hardware.tensorCount} (${(hardware.tensorBytes / 1024).toFixed(2)} KiB)`,
      `- 进程 RSS / 堆增量: ${(hardware.memoryDeltaBytes.rssDeltaBytes / (1024 * 1024)).toFixed(2)} MiB / ${(hardware.memoryDeltaBytes.heapUsedDeltaBytes / (1024 * 1024)).toFixed(2)} MiB`,
      `- 近期准确率 / 多数类基线: ${hardware.recentAccuracy === null ? 'N/A' : `${(hardware.recentAccuracy * 100).toFixed(1)}%`} / ${hardware.baselineAccuracy === null ? 'N/A' : `${(hardware.baselineAccuracy * 100).toFixed(1)}%`}`,
      '',
      '## 预算检查',
      ...budgets.map(
        (b) => `- [${b.passed ? 'PASS' : 'FAIL'}] ${b.name}: ${b.actual} (目标 ${b.target})`,
      ),
      '',
      '## 门控明细',
      ...gates.map(
        (g) =>
          `- \`${g.gateId}\`: dim=${g.inputDim}, params=${g.parameterCount}, ver=${g.modelVersion}, samples=${g.sampleCount}, decide=${g.avgDecideMs.toFixed(3)}ms, train=${g.avgTrainMs.toFixed(3)}ms`,
      ),
    ];

    return {
      generatedAt: Date.now(),
      gates,
      hardware,
      budgets,
      markdown: lines.join('\n'),
    };
  }
}
