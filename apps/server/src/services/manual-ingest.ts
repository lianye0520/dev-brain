/**
 * Web 端手动投喂处理服务（文章 URL 抓取与文本学习笔记入库）。
 * 将手动提交的网页或文本片段统一转换为 NormalizedSessionSegment(source='manual')，
 * 复用同一条下游蒸馏流水线，并在外链（如需要登录的页面或公众号反爬）抓取失败时返回明确降级提示。
 */
import crypto from 'node:crypto';
import type {
  ManualIngestRequest,
  NormalizedSessionSegment,
} from '@devbrain/shared';
import type { ServerRepository } from '../db/repositories.js';

/** 当 URL 抓取或正文提取失败时抛出的业务异常，路由层据此返回 422 并提示改为直接粘贴正文 */
export class ManualIngestFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManualIngestFetchError';
  }
}

/**
 * 轻量级 HTML 转纯文本提取器。
 * 去除脚本/样式标签、提取 <title> 并规整空白符，尽量干净地保留文章正文。
 */
export function stripHtmlToText(html: string): { title?: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawTitle = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim())
    : undefined;

  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|br|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();

  return {
    title: rawTitle || undefined,
    text,
  };
}

/**
 * 执行手动投喂入库：
 * - 若提供了 text，直接使用正文（同时保留可选 url 作为出处）；
 * - 若仅提供了 url，服务端限时 10 秒抓取页面并抽取纯文本，失败时抛出 ManualIngestFetchError。
 */
export async function ingestManualInput(params: {
  userId: string;
  input: ManualIngestRequest;
  repo: ServerRepository;
  fetcher?: typeof fetch;
}): Promise<{
  accepted: number;
  deduplicated: number;
  segmentId?: string;
  title?: string;
}> {
  const { userId, input, repo } = params;
  const fetcher = params.fetcher ?? fetch;

  let finalTitle = input.title;
  let finalText = input.text?.trim();

  if (!finalText && input.url) {
    let response: Response;
    try {
      response = await fetcher(input.url, {
        headers: {
          Accept: 'text/html, text/plain;q=0.9, */*;q=0.5',
          'User-Agent': 'DevBrain-ManualIngest/0.1',
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new ManualIngestFetchError(
        `Failed to fetch URL (${error instanceof Error ? error.message : String(error)}). Please paste the article text directly.`,
      );
    }

    if (!response.ok) {
      throw new ManualIngestFetchError(
        `URL returned HTTP ${response.status}. Please paste the article text directly.`,
      );
    }

    const body = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/plain') || contentType.includes('markdown')) {
      finalText = body.trim();
    } else {
      const extracted = stripHtmlToText(body);
      finalTitle = finalTitle ?? extracted.title;
      finalText = extracted.text;
    }

    if (!finalText) {
      throw new ManualIngestFetchError(
        'No readable text could be extracted from the URL. Please paste the article text directly.',
      );
    }
  }

  const now = new Date().toISOString();
  const headerLines = [
    finalTitle ? `标题：${finalTitle}` : null,
    input.url ? `来源：${input.url}` : null,
    input.tags.length > 0 ? `标签：${input.tags.join(', ')}` : null,
  ].filter(Boolean);

  const combinedContent =
    headerLines.length > 0
      ? `${headerLines.join('\n')}\n\n${finalText ?? ''}`
      : (finalText ?? '');

  const contentHash = crypto
    .createHash('sha256')
    .update(combinedContent)
    .digest('hex');

  const segment: NormalizedSessionSegment = {
    source: 'manual',
    externalSessionId: `manual-${contentHash.slice(0, 16)}`,
    seq: 0,
    contentHash,
    projectName: input.projectName,
    capturedAt: now,
    messages: [
      {
        role: 'user',
        content: combinedContent,
        timestamp: now,
      },
    ],
    redactionMeta: {
      totalHits: 0,
      ruleCounts: {},
    },
  };

  const result = repo.ingestSegments(userId, [segment]);
  return {
    accepted: result.accepted,
    deduplicated: result.deduplicated,
    segmentId: result.segmentIds[0],
    title: finalTitle,
  };
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}
