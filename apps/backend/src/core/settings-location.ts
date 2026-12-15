import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CurrentLocationReceipt } from './workspace-commands.js';
import { ToolFailure, ToolRefusal } from './tool-registry.js';

const defaultLocationTimeoutMs = 30_000;
const maxReceiptAgeMs = 35_000;
const maxFutureSkewMs = 5_000;
const isoDateTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const jsonContentTypePattern = /^application\/(?:[\w.+-]+\+)?json(?:\s*;.*)?$/iu;
const brokerLocationTimeoutMessage = 'The iPhone did not return a current location within 30 seconds.';
const brokerQueueFullMessage = 'The workspace command queue is full. Try again shortly.';
const allowedReceiptKeys = new Set(['latitude', 'longitude', 'accuracyMeters', 'observedAt', 'streetAddress']);

const fixedErrors = {
  phoneUnavailable: {
    error: 'Open Jarvis on your iPhone and make sure Precise Location is turned on, then try again.',
    code: 'phone_unavailable',
  },
  locationTimeout: {
    error: 'The iPhone did not return a current location in time. Try again.',
    code: 'location_timeout',
  },
  locationUnavailable: {
    error: 'Could not get a fresh precise location from the iPhone. Try again.',
    code: 'location_unavailable',
  },
} as const;

const plainErrorSchema = {
  type: 'object',
  properties: { error: { type: 'string' } },
  required: ['error'],
  additionalProperties: false,
} as const;

const locationErrorSchema = {
  type: 'object',
  properties: {
    error: { type: 'string' },
    code: { type: 'string', enum: ['phone_unavailable', 'location_timeout', 'location_unavailable'] },
  },
  required: ['error', 'code'],
  additionalProperties: false,
} as const;

const currentLocationResponseSchema = {
  type: 'object',
  properties: {
    latitude: { type: 'number', minimum: -90, maximum: 90 },
    longitude: { type: 'number', minimum: -180, maximum: 180 },
    accuracyMeters: { type: 'number', minimum: 0, maximum: 50 },
    observedAt: { type: 'string', format: 'date-time', maxLength: 40 },
    streetAddress: { type: 'string', minLength: 1, maxLength: 300 },
  },
  required: ['latitude', 'longitude', 'accuracyMeters', 'observedAt'],
  additionalProperties: false,
} as const;

export interface SettingsLocationRouteOptions {
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

function hasNonOwnerPrincipal(request: FastifyRequest): boolean {
  return Boolean(
    request.agentPrincipal ||
    request.runnerPrincipal ||
    request.pcBridgePrincipal ||
    request.phoneEventGridPrincipal ||
    request.deployPrincipal ||
    request.healthConnectorPrincipal ||
    request.nutritionExportPrincipal ||
    request.watchCredentialHash ||
    request.inboxCaptureCredentialHash ||
    request.piMcpAccess,
  );
}

function isVerifiedOwner(request: FastifyRequest, ownerObjectId: string): boolean {
  return Boolean(ownerObjectId) &&
    request.principal !== null &&
    request.principal !== undefined &&
    request.principal.objectId.toLowerCase() === ownerObjectId.toLowerCase() &&
    !hasNonOwnerPrincipal(request);
}

function isEmptyJsonObjectRequest(request: FastifyRequest): boolean {
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !jsonContentTypePattern.test(contentType.trim())) return false;
  const body = request.body;
  return typeof body === 'object' && body !== null && !Array.isArray(body) && Object.keys(body).length === 0;
}

function isSafeStreetAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 300 || value !== value.trim()) return false;
  return !Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159);
  });
}

