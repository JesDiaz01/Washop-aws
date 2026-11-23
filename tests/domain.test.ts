import { describe, expect, it } from 'vitest';
import { describeSkew, isClockSuspect } from '../src/domain/clock';
import { connectivityChangeFor, reportedConnectivity } from '../src/domain/connectivity';
import { apiEventSchema, toValidationIssues, washEventSchema } from '../src/domain/events';
import { firstHourOfWindow, hourOf, hourStart } from '../src/domain/hours';
import { classifyVisit, maskPlate, normalizePlate, pseudonymizePlate, vehicleIdFor } from '../src/domain/plates';
import { boundSites, canSendFor } from '../src/domain/siteAccess';
import { counterIncrementsFor, toCents } from '../src/domain/summary';
import { heartbeatPayload, plateReadPayload, storedPlateReadPayload, washCompletedPayload } from './fixtures';

describe('washEventSchema', () => {
  it('accepts a valid WASH_COMPLETED event', () => {
    const result = washEventSchema.safeParse(washCompletedPayload());

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ eventId: 'evt-1001', eventType: 'WASH_COMPLETED' });
  });

  it('normalizes timestamps with offsets to UTC so they sort correctly', () => {
    const result = washEventSchema.parse(washCompletedPayload({ timestamp: '2026-09-14T14:30:00-04:00' }));

    expect(result.timestamp).toBe('2026-09-14T18:30:00.000Z');
  });

  it('strips unknown fields instead of rejecting them (forward compatible)', () => {
    const result = washEventSchema.parse(washCompletedPayload({ firmwareExtra: 'x' }));

    expect(result).not.toHaveProperty('firmwareExtra');
  });

  it.each([
    ['missing eventId', { eventId: undefined }, 'eventId'],
    ['unsafe characters in eventId', { eventId: 'evt/../1' }, 'eventId'],
    ['non-ISO timestamp', { timestamp: '14/09/2026' }, 'timestamp'],
    [
      'negative amount',
      { data: { washPackage: 'Basic', amount: -5, durationSeconds: 100 } },
      'data.amount',
    ],
    [
      'sub-cent amount',
      { data: { washPackage: 'Basic', amount: 10.005, durationSeconds: 100 } },
      'data.amount',
    ],
  ])('rejects %s', (_label, overrides, expectedPath) => {
    const result = washEventSchema.safeParse(washCompletedPayload(overrides));

    expect(result.success).toBe(false);
    expect(toValidationIssues(result.error!).map((i) => i.path)).toContain(expectedPath);
  });

  it('rejects unsupported event types with a helpful message', () => {
    const result = washEventSchema.safeParse(washCompletedPayload({ eventType: 'CAR_TELEPORTED' }));

    expect(result.success).toBe(false);
    const issues = toValidationIssues(result.error!);
    expect(issues[0]?.message).toContain('eventType must be one of');
    expect(issues[0]?.message).toContain('WASH_COMPLETED');
  });
});

describe('counterIncrementsFor', () => {
  it('counts a completed wash and its revenue in integer cents', () => {
    const event = washEventSchema.parse(
      washCompletedPayload({ data: { washPackage: 'Premium', amount: 19.99, durationSeconds: 300 } }),
    );

    expect(counterIncrementsFor(event)).toEqual({ completedWashes: 1, washRevenueCents: 1999 });
  });

  it('does not increment counters for heartbeats', () => {
    expect(counterIncrementsFor(washEventSchema.parse(heartbeatPayload()))).toEqual({});
  });

  it.each([
    ['a started wash', { eventType: 'WASH_STARTED', data: { washPackage: 'Basic', bayId: 'bay-2' } }, { washesStarted: 1 }],
    [
      // Payment volume is tracked apart from wash revenue, so a paid wash is never counted twice.
      'a payment, in integer cents',
      { eventType: 'PAYMENT_COMPLETED', data: { amount: 19.99, paymentMethod: 'CARD' } },
      { paymentsCompleted: 1, paymentVolumeCents: 1999 },
    ],
    [
      'an equipment fault',
      { eventType: 'EQUIPMENT_FAULT', data: { equipmentId: 'dryer-1', faultCode: 'E42', severity: 'HIGH' } },
      { equipmentFaults: 1 },
    ],
  ])('counts %s', (_label, overrides, expected) => {
    expect(counterIncrementsFor(washEventSchema.parse(washCompletedPayload(overrides)))).toEqual(expected);
  });

  it('avoids floating point drift when converting to cents', () => {
    expect(19.99 * 100).not.toBe(1999); // the bug we're guarding against
    expect(toCents(19.99)).toBe(1999);
    expect(toCents(0.1) + toCents(0.2)).toBe(30);
  });
});

