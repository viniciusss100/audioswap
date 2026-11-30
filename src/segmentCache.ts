interface CacheEntry {
  buffer: Buffer;
  expiresAt: number;
}

/**
 * Small LRU byte-bounded cache for generated HLS segments. The player often
 * retries the same segment after a stall or seek; serving it from memory avoids
 * spawning FFmpeg again and removes the extra startup delay.
 */
export class SegmentCache {
  private readonly entries = new Map<string, CacheEntry>();
  private totalBytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly ttlMs: number
  ) {}

  get(key: string): Buffer | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.remove(key, entry);
      return undefined;
    }
    // Refresh LRU order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.buffer;
  }

  set(key: string, buffer: Buffer): void {
    if (buffer.length === 0 || buffer.length > this.maxBytes) return;
    this.purgeExpired();
    const existing = this.entries.get(key);
    if (existing) this.remove(key, existing);

    const entry: CacheEntry = { buffer, expiresAt: Date.now() + this.ttlMs };
    this.entries.set(key, entry);
    this.totalBytes += buffer.length;
    this.evict();
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  clear(): number {
    const count = this.entries.size;
    this.entries.clear();
    this.totalBytes = 0;
    return count;
  }

  private remove(key: string, entry: CacheEntry): void {
    this.entries.delete(key);
    this.totalBytes -= entry.buffer.length;
  }

  private purgeExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.remove(key, entry);
    }
  }

  private evict(): void {
    while (this.totalBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const entry = this.entries.get(oldestKey);
      if (!entry) break;
      this.remove(oldestKey, entry);
    }
  }
}
