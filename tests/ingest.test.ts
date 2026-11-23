import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { errorResponseSchema, eventAcceptedSchema } from '../src/api/responses';
import { resetPlateHashKey } from '../src/aws/secrets';
import { vehicleIdFor } from '../src/domain/plates';
import { handler } from '../src/handlers/ingest';
import { plateReadPayload, washCompletedPayload } from './fixtures';
import { httpEvent, lambdaContext, TEST_CLIENT_ID } from './helpers';

const s3Mock = mockClient(S3Client);
const sqsMock = mockClient(SQSClient);
const secretsMock = mockClient(SecretsManagerClient);

const post = (body: unknown, headers: Record<string, string> = {}) =>
  handler(
    httpEvent({
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
    }),
    lambdaContext,
  );

describe('ingest handler: license plate reads (ALPR)', () => {
  const archivedBody = () => String(s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input.Body);
  const queuedBody = () => sqsMock.commandCalls(SendMessageCommand)[0]!.args[0].input.MessageBody!;

  beforeEach(() => {
    s3Mock.reset();
    sqsMock.reset();
    secretsMock.reset();
    resetPlateHashKey();
    s3Mock.on(PutObjectCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'msg-1' });
    secretsMock.on(GetSecretValueCommand).resolves({ SecretString: 'test-key' });
  });

  it('replaces the plate with its keyed hash and a masked form before anything is stored', async () => {
    const response = await post(plateReadPayload());

    expect(response.statusCode).toBe(202);
    const expected = { plateMasked: '****234', vehicleId: vehicleIdFor('test-key', 'ABC1234', 'FL') };
    expect(JSON.parse(archivedBody()).payload.data).toEqual({ cameraId: 'cam-entry', lane: 'lane-1', region: 'FL', confidence: 0.97, ...expected });
    expect(JSON.parse(queuedBody()).event.data).toMatchObject(expected);
    for (const stored of [archivedBody(), queuedBody()]) {
      expect(stored).not.toMatch(/ABC ?1234/);
    }
  });

  it('reads the key once per environment, and only for plate reads', async () => {
    await post(washCompletedPayload());
    expect(secretsMock.commandCalls(GetSecretValueCommand)).toHaveLength(0);

    await post(plateReadPayload());
    await post(plateReadPayload({ eventId: 'lpr-3002' }));
    expect(secretsMock.commandCalls(GetSecretValueCommand)).toHaveLength(1);
  });

  it('stores nothing when the key is unavailable, and tries the key again on the next request', async () => {
    secretsMock.on(GetSecretValueCommand).rejectsOnce(new Error('AccessDenied')).resolves({ SecretString: 'test-key' });

    expect((await post(plateReadPayload())).statusCode).toBe(500);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);

    expect((await post(plateReadPayload())).statusCode).toBe(202);
  });

  it("doesn't link an uncertain read to any vehicle", async () => {
    await post(plateReadPayload({ data: { ...plateReadPayload().data, confidence: 0.55 } }));

    expect(JSON.parse(queuedBody()).event.data).not.toHaveProperty('vehicleId');
    expect(JSON.parse(queuedBody()).event.data.plateMasked).toBe('****234');
  });
});

