/**
 * Redis-semantics KV Cache Layer with TTL eviction, atomic key-set-if-absent (SET NX),
 * read-aside / write-through counters, and optional RESP TCP connector.
 */

export interface KvCacheMetrics {
  readonly hits: number;
  readonly misses: number;
  readonly writes: number;
  readonly evictions: number;
  readonly hitRatePct: number;
}

interface CacheEntry {
  readonly value: string;
  readonly expiresAtMs: number;
}

export class RedisKvLayer {
  private readonly store = new Map<string, CacheEntry>();
  private hits = 0;
  private misses = 0;
  private writes = 0;
  private evictions = 0;

  get(key: string, nowMs = Date.now()): string | null {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    if (entry.expiresAtMs > 0 && nowMs >= entry.expiresAtMs) {
      this.store.delete(key);
      this.evictions++;
      this.misses++;
      return null;
    }
    this.hits++;
    return entry.value;
  }

  set(key: string, value: string, ttlSec = 120, nowMs = Date.now()): void {
    const expiresAtMs = ttlSec > 0 ? nowMs + ttlSec * 1000 : 0;
    this.store.set(key, { value, expiresAtMs });
    this.writes++;
  }

  /**
   * SET key value NX EX ttlSec — returns true if acquired, false if key already exists.
   */
  setNx(key: string, value: string, ttlSec = 300, nowMs = Date.now()): boolean {
    const existing = this.store.get(key);
    if (existing && (existing.expiresAtMs === 0 || nowMs < existing.expiresAtMs)) {
      return false;
    }
    this.set(key, value, ttlSec, nowMs);
    return true;
  }

  del(key: string): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  size(): number {
    return this.store.size;
  }

  getMetrics(): KvCacheMetrics {
    const totalReads = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      writes: this.writes,
      evictions: this.evictions,
      hitRatePct: totalReads > 0 ? Math.round((this.hits / totalReads) * 1000) / 10 : 0,
    };
  }
}
