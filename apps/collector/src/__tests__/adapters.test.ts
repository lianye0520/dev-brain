/**
 * CodexAdapter 与 GeminiAdapter 日志解析与增量游标单元测试。
 * 模拟真实磁盘 JSONL/JSON 会话日志，验证：
 * - Codex：session_meta 解析、过滤 developer 噪音、超长工具输出截断、追加增量、半行不完整挂起、文件截断重置；
 * - Gemini：Antigravity <USER_REQUEST> 抽取、跳过 thinking/GENERIC、以及 Gemini CLI session-*.json 增量读取。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAdapter } from '../adapters/codex-adapter.js';
import { GeminiAdapter } from '../adapters/gemini-adapter.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('CodexAdapter & GeminiAdapter', () => {
  it('parses Codex JSONL, skips developer noise, truncates tool output, handles partial lines & truncation', async () => {
    const codexDir = await makeTempDir('devbrain-codex-');
    const sessionDir = path.join(codexDir, '2026', '12', '06');
    await fs.mkdir(sessionDir, { recursive: true });
    const logFile = path.join(sessionDir, 'rollout-2026-12-06.jsonl');

    const initialLines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-06T08:00:00.000Z',
        payload: {
          session_id: 'codex-sess-001',
          cwd: '/Users/dev/workspace/checkout-service',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-06T08:00:01.000Z',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'System developer prompt' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-06T08:00:02.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '排查订单超时根因' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-06T08:00:03.000Z',
        payload: {
          type: 'function_call_output',
          name: 'run_command',
          output: 'X'.repeat(500),
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-06T08:00:05.000Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '已定位到连接池耗尽导致阻塞。' }],
        },
      }),
    ];

    await fs.writeFile(logFile, `${initialLines.join('\n')}\n`, 'utf8');

    const adapter = new CodexAdapter(codexDir, 100);
    const discovered = await adapter.discoverFiles();
    expect(discovered).toEqual([logFile]);

    const first = await adapter.readIncremental(logFile);
    expect(first.externalSessionId).toBe('codex-sess-001');
    expect(first.projectName).toBe('checkout-service');
    expect(first.nextCursor.seq).toBe(1);
    expect(first.messages).toHaveLength(3);
    expect(first.messages.map((m) => m.role)).toEqual(['user', 'tool', 'assistant']);
    expect(first.messages[1]?.truncated).toBe(true);
    expect(first.messages[1]?.content).toContain('[truncated');

    // 追加一行未写完的半行（无末尾 \n），游标不应前进
    const partialLine = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-06T08:01:00.000Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '怎么调整最大连接数？' }],
      },
    });
    await fs.appendFile(logFile, partialLine, 'utf8');

    const mid = await adapter.readIncremental(logFile, first.nextCursor);
    expect(mid.messages).toEqual([]);
    expect(mid.nextCursor.byteOffset).toBe(first.nextCursor.byteOffset);
    expect(mid.nextCursor.seq).toBe(1);

    // 补全换行符后即可增量读到该条消息且 seq 递增
    await fs.appendFile(logFile, '\n', 'utf8');
    const second = await adapter.readIncremental(logFile, mid.nextCursor);
    expect(second.messages).toHaveLength(1);
    expect(second.messages[0]?.content).toBe('怎么调整最大连接数？');
    expect(second.nextCursor.seq).toBe(2);

    // 模拟日志文件被截断重写，应自动重置从头读取
    const resetLine = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-06T09:00:00.000Z',
      payload: {
        type: 'message',
        role: 'user',
        content: '新文件首条消息',
      },
    });
    await fs.writeFile(logFile, `${resetLine}\n`, 'utf8');
    const afterReset = await adapter.readIncremental(logFile, second.nextCursor);
    expect(afterReset.messages).toHaveLength(1);
    expect(afterReset.messages[0]?.content).toBe('新文件首条消息');
    expect(afterReset.nextCursor.seq).toBe(1);
  });

  it('parses Antigravity transcript.jsonl and Gemini CLI session-*.json incrementally', async () => {
    const brainDir = await makeTempDir('devbrain-antigravity-');
    const cliDir = await makeTempDir('devbrain-geminicli-');

    const convDir = path.join(
      brainDir,
      'conv-1234-abcd',
      '.system_generated',
      'logs',
    );
    await fs.mkdir(convDir, { recursive: true });
    const transcriptFile = path.join(convDir, 'transcript.jsonl');

    const agLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-06T10:00:00Z',
        content:
          '<USER_REQUEST>\n帮我设计 Redis 缓存雪崩保护方案\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nclock\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-06T10:00:01Z',
        thinking: 'internal chain of thought should be ignored',
        tool_calls: [{ name: 'read_file' }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-06T10:00:02Z',
        content: 'raw tool stdout noise',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-06T10:00:05Z',
        thinking: 'hidden reasoning',
        content: '可以采用随机过期时间 + 互斥锁重建缓存。',
      }),
    ];
    await fs.writeFile(transcriptFile, `${agLines.join('\n')}\n`, 'utf8');

    const chatDir = path.join(cliDir, 'proj-hash', 'chats');
    await fs.mkdir(chatDir, { recursive: true });
    const cliFile = path.join(chatDir, 'session-2026-12-06.json');
    await fs.writeFile(
      cliFile,
      JSON.stringify({
        sessionId: 'cli-sess-99',
        messages: [
          {
            type: 'user',
            content: '解释一下 Go GMP 调度',
            timestamp: '2026-12-06T11:00:00Z',
          },
          {
            type: 'gemini',
            content: 'G 代表协程，M 代表内核线程，P 代表逻辑处理器。',
            timestamp: '2026-12-06T11:00:05Z',
          },
        ],
      }),
      'utf8',
    );

    const adapter = new GeminiAdapter(brainDir, cliDir);
    const files = await adapter.discoverFiles();
    expect(files).toHaveLength(2);

    const ag1 = await adapter.readIncremental(transcriptFile);
    expect(ag1.externalSessionId).toBe('conv-1234-abcd');
    expect(ag1.messages).toEqual([
      {
        role: 'user',
        content: '帮我设计 Redis 缓存雪崩保护方案',
        timestamp: '2026-12-06T10:00:00.000Z',
      },
      {
        role: 'assistant',
        content: '可以采用随机过期时间 + 互斥锁重建缓存。',
        timestamp: '2026-12-06T10:00:05.000Z',
      },
    ]);

    const cli1 = await adapter.readIncremental(cliFile);
    expect(cli1.externalSessionId).toBe('cli-sess-99');
    expect(cli1.messages).toHaveLength(2);
    expect(cli1.nextCursor.lastMessageCount).toBe(2);

    // Gemini CLI 会话追加第 3 条消息，应只读到第 3 条
    await fs.writeFile(
      cliFile,
      JSON.stringify({
        sessionId: 'cli-sess-99',
        messages: [
          { type: 'user', content: '解释一下 Go GMP 调度' },
          { type: 'gemini', content: 'G 代表协程，M 代表内核线程，P 代表逻辑处理器。' },
          { type: 'user', content: 'work stealing 怎么触发？' },
        ],
      }),
      'utf8',
    );
    const cli2 = await adapter.readIncremental(cliFile, cli1.nextCursor);
    expect(cli2.messages).toHaveLength(1);
    expect(cli2.messages[0]?.content).toBe('work stealing 怎么触发？');
    expect(cli2.nextCursor.seq).toBe(2);
  });
});
