import { err, ok, type Result } from "../fp/result.ts";
import type {
  DomainError,
  DriverCandidate,
  FareBreakdown,
  GeoPoint,
  RideVariant,
  VehicleTier,
} from "../fp/types.ts";

const EARTH_RADIUS_KM = 6371.0;

const toRadians = (deg: number): number => (deg * Math.PI) / 180;

export const haversineKm = (a: GeoPoint, b: GeoPoint): number => {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
};

interface TierTariff {
  readonly basePaise: number;
  readonly perKmPaise: number;
  readonly perMinPaise: number;
  readonly rentalHourlyPaise: number;
  readonly rentalIncludedKmPerHour: number;
  readonly avgSpeedKmh: number;
}

const TIER_TARIFFS: Record<VehicleTier, TierTariff> = {
  AUTO: {
    basePaise: 3000,
    perKmPaise: 1500,
    perMinPaise: 150,
    rentalHourlyPaise: 18000,
    rentalIncludedKmPerHour: 10,
    avgSpeedKmh: 22,
  },
  MINI: {
    basePaise: 5000,
    perKmPaise: 1800,
    perMinPaise: 200,
    rentalHourlyPaise: 26000,
    rentalIncludedKmPerHour: 10,
    avgSpeedKmh: 25,
  },
  SEDAN: {
    basePaise: 6500,
    perKmPaise: 2200,
    perMinPaise: 250,
    rentalHourlyPaise: 34000,
    rentalIncludedKmPerHour: 10,
    avgSpeedKmh: 27,
  },
  XL: {
    basePaise: 9000,
    perKmPaise: 2800,
    perMinPaise: 300,
    rentalHourlyPaise: 45000,
    rentalIncludedKmPerHour: 10,
    avgSpeedKmh: 26,
  },
};

export interface FareInput {
  readonly variant: RideVariant;
  readonly vehicleTier: VehicleTier;
  readonly pickup: GeoPoint;
  readonly drop: GeoPoint | null;
  readonly rentalHours: number | null;
  readonly demandSupplyRatio: number; // e.g., 1.0 = balanced, 2.0 = high demand
}

/**
 * Utility-pricing surge policy: caps surge at 1.40x (14000 bps) to stay driver- & rider-first.
 */
export const computeSurgeBps = (demandSupplyRatio: number): number => {
  if (!Number.isFinite(demandSupplyRatio) || demandSupplyRatio <= 1.1) return 10000;
  const rawBps = Math.round(10000 + (demandSupplyRatio - 1.1) * 2500);
  return Math.min(14000, Math.max(10000, rawBps));
};

export const calculateFare = (input: FareInput): Result<FareBreakdown, DomainError> => {
  const tariff = TIER_TARIFFS[input.vehicleTier];
  const surgeBps = computeSurgeBps(input.demandSupplyRatio);

  if (input.variant === "RENTAL") {
    const hours = input.rentalHours ?? 0;
    if (!Number.isInteger(hours) || hours < 1 || hours > 12) {
      return err({
        kind: "VALIDATION_ERROR",
        field: "rentalHours",
        message: "Rental packages require rentalHours between 1 and 12",
      });
    }
    const basePaise = tariff.rentalHourlyPaise * hours;
    const totalPaise = Math.round((basePaise * surgeBps) / 10000);
    return ok({
      basePaise,
      distancePaise: 0,
      timePaise: 0,
      surgeBps,
      totalPaise,
      distanceKm: hours * tariff.rentalIncludedKmPerHour,
      estimatedMinutes: hours * 60,
      variant: input.variant,
      vehicleTier: input.vehicleTier,
    });
  }

  if (input.drop === null) {
    return err({
      kind: "VALIDATION_ERROR",
      field: "drop",
      message: `${input.variant} rides require a valid drop coordinate`,
    });
  }

  // Apply 1.28x road-network tortuosity factor over straight-line Haversine distance
  const straightKm = haversineKm(input.pickup, input.drop);
  const roadKm = Math.max(1.0, Math.round(straightKm * 1.28 * 100) / 100);
  const estimatedMinutes = Math.max(4, Math.round((roadKm / tariff.avgSpeedKmh) * 60));

  const billableKm = Math.max(0, roadKm - 1.5);
  const intercityMultiplier = input.variant === "INTERCITY" ? 1.15 : 1.0;

  const basePaise = tariff.basePaise;
  const distancePaise = Math.round(billableKm * tariff.perKmPaise * intercityMultiplier);
  const timePaise = Math.round(estimatedMinutes * tariff.perMinPaise);
  const subtotal = basePaise + distancePaise + timePaise;
  const totalPaise = Math.round((subtotal * surgeBps) / 10000);

  return ok({
    basePaise,
    distancePaise,
    timePaise,
    surgeBps,
    totalPaise,
    distanceKm: roadKm,
    estimatedMinutes,
    variant: input.variant,
    vehicleTier: input.vehicleTier,
  });
};

export interface MatchedDriver {
  readonly driver: DriverCandidate;
  readonly pickupDistanceKm: number;
  readonly etaMinutes: number;
  readonly score: number;
}

/**
 * Pure functional nearest-best driver ranker balancing proximity and rating.
 */
export const matchBestDriver = (
  drivers: readonly DriverCandidate[],
  pickup: GeoPoint,
  cityCode: string,
  vehicleTier: VehicleTier,
  maxRadiusKm = 8.0,
): Result<MatchedDriver, DomainError> => {
  const candidates = drivers
    .filter(
      (d) =>
        d.isAvailable &&
        d.cityCode === cityCode &&
        d.vehicleTier === vehicleTier,
    )
    .map((driver) => {
      const pickupDistanceKm = Math.round(haversineKm(driver.location, pickup) * 1000) / 1000;
      const etaMinutes = Math.max(2, Math.round((pickupDistanceKm / 22) * 60));
      const score = pickupDistanceKm * 2.0 - driver.rating * 0.6;
      return { driver, pickupDistanceKm, etaMinutes, score };
    })
    .filter((entry) => entry.pickupDistanceKm <= maxRadiusKm)
    .sort((a, b) => a.score - b.score);

  const best = candidates[0];
  if (!best) {
    return err({ kind: "NO_DRIVER_AVAILABLE", cityCode, vehicleTier });
  }
  return ok(best);
};
