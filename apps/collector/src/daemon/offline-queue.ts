/**
 * 离线缓冲队列存储（OfflineQueueStore）。
 * 当工作电脑断网或个人服务端尚未启动时，把已完成第一层脱敏的增量段暂存到本机文件；
 * 服务恢复后按批次自动补发并确认出队，配合服务端幂等去重做到「不丢段、不重复」。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { NormalizedSessionSegment } from '@devbrain/shared';

interface PersistedQueueFile {
  version: 1;
  segments: NormalizedSessionSegment[];
}

export class OfflineQueueStore {
  private segments: NormalizedSessionSegment[] = [];
  private loaded = false;

  constructor(private readonly queueFilePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.queueFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedQueueFile>;
      this.segments = Array.isArray(parsed.segments) ? parsed.segments : [];
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
      this.segments = [];
    }
    this.loaded = true;
  }

  async ensureLoaded(): Promise<void> {
    if (!this.loaded) {
      await this.load();
    }
  }

  size(): number {
    return this.segments.length;
  }

  /** 入队时按 (source, externalSessionId, contentHash) 去重，避免重复堆积 */
  enqueue(newSegments: NormalizedSessionSegment[]): number {
    if (newSegments.length === 0) return 0;

    const existingKeys = new Set(
      this.segments.map(
        (s) => `${s.source}::${s.externalSessionId}::${s.contentHash}`,
      ),
    );

    let added = 0;
    for (const seg of newSegments) {
      const key = `${seg.source}::${seg.externalSessionId}::${seg.contentHash}`;
      if (!existingKeys.has(key)) {
        existingKeys.add(key);
        this.segments.push(seg);
        added += 1;
      }
    }
    return added;
  }

  peekBatch(batchSize = 20): NormalizedSessionSegment[] {
    return this.segments.slice(0, batchSize);
  }

  acknowledge(count: number): void {
    if (count <= 0) return;
    this.segments.splice(0, count);
  }

  async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.queueFilePath), { recursive: true });
    const payload: PersistedQueueFile = {
      version: 1,
      segments: this.segments,
    };
    const tmpPath = `${this.queueFilePath}.tmp.${process.pid}`;
    await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(tmpPath, this.queueFilePath);
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'ENOENT'
  );
}
