/**
 * 浏览器划词扩展纯逻辑单元测试。
 */
import { describe, expect, it } from 'vitest';
import {
  buildAuthHeaders,
  buildClipRequestBody,
  DEFAULT_EXTENSION_SETTINGS,
  formatJobStatusLabel,
  formatShortHost,
  isCanvasRichTextHost,
  MAX_CLIP_TEXT_CHARS,
  normalizeBaseUrl,
  resolveExtensionSettings,
  sanitizeClipText,
} from '../clip-logic.js';

describe('@devbrain/extension clip-logic', () => {
  it('normalizes URLs and resolves extension settings with safe defaults', () => {
    expect(
      normalizeBaseUrl(' http://127.0.0.1:3100/// ', 'http://localhost:3100'),
    ).toBe('http://127.0.0.1:3100');
    expect(
      normalizeBaseUrl('javascript:alert(1)', 'http://127.0.0.1:3100'),
    ).toBe('http://127.0.0.1:3100');

    const resolved = resolveExtensionSettings({
      serverUrl: 'https://brain.example.com/',
      accessToken: '  secret-123  ',
      autoApprove: true,
    });
    expect(resolved).toEqual({
      serverUrl: 'https://brain.example.com',
      webUrl: DEFAULT_EXTENSION_SETTINGS.webUrl,
      accessToken: 'secret-123',
      capsuleEnabled: true,
      autoApprove: true,
    });
  });

  it('builds auth headers, sanitizes text, truncates oversized clips, and filters unsafe URLs', () => {
    expect(buildAuthHeaders('')).toEqual({
      'Content-Type': 'application/json',
    });
    expect(buildAuthHeaders('tok-abc')).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer tok-abc',
    });

    const cleaned = sanitizeClipText('Q: 什么是 MVCC？\r\n\r\n\r\nA:\u00a0多版本并发控制。  ');
    expect(cleaned).toBe('Q: 什么是 MVCC？\n\nA: 多版本并发控制。');

    const huge = sanitizeClipText('a'.repeat(MAX_CLIP_TEXT_CHARS + 500));
    expect(huge.length).toBe(MAX_CLIP_TEXT_CHARS);

    const body = buildClipRequestBody(
      {
        text: '  Redis 持久化对比  ',
        url: 'chrome://extensions',
        pageTitle: '  测试页  ',
        hintTags: [' redis ', ''],
      },
      { ...DEFAULT_EXTENSION_SETTINGS, autoApprove: true },
    );
    expect(body).toEqual({
      text: 'Redis 持久化对比',
      pageTitle: '测试页',
      hintTags: ['redis'],
      autoApprove: true,
    });
  });

  it('detects Feishu/Canvas rich text hosts and formats status labels', () => {
    expect(isCanvasRichTextHost('https://myteam.feishu.cn/docx/abc')).toBe(true);
    expect(isCanvasRichTextHost('https://team.larkoffice.com/wiki/123')).toBe(true);
    expect(isCanvasRichTextHost('https://docs.qq.com/doc/xyz')).toBe(true);
    expect(isCanvasRichTextHost('https://juejin.cn/post/123')).toBe(false);

    expect(formatJobStatusLabel('queued')).toBe('排队中');
    expect(formatJobStatusLabel('processing')).toBe('提炼中');
    expect(formatJobStatusLabel('succeeded')).toBe('已成卡');
    expect(formatJobStatusLabel('failed')).toBe('失败');
    expect(formatShortHost('https://www.juejin.cn/post/1')).toBe('juejin.cn');
    expect(formatShortHost(null)).toBe('剪贴板');
  });
});
