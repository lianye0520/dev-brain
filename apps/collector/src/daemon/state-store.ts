/**
 * 文件增量游标持久化存储（CursorStateStore）。
 * 记录每个本地日志文件已消费到的 inode、字节偏移量与递增 seq，
 * 写入时采用「写临时文件 -> rename 原子替换」策略，防止断电或进程中断损坏状态文件。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FileCursor } from '../adapters/types.js';

interface PersistedStateFile {
  version: 1;
  cursors: Record<string, FileCursor>;
}

export class CursorStateStore {
  private cursors: Record<string, FileCursor> = {};
  private loaded = false;

  constructor(private readonly stateFilePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedStateFile>;
      this.cursors =
        parsed && typeof parsed.cursors === 'object' && parsed.cursors !== null
          ? parsed.cursors
          : {};
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
      this.cursors = {};
    }
    this.loaded = true;
  }

  async ensureLoaded(): Promise<void> {
    if (!this.loaded) {
      await this.load();
    }
  }

  get(filePath: string): FileCursor | undefined {
    return this.cursors[path.resolve(filePath)];
  }

  set(filePath: string, cursor: FileCursor): void {
    this.cursors[path.resolve(filePath)] = cursor;
  }

  async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.stateFilePath), { recursive: true });
    const payload: PersistedStateFile = {
      version: 1,
      cursors: this.cursors,
    };
    const tmpPath = `${this.stateFilePath}.tmp.${process.pid}`;
    await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(tmpPath, this.stateFilePath);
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
