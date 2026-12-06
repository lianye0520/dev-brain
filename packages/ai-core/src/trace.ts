/**
 * Agent 运行追踪抽象与辅助工具（TraceRecorder）。
 * 负责收集蒸馏流水线和 Wiki 编译循环中每一步的模型调用、Tool Call、耗时与 Token 用量，
 * 让后台静默运行的 Agent 过程完全透明，方便学习调优和排查效果/成本问题。
 */

/** 单次模型调用或整轮运行的 Token 统计 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/** 写入追踪记录器的单步执行明细 */
export interface TraceStepInput {
  stepName: string;
  toolName?: string | null;
  inputSummary: string;
  outputSummary: string;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  status: 'succeeded' | 'failed';
}

/** 追踪记录器接口：测试环境使用内存实现，服务端生产环境对接 SQLite agent_run_steps 表 */
export interface TraceRecorder {
  recordStep(step: TraceStepInput): void | Promise<void>;
}

/**
 * 内存版追踪记录器（主要用于单元测试和独立调试）。
 */
export class InMemoryTraceRecorder implements TraceRecorder {
  private readonly steps: TraceStepInput[] = [];

  recordStep(step: TraceStepInput): void {
    this.steps.push(step);
  }

  getSteps(): TraceStepInput[] {
    return [...this.steps];
  }

  getTotals(): { totalInputTokens: number; totalOutputTokens: number } {
    return this.steps.reduce(
      (acc, step) => ({
        totalInputTokens: acc.totalInputTokens + step.inputTokens,
        totalOutputTokens: acc.totalOutputTokens + step.outputTokens,
      }),
      { totalInputTokens: 0, totalOutputTokens: 0 },
    );
  }
}

/**
 * 将长文本压缩为适合入库保存的单行摘要，避免追踪日志本身膨胀过快。
 */
export function summarizeText(text: string, maxLen = 280): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLen - 3))}...`;
}
