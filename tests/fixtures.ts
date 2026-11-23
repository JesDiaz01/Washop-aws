import type { QueueEnvelope } from '../src/domain/events';

export function washCompletedPayload(overrides: Record<string, unknown> = {}) {
  return {
    eventId: 'evt-1001',
    locationId: 'miami-01',
    eventType: 'WASH_COMPLETED',
    timestamp: '2026-09-14T18:30:00Z',
    data: { washPackage: 'Premium', amount: 22.0, durationSeconds: 312 },
    ...overrides,
  };
}

export function heartbeatPayload(overrides: Record<string, unknown> = {}) {
  return {
    eventId: 'hb-2001',
    locationId: 'miami-01',
    eventType: 'CONTROLLER_HEARTBEAT',
    timestamp: '2026-09-14T18:31:00Z',
    data: { controllerId: 'ctrl-a', firmwareVersion: '4.2.1', uptimeSeconds: 86_400 },
    ...overrides,
  };
}

/** A plate read as the site's ALPR camera sends it to POST /events. */
export function plateReadPayload(overrides: Record<string, unknown> = {}) {
  return {
    eventId: 'lpr-3001',
    locationId: 'miami-01',
    eventType: 'VEHICLE_DETECTED',
    timestamp: '2026-09-14T18:30:00Z',
    data: { cameraId: 'cam-entry', lane: 'lane-1', region: 'FL', plate: 'ABC 1234', confidence: 0.97 },
    ...overrides,
  };
}

export const TEST_VEHICLE_ID = `veh_${'A'.repeat(22)}`;

/** The same read as ingest passes it on: the plate replaced by its keyed hash and a masked form. */
export function storedPlateReadPayload(overrides: Record<string, unknown> = {}, data: Record<string, unknown> = {}) {
  return plateReadPayload({
    data: { cameraId: 'cam-entry', lane: 'lane-1', region: 'FL', confidence: 0.97, plateMasked: '****234', vehicleId: TEST_VEHICLE_ID, ...data },
    ...overrides,
  });
}

export function envelopeFor(event: object): QueueEnvelope {
  return {
    correlationId: 'corr-test-0001',
    receivedAt: '2026-09-14T18:30:01.000Z',
    archiveKey: 'raw/date=2026-09-14/location=miami-01/evt-1001_corr-test-0001.json',
    event,
  } as QueueEnvelope;
}
