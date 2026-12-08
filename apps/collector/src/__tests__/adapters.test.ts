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
import { TraeAdapter } from '../adapters/trae-adapter.js';
import { WorkBuddyAdapter } from '../adapters/workbuddy-adapter.js';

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

  it('parses Trae CN session_memory JSONL, isolates cross-day seq, and skips non-session markdown files', async () => {
    const traeProjectsDir = await makeTempDir('devbrain-trae-');
    const namedDay1 = path.join(
      traeProjectsDir,
      '-Users-dev-project-invest-cockpit--p2-e3a6e56853ad',
      '20261207',
    );
    const namedDay2 = path.join(
      traeProjectsDir,
      '-Users-dev-project-invest-cockpit--p2-e3a6e56853ad',
      '20261208',
    );
    const chineseDashDir = path.join(
      traeProjectsDir,
      '-Users-dev-project---------p2-21258457',
      '20261208',
    );
    await fs.mkdir(namedDay1, { recursive: true });
    await fs.mkdir(namedDay2, { recursive: true });
    await fs.mkdir(chineseDashDir, { recursive: true });

    const sessFile1 = path.join(namedDay1, 'session_memory_sessabc123.jsonl');
    const sessFile2 = path.join(namedDay2, 'session_memory_sessabc123.jsonl');
    const dashSessFile = path.join(chineseDashDir, 'session_memory_sesscn01.jsonl');
    await fs.writeFile(path.join(namedDay2, 'topics.md'), '# Topics\n', 'utf8');
    await fs.writeFile(
      path.join(traeProjectsDir, '-Users-dev-project-invest-cockpit--p2-e3a6e56853ad', 'project_memory.md'),
      '# Project\n',
      'utf8',
    );

    await fs.writeFile(
      sessFile1,
      JSON.stringify({
        intent: '排查前端状态竞态问题',
        actions: ['复现请求并发顺序错乱', '引入 AbortController 取消旧请求'],
        outcome: '彻底消除切tab时旧响应覆盖新状态的竞态',
        learned: ['AbortController 是异步列表查询去重的高性价比手段'],
        message_summary_time: '2026-12-07 20:15:00',
        message_id: 'm1',
      }) + '\n',
      'utf8',
    );
    await fs.writeFile(
      sessFile2,
      JSON.stringify({
        intent: '总结原子 SQL 防超卖方案',
        actions: ['把查询+扣减两步合成单条条件 UPDATE'],
        outcome: '避免高并发库存扣成负数',
        learned: ['UPDATE stock SET qty = qty - 1 WHERE id = ? AND qty >= 1 保证原子性'],
        message_summary_time: '2026-12-08 10:08:01',
        message_id: 'm2',
      }) + '\n',
      'utf8',
    );
    await fs.writeFile(
      dashSessFile,
      JSON.stringify({
        intent: '学习 Docker 多阶段构建瘦身',
        actions: ['拆分为 builder 和 runtime 阶段'],
        outcome: '镜像体积从 1.2GB 降到 180MB',
        learned: ['生产阶段只拷贝 dist 与 prod dependencies'],
        message_summary_time: '2026-12-08 11:00:00',
        message_id: 'm3',
      }) + '\n',
      'utf8',
    );

    const adapter = new TraeAdapter([traeProjectsDir]);
    const discovered = await adapter.discoverFiles();
    expect(discovered).toEqual([dashSessFile, sessFile1, sessFile2].sort());

    const day1Res = await adapter.readIncremental(sessFile1);
    expect(day1Res.externalSessionId).toBe('sessabc123-20261207');
    expect(day1Res.projectName).toBe('invest-cockpit');
    expect(day1Res.messages).toHaveLength(2);
    expect(day1Res.messages[0]?.role).toBe('user');
    expect(day1Res.messages[0]?.content).toBe('排查前端状态竞态问题');
    expect(day1Res.messages[1]?.role).toBe('assistant');
    expect(day1Res.messages[1]?.content).toContain('结论：彻底消除切tab时旧响应覆盖新状态的竞态');
    expect(day1Res.messages[1]?.content).toContain('关键动作：');
    expect(day1Res.messages[1]?.content).toContain('沉淀要点：');
    expect(day1Res.nextCursor.seq).toBe(1);

    const day2Res = await adapter.readIncremental(sessFile2);
    expect(day2Res.externalSessionId).toBe('sessabc123-20261208');

    const dashRes = await adapter.readIncremental(dashSessFile);
    expect(dashRes.projectName).toBeUndefined();

    // 追加一行不完整半行时游标不前进，补齐换行后 seq 递增为 2
    const partial = JSON.stringify({
      intent: '追问行锁升级条件',
      actions: [],
      outcome: '无索引条件 UPDATE 会触发表锁/全间隙锁',
      learned: [],
      message_summary_time: '2026-12-08 10:15:00',
    });
    await fs.appendFile(sessFile2, partial, 'utf8');
    const mid = await adapter.readIncremental(sessFile2, day2Res.nextCursor);
    expect(mid.messages).toEqual([]);
    expect(mid.nextCursor.byteOffset).toBe(day2Res.nextCursor.byteOffset);

    await fs.appendFile(sessFile2, '\n', 'utf8');
    const delta = await adapter.readIncremental(sessFile2, mid.nextCursor);
    expect(delta.messages).toHaveLength(2);
    expect(delta.nextCursor.seq).toBe(2);
  });

  it('parses WorkBuddy JSONL, strips system-reminder tags, skips noise/summaries, and ignores rollback files', async () => {
    const wbRoot = await makeTempDir('devbrain-wb-');
    const projDir = path.join(wbRoot, 'Users-dev-project-ai-helper');
    await fs.mkdir(projDir, { recursive: true });

    const sessFile = path.join(projDir, 'wb-sess-001.jsonl');
    const rollbackFile = path.join(projDir, 'wb-sess-001.file-rollback.ndjson');
    await fs.writeFile(rollbackFile, '{"type":"snapshot"}\n', 'utf8');

    const lines = [
      JSON.stringify({
        type: 'file-history-snapshot',
        timestamp: 1796000000000,
      }),
      JSON.stringify({
        type: 'message',
        role: 'user',
        sessionId: 'wb-sess-001',
        cwd: '/Users/dev/project/ai-helper',
        timestamp: 1796000001000,
        content: [
          {
            type: 'input_text',
            text: '<system-reminder data-role="user-context">\n<user_info>OS: darwin</user_info>\n</system-reminder>\n\n<user_query>向量检索里的 HNSW 为什么比 IVF 更适合内存低延迟场景？</user_query>',
          },
        ],
      }),
      JSON.stringify({
        type: 'reasoning',
        timestamp: 1796000002000,
        content: { text: 'internal thinking' },
      }),
      JSON.stringify({
        type: 'function_call',
        name: 'read_file',
        timestamp: 1796000003000,
      }),
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        sessionId: 'wb-sess-001',
        cwd: '/Users/dev/project/ai-helper',
        timestamp: 1796000005000,
        content: [
          {
            type: 'output_text',
            text: 'HNSW 通过分层可导航小世界图直接跳转高密度邻居节点，查询复杂度接近 O(log N)。',
          },
        ],
      }),
      JSON.stringify({
        type: 'message',
        role: 'user',
        sessionId: 'wb-sess-001',
        timestamp: 1796000006000,
        content: [
          {
            type: 'input_text',
            text: '<conversation_history_summary>\nSummary:\nOld compressed summary\n</conversation_history_summary>',
          },
        ],
      }),
    ];

    await fs.writeFile(sessFile, `${lines.join('\n')}\n`, 'utf8');

    const adapter = new WorkBuddyAdapter(wbRoot);
    const discovered = await adapter.discoverFiles();
    expect(discovered).toEqual([sessFile]);
    expect(adapter.matchesFile(rollbackFile)).toBe(false);

    const first = await adapter.readIncremental(sessFile);
    expect(first.externalSessionId).toBe('wb-sess-001');
    expect(first.projectName).toBe('ai-helper');
    expect(first.messages).toHaveLength(2);
    expect(first.messages[0]).toEqual({
      role: 'user',
      content: '向量检索里的 HNSW 为什么比 IVF 更适合内存低延迟场景？',
      timestamp: new Date(1796000001000).toISOString(),
    });
    expect(first.messages[1]).toEqual({
      role: 'assistant',
      content: 'HNSW 通过分层可导航小世界图直接跳转高密度邻居节点，查询复杂度接近 O(log N)。',
      timestamp: new Date(1796000005000).toISOString(),
    });
    expect(first.nextCursor.seq).toBe(1);

    // 追加下一条用户追问，验证增量读取
    await fs.appendFile(
      sessFile,
      JSON.stringify({
        type: 'message',
        role: 'user',
        sessionId: 'wb-sess-001',
        timestamp: 1796000010000,
        content: [
          {
            type: 'input_text',
            text: '<system-reminder>ctx</system-reminder><user_query>efSearch 参数怎么调？</user_query>',
          },
        ],
      }) + '\n',
      'utf8',
    );
    const second = await adapter.readIncremental(sessFile, first.nextCursor);
    expect(second.messages).toHaveLength(1);
    expect(second.messages[0]?.content).toBe('efSearch 参数怎么调？');
    expect(second.nextCursor.seq).toBe(2);
  });
});
