import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2, Context } from 'aws-lambda';
import type { EventAcceptedResponse } from '../api/responses';
import { archiveRawEvent } from '../aws/archive';
import { enqueueEvent } from '../aws/queue';
import { plateHashKey } from '../aws/secrets';
import { clockSkewSeconds, describeSkew, isClockSuspect } from '../domain/clock';
import { type ApiEvent, apiEventSchema, toValidationIssues, type WashEvent } from '../domain/events';
import { pseudonymizePlate } from '../domain/plates';
import { canSendFor } from '../domain/siteAccess';
import { BadRequestError, ForbiddenError, HttpError } from '../shared/errors';
import { callerClientId, callerScopes, jsonResponse, parseJsonBody } from '../shared/http';
import { createLogger, serializeError } from '../shared/logger';

/**
 * POST /events
 *
 * validate -> check the credential may send for this site -> archive raw payload to S3 -> enqueue
 * to SQS -> 202 Accepted.
 * Deliberately does NOT touch DynamoDB: the API stays fast and available even if processing is slow or broken.
 */

const logger = createLogger({ service: 'washops-ingest' });

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

/** Reuse the caller's correlation ID if it sent a sane one; otherwise start a new trace. */
function resolveCorrelationId(headers: APIGatewayProxyEventV2WithJWTAuthorizer['headers']): string {
  const incoming = headers['x-correlation-id']; // HTTP API lower-cases header names
  return incoming && CORRELATION_ID_PATTERN.test(incoming) ? incoming : randomUUID();
}

/**
 * The stored form of an accepted event. A plate read loses its plate here, before the archive, the
 * queue, or a log line could see it: the archive keeps the body as sent except for that one field.
 */
async function toStoredEvent(apiEvent: ApiEvent, body: unknown): Promise<{ washEvent: WashEvent; archived: unknown }> {
  if (apiEvent.eventType !== 'VEHICLE_DETECTED') return { washEvent: apiEvent, archived: body };

  const { plate, ...data } = apiEvent.data;
  const replacement = pseudonymizePlate({ plate, region: data.region, confidence: data.confidence }, await plateHashKey());
  const { plate: _plate, ...bodyData } = (body as { data: Record<string, unknown> }).data;
  return {
    washEvent: { ...apiEvent, data: { ...data, ...replacement } },
    archived: { ...(body as object), data: { ...bodyData, ...replacement } },
  };
}

export const handler = async (
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
  context: Context,
): Promise<APIGatewayProxyStructuredResultV2> => {
  const startedAt = Date.now();
  const correlationId = resolveCorrelationId(event.headers ?? {});
  const clientId = callerClientId(event);
  const responseHeaders = { 'x-correlation-id': correlationId };
  const log = logger.child({
    correlationId,
    clientId, // which site credential sent this
    awsRequestId: context.awsRequestId, // Lambda invocation ID
    apiRequestId: event.requestContext.requestId, // matches the API Gateway access log
  });

  try {
    const payload = parseJsonBody(event);

    const parsed = apiEventSchema.safeParse(payload);
    if (!parsed.success) {
      throw new BadRequestError('Event failed validation', toValidationIssues(parsed.error));
    }
    const apiEvent = parsed.data;
    const eventLog = log.child({
      eventId: apiEvent.eventId,
      eventType: apiEvent.eventType,
      locationId: apiEvent.locationId,
    });
    eventLog.info('Event received');

    // Checked before anything is stored: a mismatched event never reaches the archive or the queue.
    if (!canSendFor(callerScopes(event), apiEvent.locationId)) {
      throw new ForbiddenError(`This credential may not send events for location ${apiEvent.locationId}`);
    }

    const receivedAt = new Date().toISOString();

    // A wrong controller clock is flagged, not rejected: the wash still happened.
    const warnings: string[] = [];
    if (isClockSuspect(apiEvent, receivedAt)) {
      const skew = clockSkewSeconds(apiEvent.timestamp, receivedAt);
      warnings.push(`timestamp is ${describeSkew(skew)} server time; check the controller's clock`);
      eventLog.warn('Controller clock looks wrong; event accepted and flagged', { clockSkewSeconds: skew });
    }

    const { washEvent, archived } = await toStoredEvent(apiEvent, payload);

    // 1) Durable raw audit record first...
    const archiveKey = await archiveRawEvent({
      eventId: washEvent.eventId,
      locationId: washEvent.locationId,
      correlationId,
      receivedAt,
      apiRequestId: event.requestContext.requestId,
      clientId,
      sourceIp: event.requestContext.http.sourceIp,
      userAgent: event.requestContext.http.userAgent,
      payload: archived,
    });

    // 2) ...then hand off for asynchronous processing.
    const messageId = await enqueueEvent({ correlationId, receivedAt, archiveKey, event: washEvent });

    eventLog.info('Event accepted', { archiveKey, messageId, durationMs: Date.now() - startedAt });

    return jsonResponse(
      202,
      {
        message: 'Event accepted',
        eventId: washEvent.eventId,
        correlationId,
        ...(warnings.length > 0 ? { warnings } : {}),
      } satisfies EventAcceptedResponse,
      responseHeaders,
    );
  } catch (error) {
    if (error instanceof HttpError) {
      log.warn('Event rejected', { statusCode: error.statusCode, reason: error.message, details: error.details });
      return jsonResponse(
        error.statusCode,
        { message: error.message, correlationId, ...(error.details ? { errors: error.details } : {}) },
        responseHeaders,
      );
    }

    // S3/SQS unavailable after SDK retries, missing config, bugs. Don't leak internals to the caller.
    // The controller should retry; duplicate deliveries are safe because processing is idempotent.
    log.error('Failed to accept event', { error: serializeError(error), durationMs: Date.now() - startedAt });
    return jsonResponse(500, { message: 'Internal server error', correlationId }, responseHeaders);
  }
};
