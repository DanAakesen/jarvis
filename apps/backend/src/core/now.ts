import { isWindowsClientId } from './windows-origin.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyInstance } from 'fastify';
import {
  isNowSseEvent,
  type NowSseEvent,
} from '@jarvis/contracts';
import type { EventHub } from './event-hub.js';
import type { JarvisActivityHub } from './activity.js';
import type { BrowserConfirmation } from './owner-interactions.js';
import { postApprovalReply, type ApprovalOutcome } from './approval-reply.js';
import { generatedViewValidationOptions } from './generated-view-validation.js';
import { formatSseEvent, registerSseShutdown, writeSseEvent } from './sse.js';

const maxSqlBigInt = 9_223_372_036_854_775_807n;
const idSchema = { type: 'string', pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 };
/** A CI run changes the board on nearly every webhook, and each frame makes a client read the board and overview again. */
export const boardFrameWindowMs = 10_000;

/** Sends a project's first board change at once, then at most one frame per window carrying the latest version. */
export function coalesceBoardFrames(send: (projectId: string, version: number) => void) {
  const windows = new Map<string, { readonly timer: NodeJS.Timeout; latest?: number }>();
  const open = (projectId: string) => {
    windows.set(projectId, {
      timer: setTimeout(() => {
        const held = windows.get(projectId)?.latest;
        windows.delete(projectId);
        if (held === undefined) return;
        open(projectId);
        send(projectId, held);
      }, boardFrameWindowMs),
    });
  };
  return {
    push(projectId: string, version: number) {
      const window = windows.get(projectId);
      if (window) {
        window.latest = version;
        return;
      }
      open(projectId);
      send(projectId, version);
    },
    stop() {
      for (const { timer } of windows.values()) clearTimeout(timer);
      windows.clear();
    },
  };
}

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
  | { type:'mail_send_receipt'; data:import('@jarvis/contracts').MailSendEvent }
  | { type: 'refresh' }
  | { type: 'settings_changed'; scope?: 'models' }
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

  app.get('/now', async (_request, reply) => {
    if (!app.nowFeedStore) return reply.code(503).send({ error: 'Now feed unavailable' });
    reply.header('Cache-Control', 'no-store');
    const feed = await app.nowFeedStore.read();
    const confirmations = [
      ...app.ownerInteractions?.pendingBrowserConfirmations() ?? [],
      ...app.pendingGoogleActions?.pendingBrowserConfirmations() ?? [],
    ];
    return sendBounded(reply, {
      ...feed,
      awayMode: false,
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
    const googleAction = app.pendingGoogleActions?.browserActionContext(request.params.id);
    const postReply = (outcome: ApprovalOutcome) => postApprovalReply(app.conversationStore, googleAction, outcome);
    const [subject, place] = googleAction?.scope === 'mail' ? ['Gmail', 'Gmail drafts'] : ['Calendar', 'the calendar'];
    const unverified = `${subject} result is unverified.`;
    let resolved: boolean | { readonly result: unknown } | undefined =
      await service?.resolveBrowserConfirmation(request.params.id, request.body.decision);
    if (!resolved) {
      try {
        resolved = await app.pendingGoogleActions?.resolveBrowserConfirmation(
          request.params.id, request.body.decision, AbortSignal.timeout(30_000),
        );
      } catch {
        const error = `${unverified} Check ${place} before retrying; do not repeat the write.`;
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
        const caution = `Check ${place} before retrying; do not repeat completed or unverified writes.`;
        const notices = [
          `${(result?.detail ?? unverified).slice(0, 240)} ${caution}`,
          ...result?.items?.filter((item) => item.status !== 'completed').slice(0, 10)
            .map((item) => `${(item.summary ?? '').slice(0, 200)}: ${(item.detail ?? item.status ?? 'unverified').slice(0, 100)} ${caution}`) ?? [],
        ];
        for (const notice of notices) {
          await app.nowFeedStore?.recordNotification?.('error', notice).catch(() => {});
        }
        await postReply('unverified');
        app.nowEventHub.publish({ type: 'refresh' });
        return reply.code(502).send({ error: [
          result?.detail ?? unverified,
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
    const boards = coalesceBoardFrames((projectId, version) => {
      if (!closed && !writeSseEvent(response, { event: 'board', data: { projectId, version } })) end();
    });
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      boards.stop();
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
      if (event.type === 'mail_send_receipt') {
        if (windowsSessionId && !writeSseEvent(response,{event:'mail_send_receipt',data:event.data})) end();
        return;
      }
      if (event.type === 'settings_changed') {
        if (event.scope !== 'models') return;
        if (!writeSseEvent(response, { event: 'settings_changed', data: {} })) end();
        return;
      }
      if (event.type === 'board') {
        boards.push(event.projectId, event.version);
        return;
      }
      if (!writeSseEvent(response, { event: 'now', data: {} })) end();
    });
    unsubscribeActivity = app.jarvisActivityHub.subscribe((event) => {
      if (closed) return;
      // The legacy browser accepts only the original finish fields. Chat's own
      // tool_activity stream and native History retain the detailed receipt.
      if (browser && event.type === 'tool-call-finished' &&
          (event.itemNames || event.incomplete || event.outcomeUnknown || event.status === 'partial' || event.status === 'not_completed')) {
        const { type, activityId, source, toolName, messageId, outcome } = event;
        if (!writeSseEvent(response, { event: 'jarvis-activity', data: {
          type, activityId, source, toolName, outcome, ...(messageId ? { messageId } : {}),
        } })) end();
        return;
      }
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
    let windowsSessionId: string | undefined;
    const heartbeat = setInterval(() => {
      if (
        windowsSessionId &&
        app.workspaceCommands.tryRecoverStaleWindowsSession(principal.objectId, windowsSessionId)
      ) {
        return;
      }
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
    // Distinguish native Windows (`owner-service.mjs` uses Node global fetch, which sends `sec-fetch-mode: cors`
    // alone without `sec-fetch-site`/`sec-fetch-dest`/`origin`) from same-origin or cross-origin browsers.
    const windowsClientId = request.headers['x-jarvis-windows-client'];
    const fetchMode = request.headers['sec-fetch-mode'];
    const hasBrowserFetchMetadata =
      typeof request.headers['sec-fetch-site'] === 'string' ||
      typeof request.headers['sec-fetch-dest'] === 'string' ||
      typeof request.headers['sec-fetch-user'] === 'string' ||
      (typeof fetchMode === 'string' && fetchMode.toLowerCase() !== 'cors');
    const browserClient = request.query.client === 'browser' ||
      typeof request.headers.origin === 'string' ||
      hasBrowserFetchMetadata;
    const windows = isWindowsClientId(windowsClientId) && !browserClient;
    const browser = !windows && (browserClient || typeof fetchMode === 'string');
    const htmlDelivery = request.headers['x-jarvis-html-delivery'] === '1';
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
    }, browser, windows ? windowsClientId : undefined, windows ? end : undefined, request.ownerSession?.id, htmlDelivery);
    if (windows) windowsSessionId = workspaceConnection.sessionId;
    const detachBrowser = windows && request.headers['x-jarvis-panel-browser'] === '1' ?
      app.workspaceCommands.windowsBrowser.connect(principal.objectId, workspaceConnection.sessionId, frame => {
        if (closed || response.destroyed || response.writableEnded || response.writableLength > 512 * 1024) return false;
        const event = frame.kind === 'cancel' ? 'windows-browser-cancel' : 'windows-browser';
        response.write(`event: ${event}\ndata: ${JSON.stringify(frame)}\n\n`);
        return true;
      }) : undefined;
    // The desktop app's main process serves the PC commands on one of its streams, whichever window is open.
    const detachPc = windows && request.headers['x-jarvis-pc-host'] === '1' ?
      app.workspaceCommands.desktopPc.connect(principal.objectId, workspaceConnection.sessionId, frame => {
        if (closed || response.destroyed || response.writableEnded || response.writableLength > 512 * 1024) return false;
        response.write(`event: ${frame.event}
data: ${JSON.stringify(frame.data)}

`);
        return true;
      }, windowsClientId) : undefined;
    // Bind contextual Jarvis UI navigation strictly to this authenticated SSE stream's server-issued
    // `workspaceConnection.sessionId` (and optional owner session). Clients negotiate capabilities
    // against this live `sessionId`, receive a fresh `bindingToken`, and teardown revokes everything.
    const detachUiNavigation = app.uiNavigation.registerStreamConnection(
      principal.objectId,
      workspaceConnection.sessionId,
      (frame) => {
        if (closed || response.destroyed || response.writableEnded || response.writableLength > 512 * 1024) return false;
        const sseEvent = frame.kind === 'command'
          ? { event: 'ui-navigation-command' as const, data: frame.command }
          : { event: 'ui-navigation-cancel' as const, data: frame.cancel };
        if (!isNowSseEvent(sseEvent, viewValidation)) return false;
        return writeSseEvent(response, sseEvent);
      },
      request.ownerSession?.id,
    );
    closeWorkspace = () => {
      detachUiNavigation();
      detachBrowser?.();
      detachPc?.();
      workspaceConnection.close();
    };
    const trustedBlobHost = viewValidation.trustedBlobHost;
    const ready: Extract<NowSseEvent, { event: 'workspace-ready' }>['data'] = {
      sessionId: workspaceConnection.sessionId,
      ...(windows ? {
        windowsControlVersion: 2 as const,
        windowsTurnOrigin: true as const,
        windowsVoiceTab: !!detachBrowser,
        ...(detachPc ? { pcHost: true as const } : {}),
      } : {}),
      ...(trustedBlobHost ? { trustedBlobHost } : {}),
      ...(htmlDelivery ? { htmlDelivery: true as const } : {}),
    };
    if (!writeSseEvent(response, { event: 'workspace-ready', data: ready })) {
      end();
    }
    registerSseShutdown(app, response, cleanup);
    return reply;
  });
}
