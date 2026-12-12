import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../core/logger';

const log = new Logger('clangd.index');

export interface IndexStatus {
  /** Number of .idx shard files present. */
  fileCount: number;
  /** True while the file count is still growing. */
  indexing: boolean;
  /** Timestamp of last observed growth. */
  lastGrowthAt: number;
}

/**
 * Monitors clangd's background index by polling the index shard directory
 * (<compileCommandsDir>/.cache/clangd/index). Cheap: one readdir per interval,
 * only while clangd is running. "Indexing" = shard count grew since last poll;
 * declared finished after `stablePolls` consecutive unchanged polls.
 */
export class IndexMonitor {
  private timer: NodeJS.Timeout | null = null;
  private indexDir: string | null = null;
  private lastCount = -1;
  private stablePolls = 0;
  private status: IndexStatus = { fileCount: 0, indexing: false, lastGrowthAt: 0 };
  private readonly listeners = new Set<(s: IndexStatus) => void>();

  constructor(
    private readonly pollMs = 5000,
    private readonly stablePollsNeeded = 3,
  ) {}

  onChange(listener: (s: IndexStatus) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  getStatus(): IndexStatus {
    return this.status;
  }

  /** Point the monitor at a compile-commands directory; null disables it. */
  setCompileCommandsDir(dir: string | null): void {
    this.indexDir = dir ? path.join(dir, '.cache', 'clangd', 'index') : null;
    if (dir) this.poll(); // immediate first reading
  }

  /** Directory currently monitored (null when disabled). */
  getIndexDir(): string | null {
    return this.indexDir;
  }

  /** Delete all index shards so clangd rebuilds from scratch on restart. */
  async clear(): Promise<number> {
    if (!this.indexDir) return 0;
    let removed = 0;
    try {
      for (const e of fs.readdirSync(this.indexDir, { withFileTypes: true })) {
        if (!e.isFile() || !e.name.endsWith('.idx')) continue;
        fs.rmSync(path.join(this.indexDir, e.name), { force: true });
        removed++;
      }
    } catch {
      return 0;
    }
    this.lastCount = -1;
    this.stablePolls = 0;
    this.update({ fileCount: 0, indexing: false, lastGrowthAt: this.status.lastGrowthAt });
    log.info(`Cleared ${removed} index shards`);
    return removed;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private countIdxFiles(dir: string): number {
    try {
      let n = 0;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith('.idx')) n++;
      }
      return n;
    } catch {
      return -1; // dir missing → clangd hasn't indexed yet
    }
  }

  private poll(): void {
    if (!this.indexDir) {
      this.update({ fileCount: 0, indexing: false, lastGrowthAt: this.status.lastGrowthAt });
      return;
    }
    const count = this.countIdxFiles(this.indexDir);
    if (count < 0) {
      this.update({ fileCount: 0, indexing: false, lastGrowthAt: this.status.lastGrowthAt });
      return;
    }

    let indexing = this.status.indexing;
    if (count !== this.lastCount) {
      if (count > this.lastCount && this.lastCount >= 0) {
        indexing = true;
        this.stablePolls = 0;
      } else if (this.lastCount === -1) {
        // First observation: assume indexing if files already exist and clangd is running.
        indexing = count > 0;
        this.stablePolls = 0;
      } else {
        // count decreased (index cleared) — treat as (re)indexing start
        indexing = count > 0;
        this.stablePolls = 0;
      }
      this.lastCount = count;
      if (indexing) log.debug(`Index shards: ${count}`);
    } else {
      this.stablePolls++;
      if (this.stablePolls >= this.stablePollsNeeded && indexing) {
        indexing = false;
        log.info(`Background indexing appears complete (${count} shards)`);
      }
    }

    this.update({
      fileCount: count,
      indexing,
      lastGrowthAt: indexing ? Date.now() : this.status.lastGrowthAt,
    });
  }

  private update(s: IndexStatus): void {
    this.status = s;
    for (const l of this.listeners) {
      try { l(s); } catch { /* ignore */ }
    }
  }
}
