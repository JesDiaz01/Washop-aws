import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { clockSkewSeconds, isClockSuspect } from '../domain/clock';
import type { Connectivity, ReportingSite, SiteHeartbeat } from '../domain/connectivity';
import type { QueueEnvelope, WashEvent } from '../domain/events';
import { hourOf, hourStart } from '../domain/hours';
import { classifyVisit, VEHICLE_RETENTION_DAYS, type VehicleHistory, type Visit } from '../domain/plates';
import { type CounterIncrements, counterIncrementsFor } from '../domain/summary';
import { requireEnv } from '../shared/config';
import { getDynamoClient } from './clients';

/**
 * DynamoDB access for WashOps.
 *
 * EventsTable           PK: eventId      -> one item per processed event (also the idempotency record)
 *   GSI LocationActivityIndex  PK: locationId, SK: activityAt -> "recent activity for a location"
 * LocationSummaryTable  PK: locationId   -> pre-aggregated counters (materialized view)
 * HourlyStatsTable      PK: locationId, SK: hour (UTC, e.g. 2026-11-20T14) -> the same counters per hour, for trends
 * VehiclesTable         PK: vehicleId (keyed hash of a plate) -> visit history across sites (ALPR)
 */

export const LOCATION_ACTIVITY_INDEX = 'LocationActivityIndex';

const DAY_SECONDS = 24 * 60 * 60;
/** Also how long an event is recognised as a duplicate: its item is the idempotency record. */
export const EVENT_TTL_DAYS = 90;
const HEARTBEAT_TTL_DAYS = 7;

/**
 * Concurrent transactions on the same location summary make DynamoDB cancel all but one with
 * TransactionConflict (seen in the load test). A cancelled transaction wrote nothing, so retrying
 * at once is safe; otherwise the message would wait out the 60 s visibility timeout.
 */
const MAX_TRANSACTION_ATTEMPTS = 4;
const conflictBackoffMs = (attempt: number) => 20 * 2 ** (attempt - 1) + Math.random() * 20;

function cancellationCodes(error: unknown): (string | undefined)[] {
  return error instanceof TransactionCanceledException ? (error.CancellationReasons ?? []).map((reason) => reason.Code) : [];
}

export type RecordOutcome = 'PROCESSED' | 'DUPLICATE' | 'STALE_HEARTBEAT';

export interface EventItem {
  eventId: string;
  locationId: string;
  eventType: WashEvent['eventType'];
  occurredAt: string;
  /** GSI sort key. Omitted for heartbeats so they stay out of the activity index (a "sparse" index). */
  activityAt?: string;
  receivedAt: string;
  processedAt: string;
  correlationId: string;
  archiveKey: string;
  data: WashEvent['data'];
  /** Present only when the controller's clock looks wrong: timestamp minus receivedAt. */
  clockSkewSeconds?: number;
  /** Plate reads with a vehicleId: new vehicle, returning, or another read of the same visit. */
  visit?: Visit;
  /** Epoch seconds. DynamoDB TTL deletes the item after this time at no cost. */
  expiresAt: number;
}

export interface LocationSummaryItem extends CounterIncrements {
  locationId: string;
  /** Server time the latest heartbeat was received, so liveness never depends on the controller's clock. */
  lastHeartbeat?: string;
  /** The controller's clock error at that heartbeat; positive means its clock is ahead. */
  controllerClockSkewSeconds?: number;
  lastUpdated?: string;
  /** Maintained by the site monitor; absent until a site is first marked offline. */
  connectivity?: Connectivity;
  connectivityChangedAt?: string;
}

export interface HourlyStatsItem extends CounterIncrements {
  locationId: string;
  /** UTC hour bucket, e.g. 2026-11-20T14. */
  hour: string;
  expiresAt: number;
}

export type PublicEvent = Omit<EventItem, 'expiresAt' | 'activityAt'>;

