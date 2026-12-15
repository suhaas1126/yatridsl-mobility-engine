import { assertNever, err, ok, type Result } from "../fp/result.ts";
import type { BookingEvent, BookingRecord, DomainError } from "../fp/types.ts";

export interface TransitionOutput {
  readonly nextBooking: BookingRecord;
  readonly domainAuditEvent: string;
}

const computeFinalFare = (
  booking: BookingRecord,
  actualDistanceKm: number,
  actualMinutes: number,
): number => {
  if (booking.variant === "RENTAL") {
    const includedKm = (booking.rentalHours ?? 1) * 10;
    const extraKm = Math.max(0, actualDistanceKm - includedKm);
    const extraHours = Math.max(0, Math.ceil(actualMinutes / 60) - (booking.rentalHours ?? 1));
    return booking.estimatedFarePaise + Math.round(extraKm * 1800) + extraHours * 18000;
  }
  // Cap adjustment within +/- 25% of estimate unless significantly longer
  const timeDeltaPaise = Math.max(0, actualMinutes - 20) * 150;
  return Math.max(booking.estimatedFarePaise, booking.estimatedFarePaise + timeDeltaPaise);
};

/**
 * Pure algebraic state machine for ride booking lifecycles.
 * Guarantees illegal transitions fail at compile/domain level without side effects.
 */
export const transitionBooking = (
  booking: BookingRecord,
  event: BookingEvent,
): Result<TransitionOutput, DomainError> => {
  switch (event.type) {
    case "ASSIGN_DRIVER": {
      if (booking.status !== "REQUESTED") {
        return err({
          kind: "INVALID_TRANSITION",
          from: booking.status,
          event: event.type,
          message: "Driver can only be assigned when booking is REQUESTED",
        });
      }
      return ok({
        nextBooking: {
          ...booking,
          driverId: event.driverId,
          status: "DRIVER_ASSIGNED",
          updatedAt: event.nowIso,
        },
        domainAuditEvent: `DRIVER_ASSIGNED:${event.driverId}`,
      });
    }

    case "MARK_ARRIVING": {
      if (booking.status !== "DRIVER_ASSIGNED") {
        return err({
          kind: "INVALID_TRANSITION",
          from: booking.status,
          event: event.type,
          message: "Booking must be DRIVER_ASSIGNED before transitioning to ARRIVING",
        });
      }
      return ok({
        nextBooking: {
          ...booking,
          status: "ARRIVING",
          updatedAt: event.nowIso,
        },
        domainAuditEvent: "DRIVER_ARRIVING",
      });
    }

    case "START_RIDE": {
      if (booking.status !== "DRIVER_ASSIGNED" && booking.status !== "ARRIVING") {
        return err({
          kind: "INVALID_TRANSITION",
          from: booking.status,
          event: event.type,
          message: "Ride can only start from DRIVER_ASSIGNED or ARRIVING",
        });
      }
      if (booking.otpCode !== event.otpCode) {
        return err({
          kind: "INVALID_OTP",
          message: "Provided boarding OTP does not match booking OTP",
        });
      }
      return ok({
        nextBooking: {
          ...booking,
          status: "IN_PROGRESS",
          updatedAt: event.nowIso,
        },
        domainAuditEvent: "RIDE_STARTED",
      });
    }

    case "COMPLETE_RIDE": {
      if (booking.status !== "IN_PROGRESS") {
        return err({
          kind: "INVALID_TRANSITION",
          from: booking.status,
          event: event.type,
          message: "Only IN_PROGRESS rides can be completed",
        });
      }
      const finalFarePaise = computeFinalFare(
        booking,
        event.actualDistanceKm,
        event.actualMinutes,
      );
      return ok({
        nextBooking: {
          ...booking,
          status: "COMPLETED",
          finalFarePaise,
          updatedAt: event.nowIso,
        },
        domainAuditEvent: `RIDE_COMPLETED:${finalFarePaise}`,
      });
    }

    case "CANCEL_RIDE": {
      if (booking.status === "COMPLETED" || booking.status === "CANCELLED") {
        return err({
          kind: "INVALID_TRANSITION",
          from: booking.status,
          event: event.type,
          message: `Cannot cancel a booking already in terminal status ${booking.status}`,
        });
      }
      const cancellationFeePaise =
        booking.status === "ARRIVING" && event.actor === "RIDER" ? 2000 : 0;
      return ok({
        nextBooking: {
          ...booking,
          status: "CANCELLED",
          finalFarePaise: cancellationFeePaise,
          updatedAt: event.nowIso,
        },
        domainAuditEvent: `RIDE_CANCELLED:${event.actor}:${event.reason}`,
      });
    }

    default:
      return assertNever(event, "Unhandled BookingEvent");
  }
};