describe('connectivityChangeFor', () => {
  const now = new Date('2026-09-14T12:00:00Z');
  const site = (lastHeartbeat: string | undefined, connectivity?: 'ONLINE' | 'OFFLINE') => ({
    locationId: 'miami-01',
    lastHeartbeat,
    connectivity,
  });

  it.each([
    ['silent past the threshold', site('2026-09-14T11:49:00Z'), 'OFFLINE'],
    ['silent exactly at the threshold', site('2026-09-14T11:50:00Z'), undefined],
    ['heartbeating normally', site('2026-09-14T11:59:00Z'), undefined],
    ['still offline', site('2026-09-14T09:00:00Z', 'OFFLINE'), undefined],
    ['offline but heartbeating again', site('2026-09-14T11:59:00Z', 'OFFLINE'), 'ONLINE'],
    ['online again and silent again', site('2026-09-14T11:00:00Z', 'ONLINE'), 'OFFLINE'],
    ['never sent a heartbeat', site(undefined), undefined],
  ])('%s', (_label, input, expected) => {
    expect(connectivityChangeFor(input, now, 10)).toBe(expected);
  });
});

describe('reportedConnectivity', () => {
  const markedOfflineAt = '2026-09-14T12:00:03.000Z';

  it.each([
    ['never sent a heartbeat', {}, 'UNKNOWN'],
    ['heartbeating, never marked offline', { lastHeartbeat: '2026-09-14T11:59:00.000Z' }, 'ONLINE'],
    [
      'marked offline, nothing since',
      { lastHeartbeat: '2026-09-14T11:49:00.000Z', connectivity: 'OFFLINE', connectivityChangedAt: markedOfflineAt },
      'OFFLINE',
    ],
    [
      'heartbeat after being marked offline: back before the next check',
      { lastHeartbeat: '2026-09-14T12:01:30.000Z', connectivity: 'OFFLINE', connectivityChangedAt: markedOfflineAt },
      'ONLINE',
    ],
    [
      'marked back online by the monitor',
      { lastHeartbeat: '2026-09-14T12:01:30.000Z', connectivity: 'ONLINE', connectivityChangedAt: '2026-09-14T12:05:03.000Z' },
      'ONLINE',
    ],
  ] as const)('%s', (_label, site, expected) => {
    expect(reportedConnectivity(site)).toBe(expected);
  });
});

describe('license plate reads (ALPR)', () => {
  const key = 'test-key';

  it('normalizes and masks plates, so formatting never makes two vehicles of one', () => {
    expect(normalizePlate(' abc-1234 ')).toBe('ABC1234');
    expect(maskPlate('ABC1234')).toBe('****234');
    expect(maskPlate('AB1')).toBe('**1'); // short plates show less
  });

  it('gives a plate a stable keyed ID that depends on the key and the issuing region', () => {
    const id = vehicleIdFor(key, 'ABC1234', 'FL');

    expect(id).toMatch(/^veh_[A-Za-z0-9_-]{22}$/);
    expect(vehicleIdFor(key, 'ABC1234', 'FL')).toBe(id);
    expect(vehicleIdFor('another-key', 'ABC1234', 'FL')).not.toBe(id); // can't be computed without the key
    expect(vehicleIdFor(key, 'ABC1234', 'GA')).not.toBe(id);
  });

  it.each([
    ['a confident read', { plate: 'abc 1234', region: 'FL', confidence: 0.97 }, true],
    ['an uncertain read', { plate: 'ABC1234', region: 'FL', confidence: 0.62 }, false],
    ['a read with no usable characters', { plate: '--', confidence: 0.99 }, false],
  ])('links %s to a vehicle only when it can be trusted', (_label, read, linked) => {
    const result = pseudonymizePlate(read, key);

    expect(result.vehicleId !== undefined).toBe(linked);
    expect(JSON.stringify(result)).not.toContain('ABC1');
  });

  it.each([
    ['first time seen', undefined, 'miami-01', 'NEW_VEHICLE'],
    ['seen at this site 5 minutes ago (a second camera)', { at: '2026-09-14T18:25:00Z', site: 'miami-01' }, 'miami-01', 'SAME_VISIT'],
    ['a read that arrived late, 5 minutes before the last one', { at: '2026-09-14T18:35:00Z', site: 'miami-01' }, 'miami-01', 'SAME_VISIT'],
    ['seen at this site 2 days ago', { at: '2026-09-12T18:30:00Z', site: 'miami-01' }, 'miami-01', 'RETURNING'],
    ['seen at another site 5 minutes ago', { at: '2026-09-14T18:25:00Z', site: 'tampa-02' }, 'miami-01', 'RETURNING'],
  ] as const)('classifies a vehicle %s', (_label, previous, site, expected) => {
    const history = previous && { visits: 2, lastSeenAt: previous.at, lastLocationId: previous.site };

    expect(classifyVisit(history, site, '2026-09-14T18:30:00Z')).toBe(expected);
  });

  it('counts visits, returning visits, and unreadable plates, never a repeat read', () => {
    const read = (data: Record<string, unknown> = {}) => washEventSchema.parse(storedPlateReadPayload({}, data));

    expect(counterIncrementsFor(read(), 'NEW_VEHICLE')).toEqual({ vehicleVisits: 1 });
    expect(counterIncrementsFor(read(), 'RETURNING')).toEqual({ vehicleVisits: 1, returningVisits: 1 });
    expect(counterIncrementsFor(read(), 'SAME_VISIT')).toEqual({});
    expect(counterIncrementsFor(read({ vehicleId: undefined, confidence: 0.5 }))).toEqual({ unreadPlates: 1 });
  });

  it('accepts the plate only at the API, and never a vehicleId from a caller', () => {
    expect(apiEventSchema.safeParse(plateReadPayload()).success).toBe(true);
    expect(apiEventSchema.safeParse(plateReadPayload({ data: { cameraId: 'c', confidence: 0.9 } })).success).toBe(false);

    const smuggled = apiEventSchema.parse(plateReadPayload({ data: { ...plateReadPayload().data, vehicleId: 'veh_forged' } }));
    expect(smuggled.data).not.toHaveProperty('vehicleId'); // stripped: only ingest assigns vehicle IDs
    expect(apiEventSchema.parse(plateReadPayload({ data: { ...plateReadPayload().data, region: 'fl' } })).data).toMatchObject({ region: 'FL' });
  });
});

