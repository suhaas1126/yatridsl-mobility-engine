import http from "node:http";
import { buildBecknOnSearch, parseBecknSearch, type BecknSearchPayload } from "../domain/becknMapper.ts";
import { calculateFare } from "../domain/fareEngine.ts";
import type { BookingEvent, FareBreakdown, VehicleTier } from "../fp/types.ts";
import { GENERATED_ROUTES, SERVICE_META } from "../generated/routes.ts";
import { MobilityRepository, type CreateBookingCommand } from "./repository.ts";

const readJsonBody = (req: http.IncomingMessage): Promise<unknown> =>
  new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolveBody(text.length > 0 ? JSON.parse(text) : {});
      } catch (e) {
        rejectBody(e);
      }
    });
    req.on("error", rejectBody);
  });

const sendJson = (res: http.ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
};

export const createMobilityServer = (repo: MobilityRepository): http.Server => {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = req.method ?? "GET";

      if (method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          service: SERVICE_META.name,
          protocol: SERVICE_META.protocol,
          dslRoutesCount: GENERATED_ROUTES.length,
        });
        return;
      }

      if (method === "GET" && url.pathname === "/metrics") {
        sendJson(res, 200, repo.getStats());
        return;
      }

      if (method === "POST" && url.pathname === "/beckn/search") {
        const body = (await readJsonBody(req)) as BecknSearchPayload;
        const parsed = parseBecknSearch(body);
        if (!parsed.ok) {
          sendJson(res, 400, { error: parsed.error });
          return;
        }
        const tiers: VehicleTier[] = ["AUTO", "MINI", "SEDAN"];
        const fares: FareBreakdown[] = [];
        for (const tier of tiers) {
          const fare = calculateFare({
            variant: parsed.value.variant,
            vehicleTier: tier,
            pickup: parsed.value.pickup,
            drop: parsed.value.drop,
            rentalHours: parsed.value.variant === "RENTAL" ? 4 : null,
            demandSupplyRatio: 1.0,
          });
          if (fare.ok) fares.push(fare.value);
        }
        sendJson(res, 200, buildBecknOnSearch(parsed.value, fares));
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/rentals/quote") {
        const body = (await readJsonBody(req)) as {
          vehicleTier?: VehicleTier;
          rentalHours?: number;
          pickup?: { lat: number; lng: number };
          demandSupplyRatio?: number;
        };
        const fareRes = calculateFare({
          variant: "RENTAL",
          vehicleTier: body.vehicleTier ?? "AUTO",
          pickup: body.pickup ?? { lat: 12.9352, lng: 77.6245 },
          drop: null,
          rentalHours: body.rentalHours ?? 4,
          demandSupplyRatio: body.demandSupplyRatio ?? 1.0,
        });
        if (!fareRes.ok) {
          sendJson(res, 400, { error: fareRes.error });
          return;
        }
        sendJson(res, 200, fareRes.value);
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/bookings") {
        const body = (await readJsonBody(req)) as CreateBookingCommand;
        const created = repo.createBooking(body);
        if (!created.ok) {
          sendJson(res, 400, { error: created.error });
          return;
        }
        sendJson(res, 201, created.value);
        return;
      }

      const bookingMatch = /^\/api\/v1\/bookings\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && bookingMatch) {
        const id = bookingMatch[1] ?? "";
        const found = repo.getBookingById(id);
        if (!found.ok) {
          sendJson(res, 404, { error: found.error });
          return;
        }
        sendJson(res, 200, found.value);
        return;
      }

      const transitionMatch = /^\/api\/v1\/bookings\/([^/]+)\/transition$/.exec(url.pathname);
      if (method === "POST" && transitionMatch) {
        const id = transitionMatch[1] ?? "";
        const event = (await readJsonBody(req)) as BookingEvent;
        const result = repo.transitionBookingById(id, event);
        if (!result.ok) {
          const status = result.error.kind === "NOT_FOUND" ? 404 : 409;
          sendJson(res, status, { error: result.error });
          return;
        }
        sendJson(res, 200, result.value);
        return;
      }

      sendJson(res, 404, { error: "Route not found" });
    } catch (error) {
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : "Internal server error",
      });
    }
  });
};