describe('ingest handler (POST /events)', () => {
  beforeEach(() => {
    s3Mock.reset();
    sqsMock.reset();
    s3Mock.on(PutObjectCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'msg-1' });
  });

  it('archives to S3, enqueues to SQS, and returns 202 for a valid event', async () => {
    const response = await post(washCompletedPayload());

    expect(response.statusCode).toBe(202);
    expect(JSON.parse(response.body!)).toMatchObject({ message: 'Event accepted', eventId: 'evt-1001' });

    const putInput = s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(putInput.Bucket).toBe('test-raw-events');
    expect(putInput.Key).toMatch(/^raw\/date=\d{4}-\d{2}-\d{2}\/location=miami-01\/evt-1001_.+\.json$/);

    const message = JSON.parse(sqsMock.commandCalls(SendMessageCommand)[0]!.args[0].input.MessageBody!);
    expect(message.archiveKey).toBe(putInput.Key);
    expect(message.event).toMatchObject({ eventId: 'evt-1001', eventType: 'WASH_COMPLETED' });
  });

  it('records which authenticated client sent the event in the audit archive', async () => {
    await post(washCompletedPayload());

    const archived = JSON.parse(s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input.Body as string);
    expect(archived.clientId).toBe(TEST_CLIENT_ID);
  });

  it("returns 403 and stores nothing when the credential isn't bound to the event's site", async () => {
    const response = await post(washCompletedPayload({ locationId: 'tampa-02' }));

    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body!).message).toContain('tampa-02');
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it('accepts an event from a controller with a wrong clock but warns about it', async () => {
    const twoHoursAhead = new Date(Date.now() + 2 * 3_600_000).toISOString();

    const response = await post(washCompletedPayload({ timestamp: twoHoursAhead }));

    expect(response.statusCode).toBe(202);
    expect(JSON.parse(response.body!).warnings).toEqual([
      "timestamp is 2 h ahead of server time; check the controller's clock",
    ]);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(1);
  });

  it('adds no warnings when the clock is fine', async () => {
    const response = await post(washCompletedPayload({ timestamp: new Date().toISOString() }));

    expect(JSON.parse(response.body!)).not.toHaveProperty('warnings');
  });

  it('propagates a caller-supplied correlation ID end to end', async () => {
    const response = await post(washCompletedPayload(), { 'x-correlation-id': 'controller-trace-123' });

    expect(response.headers?.['x-correlation-id']).toBe('controller-trace-123');
    const message = JSON.parse(sqsMock.commandCalls(SendMessageCommand)[0]!.args[0].input.MessageBody!);
    expect(message.correlationId).toBe('controller-trace-123');
  });

  it('returns 400 with field errors and touches no AWS resources for an invalid event', async () => {
    const response = await post(washCompletedPayload({ locationId: 'Miami 01!' }));

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body!).errors).toEqual([{ path: 'locationId', message: expect.any(String) }]);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it('returns 400 for an unsupported event type', async () => {
    const response = await post(washCompletedPayload({ eventType: 'CAR_TELEPORTED' }));

    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('eventType must be one of');
  });

  it('returns 400 for malformed JSON', async () => {
    const response = await post('{"eventId": ');

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body!).message).toBe('Request body must be valid JSON');
  });

  it('responds as the published contract says (docs/openapi.json), with no undocumented fields', async () => {
    const accepted = await post(washCompletedPayload({ timestamp: '2019-01-01T00:00:00Z' })); // wrong clock
    const invalid = await post(washCompletedPayload({ timestamp: 'yesterday' }));

    expect(eventAcceptedSchema.parse(JSON.parse(accepted.body!)).warnings).toHaveLength(1);
    expect(errorResponseSchema.parse(JSON.parse(invalid.body!)).errors?.[0]?.path).toBe('timestamp');
  });

  it('returns 400 for an empty body', async () => {
    const response = await post('');

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body!).message).toBe('Request body is required');
  });

  it('returns 413 for a body over 64 KB, before storing anything', async () => {
    const response = await post(washCompletedPayload({ padding: 'x'.repeat(64 * 1024) }));

    expect(response.statusCode).toBe(413);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it('reads the site binding from the raw scope claim when the authorizer passes no scopes list', async () => {
    // API Gateway leaves jwt.scopes null on routes that don't list authorization scopes.
    const event = httpEvent({ body: JSON.stringify(washCompletedPayload()) });
    const jwt = event.requestContext.authorizer.jwt;
    event.requestContext.authorizer.jwt = { claims: jwt.claims, scopes: null as unknown as string[] };

    expect((await handler(event, lambdaContext)).statusCode).toBe(202);

    event.requestContext.authorizer.jwt = { claims: { client_id: TEST_CLIENT_ID }, scopes: null as unknown as string[] };
    expect((await handler(event, lambdaContext)).statusCode).toBe(403); // no scopes at all: bound to no site
  });

  it('returns 500 and does not enqueue when the S3 archive fails', async () => {
    s3Mock.on(PutObjectCommand).rejects(new Error('S3 unavailable'));

    const response = await post(washCompletedPayload());

    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body!).message).toBe('Internal server error'); // no internals leaked
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });
});
