import { isWindowsClientId } from './windows-origin.js';
import { parseWindowsPcCapabilities, windowsCapabilitiesHeader } from './windows-pc.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyInstance } from 'fastify';
import {
  isNowSseEvent,
  presenceStateSchema,
  presenceUpdateSchema,
  type NowSseEvent,
  type PresenceUpdate,
} from '@jarvis/contracts';
import type { EventHub } from './event-hub.js';
import type { JarvisActivityHub } from './activity.js';
import { defaultAwayModeState } from './away-mode.js';
import { type PresenceMode } from './away-mode.js';
import type { BrowserConfirmation } from './owner-interactions.js';
import { postApprovalReply, type ApprovalOutcome } from './approval-reply.js';
import { generatedViewValidationOptions } from './generated-view-validation.js';
import { formatSseEvent, registerSseShutdown, writeSseEvent } from './sse.js';

const maxSqlBigInt = 9_223_372_036_854_775_807n;
const idSchema = { type: 'string', pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 };

export type NowActivityCategory = 'attention' | 'release' | 'credential' | 'alert';

export interface NowRunningTask {
  id: string;
  title: string;
  project: string;
  agent: 'codex' | 'copilot';
  activity: string;
  startedAt: string;
}

export interface NowActivityItem {
  id: string;
  category: NowActivityCategory;
  title: string;
  link: string | null;
  at: string;
}

export interface NowFeed {
  running: NowRunningTask[];
  items: NowActivityItem[];
  updatedAt: string;
  awayMode: boolean;
  confirmations: readonly BrowserConfirmation[];
}

export type NowFeedSnapshot = Omit<NowFeed, 'awayMode' | 'confirmations'>;

export interface NowFeedStore {
  read(): Promise<NowFeedSnapshot>;
  dismiss(id: string): Promise<boolean>;
  /** Dismisses every visible item of one category; resolves to the number dismissed. */
  dismissGroup?(category: NowActivityCategory): Promise<number>;
  /** Dismisses every visible item; resolves to the number dismissed. */
  dismissAll?(): Promise<number>;
  recordNotification?(kind: string, text: string): Promise<void>;
}

export type NowFeedStatusKind = 'pull_request_ready' | 'deployment_failed' | 'approval_pending';

export type NowFeedUpdate =
  | { type: 'refresh' }
  | { type: 'mode_changed'; mode: PresenceMode; away: boolean }
  | { type: 'settings_changed' }
  | { type: 'status'; kind: NowFeedStatusKind }
  | { type: 'food_estimate_result'; sessionId: string; sourceMessageId: string; summary: string }
  | { type: 'food_estimate_pending'; sessionId: string; sourceMessageId: string; confirmation: BrowserConfirmation }
  | { type: 'board'; projectId: string; version: number };

export type NowFeedEventHub = EventHub<NowFeedUpdate>;

declare module 'fastify' {
  interface FastifyInstance {
    nowFeedStore: NowFeedStore | null;
    nowEventHub: NowFeedEventHub;
    jarvisActivityHub: JarvisActivityHub;
  }
}

function sendBounded(reply: FastifyReply, value: unknown) {
  const serialized = JSON.stringify(value);
  if (serialized === undefined || Buffer.byteLength(serialized) > 1024 * 1024) {
    return reply.code(413).send({ error: 'Response too large' });
  }
  return reply.send(value);
}

/** Fastify reply headers (CORS, Vary) that a hijacked stream must send itself. */
export function sseHeaders(reply: FastifyReply): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value === undefined) continue;
    headers[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return headers;
}