function validateFreshLocationReceipt(value: unknown, nowMs: number): CurrentLocationReceipt | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const fix = value as Record<string, unknown>;
  if (!Object.keys(fix).every((key) => allowedReceiptKeys.has(key))) return null;
  const bounded = (candidate: unknown, min: number, max: number): candidate is number =>
    typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= min && candidate <= max;
  if (!bounded(fix.latitude, -90, 90) || !bounded(fix.longitude, -180, 180) || !bounded(fix.accuracyMeters, 0, 50)) {
    return null;
  }
  if (typeof fix.observedAt !== 'string' || fix.observedAt.length > 40 || !isoDateTimePattern.test(fix.observedAt)) {
    return null;
  }
  const observedAtMs = Date.parse(fix.observedAt);
  if (!Number.isFinite(observedAtMs)) return null;
  const ageMs = nowMs - observedAtMs;
  if (ageMs < -maxFutureSkewMs || ageMs > maxReceiptAgeMs) return null;
  if (fix.streetAddress !== undefined && !isSafeStreetAddress(fix.streetAddress)) return null;
  return {
    latitude: fix.latitude,
    longitude: fix.longitude,
    accuracyMeters: fix.accuracyMeters,
    observedAt: fix.observedAt,
    ...(fix.streetAddress !== undefined ? { streetAddress: fix.streetAddress } : {}),
  };
}

function isLocationTimeout(error: unknown, timedOut: boolean): boolean {
  if (timedOut) return true;
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError' ||
    (error instanceof ToolFailure && error.message === brokerLocationTimeoutMessage);
}

export function registerSettingsLocationRoutes(
  app: FastifyInstance,
  options: SettingsLocationRouteOptions = {},
): void {
  const timeoutMs = options.timeoutMs ?? defaultLocationTimeoutMs;
  const now = options.now ?? Date.now;

  app.post('/settings/location/current', {
    bodyLimit: 1024,
    onSend: async (_request, reply, payload) => {
      reply.header('Cache-Control', 'no-store');
      return payload;
    },
    preValidation: async (request, reply) => {
      if (!request.principal && !hasNonOwnerPrincipal(request)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      if (!isVerifiedOwner(request, app.ownerObjectId)) {
        return reply.code(403).send({ error: 'Forbidden' });
      }
      if (!isEmptyJsonObjectRequest(request)) {
        return reply.code(400).send({ error: 'Request body must be an empty JSON object.' });
      }
    },
    schema: {
      body: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      response: {
        200: currentLocationResponseSchema,
        400: plainErrorSchema,
        401: plainErrorSchema,
        403: plainErrorSchema,
        409: locationErrorSchema,
        503: locationErrorSchema,
        504: locationErrorSchema,
      },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!isVerifiedOwner(request, app.ownerObjectId)) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    const controller = new AbortController();
    let timedOut = false;
    let disconnected = false;
    const abortOnRequest = () => {
      disconnected = true;
      controller.abort();
    };
    const abortOnClose = () => {
      if (!reply.raw.writableEnded) {
        disconnected = true;
        controller.abort();
      }
    };
    const abortOnShutdown = () => controller.abort();
    request.raw.once('aborted', abortOnRequest);
    reply.raw.once('close', abortOnClose);
    app.shutdownConnections?.add(abortOnShutdown);
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();

    try {
      const receipt = await app.workspaceCommands.currentLocation(app.ownerObjectId, controller.signal);
      if (disconnected || reply.raw.destroyed || reply.raw.writableEnded) return reply;
      const valid = validateFreshLocationReceipt(receipt, now());
      if (!valid) {
        return reply.code(503).send(fixedErrors.locationUnavailable);
      }
      return valid;
    } catch (error) {
      if (disconnected || reply.raw.destroyed || reply.raw.writableEnded) return reply;
      if (isLocationTimeout(error, timedOut)) {
        return reply.code(504).send(fixedErrors.locationTimeout);
      }
      if (error instanceof ToolRefusal && error.message !== brokerQueueFullMessage) {
        return reply.code(409).send(fixedErrors.phoneUnavailable);
      }
      return reply.code(503).send(fixedErrors.locationUnavailable);
    } finally {
      clearTimeout(timer);
      request.raw.removeListener('aborted', abortOnRequest);
      reply.raw.removeListener('close', abortOnClose);
      app.shutdownConnections?.delete(abortOnShutdown);
    }
  });
}
