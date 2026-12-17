import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  uiNavigationCancelReasons,
  uiNavigationProtocolVersion,
  type UiNavigationCancelReason,
} from '@jarvis/contracts';

function isOwner(app: FastifyInstance, request: FastifyRequest): boolean {
  return request.principal?.objectId.toLowerCase() === app.ownerObjectId.toLowerCase();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Registers versioned, owner-authenticated HTTP routes for contextual Jarvis UI navigation
 * on iPhone and Windows clients. All routes are strictly additive and fail closed for
 * unauthenticated, non-owner, unbound, or cross-device callers.
 */
export function registerUiNavigationRoutes(app: FastifyInstance): void {
  const noStore = () => ({ 'cache-control': 'private, no-store' });

  app.post('/ui-navigation/capabilities', async (request, reply) => {
    reply.headers(noStore());
    if (!isOwner(app, request)) return reply.code(403).send({ error: 'Forbidden' });
    const body = isObject(request.body) ? request.body : {};
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const capability = isObject(body.capability) ? body.capability : body;
    if (!sessionId) {
      return reply.code(400).send({ error: 'Missing sessionId' });
    }

    const result = app.uiNavigation.registerSession(app.ownerObjectId, sessionId, capability);
    if (!result.ok) {
      const code = result.reason === 'device_mismatch' ? 409 : 400;
      return reply.code(code).send({ error: result.reason });
    }
    return reply.code(200).send({
      version: uiNavigationProtocolVersion,
      negotiated: true,
      sessionId: result.session.sessionId,
      deviceInstanceId: result.session.deviceInstanceId,
      platform: result.session.platform,
      supportedRoutes: result.session.capability.supportedRoutes,
      supportedCommands: result.session.capability.supportedCommands,
      ...(result.session.capability.supportedEditableFields
        ? { supportedEditableFields: result.session.capability.supportedEditableFields }
        : {}),
    });
  });

  app.put('/ui-navigation/context', async (request, reply) => {
    reply.headers(noStore());
    if (!isOwner(app, request)) return reply.code(403).send({ error: 'Forbidden' });
    const result = app.uiNavigation.publishContext(app.ownerObjectId, request.body);
    if (!result.ok) {
      return reply.code(result.statusCode).send({ error: result.reason });
    }
    return reply.code(200).send({
      version: uiNavigationProtocolVersion,
      sessionId: result.snapshot.sessionId,
      deviceInstanceId: result.snapshot.deviceInstanceId,
      activeRoute: result.snapshot.activeRoute,
      sequence: result.snapshot.sequence,
      revision: result.snapshot.revision,
      expiresAt: result.snapshot.expiresAt,
    });
  });

  app.post('/ui-navigation/receipt', async (request, reply) => {
    reply.headers(noStore());
    if (!isOwner(app, request)) return reply.code(403).send({ error: 'Forbidden' });
    const result = app.uiNavigation.acknowledgeReceipt(app.ownerObjectId, request.body);
    if (!result.ok) {
      return reply.code(result.statusCode).send({ error: result.reason });
    }
    return reply.code(200).send({
      version: uiNavigationProtocolVersion,
      commandId: result.commandId,
      outcome: result.outcome,
      deduplicated: result.deduplicated,
      saved: false,
      ...(result.revision ? { revision: result.revision } : {}),
      ...(result.draftStatus ? { draftStatus: result.draftStatus } : {}),
      ...(result.draftRevision ? { draftRevision: result.draftRevision } : {}),
      ...(result.canUndo !== undefined ? { canUndo: result.canUndo } : {}),
    });
  });

  app.post('/ui-navigation/cancel', async (request, reply) => {
    reply.headers(noStore());
    if (!isOwner(app, request)) return reply.code(403).send({ error: 'Forbidden' });
    const body = isObject(request.body) ? request.body : {};
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const deviceInstanceId = typeof body.deviceInstanceId === 'string' ? body.deviceInstanceId.trim() : '';
    const rawReason = typeof body.reason === 'string' ? body.reason : 'manual_navigation';
    const turnId = typeof body.turnId === 'string' ? body.turnId.trim() : undefined;

    if (!sessionId || !deviceInstanceId) {
      return reply.code(400).send({ error: 'Missing sessionId or deviceInstanceId' });
    }
    if (!(uiNavigationCancelReasons as readonly string[]).includes(rawReason)) {
      return reply.code(400).send({ error: 'Invalid cancel reason' });
    }
    const bound = app.uiNavigation.getBoundSession(app.ownerObjectId, sessionId);
    if (!bound || bound.deviceInstanceId !== deviceInstanceId) {
      return reply.code(403).send({ error: 'device_mismatch' });
    }
    const cancelled = app.uiNavigation.cancelPendingForSession(
      app.ownerObjectId,
      sessionId,
      rawReason as UiNavigationCancelReason,
      turnId,
    );
    return reply.code(200).send({
      version: uiNavigationProtocolVersion,
      sessionId,
      cancelled,
    });
  });

  app.get<{ Querystring: { sessionId?: string } }>('/ui-navigation/status', async (request, reply) => {
    reply.headers(noStore());
    if (!isOwner(app, request)) return reply.code(403).send({ error: 'Forbidden' });
    const sessionId = typeof request.query?.sessionId === 'string' ? request.query.sessionId.trim() : '';
    if (!sessionId) {
      return reply.code(400).send({ error: 'Missing sessionId' });
    }
    const bound = app.uiNavigation.getBoundSession(app.ownerObjectId, sessionId);
    if (!bound) {
      return reply.code(200).send({ version: uiNavigationProtocolVersion, bound: false });
    }
    const fresh = app.uiNavigation.getFreshSnapshot(app.ownerObjectId, sessionId);
    const staged = bound.stagedDraft;
    return reply.code(200).send({
      version: uiNavigationProtocolVersion,
      bound: true,
      platform: bound.platform,
      connected: Boolean(bound.transport),
      supportedCommands: bound.capability.supportedCommands,
      supportedRoutes: bound.capability.supportedRoutes,
      ...(bound.capability.supportedEditableFields
        ? { supportedEditableFields: bound.capability.supportedEditableFields }
        : {}),
      ...(fresh
        ? {
            activeRoute: fresh.activeRoute,
            sequence: fresh.sequence,
            revision: fresh.revision,
            expiresAt: fresh.expiresAt,
            rowCount: fresh.rowRefs.length,
            ...(fresh.editableFields ? { editableFields: fresh.editableFields } : {}),
            ...(fresh.draftState ? { draftState: fresh.draftState } : {}),
          }
        : { snapshotFresh: false }),
      ...(staged
        ? {
            stagedDraft: {
              state: staged.state,
              route: staged.route,
              field: staged.field,
              ...(staged.targetRef ? { targetRef: staged.targetRef } : {}),
              draftRevision: staged.draftRevision,
              canUndo: staged.canUndo,
            },
          }
        : {}),
    });
  });
}
