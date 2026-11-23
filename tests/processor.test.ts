import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { washEventSchema } from '../src/domain/events';
import { handler } from '../src/handlers/processor';
import { envelopeFor, heartbeatPayload, storedPlateReadPayload, TEST_VEHICLE_ID, washCompletedPayload } from './fixtures';
import { lambdaContext, sqsEvent } from './helpers';

const ddbMock = mockClient(DynamoDBDocumentClient);

const messageFor = (payload: object, messageId = 'msg-1') => ({
  messageId,
  body: JSON.stringify(envelopeFor(washEventSchema.parse(payload))),
});

describe('processor: license plate reads (ALPR)', () => {
  const transactItems = (call = 0) => ddbMock.commandCalls(TransactWriteCommand)[call]!.args[0].input.TransactItems!;
  const history = (visits: number, lastSeenAt: string, lastLocationId = 'miami-01') => ({
    Item: { vehicleId: TEST_VEHICLE_ID, visits, lastSeenAt, lastLocationId },
  });
  const read = (data: Record<string, unknown> = {}) => messageFor(storedPlateReadPayload({}, data)); // 18:30:00Z

  beforeEach(() => {
    ddbMock.reset();
    ddbMock.on(TransactWriteCommand).resolves({});
  });

  it("records a vehicle's first visit and creates its history in the same transaction", async () => {
    ddbMock.on(GetCommand).resolves({});

    const result = await handler(sqsEvent([read()]), lambdaContext);

    expect(result.batchItemFailures).toEqual([]);
    const [put, summary, hourly, vehicle] = transactItems();
    expect(put!.Put!.Item).toMatchObject({ visit: 'NEW_VEHICLE', data: { vehicleId: TEST_VEHICLE_ID, plateMasked: '****234' } });
    expect(summary!.Update!.ExpressionAttributeNames).toEqual({ '#c0': 'vehicleVisits', '#lastUpdated': 'lastUpdated' });
    expect(hourly!.Update!.TableName).toBe('test-hourly-stats');
    expect(vehicle!.Update).toMatchObject({
      TableName: 'test-vehicles',
      Key: { vehicleId: TEST_VEHICLE_ID },
      ConditionExpression: 'attribute_not_exists(vehicleId)',
      ExpressionAttributeValues: { ':visits': 1, ':lastSeenAt': '2026-09-14T18:30:00.000Z', ':lastLocationId': 'miami-01' },
    });
  });

  it('counts a returning vehicle, guarding the update with the history it read', async () => {
    ddbMock.on(GetCommand).resolves(history(3, '2026-09-12T15:00:00.000Z', 'tampa-02'));

    await handler(sqsEvent([read()]), lambdaContext);

    const [put, summary, , vehicle] = transactItems();
    expect(put!.Put!.Item).toMatchObject({ visit: 'RETURNING' });
    expect(summary!.Update!.ExpressionAttributeNames).toMatchObject({ '#c0': 'vehicleVisits', '#c1': 'returningVisits' });
    expect(vehicle!.Update).toMatchObject({
      ConditionExpression: 'visits = :previousVisits AND lastSeenAt = :previousLastSeenAt',
      ExpressionAttributeValues: { ':visits': 4, ':previousVisits': 3, ':lastLocationId': 'miami-01' },
    });
  });

  it('counts a second camera read of the same visit nowhere, and writes no hour bucket', async () => {
    ddbMock.on(GetCommand).resolves(history(1, '2026-09-14T18:27:00.000Z'));

    await handler(sqsEvent([read()]), lambdaContext);

    const items = transactItems();
    expect(items).toHaveLength(3); // event, summary timestamp, vehicle history
    expect(items[0]!.Put!.Item).toMatchObject({ visit: 'SAME_VISIT' });
    expect(items[1]!.Update!.UpdateExpression).toBe('SET #lastUpdated = :now');
    expect(items[2]!.Update!.ExpressionAttributeValues).toMatchObject({ ':visits': 1 });
  });

  it('reads the history again and re-classifies when another read of the vehicle commits first', async () => {
    // Both reads saw no history; the other one created it first, so this guard (the last item) fails.
    ddbMock.on(GetCommand).resolvesOnce({}).resolves(history(1, '2026-09-14T18:29:00.000Z'));
    ddbMock
      .on(TransactWriteCommand)
      .rejectsOnce(
        new TransactionCanceledException({
          message: 'Transaction cancelled',
          $metadata: {},
          CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
        }),
      )
      .resolves({});

    const result = await handler(sqsEvent([read()]), lambdaContext);

    expect(result.batchItemFailures).toEqual([]);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(2);
    expect(transactItems(1)[0]!.Put!.Item).toMatchObject({ visit: 'SAME_VISIT' }); // not a second "first visit"
  });

  it('treats a redelivered read as a duplicate even though the history moved on', async () => {
    ddbMock.on(GetCommand).resolves(history(1, '2026-09-14T18:30:00.000Z'));
    ddbMock.on(TransactWriteCommand).rejects(
      new TransactionCanceledException({
        message: 'Transaction cancelled',
        $metadata: {},
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }, { Code: 'None' }],
      }),
    );

    const result = await handler(sqsEvent([read()]), lambdaContext);

    expect(result.batchItemFailures).toEqual([]);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  it('counts an uncertain read as unreadable without touching any vehicle history', async () => {
    await handler(sqsEvent([read({ vehicleId: undefined, confidence: 0.5 })]), lambdaContext);

    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    const items = transactItems();
    expect(items).toHaveLength(3); // event, summary, hour bucket
    expect(items[1]!.Update!.ExpressionAttributeNames).toMatchObject({ '#c0': 'unreadPlates' });
  });
});