/** What API consumers and event bus subscribers see: storage internals (TTL, index key) removed. */
export function toPublicEvent(item: EventItem): PublicEvent {
  const { expiresAt, activityAt, ...publicFields } = item;
  return publicFields;
}

const eventsTable = () => requireEnv('EVENTS_TABLE');
const summaryTable = () => requireEnv('SUMMARY_TABLE');
const hourlyStatsTable = () => requireEnv('HOURLY_STATS_TABLE');
const vehiclesTable = () => requireEnv('VEHICLES_TABLE');

export function toEventItem(envelope: QueueEnvelope, now: Date): EventItem {
  const { event } = envelope;
  const isHeartbeat = event.eventType === 'CONTROLLER_HEARTBEAT';
  const ttlDays = isHeartbeat ? HEARTBEAT_TTL_DAYS : EVENT_TTL_DAYS;
  const clockSuspect = isClockSuspect(event, envelope.receivedAt);

  return {
    eventId: event.eventId,
    locationId: event.locationId,
    eventType: event.eventType,
    occurredAt: event.timestamp, // what the controller reported, kept even when its clock is wrong
    // A wrong clock mustn't pin an event to the top (or bottom) of "recent activity": sort by receipt instead.
    ...(isHeartbeat ? {} : { activityAt: clockSuspect ? envelope.receivedAt : event.timestamp }),
    receivedAt: envelope.receivedAt,
    processedAt: now.toISOString(),
    correlationId: envelope.correlationId,
    archiveKey: envelope.archiveKey,
    data: event.data,
    ...(clockSuspect ? { clockSkewSeconds: clockSkewSeconds(event.timestamp, envelope.receivedAt) } : {}),
    expiresAt: Math.floor(now.getTime() / 1000) + ttlDays * DAY_SECONDS,
  };
}

/**
 * Records an event exactly once, even if SQS delivers it multiple times.
 */
export async function recordEvent(envelope: QueueEnvelope, now = new Date()): Promise<RecordOutcome> {
  const item = toEventItem(envelope, now);
  const { event } = envelope;

  if (event.eventType === 'CONTROLLER_HEARTBEAT') {
    return recordHeartbeat(item, now);
  }
  if (event.eventType === 'VEHICLE_DETECTED' && event.data.vehicleId) {
    return recordVehicleVisit(item, event, event.data.vehicleId, now);
  }

  const outcome = await commitEvent(item, counterIncrementsFor(event), now);
  if (outcome === 'GUARD_FAILED') throw new Error('Unexpected guard failure without a guarded write');
  return outcome;
}

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/**
 * The event, its counters, and (optionally) one guarded write, committed together or not at all:
 *
 *   1) Put the event IF its eventId is new        <- the idempotency record
 *   2) ADD the increments to the site's summary   (atomic; creates the item and counters if missing)
 *   3) ADD them to the site's bucket for the hour it happened, by the same rule as recent activity:
 *      receipt time when the controller's clock is wrong, so a backlog lands in the hours it happened.
 *   4) the guarded write, if any (a vehicle's history: see recordVehicleVisit)
 *
 * GUARD_FAILED: the guarded item changed since the caller read it; nothing was written.
 */
