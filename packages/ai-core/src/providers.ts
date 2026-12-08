/**
 * 大模型配置加载与统一网关封装（Vercel AI SDK v4）。
 * 设计要点：
 * 1. 通过 FAST_MODEL / SMART_MODEL 实现成本分层（降噪用轻量模型，抽象与 Wiki 编译用强推理模型）；
 * 2. 兼容 OpenAI、Anthropic、Google Gemini 以及任意 OpenAI-Compatible 网关（DeepSeek/OpenRouter 等）；
 * 3. 暴露 LlmGateway 抽象接口，既支持测试期注入 Mock 网关，也让手写 Agent 循环保持显式单步可控（maxSteps=1）。
 */
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import {
  generateObject,
  generateText,
  type CoreMessage,
  type CoreTool,
  type LanguageModelV1,
} from 'ai';
import { z } from 'zod';
import type { TokenUsage } from './trace.js';

/** 支持的模型供应商类型 */
export type LlmProviderType =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'openai-compatible';

/** 模型网关配置 */
export interface LlmConfig {
  provider: LlmProviderType;
  apiKey?: string;
  baseUrl?: string;
  fastModel: string;
  smartModel: string;
}

/** 结构化输出调用参数 */
export interface GenerateStructuredParams<TSchema extends z.ZodTypeAny> {
  role: 'fast' | 'smart';
  system: string;
  prompt: string;
  schema: TSchema;
  schemaName: string;
}

/** 单轮 Tool-Use 决策调用参数 */
export interface GenerateToolTurnParams {
  role: 'fast' | 'smart';
  system: string;
  messages: CoreMessage[];
  tools: Record<string, CoreTool>;
}

/** 统一大模型网关接口 */
export interface LlmGateway {
  getModelSummary(): string;
  generateStructured<TSchema extends z.ZodTypeAny>(
    params: GenerateStructuredParams<TSchema>,
  ): Promise<{
    object: z.infer<TSchema>;
    usage: TokenUsage;
    modelId: string;
  }>;
  generateToolTurn(params: GenerateToolTurnParams): Promise<{
    text: string;
    toolCalls: Array<{
      toolCallId: string;
      toolName: string;
      args: unknown;
    }>;
    finishReason: string;
    usage: TokenUsage;
    modelId: string;
  }>;
}

/**
 * 从环境变量读取 LLM 配置，未指定模型名时给出合理的默认档位。
 */
export function loadLlmConfig(
  env: NodeJS.ProcessEnv = process.env,
): LlmConfig {
  const rawProvider = (env.LLM_PROVIDER?.trim().toLowerCase() ||
    'openai') as LlmProviderType;

  const validProviders: LlmProviderType[] = [
    'openai',
    'anthropic',
    'google',
    'openai-compatible',
  ];
  if (!validProviders.includes(rawProvider)) {
    throw new Error(`Unsupported LLM_PROVIDER: "${rawProvider}"`);
  }

  return {
    provider: rawProvider,
    apiKey: env.LLM_API_KEY?.trim() || undefined,
    baseUrl: env.LLM_BASE_URL?.trim() || undefined,
    fastModel: env.FAST_MODEL?.trim() || 'gpt-4o-mini',
    smartModel: env.SMART_MODEL?.trim() || 'gpt-4o',
  };
}

/**
 * 基于 Vercel AI SDK 实现的真实大模型网关。
 * 故意在真正发起请求时才校验 apiKey，这样即使本地尚未配置模型密钥，服务端也能正常启动和浏览历史 Wiki。
 */
export class VercelAiLlmGateway implements LlmGateway {
  constructor(private readonly config: LlmConfig) {}

  getModelSummary(): string {
    return `${this.config.provider}: fast=${this.config.fastModel}, smart=${this.config.smartModel}`;
  }

  async generateStructured<TSchema extends z.ZodTypeAny>(
    params: GenerateStructuredParams<TSchema>,
  ): Promise<{
    object: z.infer<TSchema>;
    usage: TokenUsage;
    modelId: string;
  }> {
    const modelId =
      params.role === 'fast' ? this.config.fastModel : this.config.smartModel;
    const model = this.resolveModel(modelId);

    let result;
    try {
      result = await generateObject({
        model,
        system: params.system,
        prompt: params.prompt,
        schema: params.schema,
        schemaName: params.schemaName,
      });
    } catch (err) {
      // 部分 OpenAI 兼容网关（如 DeepSeek 代理）在默认 tool-calling 模式下偶发未触发工具调用报错，
      // 对 openai-compatible 退避改用 mode: 'json' 重试一次。
      if (this.config.provider !== 'openai-compatible') {
        throw err;
      }
      result = await generateObject({
        model,
        mode: 'json',
        system: params.system,
        prompt: params.prompt,
        schema: params.schema,
        schemaName: params.schemaName,
      });
    }

    return {
      object: result.object,
      usage: {
        inputTokens: normalizeTokenCount(result.usage?.promptTokens),
        outputTokens: normalizeTokenCount(result.usage?.completionTokens),
      },
      modelId,
    };
  }

  async generateToolTurn(params: GenerateToolTurnParams): Promise<{
    text: string;
    toolCalls: Array<{
      toolCallId: string;
      toolName: string;
      args: unknown;
    }>;
    finishReason: string;
    usage: TokenUsage;
    modelId: string;
  }> {
    const modelId =
      params.role === 'fast' ? this.config.fastModel : this.config.smartModel;
    const model = this.resolveModel(modelId);

    // 显式锁定 maxSteps: 1，由外层手写 Agent Loop 亲自接管工具分发、校验纠错和 Trace 记录
    const result = await generateText({
      model,
      system: params.system,
      messages: params.messages,
      tools: params.tools,
      maxSteps: 1,
    });

    return {
      text: result.text,
      toolCalls: result.toolCalls.map((tc) => ({
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        args: tc.args,
      })),
      finishReason: result.finishReason,
      usage: {
        inputTokens: normalizeTokenCount(result.usage?.promptTokens),
        outputTokens: normalizeTokenCount(result.usage?.completionTokens),
      },
      modelId,
    };
  }

  private resolveModel(modelId: string): LanguageModelV1 {
    if (!this.config.apiKey) {
      throw new Error(
        'LLM_API_KEY is not configured. Set LLM_API_KEY before running AI distillation or Wiki compilation.',
      );
    }

    switch (this.config.provider) {
      case 'openai':
      case 'openai-compatible': {
        const openai = createOpenAI({
          apiKey: this.config.apiKey,
          baseURL: this.config.baseUrl,
          compatibility: 'compatible',
        });
        return openai(modelId);
      }
      case 'anthropic': {
        const anthropic = createAnthropic({
          apiKey: this.config.apiKey,
          baseURL: this.config.baseUrl,
        });
        return anthropic(modelId);
      }
      case 'google': {
        const google = createGoogleGenerativeAI({
          apiKey: this.config.apiKey,
          baseURL: this.config.baseUrl,
        });
        return google(modelId);
      }
    }
  }
}

function normalizeTokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}
