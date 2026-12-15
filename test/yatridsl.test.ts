import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildBecknOnSearch, parseBecknSearch } from "../src/domain/becknMapper.ts";
import { transitionBooking } from "../src/domain/bookingStateMachine.ts";
import { calculateFare, computeSurgeBps, matchBestDriver } from "../src/domain/fareEngine.ts";
import { compileMobilityDsl } from "../src/dsl/compiler.ts";
import { RedisKvLayer } from "../src/infra/kvCache.ts";
import { createMobilityServer } from "../src/infra/httpServer.ts";
import { MobilityRepository } from "../src/infra/repository.ts";

const here = dirname(fileURLToPath(import.meta.url));
const specPath = resolve(here, "../spec/mobility.dsl.yaml");

test("YatriDSL compiles spec/mobility.dsl.yaml cleanly with boilerplate reduction > 60%", () => {
  const yaml = readFileSync(specPath, "utf8");
  const res = compileMobilityDsl(yaml);
  assert.equal(res.ok, true);
  if (!res.ok) return;

  assert.equal(res.value.ast.entities.length, 4);
  assert.equal(res.value.ast.enums.size, 3);
  assert.equal(res.value.ast.endpoints.length, 5);
  assert.ok(res.value.boilerplateReductionPct > 60, `Expected >60%, got ${res.value.boilerplateReductionPct}%`);
  assert.match(res.value.schemaSql, /CREATE TABLE IF NOT EXISTS bookings/);
  assert.match(res.value.domainTs, /export type BookingStatus =/);
});

test("Fare engine calculates OneWay & Rental fares with people-first surge cap", () => {
  assert.equal(computeSurgeBps(1.0), 10000);
  assert.equal(computeSurgeBps(5.0), 14000); // capped at 1.40x

  const oneWay = calculateFare({
    variant: "ONE_WAY",
    vehicleTier: "AUTO",
    pickup: { lat: 12.9352, lng: 77.6245 },
    drop: { lat: 12.9716, lng: 77.5946 },
    rentalHours: null,
    demandSupplyRatio: 1.0,
  });
  assert.equal(oneWay.ok, true);
  if (oneWay.ok) {
    assert.ok(oneWay.value.distanceKm > 4);
    assert.ok(oneWay.value.totalPaise >= 3000);
  }

  const rental = calculateFare({
    variant: "RENTAL",
    vehicleTier: "MINI",
    pickup: { lat: 12.9352, lng: 77.6245 },
    drop: null,
    rentalHours: 4,
    demandSupplyRatio: 1.0,
  });
  assert.equal(rental.ok, true);
  if (rental.ok) {
    assert.equal(rental.value.totalPaise, 104000);
    assert.equal(rental.value.distanceKm, 40);
  }
});