async function commitEvent(
  item: EventItem,
  increments: CounterIncrements,
  now: Date,
  guarded?: TransactItem,
): Promise<'PROCESSED' | 'DUPLICATE' | 'GUARD_FAILED'> {
  const counterNames: Record<string, string> = {};
  const counterValues: Record<string, unknown> = {};
  const addClauses = Object.entries(increments).map(([counter, amount], i) => {
    counterNames[`#c${i}`] = counter;
    counterValues[`:c${i}`] = amount;
    return `#c${i} :c${i}`;
  });
  const add = addClauses.length > 0 ? `ADD ${addClauses.join(', ')} ` : '';

  const hour = hourOf(item.activityAt ?? item.receivedAt);
  const hourExpiresAt = Math.floor(Date.parse(hourStart(hour)) / 1000) + EVENT_TTL_DAYS * DAY_SECONDS;

  const items: TransactItem[] = [
    { Put: { TableName: eventsTable(), Item: item, ConditionExpression: 'attribute_not_exists(eventId)' } },
    {
      Update: {
        TableName: summaryTable(),
        Key: { locationId: item.locationId },
        UpdateExpression: `${add}SET #lastUpdated = :now`,
        ExpressionAttributeNames: { ...counterNames, '#lastUpdated': 'lastUpdated' },
        ExpressionAttributeValues: { ...counterValues, ':now': now.toISOString() },
      },
    },
    // Only when something is counted: an hour bucket holding nothing would just be noise.
    ...(addClauses.length > 0
      ? [
          {
            Update: {
              TableName: hourlyStatsTable(),
              Key: { locationId: item.locationId, hour },
              UpdateExpression: `${add}SET expiresAt = :expiresAt`,
              ExpressionAttributeNames: counterNames,
              ExpressionAttributeValues: { ...counterValues, ':expiresAt': hourExpiresAt },
            },
          },
        ]
      : []),
    ...(guarded ? [guarded] : []),
  ];
  const guardIndex = guarded ? items.length - 1 : -1;

  for (let attempt = 1; ; attempt++) {
    try {
      // A fresh command per attempt keeps retries independent.
      await getDynamoClient().send(new TransactWriteCommand({ TransactItems: items }));
      return 'PROCESSED';
    } catch (error) {
      const codes = cancellationCodes(error);
      // CancellationReasons is ordered like TransactItems; index 0 is the idempotency Put.
      if (codes[0] === 'ConditionalCheckFailed') return 'DUPLICATE';
      if (guardIndex >= 0 && codes[guardIndex] === 'ConditionalCheckFailed') return 'GUARD_FAILED';
      if (codes.includes('TransactionConflict') && attempt < MAX_TRANSACTION_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, conflictBackoffMs(attempt)));
        continue;
      }
      throw error; // throttling, service errors, persistent conflicts -> message is retried by SQS
    }
  }
}

const MAX_VEHICLE_ATTEMPTS = 3;

interface VehicleItem extends VehicleHistory {
  vehicleId: string;
  firstSeenAt: string;
  plateMasked: string;
  expiresAt: number;
}

/**
 * A readable plate: classified against the vehicle's history from every site (new vehicle,
 * returning, or another read of the same visit) and committed together with the event. The history
 * update is guarded by what was read, so two reads of one vehicle processed at once can't both count
 * as its first visit; the one that loses reads the history again and is classified again.
 */
async function recordVehicleVisit(
  item: EventItem,
  event: Extract<WashEvent, { eventType: 'VEHICLE_DETECTED' }>,
  vehicleId: string,
  now: Date,
): Promise<RecordOutcome> {
  const seenAt = item.activityAt ?? item.receivedAt;

  for (let attempt = 1; attempt <= MAX_VEHICLE_ATTEMPTS; attempt++) {
    const { Item } = await getDynamoClient().send(
      new GetCommand({ TableName: vehiclesTable(), Key: { vehicleId }, ConsistentRead: true }),
    );
    const history = Item as VehicleItem | undefined;
    const visit = classifyVisit(history, item.locationId, seenAt);
    const isLatest = !history || seenAt > history.lastSeenAt; // reads can arrive out of order
    const lastSeenAt = isLatest ? seenAt : history.lastSeenAt;

    const outcome = await commitEvent({ ...item, visit }, counterIncrementsFor(event, visit), now, {
      Update: {
        TableName: vehiclesTable(),
        Key: { vehicleId },
        UpdateExpression:
          'SET visits = :visits, lastSeenAt = :lastSeenAt, lastLocationId = :lastLocationId, ' +
          'plateMasked = :plateMasked, firstSeenAt = if_not_exists(firstSeenAt, :seenAt), expiresAt = :expiresAt',
        ConditionExpression: history
          ? 'visits = :previousVisits AND lastSeenAt = :previousLastSeenAt'
          : 'attribute_not_exists(vehicleId)',
        ExpressionAttributeValues: {
          ':visits': (history?.visits ?? 0) + (visit === 'SAME_VISIT' ? 0 : 1),
          ':lastSeenAt': lastSeenAt,
          ':lastLocationId': isLatest ? item.locationId : history.lastLocationId,
          ':plateMasked': event.data.plateMasked,
          ':seenAt': seenAt,
          ':expiresAt': Math.floor(Date.parse(lastSeenAt) / 1000) + VEHICLE_RETENTION_DAYS * DAY_SECONDS,
          ...(history ? { ':previousVisits': history.visits, ':previousLastSeenAt': history.lastSeenAt } : {}),
        },
      },
    });
    if (outcome !== 'GUARD_FAILED') return outcome;
  }
  throw new Error('The vehicle history kept changing during processing; the message will be retried');
}