describe('processor handler (SQS consumer)', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.on(TransactWriteCommand).resolves({});
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
  });

  it('records a WASH_COMPLETED event and increments counters in one transaction', async () => {
    const result = await handler(sqsEvent([messageFor(washCompletedPayload())]), lambdaContext);

    expect(result.batchItemFailures).toEqual([]);

    const [put, update] = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems!;
    expect(put!.Put).toMatchObject({
      TableName: 'test-events',
      ConditionExpression: 'attribute_not_exists(eventId)',
      Item: { eventId: 'evt-1001', locationId: 'miami-01', correlationId: 'corr-test-0001' },
    });
    expect(update!.Update).toMatchObject({ TableName: 'test-location-summary', Key: { locationId: 'miami-01' } });
    expect(update!.Update!.UpdateExpression).toMatch(/^ADD #c0 :c0, #c1 :c1 SET #lastUpdated = :now$/);
    expect(update!.Update!.ExpressionAttributeNames).toMatchObject({ '#c0': 'completedWashes', '#c1': 'washRevenueCents' });
    expect(update!.Update!.ExpressionAttributeValues).toMatchObject({ ':c0': 1, ':c1': 2200 });
  });

  it('counts the same increments in the hour the event happened, in the same transaction', async () => {
    await handler(sqsEvent([messageFor(washCompletedPayload())]), lambdaContext); // 2026-09-14T18:30:00Z

    const [, , hourly] = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems!;
    expect(hourly!.Update).toEqual({
      TableName: 'test-hourly-stats',
      Key: { locationId: 'miami-01', hour: '2026-09-14T18' },
      UpdateExpression: 'ADD #c0 :c0, #c1 :c1 SET expiresAt = :expiresAt',
      // Only names the expression uses: DynamoDB rejects unused ones.
      ExpressionAttributeNames: { '#c0': 'completedWashes', '#c1': 'washRevenueCents' },
      ExpressionAttributeValues: { ':c0': 1, ':c1': 2200, ':expiresAt': Date.parse('2026-12-13T18:00:00Z') / 1000 },
    });
  });

  it.each([
    ['a backlog after an outage counts in the hours it happened', '2026-09-12T09:15:00Z', '2026-09-12T09'],
    ["a wrong clock's event counts in the hour it was received", '2019-01-01T00:00:00Z', '2026-09-14T18'],
  ])('%s', async (_label, timestamp, expectedHour) => {
    await handler(sqsEvent([messageFor(washCompletedPayload({ timestamp }))]), lambdaContext);

    const [, , hourly] = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems!;
    expect(hourly!.Update!.Key).toEqual({ locationId: 'miami-01', hour: expectedHour });
  });

  it('treats a duplicate delivery as success without double counting', async () => {
    // What DynamoDB returns when the idempotency condition (item 0) fails.
    ddbMock.on(TransactWriteCommand).rejects(
      new TransactionCanceledException({
        message: 'Transaction cancelled',
        $metadata: {},
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
      }),
    );

    const result = await handler(sqsEvent([messageFor(washCompletedPayload())]), lambdaContext);

    // Not reported as a failure -> SQS deletes it instead of retrying forever.
    expect(result.batchItemFailures).toEqual([]);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  it('retries a transaction conflict on the summary item right away instead of waiting for SQS', async () => {
    // What DynamoDB returns when another transaction was updating the same location summary.
    const conflict = new TransactionCanceledException({
      message: 'Transaction cancelled',
      $metadata: {},
      CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }],
    });
    ddbMock.on(TransactWriteCommand).rejectsOnce(conflict).resolves({});

    const result = await handler(sqsEvent([messageFor(washCompletedPayload())]), lambdaContext);

    expect(result.batchItemFailures).toEqual([]);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(2);
  });

  it('gives a persistently conflicting message back to SQS after a few attempts', async () => {
    ddbMock.on(TransactWriteCommand).rejects(
      new TransactionCanceledException({
        message: 'Transaction cancelled',
        $metadata: {},
        CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }],
      }),
    );

    const result = await handler(sqsEvent([messageFor(washCompletedPayload(), 'msg-hot')]), lambdaContext);

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'msg-hot' }]);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(4);
  });

  it('reports only the failed message when DynamoDB throws (e.g. throttling)', async () => {
    ddbMock
      .on(TransactWriteCommand)
      .resolvesOnce({})
      .rejectsOnce(Object.assign(new Error('Rate exceeded'), { name: 'ProvisionedThroughputExceededException' }));

    const result = await handler(
      sqsEvent([
        messageFor(washCompletedPayload({ eventId: 'evt-ok' }), 'msg-ok'),
        messageFor(washCompletedPayload({ eventId: 'evt-throttled' }), 'msg-throttled'),
      ]),
      lambdaContext,
    );

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'msg-throttled' }]);
  });

  it('reports poison messages as failures so they reach the DLQ, without blocking the rest of the batch', async () => {
    const result = await handler(
      sqsEvent([
        { messageId: 'msg-garbage', body: 'not json at all' },
        { messageId: 'msg-bad-schema', body: JSON.stringify({ event: { eventType: 'WASH_COMPLETED' } }) },
        messageFor(washCompletedPayload(), 'msg-good'),
      ]),
      lambdaContext,
    );

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'msg-garbage' }, { itemIdentifier: 'msg-bad-schema' }]);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  it('stores an event from a wrong clock flagged, and sorts it by receipt time', async () => {
    // receivedAt in the fixture envelope is 2026-09-14T18:30:01Z; this claims to be 3 hours later.
    await handler(sqsEvent([messageFor(washCompletedPayload({ timestamp: '2026-09-14T21:30:01Z' }))]), lambdaContext);

    const [put] = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems!;
    expect(put!.Put!.Item).toMatchObject({
      occurredAt: '2026-09-14T21:30:01.000Z', // the controller's claim is kept as evidence
      activityAt: '2026-09-14T18:30:01.000Z', // but "recent activity" uses server time
      clockSkewSeconds: 10_800,
    });
  });

  it('records heartbeat liveness in server time, plus how far the controller clock is off', async () => {
    // A controller whose clock is an hour behind: its heartbeat must not make the site look offline.
    await handler(sqsEvent([messageFor(heartbeatPayload({ timestamp: '2026-09-14T17:30:01Z' }))]), lambdaContext);

    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(update.ExpressionAttributeValues).toMatchObject({
      ':ts': '2026-09-14T18:30:01.000Z',
      ':skew': -3_600,
    });
  });

  it('ignores a stale heartbeat that arrives after a newer one', async () => {
    ddbMock
      .on(UpdateCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} }));

    const result = await handler(sqsEvent([messageFor(heartbeatPayload())]), lambdaContext);

    expect(result.batchItemFailures).toEqual([]);
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(update.ConditionExpression).toBe('attribute_not_exists(lastHeartbeat) OR lastHeartbeat < :ts');
    // Heartbeats are kept out of the location activity GSI (sparse index).
    expect(ddbMock.commandCalls(PutCommand)[0]!.args[0].input.Item).not.toHaveProperty('activityAt');
  });

  it('never lets a heartbeat overwrite a different event that has the same eventId', async () => {
    // e.g. another site's WASH_COMPLETED already stored under this ID.
    ddbMock
      .on(PutCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} }));

    const result = await handler(sqsEvent([messageFor(heartbeatPayload())]), lambdaContext);

    expect(result.batchItemFailures).toEqual([]);
    const put = ddbMock.commandCalls(PutCommand)[0]!.args[0].input;
    expect(put.ConditionExpression).toBe(
      'attribute_not_exists(eventId) OR (eventType = :heartbeat AND locationId = :locationId)',
    );
    expect(put.ExpressionAttributeValues).toEqual({ ':heartbeat': 'CONTROLLER_HEARTBEAT', ':locationId': 'miami-01' });
    // Liveness is not touched either: the heartbeat was dropped.
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});
