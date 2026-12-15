import { performance } from "node:perf_hooks";
import { RedisKvLayer } from "../src/infra/kvCache.ts";
import { MobilityRepository } from "../src/infra/repository.ts";

const TOTAL_BOOKINGS = 500;
const TOTAL_READS = 10000;

const cache = new RedisKvLayer();
const repo = new MobilityRepository(":memory:", cache);
repo.seedSampleFleet("bengaluru");

const bookingIds: string[] = [];
const writeStart = performance.now();
for (let i = 0; i < TOTAL_BOOKINGS; i++) {
  const res = repo.createBooking({
    idempotencyKey: `bench-idem-${i}`,
    riderId: "rider-demo-1",
    cityCode: "bengaluru",
    variant: i % 5 === 0 ? "RENTAL" : "ONE_WAY",
    vehicleTier: i % 3 === 0 ? "MINI" : "AUTO",
    pickup: { lat: 12.9352 + (i % 10) * 0.001, lng: 77.6245 },
    drop: i % 5 === 0 ? null : { lat: 12.9716, lng: 77.5946 },
    rentalHours: i % 5 === 0 ? 4 : null,
    demandSupplyRatio: 1.0,
  });
  if (res.ok) bookingIds.push(res.value.id);
}
const writeMs = performance.now() - writeStart;

// Simulate mixed warm/cold cache traffic: evict 10% of cache keys before read sweep
for (let i = 0; i < bookingIds.length; i += 10) {
  cache.del(`booking:${bookingIds[i]}`);
}

const cachedLatenciesMs: number[] = [];
for (let i = 0; i < TOTAL_READS; i++) {
  // Zipf-like skew: 80% hot active rides, 20% tail
  const idx = i % 5 === 0 ? i % bookingIds.length : i % Math.max(1, Math.floor(bookingIds.length * 0.25));
  const id = bookingIds[idx]!;
  const t0 = performance.now();
  const r = repo.getBookingById(id);
  cachedLatenciesMs.push(performance.now() - t0);
  if (!r.ok) throw new Error("Unexpected miss");
}

const dbLatenciesMs: number[] = [];
for (let i = 0; i < TOTAL_READS; i++) {
  const id = bookingIds[i % bookingIds.length]!;
  const t0 = performance.now();
  const r = repo.getBookingDirectFromDb(id);
  dbLatenciesMs.push(performance.now() - t0);
  if (!r.ok) throw new Error("Unexpected direct DB miss");
}

const percentile = (arr: number[], p: number): number => {
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round((sorted[idx] ?? 0) * 1000) / 1000;
};

const totalCachedMs = cachedLatenciesMs.reduce((a, b) => a + b, 0);
const totalDbMs = dbLatenciesMs.reduce((a, b) => a + b, 0);
const stats = repo.getStats();

console.log("=== YatriDSL Mobility Engine Benchmark ===");
console.log(`Bookings created (with WAL SQLite + Redis write-through): ${bookingIds.length} in ${writeMs.toFixed(1)} ms`);
console.log(`Logical hot reads: ${stats.logicalReads} | DB reads executed: ${stats.dbReads}`);
console.log(`DB read load reduction: ${stats.dbLoadReductionPct}% (Cache hit rate: ${stats.cacheMetrics.hitRatePct}%)`);
console.log(`Redis Read-Aside -> Throughput: ${Math.round((TOTAL_READS / totalCachedMs) * 1000)} reads/sec | p50: ${percentile(cachedLatenciesMs, 50)} ms | p99: ${percentile(cachedLatenciesMs, 99)} ms`);
console.log(`Direct SQLite    -> Throughput: ${Math.round((TOTAL_READS / totalDbMs) * 1000)} reads/sec | p50: ${percentile(dbLatenciesMs, 50)} ms | p99: ${percentile(dbLatenciesMs, 99)} ms`);

repo.close();