/**
 * Heartbeats don't need a dedupe transaction: "move lastHeartbeat forward to T" gives the same
 * result no matter how many times it runs (naturally idempotent). The condition also protects
 * against out-of-order delivery, since standard SQS doesn't guarantee ordering.
 *
 * T is the server's receipt time, not the controller's timestamp: a controller with a wrong clock
 * must not look offline (clock behind) or stay "online" after it goes silent (clock ahead). The
 * gap between the two is stored as the controller's clock error.
 *
 * The Put may overwrite only this same heartbeat (a redelivery). Without that condition, a heartbeat
 * reusing another event's ID would replace that event, even one from a different site.
 */
async function recordHeartbeat(item: EventItem, now: Date): Promise<RecordOutcome> {
  const client = getDynamoClient();

  try {
    await client.send(
      new PutCommand({
        TableName: eventsTable(),
        Item: item,
        ConditionExpression: 'attribute_not_exists(eventId) OR (eventType = :heartbeat AND locationId = :locationId)',
        ExpressionAttributeValues: { ':heartbeat': 'CONTROLLER_HEARTBEAT', ':locationId': item.locationId },
      }),
    );
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      return 'DUPLICATE'; // the ID belongs to a different event, which stays as it was
    }
    throw error;
  }

  try {
    await client.send(
      new UpdateCommand({
        TableName: summaryTable(),
        Key: { locationId: item.locationId },
        UpdateExpression: 'SET lastHeartbeat = :ts, controllerClockSkewSeconds = :skew, lastUpdated = :now',
        ConditionExpression: 'attribute_not_exists(lastHeartbeat) OR lastHeartbeat < :ts',
        ExpressionAttributeValues: {
          ':ts': item.receivedAt,
          ':skew': clockSkewSeconds(item.occurredAt, item.receivedAt),
          ':now': now.toISOString(),
        },
      }),
    );
    return 'PROCESSED';
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      return 'STALE_HEARTBEAT'; // an equal or newer heartbeat was already recorded
    }
    throw error;
  }
}

export async function getEvent(eventId: string): Promise<EventItem | undefined> {
  const result = await getDynamoClient().send(new GetCommand({ TableName: eventsTable(), Key: { eventId } }));
  return result.Item as EventItem | undefined;
}

export async function getLocationSummary(locationId: string): Promise<LocationSummaryItem | undefined> {
  const result = await getDynamoClient().send(new GetCommand({ TableName: summaryTable(), Key: { locationId } }));
  return result.Item as LocationSummaryItem | undefined;
}

/**
 * Every location summary. A Scan is acceptable for this table: it holds one small item per site,
 * so even hundreds of sites fit in a single 1 MB page. Pagination keeps it correct beyond that.
 */
