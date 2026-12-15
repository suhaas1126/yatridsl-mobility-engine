/**
 * Core algebraic data types (ADTs) and domain error unions for pure ride-hailing logic.
 */

export type RideVariant = "ONE_WAY" | "RENTAL" | "INTERCITY";
export type VehicleTier = "AUTO" | "MINI" | "SEDAN" | "XL";
export type BookingStatus =
  | "REQUESTED"
  | "DRIVER_ASSIGNED"
  | "ARRIVING"
  | "IN_PROGRESS"
  | "COMPLETED"
  | "CANCELLED";

export interface GeoPoint {
  readonly lat: number;
  readonly lng: number;
}

export interface FareBreakdown {
  readonly basePaise: number;
  readonly distancePaise: number;
  readonly timePaise: number;
  readonly surgeBps: number; // 10000 = 1.00x
  readonly totalPaise: number;
  readonly distanceKm: number;
  readonly estimatedMinutes: number;
  readonly variant: RideVariant;
  readonly vehicleTier: VehicleTier;
}

export interface DriverCandidate {
  readonly id: string;
  readonly name: string;
  readonly vehicleTier: VehicleTier;
  readonly plateNumber: string;
  readonly cityCode: string;
  readonly rating: number;
  readonly isAvailable: boolean;
  readonly location: GeoPoint;
}

export interface BookingRecord {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly riderId: string;
  readonly driverId: string | null;
  readonly cityCode: string;
  readonly variant: RideVariant;
  readonly vehicleTier: VehicleTier;
  readonly status: BookingStatus;
  readonly pickup: GeoPoint;
  readonly drop: GeoPoint | null;
  readonly rentalHours: number | null;
  readonly estimatedFarePaise: number;
  readonly finalFarePaise: number | null;
  readonly otpCode: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type BookingEvent =
  | { readonly type: "ASSIGN_DRIVER"; readonly driverId: string; readonly nowIso: string }
  | { readonly type: "MARK_ARRIVING"; readonly nowIso: string }
  | { readonly type: "START_RIDE"; readonly otpCode: string; readonly nowIso: string }
  | {
      readonly type: "COMPLETE_RIDE";
      readonly actualDistanceKm: number;
      readonly actualMinutes: number;
      readonly nowIso: string;
    }
  | {
      readonly type: "CANCEL_RIDE";
      readonly actor: "RIDER" | "DRIVER" | "SYSTEM";
      readonly reason: string;
      readonly nowIso: string;
    };

export type DomainError =
  | { readonly kind: "VALIDATION_ERROR"; readonly field: string; readonly message: string }
  | {
      readonly kind: "INVALID_TRANSITION";
      readonly from: BookingStatus;
      readonly event: BookingEvent["type"];
      readonly message: string;
    }
  | { readonly kind: "INVALID_OTP"; readonly message: string }
  | { readonly kind: "NO_DRIVER_AVAILABLE"; readonly cityCode: string; readonly vehicleTier: VehicleTier }
  | { readonly kind: "NOT_FOUND"; readonly entity: string; readonly id: string }
  | { readonly kind: "IDEMPOTENCY_CONFLICT"; readonly idempotencyKey: string };
