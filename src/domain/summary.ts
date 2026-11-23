import type { WashEvent } from './events';
import type { Visit } from './plates';

/**
 * Counters on the LocationSummary item. Each event type increments some of them.
 * Money is stored as integer cents to avoid floating point drift.
 *
 * Revenue rule: wash revenue is recognized on WASH_COMPLETED. PAYMENT_COMPLETED is tracked
 * separately (count + volume) so the two are never double-counted.
 */
export interface CounterIncrements {
  washesStarted?: number;
  completedWashes?: number;
  washRevenueCents?: number;
  paymentsCompleted?: number;
  paymentVolumeCents?: number;
  equipmentFaults?: number;
  /** Plate reads (ALPR): distinct visits, the share by vehicles seen before, and reads too uncertain to use. */
  vehicleVisits?: number;
  returningVisits?: number;
  unreadPlates?: number;
}

export function toCents(amount: number): number {
  // 19.99 * 100 === 1998.9999999999998 in IEEE-754, so rounding is required.
  return Math.round(amount * 100);
}

/** `visit`: for a plate read, how it relates to the vehicle's history (decided when it is written). */
export function counterIncrementsFor(event: WashEvent, visit?: Visit): CounterIncrements {
  switch (event.eventType) {
    case 'VEHICLE_DETECTED':
      if (!event.data.vehicleId) return { unreadPlates: 1 };
      if (visit === 'RETURNING') return { vehicleVisits: 1, returningVisits: 1 };
      if (visit === 'NEW_VEHICLE') return { vehicleVisits: 1 };
      return {}; // another read during the same visit
    case 'WASH_STARTED':
      return { washesStarted: 1 };
    case 'WASH_COMPLETED':
      return { completedWashes: 1, washRevenueCents: toCents(event.data.amount) };
    case 'PAYMENT_COMPLETED':
      return { paymentsCompleted: 1, paymentVolumeCents: toCents(event.data.amount) };
    case 'EQUIPMENT_FAULT':
      return { equipmentFaults: 1 };
    case 'CONTROLLER_HEARTBEAT':
      // Heartbeats don't increment counters; they only move lastHeartbeat forward.
      return {};
    default: {
      // Compile-time guarantee that every event type is handled.
      const unhandled: never = event;
      throw new Error(`Unhandled event type: ${JSON.stringify(unhandled)}`);
    }
  }
}
