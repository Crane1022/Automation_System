import { z } from 'zod';

/**
 * Milestone 4 — canonical shapes for the three booking events on the existing generic event
 * infra (POST /api/events/:eventName, trigger.event nodes).
 *
 * No PMS webhook integration for these events actually exists yet in this codebase (the
 * POST /events/:eventName endpoint has always been a generic, schema-agnostic relay — see
 * apps/api/test/phase2.test.ts's own `booking.created` test, which uses made-up fields like
 * `bookingId`/`nights` that have nothing to do with the PMS's `offlineBookings` Firestore
 * collection). So there is no real contract to validate against yet, and guessing one — e.g.
 * assuming the webhook payload mirrors the Firestore document shape used elsewhere in this
 * codebase (bookingNo, tenantId, unitCode, …) — would be exactly the kind of invented schema
 * PMS-03 forbids, and would silently break any future caller who uses these event names with a
 * different shape, the same way it would have broken the existing test above.
 *
 * All fields below are therefore optional: this schema validates the TYPE of a field only when
 * the caller actually sends it (catching e.g. `arrival: 1700000000` where a date string was
 * meant), without requiring any field to be present. `.passthrough()` keeps anything else the
 * PMS sends. Tightening this into a required contract is real, useful future work, but needs a
 * real PMS webhook integration to confirm the payload shape against — documented as a Milestone
 * 5 / deferred-OTA-TMS-style dependency in the final report, not guessed here.
 */
const booking = z
  .object({
    bookingNo: z.string().min(1).optional(),
    tenantId: z.string().min(1).optional(),
    unitCode: z.string().min(1).optional(),
    propertyName: z.string().min(1).optional(),
    arrival: z.string().min(1).optional(),
    departure: z.string().min(1).optional(),
    // Not an enum: "cancelled" is the only value anything in this codebase actually checks for
    // (see packages/shared/src/templates.ts's "Not cancelled" filters) — other values are
    // PMS-defined and unconfirmed, so any non-empty string is accepted rather than guessed at.
    status: z.string().min(1).optional(),
  })
  .passthrough();

export const BOOKING_CREATED_SCHEMA = booking;
export const BOOKING_MODIFIED_SCHEMA = booking.extend({
  /** Field names that changed in this update, if the PMS sends them — optional: not every caller will. */
  changedFields: z.array(z.string()).optional(),
});
export const BOOKING_CANCELLED_SCHEMA = booking.extend({
  cancelledAt: z.string().optional(),
  reason: z.string().optional(),
});

export const BOOKING_EVENT_SCHEMAS: Record<string, z.ZodType> = {
  'booking.created': BOOKING_CREATED_SCHEMA,
  'booking.modified': BOOKING_MODIFIED_SCHEMA,
  'booking.cancelled': BOOKING_CANCELLED_SCHEMA,
};
