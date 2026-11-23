import { createHmac } from 'node:crypto';

/**
 * License plate reads (ALPR). The site's camera reads the plate; WashOps never stores what it read.
 * At ingest the plate becomes:
 *
 *   vehicleId    a keyed hash (HMAC-SHA256 with a per-stack secret). The same plate always gets the
 *                same ID, so visits can be linked, but the ID can't be turned back into a plate
 *                without the key, and without it no one can test guesses against stored IDs.
 *   plateMasked  the last 3 characters, for people (like the last digits of a card on a receipt).
 *
 * A read below MIN_PLATE_CONFIDENCE gets no vehicleId: linking a misread would invent a new vehicle
 * or merge two. It is counted as unreadable instead.
 */

export const MIN_PLATE_CONFIDENCE = 0.8;

/** Reads of the same vehicle at the same site this close together are one visit (several cameras, or a slow lane). */
export const SAME_VISIT_MINUTES = 15;

/** How long a vehicle's visit history is kept after its last visit. */
export const VEHICLE_RETENTION_DAYS = 365;

export function normalizePlate(plate: string): string {
  return plate.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function maskPlate(normalized: string): string {
  const shown = Math.min(3, Math.max(0, normalized.length - 2)); // short plates show less
  return '*'.repeat(normalized.length - shown) + normalized.slice(normalized.length - shown);
}

/** The region (state) is part of the identity: the same characters in two states are two vehicles. */
export function vehicleIdFor(key: string, normalized: string, region: string | undefined): string {
  const mac = createHmac('sha256', key).update(`${region ?? ''}:${normalized}`).digest('base64url');
  return `veh_${mac.slice(0, 22)}`; // 132 bits
}

export interface PlateRead {
  plate: string;
  region?: string | undefined;
  confidence: number;
}

/** What replaces the plate everywhere it would be stored. */
export function pseudonymizePlate(read: PlateRead, key: string): { plateMasked: string; vehicleId?: string } {
  const normalized = normalizePlate(read.plate);
  const plateMasked = maskPlate(normalized);
  if (normalized.length < 2 || read.confidence < MIN_PLATE_CONFIDENCE) return { plateMasked };
  return { plateMasked, vehicleId: vehicleIdFor(key, normalized, read.region) };
}

export type Visit = 'NEW_VEHICLE' | 'RETURNING' | 'SAME_VISIT';

export interface VehicleHistory {
  visits: number;
  lastSeenAt: string;
  lastLocationId: string;
}

/**
 * Classifies a read against the vehicle's history (from any site). Compared by absolute time, so a
 * camera that delivers its reads out of order doesn't turn one visit into two.
 */
export function classifyVisit(history: VehicleHistory | undefined, locationId: string, seenAt: string): Visit {
  if (!history) return 'NEW_VEHICLE';
  const gapMs = Math.abs(Date.parse(seenAt) - Date.parse(history.lastSeenAt));
  if (history.lastLocationId === locationId && gapMs < SAME_VISIT_MINUTES * 60_000) return 'SAME_VISIT';
  return 'RETURNING';
}
