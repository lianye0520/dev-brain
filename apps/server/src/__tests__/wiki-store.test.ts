/**
 * WikiStore 集成测试（全部使用 os.tmpdir() 临时目录，不污染工作区）。
 * 重点验证：仓库初始化、路径与 Frontmatter 安全护栏、词条增改查、
 * 确定性 index.md/log.md 重建、Git Diff、非 HEAD 历史提交无冲突回滚，以及正文冲突时的安全中止。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WikiCommitRecord, WikiFrontmatter } from '@devbrain/shared';
import { WikiStore } from '../wiki/wiki-store.js';

const tempDirs: string[] = [];

async function createTempWikiStore(): Promise<{ dir: string; store: WikiStore }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-wiki-test-'));
  tempDirs.push(dir);
  const store = new WikiStore(dir);
  await store.init();
  return { dir, store };
}

function makeFrontmatter(
  overrides: Partial<WikiFrontmatter> & Pick<WikiFrontmatter, 'id' | 'title' | 'summary' | 'category'>,
): WikiFrontmatter {
  return {
    tags: ['test'],
    created_at: '2026-12-06',
    updated_at: '2026-12-06',
    sources: ['briefing-2026-12-06'],
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('WikiStore', () => {
  it('initializes career/, knowledge/, index.md, log.md and initial git commit', async () => {
    const { dir, store } = await createTempWikiStore();

    const entries = await fs.readdir(dir);
    expect(entries).toEqual(
      expect.arrayContaining(['.git', 'career', 'knowledge', 'index.md', 'log.md']),
    );

    const indexContent = await store.readIndex();
    const logContent = await store.readLog();
    expect(indexContent).toContain('# DevBrain LLM-Wiki 索引');
    expect(logContent).toContain('# DevBrain Wiki 变更日志');
    await expect(store.ensureCleanWorkspace()).resolves.toBeUndefined();
  });

  it('rejects path traversal, reserved files, and mismatched frontmatter', async () => {
    const { store } = await createTempWikiStore();

    expect(() => store.assertSafeContentPath('../etc/passwd')).toThrow();
    expect(() => store.assertSafeContentPath('index.md')).toThrow();
    expect(() => store.assertSafeContentPath('log.md')).toThrow();
    expect(() => store.assertSafeContentPath('career/Invalid Name.md')).toThrow();

    await expect(
      store.createPage(
        'career',
        'redis-lock',
        makeFrontmatter({
          id: 'other-id',
          title: 'Mismatch',
          summary: 'Mismatch summary',
          category: 'career',
        }),
        'Body',
      ),
    ).rejects.toThrow();

    await expect(
      store.createPage(
        'career',
        'redis-lock',
        makeFrontmatter({
          id: 'redis-lock',
          title: 'Category mismatch',
          summary: 'Summary',
          category: 'knowledge',
        }),
        'Body',
      ),
    ).rejects.toThrow();
  });

  it('supports create, update, deterministic index/log rebuild, keyword search, and commit diff', async () => {
    const { store } = await createTempWikiStore();

    await store.createPage(
      'knowledge',
      'redis-lock',
      makeFrontmatter({
        id: 'redis-lock',
        title: 'Redis 分布式锁取舍',
        summary: '对比单节点 SET NX PX 与 Redlock 的工程取舍。',
        category: 'knowledge',
        tags: ['redis', 'distributed'],
      }),
      '## 核心概念\n\n使用 Lua 脚本校验 token 后释放锁。',
    );

    const commit1 = await store.commitChanges({
      summary: '新增 Redis 分布式锁词条',
      existingCommits: [],
    });
    expect(commit1.changedFiles).toEqual(['knowledge/redis-lock.md']);

    const diff1 = await store.getCommitDiff(commit1.commitHash);
    expect(diff1.files.some((f) => f.path === 'knowledge/redis-lock.md' && f.status === 'added')).toBe(true);
    expect(diff1.files.some((f) => f.path === 'index.md')).toBe(true);

    const hits = await store.searchWiki('Lua 释放锁');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.path).toBe('knowledge/redis-lock.md');

    await store.updatePage(
      'knowledge/redis-lock.md',
      makeFrontmatter({
        id: 'redis-lock',
        title: 'Redis 分布式锁取舍',
        summary: '对比单节点 SET NX PX 与 Redlock 的工程取舍。',
        category: 'knowledge',
        tags: ['redis', 'distributed'],
        updated_at: '2026-12-07',
      }),
      '## 核心概念\n\n使用 Lua 脚本校验 token 后释放锁。\n\n## 补充坑点\n\n配合 Watchdog 续期避免长任务提前过期。',
    );

    const commitRecords: WikiCommitRecord[] = [
      {
        id: 'c1',
        userId: 'local',
        briefingId: null,
        commitHash: commit1.commitHash,
        summary: '新增 Redis 分布式锁词条',
        changedFiles: commit1.changedFiles,
        cardIds: ['card-1'],
        revertedByHash: null,
        createdAt: '2026-12-06T10:00:00.000Z',
      },
    ];

    const commit2 = await store.commitChanges({
      summary: '补充 Watchdog 续期坑点',
      existingCommits: commitRecords,
    });
    const diff2 = await store.getCommitDiff(commit2.commitHash);
    const updatedPageDiff = diff2.files.find(
      (f) => f.path === 'knowledge/redis-lock.md',
    );
    expect(updatedPageDiff?.status).toBe('modified');
    expect(updatedPageDiff?.diff).toContain('Watchdog');
  });

  it('reverts HEAD commit cleanly', async () => {
    const { store } = await createTempWikiStore();

    await store.createPage(
      'career',
      'gateway-timeout',
      makeFrontmatter({
        id: 'gateway-timeout',
        title: '网关 P99 延迟优化',
        summary: '通过连接池复用与异步化将网关 P99 降低 40%。',
        category: 'career',
      }),
      '## 背景与难题\n\n高峰期网关频繁超时。',
    );

    const commit1 = await store.commitChanges({
      summary: '入库网关优化履历',
      existingCommits: [],
    });

    const records: WikiCommitRecord[] = [
      {
        id: 'c1',
        userId: 'local',
        briefingId: null,
        commitHash: commit1.commitHash,
        summary: '入库网关优化履历',
        changedFiles: commit1.changedFiles,
        cardIds: ['card-1'],
        revertedByHash: null,
        createdAt: '2026-12-06T10:00:00.000Z',
      },
    ];

    const revertResult = await store.revertCommit(commit1.commitHash, records);
    expect(revertResult.reverted).toBe(true);
    expect(revertResult.revertCommitHash).toBeTruthy();

    // 回滚后页面应消失，且索引和工作区均保持干净
    expect(await store.readPage('career/gateway-timeout.md')).toBeNull();
    expect(await store.readIndex()).toContain('履历与架构 (0)');
    expect(await store.readLog()).toContain('[已回滚:');
    await expect(store.ensureCleanWorkspace()).resolves.toBeUndefined();
  });

  it('reverts an older non-HEAD commit touching a different page without index/log conflicts', async () => {
    const { store } = await createTempWikiStore();

    await store.createPage(
      'career',
      'page-a',
      makeFrontmatter({
        id: 'page-a',
        title: 'Page A',
        summary: 'Summary A',
        category: 'career',
      }),
      'Content A',
    );
    const c1 = await store.commitChanges({
      summary: '新增 Page A',
      existingCommits: [],
    });

    const records: WikiCommitRecord[] = [
      {
        id: 'c1',
        userId: 'local',
        briefingId: null,
        commitHash: c1.commitHash,
        summary: '新增 Page A',
        changedFiles: c1.changedFiles,
        cardIds: ['card-a'],
        revertedByHash: null,
        createdAt: '2026-12-06T10:00:00.000Z',
      },
    ];

    await store.createPage(
      'knowledge',
      'page-b',
      makeFrontmatter({
        id: 'page-b',
        title: 'Page B',
        summary: 'Summary B',
        category: 'knowledge',
      }),
      'Content B',
    );
    const c2 = await store.commitChanges({
      summary: '新增 Page B',
      existingCommits: records,
    });
    records.push({
      id: 'c2',
      userId: 'local',
      briefingId: null,
      commitHash: c2.commitHash,
      summary: '新增 Page B',
      changedFiles: c2.changedFiles,
      cardIds: ['card-b'],
      revertedByHash: null,
      createdAt: '2026-12-06T11:00:00.000Z',
    });

    // 即使 c1 与 c2 都修改了 index.md 与 log.md，因为索引是程序确定性重建，回滚非 HEAD 的 c1 仍能一次成功
    const revertResult = await store.revertCommit(c1.commitHash, records);
    expect(revertResult.reverted).toBe(true);
    expect(await store.readPage('career/page-a.md')).toBeNull();
    expect(await store.readPage('knowledge/page-b.md')).not.toBeNull();
    expect(await store.readIndex()).toContain('Page B');
    expect(await store.readIndex()).not.toContain('Page A');
  });

  it('aborts safely and keeps workspace clean when reverting a conflicted content commit', async () => {
    const { store } = await createTempWikiStore();

    await store.createPage(
      'knowledge',
      'conflict-note',
      makeFrontmatter({
        id: 'conflict-note',
        title: 'Conflict Note',
        summary: 'Initial summary',
        category: 'knowledge',
      }),
      'Line 1: initial version',
    );
    const c1 = await store.commitChanges({
      summary: '初始版本',
      existingCommits: [],
    });

    const records: WikiCommitRecord[] = [
      {
        id: 'c1',
        userId: 'local',
        briefingId: null,
        commitHash: c1.commitHash,
        summary: '初始版本',
        changedFiles: c1.changedFiles,
        cardIds: ['card-1'],
        revertedByHash: null,
        createdAt: '2026-12-06T10:00:00.000Z',
      },
    ];

    // 第二次提交改动了同一行，使 c2 直接依赖 c1 写入的上下文行
    await store.updatePage(
      'knowledge/conflict-note.md',
      makeFrontmatter({
        id: 'conflict-note',
        title: 'Conflict Note',
        summary: 'Updated summary',
        category: 'knowledge',
        updated_at: '2026-12-07',
      }),
      'Line 1: modified in second commit\nLine 2: extra detail',
    );
    const c2 = await store.commitChanges({
      summary: '第二次修改同行',
      existingCommits: records,
    });
    records.push({
      id: 'c2',
      userId: 'local',
      briefingId: null,
      commitHash: c2.commitHash,
      summary: '第二次修改同行',
      changedFiles: c2.changedFiles,
      cardIds: ['card-2'],
      revertedByHash: null,
      createdAt: '2026-12-06T11:00:00.000Z',
    });

    const revertResult = await store.revertCommit(c1.commitHash, records);
    expect(revertResult.reverted).toBe(false);
    expect(revertResult.conflictFiles).toContain('knowledge/conflict-note.md');
    // 发生正文冲突后，工作区必须完全恢复干净，不能残留冲突标记
    await expect(store.ensureCleanWorkspace()).resolves.toBeUndefined();
    const pageAfterAbort = await store.readPage('knowledge/conflict-note.md');
    expect(pageAfterAbort?.contentMd).toContain('Line 1: modified in second commit');
  });

  it('supports custom categories, dynamic index sections, and blocks createPage in archived categories', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-wiki-cat-'));
    tempDirs.push(dir);

    const customCategories = [
      {
        slug: 'career',
        name: '履历与架构',
        description: '项目架构',
        archived: false,
      },
      {
        slug: 'troubleshooting',
        name: '线上排障录',
        description: '生产故障定位与止血',
        archived: false,
      },
    ];

    const store = new WikiStore(dir, customCategories);
    await store.init();

    // 未配置的目录路径必须被白名单拦截
    expect(() => store.assertSafeContentPath('unknown/a.md')).toThrow();

    await store.createPage(
      'troubleshooting',
      'oom-heapdump',
      makeFrontmatter({
        id: 'oom-heapdump',
        title: 'Node 进程内存泄漏排查',
        summary: '通过 heapdump 定位大对象闭包引用。',
        category: 'troubleshooting',
      }),
      '## 故障现象\n\nRSS 持续攀升。',
    );
    await store.commitChanges({
      summary: '新增排障记录',
      existingCommits: [],
    });

    const indexMd = await store.readIndex();
    expect(indexMd).toContain('## 线上排障录 (1)');
    expect(indexMd).toContain('[Node 进程内存泄漏排查](./troubleshooting/oom-heapdump.md)');

    // 归档 troubleshooting 后：禁止新建，但已有历史页面依然可读与可更新
    store.setCategories([
      {
        slug: 'career',
        name: '履历与架构',
        description: '项目架构',
        archived: false,
      },
      {
        slug: 'troubleshooting',
        name: '线上排障录',
        description: '生产故障定位与止血',
        archived: true,
      },
    ]);

    await expect(
      store.createPage(
        'troubleshooting',
        'new-incident',
        makeFrontmatter({
          id: 'new-incident',
          title: 'Archived reject',
          summary: 'Should reject',
          category: 'troubleshooting',
        }),
        'Body',
      ),
    ).rejects.toThrow(/archived/i);

    const oldPage = await store.readPage('troubleshooting/oom-heapdump.md');
    expect(oldPage?.frontmatter.title).toBe('Node 进程内存泄漏排查');

    await store.rebuildIndexAndLog([]);
    expect(await store.readIndex()).toContain('## 线上排障录（已归档） (1)');
  });
});
