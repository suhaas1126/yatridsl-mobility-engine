import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { transitionBooking } from "../domain/bookingStateMachine.ts";
import { calculateFare, matchBestDriver } from "../domain/fareEngine.ts";
import { err, ok, type Result } from "../fp/result.ts";
import type {
  BookingEvent,
  BookingRecord,
  BookingStatus,
  DomainError,
  DriverCandidate,
  GeoPoint,
  RideVariant,
  VehicleTier,
} from "../fp/types.ts";
import { RedisKvLayer } from "./kvCache.ts";

export interface CreateBookingCommand {
  readonly idempotencyKey: string;
  readonly riderId: string;
  readonly cityCode: string;
  readonly variant: RideVariant;
  readonly vehicleTier: VehicleTier;
  readonly pickup: GeoPoint;
  readonly drop: GeoPoint | null;
  readonly rentalHours: number | null;
  readonly demandSupplyRatio: number;
}

export interface RepositoryStats {
  readonly logicalReads: number;
  readonly dbReads: number;
  readonly dbWrites: number;
  readonly dbLoadReductionPct: number;
  readonly cacheMetrics: ReturnType<RedisKvLayer["getMetrics"]>;
}

const here = dirname(fileURLToPath(import.meta.url));
const defaultSchemaPath = resolve(here, "../generated/schema.sql");

interface DbBookingRow {
  id: string;
  idempotencyKey: string;
  riderId: string;
  driverId: string | null;
  cityCode: string;
  variant: RideVariant;
  vehicleTier: VehicleTier;
  status: BookingStatus;
  pickupLat: number;
  pickupLng: number;
  dropLat: number | null;
  dropLng: number | null;
  rentalHours: number | null;
  estimatedFarePaise: number;
  finalFarePaise: number | null;
  otpCode: string;
  createdAt: string;
  updatedAt: string;
}