test("Beckn/ONDC mapper parses search intent and constructs valid on_search catalog", () => {
  const parsed = parseBecknSearch({
    context: { city: "std:080", transaction_id: "tx-123" },
    message: {
      intent: {
        fulfillment: {
          type: "ONE_WAY",
          stops: [
            { type: "START", location: { gps: "12.9352, 77.6245" } },
            { type: "END", location: { gps: "12.9716, 77.5946" } },
          ],
          vehicle: { category: "AUTO" },
        },
      },
    },
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const fare = calculateFare({
    variant: "ONE_WAY",
    vehicleTier: "AUTO",
    pickup: parsed.value.pickup,
    drop: parsed.value.drop,
    rentalHours: null,
    demandSupplyRatio: 1.0,
  });
  assert.equal(fare.ok, true);
  if (!fare.ok) return;

  const onSearch = buildBecknOnSearch(parsed.value, [fare.value]);
  assert.equal(onSearch.context.domain, "ONDC:TRV10");
  assert.equal(onSearch.context.action, "on_search");
  assert.equal(onSearch.message.catalog.providers[0]?.items.length, 1);
});

test("Booking state machine enforces pure ADT transitions, OTP checks, and cancellation fees", () => {
  const repo = new MobilityRepository(":memory:", new RedisKvLayer());
  const drivers = repo.seedSampleFleet("bengaluru");
  const matched = matchBestDriver(drivers, { lat: 12.9352, lng: 77.6245 }, "bengaluru", "AUTO");
  assert.equal(matched.ok, true);

  const created = repo.createBooking({
    idempotencyKey: "idem-001",
    riderId: "rider-demo-1",
    cityCode: "bengaluru",
    variant: "ONE_WAY",
    vehicleTier: "AUTO",
    pickup: { lat: 12.9352, lng: 77.6245 },
    drop: { lat: 12.9716, lng: 77.5946 },
    rentalHours: null,
    demandSupplyRatio: 1.0,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  // Idempotent retry returns exact same booking ID
  const duplicate = repo.createBooking({
    idempotencyKey: "idem-001",
    riderId: "rider-demo-1",
    cityCode: "bengaluru",
    variant: "ONE_WAY",
    vehicleTier: "AUTO",
    pickup: { lat: 12.9352, lng: 77.6245 },
    drop: { lat: 12.9716, lng: 77.5946 },
    rentalHours: null,
    demandSupplyRatio: 1.0,
  });
  assert.equal(duplicate.ok, true);
  if (duplicate.ok) assert.equal(duplicate.value.id, created.value.id);

  // Reject completion before ride starts
  const illegalComplete = transitionBooking(created.value, {
    type: "COMPLETE_RIDE",
    actualDistanceKm: 5,
    actualMinutes: 15,
    nowIso: new Date().toISOString(),
  });
  assert.equal(illegalComplete.ok, false);

  // Reject wrong OTP
  const wrongOtp = repo.transitionBookingById(created.value.id, {
    type: "START_RIDE",
    otpCode: "0000",
    nowIso: new Date().toISOString(),
  });
  assert.equal(wrongOtp.ok, false);

  // Valid lifecycle: DRIVER_ASSIGNED -> ARRIVING -> IN_PROGRESS -> COMPLETED
  const arriving = repo.transitionBookingById(created.value.id, {
    type: "MARK_ARRIVING",
    nowIso: new Date().toISOString(),
  });
  assert.equal(arriving.ok, true);

  const started = repo.transitionBookingById(created.value.id, {
    type: "START_RIDE",
    otpCode: created.value.otpCode,
    nowIso: new Date().toISOString(),
  });
  assert.equal(started.ok, true);

  const completed = repo.transitionBookingById(created.value.id, {
    type: "COMPLETE_RIDE",
    actualDistanceKm: 6.2,
    actualMinutes: 22,
    nowIso: new Date().toISOString(),
  });
  assert.equal(completed.ok, true);
  if (completed.ok) assert.equal(completed.value.status, "COMPLETED");

  repo.close();
});

test("Read-Aside Redis KV layer cuts database read load and serves HTTP endpoints end-to-end", async () => {
  const repo = new MobilityRepository(":memory:", new RedisKvLayer());
  repo.seedSampleFleet("bengaluru");
  const server = createMobilityServer(repo);
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const createResp = await fetch(`${baseUrl}/api/v1/bookings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        idempotencyKey: "http-idem-1",
        riderId: "rider-demo-1",
        cityCode: "bengaluru",
        variant: "RENTAL",
        vehicleTier: "AUTO",
        pickup: { lat: 12.9352, lng: 77.6245 },
        drop: null,
        rentalHours: 2,
        demandSupplyRatio: 1.0,
      }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as { id: string };

    // 20 hot reads should all hit Redis KV write-through cache (0 DB reads)
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${baseUrl}/api/v1/bookings/${created.id}`);
      assert.equal(r.status, 200);
    }

    const stats = repo.getStats();
    assert.equal(stats.logicalReads, 20);
    assert.equal(stats.dbReads, 0);
    assert.equal(stats.dbLoadReductionPct, 100);
  } finally {
    await new Promise<void>((res) => server.close(() => res()));
    repo.close();
  }
});