async function scanSummaries<T>(projection?: { expression: string; names: Record<string, string> }): Promise<T[]> {
  const items: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await getDynamoClient().send(
      new ScanCommand({
        TableName: summaryTable(),
        ProjectionExpression: projection?.expression,
        ExpressionAttributeNames: projection?.names,
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((page.Items ?? []) as T[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return items;
}

export function listLocationSummaries(): Promise<LocationSummaryItem[]> {
  return scanSummaries<LocationSummaryItem>();
}

/** Only the attributes the site monitor needs, which keeps the Scan's read cost down. */
export function listSiteHeartbeats(): Promise<SiteHeartbeat[]> {
  return scanSummaries<SiteHeartbeat>({
    expression: '#locationId, #lastHeartbeat, #connectivity',
    names: { '#locationId': 'locationId', '#lastHeartbeat': 'lastHeartbeat', '#connectivity': 'connectivity' },
  });
}

const otherState = (state: Connectivity): Connectivity => (state === 'OFFLINE' ? 'ONLINE' : 'OFFLINE');

/**
 * Records that a site went offline or came back. Returns false, changing nothing, if that already
 * happened or a newer heartbeat arrived after the site was read. Overlapping or retried monitor
 * runs therefore never alert twice, and a heartbeat racing the check always wins.
 */
export async function recordConnectivityChange(site: ReportingSite, to: Connectivity, now: Date): Promise<boolean> {
  // A site with no connectivity attribute has never been marked offline, so it counts as ONLINE.
  const fromCondition =
    to === 'OFFLINE' ? '(attribute_not_exists(#connectivity) OR #connectivity = :from)' : '#connectivity = :from';

  try {
    await getDynamoClient().send(
      new UpdateCommand({
        TableName: summaryTable(),
        Key: { locationId: site.locationId },
        UpdateExpression: 'SET #connectivity = :to, connectivityChangedAt = :now',
        ConditionExpression: `lastHeartbeat = :seen AND ${fromCondition}`,
        ExpressionAttributeNames: { '#connectivity': 'connectivity' },
        ExpressionAttributeValues: {
          ':to': to,
          ':from': otherState(to),
          ':seen': site.lastHeartbeat,
          ':now': now.toISOString(),
        },
      }),
    );
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return false;
    throw error;
  }
}

/** Undoes a recorded change whose alert could not be sent, so the next monitor run tries again. */
export async function revertConnectivityChange(locationId: string, to: Connectivity): Promise<void> {
  await getDynamoClient().send(
    new UpdateCommand({
      TableName: summaryTable(),
      Key: { locationId },
      UpdateExpression: 'SET #connectivity = :from',
      ConditionExpression: '#connectivity = :to',
      ExpressionAttributeNames: { '#connectivity': 'connectivity' },
      ExpressionAttributeValues: { ':to': to, ':from': otherState(to) },
    }),
  );
}

/** A site's hourly buckets from `fromHour` on, oldest first. Hours without events have no item. */
export async function listHourlyStats(locationId: string, fromHour: string): Promise<HourlyStatsItem[]> {
  const items: HourlyStatsItem[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await getDynamoClient().send(
      new QueryCommand({
        TableName: hourlyStatsTable(),
        KeyConditionExpression: 'locationId = :locationId AND #hour >= :from',
        ExpressionAttributeNames: { '#hour': 'hour' }, // HOUR is a DynamoDB reserved word
        ExpressionAttributeValues: { ':locationId': locationId, ':from': fromHour },
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((page.Items ?? []) as HourlyStatsItem[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return items;
}

/** Most recent non-heartbeat events for a location, newest first (Query on the GSI, never a Scan). */
export async function listRecentEvents(locationId: string, limit: number): Promise<EventItem[]> {
  const result = await getDynamoClient().send(
    new QueryCommand({
      TableName: eventsTable(),
      IndexName: LOCATION_ACTIVITY_INDEX,
      KeyConditionExpression: 'locationId = :locationId',
      ExpressionAttributeValues: { ':locationId': locationId },
      ScanIndexForward: false, // sort key descending = newest first
      Limit: limit,
    }),
  );
  return (result.Items ?? []) as EventItem[];
}
