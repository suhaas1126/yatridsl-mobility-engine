import { err, ok, type Result } from "../fp/result.ts";
import type { DomainError, FareBreakdown, GeoPoint, RideVariant, VehicleTier } from "../fp/types.ts";

export interface BecknContext {
  readonly domain: "ONDC:TRV10";
  readonly action: "search" | "on_search" | "confirm" | "on_confirm";
  readonly city: string;
  readonly bap_id: string;
  readonly bpp_id: string;
  readonly transaction_id: string;
  readonly message_id: string;
  readonly timestamp: string;
}

export interface BecknSearchPayload {
  readonly context: Partial<BecknContext>;
  readonly message: {
    readonly intent: {
      readonly fulfillment: {
        readonly type: RideVariant;
        readonly stops: readonly {
          readonly type: "START" | "END";
          readonly location: { readonly gps: string };
        }[];
        readonly vehicle?: { readonly category: VehicleTier };
      };
    };
  };
}

export interface ParsedBecknIntent {
  readonly transactionId: string;
  readonly cityCode: string;
  readonly variant: RideVariant;
  readonly vehicleTier: VehicleTier;
  readonly pickup: GeoPoint;
  readonly drop: GeoPoint | null;
}

const parseGpsString = (gps: string): Result<GeoPoint, DomainError> => {
  const parts = gps.split(",").map((s) => Number.parseFloat(s.trim()));
  const lat = parts[0];
  const lng = parts[1];
  if (
    parts.length !== 2 ||
    lat === undefined ||
    lng === undefined ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return err({
      kind: "VALIDATION_ERROR",
      field: "gps",
      message: `Invalid Beckn GPS coordinate '${gps}'`,
    });
  }
  return ok({ lat, lng });
};

export const parseBecknSearch = (
  payload: BecknSearchPayload,
): Result<ParsedBecknIntent, DomainError> => {
  const stops = payload?.message?.intent?.fulfillment?.stops ?? [];
  const startStop = stops.find((s) => s.type === "START");
  if (!startStop) {
    return err({
      kind: "VALIDATION_ERROR",
      field: "stops",
      message: "Beckn search intent must include a START stop",
    });
  }
  const pickupRes = parseGpsString(startStop.location.gps);
  if (!pickupRes.ok) return pickupRes;

  const endStop = stops.find((s) => s.type === "END");
  let drop: GeoPoint | null = null;
  if (endStop) {
    const dropRes = parseGpsString(endStop.location.gps);
    if (!dropRes.ok) return dropRes;
    drop = dropRes.value;
  }

  return ok({
    transactionId: payload.context?.transaction_id ?? `tx-${Date.now()}`,
    cityCode: payload.context?.city ?? "std:080",
    variant: payload.message.intent.fulfillment.type ?? "ONE_WAY",
    vehicleTier: payload.message.intent.fulfillment.vehicle?.category ?? "AUTO",
    pickup: pickupRes.value,
    drop,
  });
};

export const buildBecknOnSearch = (
  intent: ParsedBecknIntent,
  fares: readonly FareBreakdown[],
) => ({
  context: {
    domain: "ONDC:TRV10" as const,
    action: "on_search" as const,
    city: intent.cityCode,
    bap_id: "yatridsl-bap.local",
    bpp_id: "yatridsl-bpp.local",
    transaction_id: intent.transactionId,
    message_id: `msg-${Date.now()}`,
    timestamp: new Date().toISOString(),
  },
  message: {
    catalog: {
      descriptor: { name: "YatriDSL Open Mobility Provider" },
      providers: [
        {
          id: "yatridsl-provider-1",
          items: fares.map((fare) => ({
            id: `${fare.variant}_${fare.vehicleTier}`,
            descriptor: {
              name: `${fare.vehicleTier} (${fare.variant})`,
              code: fare.vehicleTier,
            },
            price: {
              currency: "INR",
              value: (fare.totalPaise / 100).toFixed(2),
            },
            tags: {
              distanceKm: fare.distanceKm,
              estimatedMinutes: fare.estimatedMinutes,
              surgeMultiplier: (fare.surgeBps / 10000).toFixed(2),
            },
          })),
        },
      ],
    },
  },
});