describe('hour buckets', () => {
  it('buckets by UTC hour, whatever offset the timestamp had', () => {
    expect(hourOf('2026-09-14T18:59:59.999Z')).toBe('2026-09-14T18');
    expect(hourOf('2026-09-14T14:30:00-04:00')).toBe('2026-09-14T18');
    expect(hourStart('2026-09-14T18')).toBe('2026-09-14T18:00:00.000Z');
  });

  it('starts a window of N hours so that it ends with the current hour', () => {
    const now = new Date('2026-11-20T14:05:00Z');

    expect(firstHourOfWindow(now, 1)).toBe('2026-11-20T14');
    expect(firstHourOfWindow(now, 24)).toBe('2026-11-19T15');
    expect(firstHourOfWindow(now, 168)).toBe('2026-11-13T15');
  });
});

describe('isClockSuspect', () => {
  const receivedAt = '2026-09-14T12:00:00.000Z';
  const wash = (timestamp: string) => ({ eventType: 'WASH_COMPLETED' as const, timestamp });
  const heartbeat = (timestamp: string) => ({ eventType: 'CONTROLLER_HEARTBEAT' as const, timestamp });

  it.each([
    ['a wash a few seconds old', wash('2026-09-14T11:59:50Z'), false],
    ['a wash from a 2-day backlog after an outage', wash('2026-09-12T12:00:00Z'), false],
    ['a wash 10 minutes in the future', wash('2026-09-14T12:10:00Z'), true],
    ['a wash from 2019', wash('2019-01-01T00:00:00Z'), true],
    ['a heartbeat 2 minutes behind (network delay)', heartbeat('2026-09-14T11:58:00Z'), false],
    ['a heartbeat an hour behind (clock wrong)', heartbeat('2026-09-14T11:00:00Z'), true],
    ['a heartbeat 10 minutes ahead', heartbeat('2026-09-14T12:10:00Z'), true],
  ])('%s', (_label, event, expected) => {
    expect(isClockSuspect(event, receivedAt)).toBe(expected);
  });

  it('describes skew in words people can act on', () => {
    expect(describeSkew(600)).toBe('10 min ahead of');
    expect(describeSkew(-7_200)).toBe('2 h behind');
    expect(describeSkew(-3 * 86_400)).toBe('3 days behind');
  });
});

describe('canSendFor', () => {
  const scopes = ['washops/events.write', 'washops/site.miami-01'];

  it('allows only the sites named in the token', () => {
    expect(canSendFor(scopes, 'miami-01')).toBe(true);
    expect(canSendFor(scopes, 'tampa-02')).toBe(false);
    expect(canSendFor(scopes, 'miami-0')).toBe(false); // no prefix tricks
  });
});

describe('boundSites', () => {
  it('lists the locations named by site scopes and ignores other scopes', () => {
    expect(boundSites(['washops/events.read', 'washops/site.miami-01', 'openid'])).toEqual(['miami-01']);
    expect(boundSites(['washops/events.read'])).toEqual([]);
  });
});
