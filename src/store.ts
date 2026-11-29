import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from './logger.js';
import type { StreamPairConfig } from './types.js';

export interface SavedPairEntry extends StreamPairConfig {
  id: string;
  createdAt: string;
}

/**
 * Lightweight JSON-backed store for pre-configured/processed pairs
 * keyed by Stremio content ID (e.g. "tt0133093" or "tt0903747:1:1").
 */
export class PairStore {
  private entries: SavedPairEntry[] = [];
  private loaded = false;

  constructor(private readonly filePath: string, private readonly logger: Logger) {}

  async init(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.entries = parsed;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn('Failed to load pair store, starting empty', {
          filePath: this.filePath,
          error: (err as Error).message,
        });
      }
      this.entries = [];
    }
  }

  private async persist(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(this.filePath, JSON.stringify(this.entries, null, 2), 'utf8');
    } catch (err) {
      this.logger.error('Failed to persist pair store', {
        filePath: this.filePath,
        error: (err as Error).message,
      });
    }
  }

  async listAll(): Promise<SavedPairEntry[]> {
    await this.init();
    return [...this.entries];
  }

  async getForId(contentId: string): Promise<SavedPairEntry[]> {
    await this.init();
    const normalized = contentId.trim();
    return this.entries.filter((e) => e.id === normalized || e.id === '*');
  }

  async save(contentId: string, pair: StreamPairConfig): Promise<SavedPairEntry> {
    await this.init();
    const entry: SavedPairEntry = {
      ...pair,
      id: contentId.trim() || '*',
      createdAt: new Date().toISOString(),
    };
    this.entries.unshift(entry);
    await this.persist();
    return entry;
  }

  async removeAt(index: number): Promise<boolean> {
    await this.init();
    if (index < 0 || index >= this.entries.length) return false;
    this.entries.splice(index, 1);
    await this.persist();
    return true;
  }
}