const rowToRecord = (row: DbBookingRow): BookingRecord => ({
  id: row.id,
  idempotencyKey: row.idempotencyKey,
  riderId: row.riderId,
  driverId: row.driverId,
  cityCode: row.cityCode,
  variant: row.variant,
  vehicleTier: row.vehicleTier,
  status: row.status,
  pickup: { lat: row.pickupLat, lng: row.pickupLng },
  drop: row.dropLat !== null && row.dropLng !== null ? { lat: row.dropLat, lng: row.dropLng } : null,
  rentalHours: row.rentalHours,
  estimatedFarePaise: row.estimatedFarePaise,
  finalFarePaise: row.finalFarePaise,
  otpCode: row.otpCode,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export class MobilityRepository {
  private readonly db: DatabaseSync;
  private readonly cache: RedisKvLayer;
  private logicalReads = 0;
  private dbReads = 0;
  private dbWrites = 0;

  constructor(dbPath = ":memory:", cache = new RedisKvLayer()) {
    this.db = new DatabaseSync(dbPath);
    this.cache = cache;
    const ddl = readFileSync(defaultSchemaPath, "utf8");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(ddl);
  }

  seedSampleFleet(cityCode = "bengaluru"): readonly DriverCandidate[] {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO riders (id, name, phone, cityCode, createdAt) VALUES (?, ?, ?, ?, ?)`,
      )
      .run("rider-demo-1", "Aarav Rao", "+919900011122", cityCode, now);

    const drivers: DriverCandidate[] = [
      {
        id: "driver-auto-1",
        name: "Ramesh Gowda",
        vehicleTier: "AUTO",
        plateNumber: "KA05AB1234",
        cityCode,
        rating: 4.92,
        isAvailable: true,
        location: { lat: 12.9352, lng: 77.6245 },
      },
      {
        id: "driver-mini-1",
        name: "Suresh Kumar",
        vehicleTier: "MINI",
        plateNumber: "KA01CD5678",
        cityCode,
        rating: 4.85,
        isAvailable: true,
        location: { lat: 12.938, lng: 77.621 },
      },
      {
        id: "driver-sedan-1",
        name: "Karthik Nair",
        vehicleTier: "SEDAN",
        plateNumber: "KA03EF9012",
        cityCode,
        rating: 4.95,
        isAvailable: true,
        location: { lat: 12.931, lng: 77.629 },
      },
    ];

    const insertDriver = this.db.prepare(
      `INSERT OR IGNORE INTO drivers (id, name, vehicleTier, plateNumber, cityCode, rating, isAvailable, lat, lng)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const d of drivers) {
      insertDriver.run(
        d.id,
        d.name,
        d.vehicleTier,
        d.plateNumber,
        d.cityCode,
        d.rating,
        d.isAvailable ? 1 : 0,
        d.location.lat,
        d.location.lng,
      );
    }
    return drivers;
  }

  ensureRider(riderId: string, name = "Guest Rider", cityCode = "bengaluru"): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO riders (id, name, phone, cityCode, createdAt) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(riderId, name, `+91-${riderId.slice(0, 10)}`, cityCode, now);
  }

  listAvailableDrivers(cityCode: string): readonly DriverCandidate[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, vehicleTier, plateNumber, cityCode, rating, isAvailable, lat, lng
         FROM drivers WHERE cityCode = ? AND isAvailable = 1`,
      )
      .all(cityCode) as Array<{
      id: string;
      name: string;
      vehicleTier: VehicleTier;
      plateNumber: string;
      cityCode: string;
      rating: number;
      isAvailable: number;
      lat: number;
      lng: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      vehicleTier: r.vehicleTier,
      plateNumber: r.plateNumber,
      cityCode: r.cityCode,
      rating: r.rating,
      isAvailable: r.isAvailable === 1,
      location: { lat: r.lat, lng: r.lng },
    }));
  }

  createBooking(cmd: CreateBookingCommand): Result<BookingRecord, DomainError> {
    if (!cmd.idempotencyKey || cmd.idempotencyKey.trim().length === 0) {
      return err({
        kind: "VALIDATION_ERROR",
        field: "idempotencyKey",
        message: "idempotencyKey is required for safe retries",
      });
    }

    // Check Redis idempotency cache first
    const idempCacheKey = `idemp:${cmd.idempotencyKey}`;
    const existingBookingId = this.cache.get(idempCacheKey);
    if (existingBookingId) {
      const cached = this.getBookingById(existingBookingId);
      if (cached.ok) return cached;
    }

    // Fallback DB check for idempotency across cache restarts
    const existingDb = this.db
      .prepare(`SELECT * FROM bookings WHERE idempotencyKey = ?`)
      .get(cmd.idempotencyKey) as DbBookingRow | undefined;
    if (existingDb) {
      this.dbReads++;
      const record = rowToRecord(existingDb);
      this.cache.set(`booking:${record.id}`, JSON.stringify(record), 120);
      this.cache.set(idempCacheKey, record.id, 600);
      return ok(record);
    }

    const fareRes = calculateFare({
      variant: cmd.variant,
      vehicleTier: cmd.vehicleTier,
      pickup: cmd.pickup,
      drop: cmd.drop,
      rentalHours: cmd.rentalHours,
      demandSupplyRatio: cmd.demandSupplyRatio,
    });
    if (!fareRes.ok) return fareRes;

    const drivers = this.listAvailableDrivers(cmd.cityCode);
    const matchRes = matchBestDriver(drivers, cmd.pickup, cmd.cityCode, cmd.vehicleTier);
    const assignedDriverId = matchRes.ok ? matchRes.value.driver.id : null;
    const status: BookingStatus = assignedDriverId ? "DRIVER_ASSIGNED" : "REQUESTED";

    this.ensureRider(cmd.riderId, "Rider", cmd.cityCode);
    const now = new Date().toISOString();
    const id = randomUUID();
    const otpCode = String(1000 + (Math.abs(id.charCodeAt(0) * 97 + id.charCodeAt(1) * 31) % 9000));

    const record: BookingRecord = {
      id,
      idempotencyKey: cmd.idempotencyKey,
      riderId: cmd.riderId,
      driverId: assignedDriverId,
      cityCode: cmd.cityCode,
      variant: cmd.variant,
      vehicleTier: cmd.vehicleTier,
      status,
      pickup: cmd.pickup,
      drop: cmd.drop,
      rentalHours: cmd.rentalHours,
      estimatedFarePaise: fareRes.value.totalPaise,
      finalFarePaise: null,
      otpCode,
      createdAt: now,
      updatedAt: now,
    };

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO bookings (
            id, idempotencyKey, riderId, driverId, cityCode, variant, vehicleTier, status,
            pickupLat, pickupLng, dropLat, dropLng, rentalHours, estimatedFarePaise,
            finalFarePaise, otpCode, createdAt, updatedAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.idempotencyKey,
          record.riderId,
          record.driverId,
          record.cityCode,
          record.variant,
          record.vehicleTier,
          record.status,
          record.pickup.lat,
          record.pickup.lng,
          record.drop?.lat ?? null,
          record.drop?.lng ?? null,
          record.rentalHours,
          record.estimatedFarePaise,
          record.finalFarePaise,
          record.otpCode,
          record.createdAt,
          record.updatedAt,
        );

      this.db
        .prepare(
          `INSERT INTO fare_audits (id, bookingId, basePaise, distancePaise, timePaise, surgeBps, totalPaise, createdAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          record.id,
          fareRes.value.basePaise,
          fareRes.value.distancePaise,
          fareRes.value.timePaise,
          fareRes.value.surgeBps,
          fareRes.value.totalPaise,
          now,
        );
      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }

    this.dbWrites += 2;
    // Write-through to Redis KV layer
    this.cache.set(`booking:${record.id}`, JSON.stringify(record), 120);
    this.cache.set(idempCacheKey, record.id, 600);
    return ok(record);
  }

  /**
   * Read-Aside Pattern: hits Redis KV first; falls back to SQLite and populates KV on miss.
   */
  getBookingById(id: string): Result<BookingRecord, DomainError> {
    this.logicalReads++;
    const cacheKey = `booking:${id}`;
    const cachedJson = this.cache.get(cacheKey);
    if (cachedJson) {
      return ok(JSON.parse(cachedJson) as BookingRecord);
    }

    this.dbReads++;
    const row = this.db.prepare(`SELECT * FROM bookings WHERE id = ?`).get(id) as
      | DbBookingRow
      | undefined;
    if (!row) {
      return err({ kind: "NOT_FOUND", entity: "Booking", id });
    }
    const record = rowToRecord(row);
    this.cache.set(cacheKey, JSON.stringify(record), 120);
    return ok(record);
  }

  /**
   * Direct DB read (bypassing Redis) used in benchmark A/B comparison.
   */
  getBookingDirectFromDb(id: string): Result<BookingRecord, DomainError> {
    const row = this.db.prepare(`SELECT * FROM bookings WHERE id = ?`).get(id) as
      | DbBookingRow
      | undefined;
    if (!row) {
      return err({ kind: "NOT_FOUND", entity: "Booking", id });
    }
    return ok(rowToRecord(row));
  }

  transitionBookingById(id: string, event: BookingEvent): Result<BookingRecord, DomainError> {
    const currentRes = this.getBookingById(id);
    if (!currentRes.ok) return currentRes;

    const transRes = transitionBooking(currentRes.value, event);
    if (!transRes.ok) return transRes;

    const next = transRes.value.nextBooking;
    this.db
      .prepare(
        `UPDATE bookings SET driverId = ?, status = ?, finalFarePaise = ?, updatedAt = ? WHERE id = ?`,
      )
      .run(next.driverId, next.status, next.finalFarePaise, next.updatedAt, next.id);
    this.dbWrites++;

    // Write-Through update keeps hot cache synchronized with DB
    this.cache.set(`booking:${next.id}`, JSON.stringify(next), 120);
    return ok(next);
  }

  getStats(): RepositoryStats {
    const dbLoadReductionPct =
      this.logicalReads > 0
        ? Math.round(((this.logicalReads - this.dbReads) / this.logicalReads) * 1000) / 10
        : 0;
    return {
      logicalReads: this.logicalReads,
      dbReads: this.dbReads,
      dbWrites: this.dbWrites,
      dbLoadReductionPct,
      cacheMetrics: this.cache.getMetrics(),
    };
  }

  close(): void {
    this.db.close();
  }
}
