/**
 * @devbrain/web API 客户端单元测试。
 * 验证多环境 Server URL 拼接、鉴权请求头注入、401 自动呼出登录门禁、
 * 422 手动链接降级异常、409 回滚冲突信息透传，以及列表筛选 query 参数构造。
 */
import { describe, expect, it, vi } from 'vitest';
import { ApiError, DevBrainApiClient } from '../lib/api-client.js';
import type { ConnectionConfig } from '../lib/connection.js';

describe('DevBrainApiClient', () => {
  it('uses same-origin path by default and prepends normalized remote serverUrl with auth headers', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    let config: ConnectionConfig = { serverUrl: '', accessToken: '' };

    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: (init?.headers as Record<string, string>) ?? {},
      });
      return new Response(
        JSON.stringify({ ok: true, service: 'devbrain-server', time: 'now' }),
        { status: 200 },
      );
    };

    const client = new DevBrainApiClient(() => config, { fetcher: mockFetch });
    await client.health();

    expect(calls[0]?.url).toBe('/api/health');
    expect(calls[0]?.headers.authorization).toBeUndefined();

    // 切换为云端地址 + 访问口令
    config = {
      serverUrl: 'https://brain.example.com///',
      accessToken: 'my-secret-token',
    };
    await client.health();

    expect(calls[1]?.url).toBe('https://brain.example.com/api/health');
    expect(calls[1]?.headers.authorization).toBe('Bearer my-secret-token');
    expect(calls[1]?.headers['x-devbrain-token']).toBe('my-secret-token');
  });

  it('triggers onUnauthorized on 401 and preserves structured body for 422 and 409 errors', async () => {
    const onUnauthorized = vi.fn();

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/settings')) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
        });
      }
      if (url.endsWith('/api/ingest/manual')) {
        return new Response(
          JSON.stringify({ error: 'URL returned HTTP 403. Please paste text.' }),
          { status: 422 },
        );
      }
      if (url.includes('/revert')) {
        return new Response(
          JSON.stringify({
            reverted: false,
            resetCardIds: [],
            conflictFiles: ['knowledge/redis-lock.md'],
            message: 'Cannot auto-revert due to conflicts',
          }),
          { status: 409 },
        );
      }
      return new Response('{}', { status: 200 });
    };

    const client = new DevBrainApiClient(
      () => ({ serverUrl: '', accessToken: 'bad' }),
      { fetcher: mockFetch, onUnauthorized },
    );

    await expect(client.getSettings()).rejects.toMatchObject({
      status: 401,
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    await expect(
      client.ingestManual({ url: 'https://mp.weixin.qq.com/s/test', tags: [] }),
    ).rejects.toMatchObject({
      status: 422,
      message: 'URL returned HTTP 403. Please paste text.',
    });

    try {
      await client.revertWikiCommit('abc1234');
      expect.unreachable('should throw ApiError 409');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(409);
      expect(apiErr.body).toMatchObject({
        reverted: false,
        conflictFiles: ['knowledge/redis-lock.md'],
      });
    }
  });

  it('constructs query strings properly for wiki pages and agent runs', async () => {
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      if (String(input).includes('/api/wiki/pages')) {
        return new Response(JSON.stringify({ mode: 'search', hits: [] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ runs: [] }), { status: 200 });
    };

    const client = new DevBrainApiClient(
      () => ({ serverUrl: '', accessToken: '' }),
      { fetcher: mockFetch },
    );

    await client.listWikiPages({ category: 'career', q: '网关 限流' });
    await client.listRuns({ runType: 'wiki_compile', limit: 15 });

    expect(seenUrls[0]).toBe(
      '/api/wiki/pages?category=career&q=%E7%BD%91%E5%85%B3+%E9%99%90%E6%B5%81',
    );
    expect(seenUrls[1]).toBe('/api/runs?runType=wiki_compile&limit=15');
  });

  it('calls POST /api/cards/:id/rewrite and returns preview and proposals', async () => {
    let capturedMethod = '';
    let capturedBody = '';
    const mockFetch: typeof fetch = async (input, init) => {
      expect(String(input)).toBe('/api/cards/card-42/rewrite');
      capturedMethod = init?.method ?? 'GET';
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          cardId: 'card-42',
          rewritten: {
            category: 'career',
            title: '精简重写标题',
            summary: '一句话结论',
            contentMd: '- 要点 1',
            tags: ['perf'],
            redactionWarnings: [],
          },
          assistantNote: '已精简正文',
          proposals: [
            {
              kind: 'set_detail_level',
              detailLevel: 'concise',
              reason: '减少冗余',
            },
          ],
          usage: { inputTokens: 120, outputTokens: 60 },
        }),
        { status: 200 },
      );
    };

    const client = new DevBrainApiClient(
      () => ({ serverUrl: '', accessToken: '' }),
      { fetcher: mockFetch },
    );

    const res = await client.rewriteCard('card-42', {
      instruction: '压成要点',
      includeStyleProposals: true,
    });

    expect(capturedMethod).toBe('POST');
    expect(JSON.parse(capturedBody)).toEqual({
      instruction: '压成要点',
      includeStyleProposals: true,
    });
    expect(res.rewritten.title).toBe('精简重写标题');
    expect(res.proposals).toHaveLength(1);
  });

  it('calls GET /api/agents/probe and returns structured probe results', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      expect(String(input)).toBe('/api/agents/probe');
      expect(init?.method ?? 'GET').toBe('GET');
      return new Response(
        JSON.stringify({
          probedAt: '2026-12-08T09:30:00.000Z',
          probeOrigin: 'server_local',
          collectorOnline: true,
          collector: {
            lastHeartbeatAt: '2026-12-08T09:29:00.000Z',
            lastSyncAt: '2026-12-08T09:28:00.000Z',
            hostname: 'mac-dev',
            collectorVersion: '0.1.0',
            activeAdapters: ['codex', 'gemini'],
            queuedCount: 0,
          },
          agents: [
            {
              source: 'trae',
              label: 'Trae CN',
              status: 'detected_unwatched',
              adapterEnabled: false,
              detectedOnHost: true,
              sessionFileCount: 6,
              latestFileAt: '2026-12-08T09:00:00.000Z',
              paths: ['~/.trae-cn/memory/projects'],
              pendingSegments: 0,
              doneSegments: 10,
              lastIngestedAt: '2026-12-08T08:00:00.000Z',
            },
          ],
        }),
        { status: 200 },
      );
    };

    const client = new DevBrainApiClient(
      () => ({ serverUrl: '', accessToken: '' }),
      { fetcher: mockFetch },
    );

    const probe = await client.probeAgents();
    expect(probe.probeOrigin).toBe('server_local');
    expect(probe.agents[0]?.source).toBe('trae');
    expect(probe.agents[0]?.status).toBe('detected_unwatched');
  });

  it('calls GET /api/briefings/calendar with limit query param', async () => {
    const mockFetch: typeof fetch = async (input) => {
      expect(String(input)).toBe('/api/briefings/calendar?limit=14');
      return new Response(
        JSON.stringify({
          timezone: 'Asia/Shanghai',
          days: [
            {
              date: '2026-12-08',
              hasBriefing: true,
              briefingStatus: 'ready_for_review',
              cardCount: 5,
              pendingCardCount: 5,
              pendingSegmentCount: 0,
            },
          ],
        }),
        { status: 200 },
      );
    };

    const client = new DevBrainApiClient(
      () => ({ serverUrl: '', accessToken: '' }),
      { fetcher: mockFetch },
    );

    const cal = await client.getBriefingCalendar(14);
    expect(cal.timezone).toBe('Asia/Shanghai');
    expect(cal.days).toHaveLength(1);
    expect(cal.days[0]?.date).toBe('2026-12-08');
  });
});