export function registerNowRoutes(app: FastifyInstance) {
  const isOwner = (request: FastifyRequest) =>
    request.principal?.objectId.toLowerCase() === app.ownerObjectId.toLowerCase();
  app.get('/presence', async (request, reply) => {
    if (!request.principal || request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.awayModeStore) return reply.code(503).send({ error: 'Presence mode unavailable' });
    reply.header('Cache-Control', 'no-store');
    return app.awayModeStore.read();
  });

  app.put<{ Body: PresenceUpdate }>('/presence', {
    schema: {
      body: presenceUpdateSchema,
      response: { 200: presenceStateSchema },
    },
  }, async (request, reply) => {
    if (!request.principal || request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.awayModeStore) return reply.code(503).send({ error: 'Presence mode unavailable' });
    return app.awayModeStore.set(request.body.mode, request.body.source ?? 'manual');
  });

  app.post('/now/present', async (request, reply) => {
    if (!request.principal || request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!app.awayModeStore) return reply.code(503).send({ error: 'Away mode unavailable' });
    const state = await app.awayModeStore.markPresent();
    return { away: state.mode !== 'present' };
  });

  app.get('/now', async (_request, reply) => {
    if (!app.nowFeedStore) return reply.code(503).send({ error: 'Now feed unavailable' });
    reply.header('Cache-Control', 'no-store');
    const [feed, awayMode] = await Promise.all([
      app.nowFeedStore.read(),
      app.awayModeStore?.read() ?? Promise.resolve(defaultAwayModeState),
    ]);
    const confirmations = [
      ...app.ownerInteractions?.pendingBrowserConfirmations() ?? [],
      ...app.pendingGoogleActions?.pendingBrowserConfirmations() ?? [],
    ];
    return sendBounded(reply, {
      ...feed,
      awayMode: awayMode.mode !== 'present',
      confirmations,
    });
  });

  app.post<{ Params: { id: string }; Body: { decision: 'approve' | 'reject' } }>('/now/confirmations/:id', {
    schema: {
      params: {
        type: 'object',
        properties: { id: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$', maxLength: 43 } },
        required: ['id'],
        additionalProperties: false,
      },
      body: {
        type: 'object',
        properties: { decision: { type: 'string', enum: ['approve', 'reject'] } },
        required: ['decision'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    if (!request.principal || request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const service = app.ownerInteractions;
    if (!service && !app.pendingGoogleActions) {
      return reply.code(503).send({ error: 'Confirmation service unavailable' });
    }
    const calendarAction = app.pendingGoogleActions?.browserActionContext(request.params.id);
    const postReply = (outcome: ApprovalOutcome) => postApprovalReply(app.conversationStore, calendarAction, outcome);
    let resolved: boolean | { readonly result: unknown } | undefined =
      await service?.resolveBrowserConfirmation(request.params.id, request.body.decision);
    if (!resolved) {
      try {
        resolved = await app.pendingGoogleActions?.resolveBrowserConfirmation(
          request.params.id, request.body.decision, AbortSignal.timeout(30_000),
        );
      } catch {
        const error = 'Calendar result is unverified. Check the calendar before retrying; do not repeat the write.';
        await app.nowFeedStore?.recordNotification?.('error', error).catch(() => {});
        await postReply('unverified');
        app.nowEventHub.publish({ type: 'refresh' });
        return reply.code(502).send({ error });
      }
    }
    if (!resolved) {
      return reply.code(404).send({ error: 'Confirmation is no longer available.' });
    }
    if (typeof resolved === 'object') {
      const result = resolved.result as { status?: string; detail?: string;
        items?: readonly { summary?: string; status?: string; detail?: string }[] } | null;
      if (result?.status !== 'completed' && result?.status !== 'cancelled') {
        const details = result?.items?.filter((item) => item.status !== 'completed')
          .map((item) => `${item.summary ?? ''}: ${item.detail ?? item.status ?? 'unverified'}`).join('\n');
        const caution = 'Check the calendar before retrying; do not repeat completed or unverified writes.';
        const notices = [
          `${(result?.detail ?? 'Calendar result is unverified.').slice(0, 240)} ${caution}`,
          ...result?.items?.filter((item) => item.status !== 'completed').slice(0, 10)
            .map((item) => `${(item.summary ?? '').slice(0, 200)}: ${(item.detail ?? item.status ?? 'unverified').slice(0, 100)} ${caution}`) ?? [],
        ];
        for (const notice of notices) {
          await app.nowFeedStore?.recordNotification?.('error', notice).catch(() => {});
        }
        await postReply('unverified');
        app.nowEventHub.publish({ type: 'refresh' });
        return reply.code(502).send({ error: [
          result?.detail ?? 'Calendar result is unverified.',
          details, caution,
        ].filter(Boolean).join('\n') });
      }
      await postReply(result?.status === 'completed' ? 'completed' : 'cancelled');
      app.nowEventHub.publish({ type: 'refresh' });
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/now/activity/:id/dismiss', {
    schema: {
      params: { type: 'object', properties: { id: idSchema }, required: ['id'], additionalProperties: false },
      response: { 400: { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] } },
    },
  }, async (request, reply) => {
    if (!isOwner(request)) return reply.code(403).send({ error: 'Forbidden' });
    if (!app.nowFeedStore) return reply.code(503).send({ error: 'Now feed unavailable' });
    const { id } = request.params;
    if (BigInt(id) > maxSqlBigInt) return reply.code(400).send({ error: 'Invalid activity ID' });
    if (!await app.nowFeedStore.dismiss(id)) return reply.code(404).send({ error: 'Activity item not found' });
    app.nowEventHub.publish({ type: 'refresh' });
    return reply.code(204).send();
  });

  app.post<{ Params: { category: NowActivityCategory } }>('/now/activity/groups/:category/dismiss', {
    schema: {
      params: {
        type: 'object',
        properties: { category: { type: 'string', enum: ['attention', 'release', 'credential', 'alert'] } },
        required: ['category'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    if (!isOwner(request)) return reply.code(403).send({ error: 'Forbidden' });
    if (!app.nowFeedStore?.dismissGroup) return reply.code(503).send({ error: 'Now feed unavailable' });
    const dismissed = await app.nowFeedStore.dismissGroup(request.params.category);
    app.nowEventHub.publish({ type: 'refresh' });
    return { dismissed };
  });

  app.post('/now/activity/clear', async (request, reply) => {
    if (!isOwner(request)) return reply.code(403).send({ error: 'Forbidden' });
    if (!app.nowFeedStore?.dismissAll) return reply.code(503).send({ error: 'Now feed unavailable' });
    const dismissed = await app.nowFeedStore.dismissAll();
    app.nowEventHub.publish({ type: 'refresh' });
    return { dismissed };
  });

  app.get<{ Querystring: { client?: string } }>('/now/events', async (request, reply) => {
    const principal = request.principal;
    if (!principal || principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const response = reply.raw;
    let closed = false;
    let unsubscribe: () => void = () => {};
    let unsubscribeActivity: () => void = () => {};
    let closeWorkspace = () => {};
    let unregisterSessionConnection = () => {};
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      unsubscribeActivity();
      closeWorkspace();
      unregisterSessionConnection();
    };
    const end = () => {
      cleanup();
      if (!response.writableEnded) response.end();
    };
    unsubscribe = app.nowEventHub.subscribe((event) => {
      if (closed) return;
      if (event.type === 'settings_changed') return;
      const frame: NowSseEvent = event.type === 'mode_changed'
        ? { event: 'mode', data: {} }
        : event.type === 'board'
          ? { event: 'board', data: { projectId: event.projectId, version: event.version } }
          : { event: 'now', data: {} };
      if (!writeSseEvent(response, frame)) end();
    });
    unsubscribeActivity = app.jarvisActivityHub.subscribe((event) => {
      if (closed) return;
      const frame: NowSseEvent = event.type === 'voice.wake'
        ? { event: 'voice-wake', data: event }
        : event.type === 'job'
          ? { event: 'job', data: event.job }
          : { event: 'jarvis-activity', data: event };
      if (!writeSseEvent(response, frame)) end();
    });
    reply.hijack();
    if (request.ownerSession) {
      unregisterSessionConnection = app.ownerSessionConnections?.register(request.ownerSession.id, end) ?? (() => {});
    }
    const heartbeat = setInterval(() => {
      if (!response.write(': heartbeat\n\n')) end();
    }, 25_000);
    response.once('close', cleanup);
    response.once('error', end);
    // hijack() bypasses Fastify's reply headers, so carry CORS across or browsers block the stream.
    response.writeHead(200, {
      ...sseHeaders(reply),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    const viewValidation = generatedViewValidationOptions(app);
    // Older web bundles also identify their fetch through browser-supplied headers.
    const windowsClientId = request.headers['x-jarvis-windows-client'];
    const windows = isWindowsClientId(windowsClientId) && !request.headers.origin &&
      request.query.client !== 'browser';
    const browser = !windows && (request.query.client === 'browser' || typeof request.headers.origin === 'string' ||
      typeof request.headers['sec-fetch-mode'] === 'string');
    const workspaceConnection = app.workspaceCommands.connect(principal.objectId, (event, data) => {
      if(event==='windows-map'){
        if(!windows||closed||response.destroyed||response.writableEnded||response.writableLength>512*1024)return false;
        return response.write(`event: windows-map\ndata: ${JSON.stringify(data)}\n\n`);
      }
      const candidate = { event, data };
      if (!isNowSseEvent(candidate, viewValidation)) return false;
      const workspaceEvent: NowSseEvent = candidate;
      const frame = formatSseEvent(workspaceEvent);
      if (response.writableLength + Buffer.byteLength(frame) > 1024 * 1024) return false;
      return writeSseEvent(response, workspaceEvent);
    }, browser, windows ? windowsClientId : undefined);
    const detachBrowser = windows && request.headers['x-jarvis-panel-browser'] === '1' ?
      app.workspaceCommands.windowsBrowser.connect(principal.objectId, workspaceConnection.sessionId, frame => {
        if (closed || response.destroyed || response.writableEnded || response.writableLength > 512 * 1024) return false;
        const event = frame.kind === 'cancel' ? 'windows-browser-cancel' : 'windows-browser';
        response.write(`event: ${event}\ndata: ${JSON.stringify(frame)}\n\n`);
        return true;
      }) : undefined;
    // An app that does not declare capabilities serves no PC command; the PC bridge keeps serving them.
    const pcCapabilities = windows ? parseWindowsPcCapabilities(request.headers[windowsCapabilitiesHeader]) : [];
    const detachPc = pcCapabilities.length ?
      app.workspaceCommands.windowsPc.connect(principal.objectId, workspaceConnection.sessionId, windowsClientId as string, pcCapabilities, frame => {
        if (closed || response.destroyed || response.writableEnded || response.writableLength > 512 * 1024) return false;
        response.write(`event: ${'cancel' in frame ? 'windows-pc-cancel' : 'windows-pc'}\ndata: ${JSON.stringify(frame)}\n\n`);
        return true;
      }) : undefined;
    closeWorkspace = () => { detachBrowser?.(); detachPc?.(); workspaceConnection.close(); };
    const trustedBlobHost = viewValidation.trustedBlobHost;
    const ready = {
      sessionId: workspaceConnection.sessionId,
      ...(windows ? {windowsTurnOrigin: true, windowsVoiceTab: !!detachBrowser} : {}),
      ...(trustedBlobHost ? { trustedBlobHost } : {}),
    };
    if (!writeSseEvent(response, { event: 'workspace-ready', data: ready })) {
      end();
    }
    registerSseShutdown(app, response, cleanup);
    return reply;
  });
}
