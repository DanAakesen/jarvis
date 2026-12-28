import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  InboxCaptureCredentialLimit, InboxCaptureCredentialUnavailable, inboxCapturePath, inboxCredentialsPath,
  type InboxCaptureCredentials,
} from '../auth/inbox-capture-credential.js';
import { createInboxCapture, MAX_RAW_CAPTURE_CHARACTERS, captureSources } from './capture.js';
import type { InboxFeedback, InboxIndex } from './item-index.js';
import { InboxError, appendTrail, trailDay, withoutIdComment, type InboxScope } from './note.js';
import { itemSummary } from './module.js';
import type { InboxItem, InboxStore } from './store.js';

const apiError = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'], additionalProperties: false };
const inboxItemIdPattern = '^[0-9a-f]{8,32}$';
const inboxShaRegex = /^[0-9a-f]{40}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseCloseBody(body: unknown): { expectedSha: string } | undefined {
  if (!isRecord(body)) return undefined;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'expectedSha') return undefined;
  return typeof body.expectedSha === 'string' && inboxShaRegex.test(body.expectedSha)
    ? { expectedSha: body.expectedSha }
    : undefined;
}

function parseFeedbackBody(body: unknown): { rating: InboxFeedback; expectedSha: string } | undefined {
  if (!isRecord(body)) return undefined;
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes('rating') || !keys.includes('expectedSha')) return undefined;
  if (body.rating !== 'up' && body.rating !== 'down') return undefined;
  return typeof body.expectedSha === 'string' && inboxShaRegex.test(body.expectedSha)
    ? { rating: body.rating, expectedSha: body.expectedSha }
    : undefined;
}
const itemSummaryProperties = {
  id: { type: 'string' },
  path: { type: 'string' },
  title: { type: 'string' },
  scope: { type: 'string', enum: ['work', 'personal'] },
  excerpt: { type: 'string' },
  date: { type: 'string' },
  createdAt: { type: 'string' },
  lastNudgedAt: { type: 'string' },
  lastFeedback: { type: 'string', enum: ['up', 'down'] },
  lastFeedbackAt: { type: 'string' },
  closed: { type: 'boolean' },
};
const itemSummarySchema = {
  type: 'object',
  properties: itemSummaryProperties,
  required: ['id', 'path', 'title', 'excerpt', 'closed'],
  additionalProperties: false,
};
const itemDetailSchema = {
  type: 'object',
  properties: {
    item: {
      type: 'object',
      properties: {
        ...itemSummaryProperties,
        sha: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['id', 'path', 'title', 'excerpt', 'closed', 'sha', 'content'],
      additionalProperties: false,
    },
  },
  required: ['item'],
  additionalProperties: false,
};
const itemIdParamsSchema = {
  type: 'object',
  properties: { id: { type: 'string', pattern: inboxItemIdPattern } },
  required: ['id'],
  additionalProperties: false,
};
const savedItems = {
  type: 'array',
  items: {
    type: 'object',
    properties: { id: { type: 'string' }, title: { type: 'string' } },
    required: ['id', 'title'],
    additionalProperties: false,
  },
};
const unconfirmed = 'Not confirmed as saved; some of it may already be in Jarvis Inbox. Retry with the same captureId so saved notes are checked first.';

function titleList(items: ReadonlyArray<{ title: string }>): string {
  return items.map(({ title }) => title).join('; ');
}

export function createInboxRoutes(options: {
  readonly capture: ReturnType<typeof createInboxCapture>;
  readonly store: InboxStore;
  readonly index?: InboxIndex | undefined;
  readonly credentials?: InboxCaptureCredentials | undefined;
  readonly ownerObjectId: string;
  readonly now?: () => Date;
}): FastifyPluginAsync {
  const now = options.now ?? (() => new Date());
  const noStore = async (_request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  };
  const ownerOnly = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (!request.inboxCaptureCredentialHash && !request.agentPrincipal &&
        request.principal?.objectId.toLowerCase() === options.ownerObjectId.toLowerCase()) return true;
    void reply.code(403).send({ error: 'Forbidden' });
    return false;
  };
  const bestEffort = async <T>(work: () => Promise<T>, request: FastifyRequest): Promise<T | undefined> => {
    try { return await work(); } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      request.log.warn({ msg: 'inbox.index_unavailable' }, 'inbox.index_unavailable');
      return undefined;
    }
  };
  const resolveSingleItem = async (
    id: string,
    signal: AbortSignal,
    reply: FastifyReply,
  ): Promise<InboxItem | undefined> => {
    const matches = await options.store.findAll(id, signal);
    if (matches.length === 0) {
      void reply.code(404).send({ error: 'Inbox item not found.' });
      return undefined;
    }
    if (matches.length > 1) {
      void reply.code(409).send({ error: 'Multiple inbox items share that id.' });
      return undefined;
    }
    return matches[0]!;
  };
  const handleItemError = (error: unknown, tool: string, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof InboxError) {
      if (error.code === 'invalid' || error.code === 'refused') return reply.code(400).send({ error: error.message });
      if (error.code === 'not_found') return reply.code(404).send({ error: error.message });
      if (error.code === 'conflict') return reply.code(409).send({ error: error.message });
    }
    request.log.warn({ msg: 'inbox.tool', tool, outcome: 'error' }, 'inbox.tool');
    return reply.code(503).send({ error: 'Inbox is unavailable.' });
  };

  return async (app) => {
    app.get<{ Querystring: { scope?: InboxScope; includeClosed?: boolean; query?: string; limit?: number } }>('/inbox/items', {
      onSend: noStore,
      schema: {
        querystring: {
          type: 'object',
          properties: {
            scope: { type: 'string', enum: ['work', 'personal'] },
            includeClosed: { type: 'boolean', default: false },
            query: { type: 'string', maxLength: 300 },
            limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: 'object',
            properties: {
              items: { type: 'array', items: itemSummarySchema },
              truncated: { type: 'boolean' },
            },
            required: ['items', 'truncated'],
            additionalProperties: false,
          },
          400: apiError, 403: apiError, 503: apiError,
        },
      },
    }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!ownerOnly(request, reply)) return;
      const signal = AbortSignal.timeout(20_000);
      try {
        const [{ items, truncated }, rows] = await Promise.all([
          options.store.list({
            ...(request.query.scope ? { scope: request.query.scope } : {}),
            ...(request.query.includeClosed ? { includeClosed: true } : {}),
            ...(request.query.query ? { query: request.query.query } : {}),
            ...(request.query.limit ? { limit: request.query.limit } : {}),
          }, signal),
          options.index ? bestEffort(() => options.index!.rows(signal), request) : Promise.resolve(undefined),
        ]);
        const byId = new Map((rows ?? []).map((row) => [row.itemId, row]));
        const liveCountById = new Map<string, number>();
        for (const item of items) {
          if (!item.closed) liveCountById.set(item.id, (liveCountById.get(item.id) ?? 0) + 1);
        }
        return {
          items: items.map((item) => {
            const row = !item.closed ? byId.get(item.id) : undefined;
            const matched = row && (row.path === item.path || liveCountById.get(item.id) === 1) ? row : undefined;
            return itemSummary(item, matched);
          }),
          truncated,
        };
      } catch (error) {
        return handleItemError(error, 'inbox_items', request, reply);
      }
    });

    app.get<{ Params: { id: string } }>('/inbox/items/:id', {
      onSend: noStore,
      schema: {
        params: itemIdParamsSchema,
        response: {
          200: itemDetailSchema,
          400: apiError, 403: apiError, 404: apiError, 409: apiError, 503: apiError,
        },
      },
    }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!ownerOnly(request, reply)) return;
      const signal = AbortSignal.timeout(20_000);
      try {
        const item = await resolveSingleItem(request.params.id, signal, reply);
        if (!item) return;
        const row = !item.closed && options.index
          ? await bestEffort(() => options.index!.get(item.id, signal), request)
          : undefined;
        return { item: { ...itemSummary(item, row ?? undefined), sha: item.sha, content: item.content } };
      } catch (error) {
        return handleItemError(error, 'inbox_item', request, reply);
      }
    });

    app.post<{ Params: { id: string }; Body: unknown }>('/inbox/items/:id/close', {
      onSend: noStore,
      bodyLimit: 1024,
      schema: {
        params: itemIdParamsSchema,
        response: {
          200: itemDetailSchema,
          400: apiError, 403: apiError, 404: apiError, 409: apiError, 503: apiError,
        },
      },
    }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!ownerOnly(request, reply)) return;
      const body = parseCloseBody(request.body);
      if (!body) return reply.code(400).send({ error: 'expectedSha must be a 40-character lowercase hex SHA.' });
      const signal = AbortSignal.timeout(20_000);
      try {
        const item = await resolveSingleItem(request.params.id, signal, reply);
        if (!item) return;
        if (item.closed) return reply.code(409).send({ error: 'That inbox item is already closed.' });
        if (item.sha !== body.expectedSha) {
          return reply.code(409).send({ error: 'The inbox item changed since it was read. Read it again.' });
        }
        const closed = await options.store.close(item.path, 'in Jarvis Inbox', signal, body.expectedSha);
        if (options.index) await bestEffort(() => options.index!.forget(closed.id, signal), request);
        return { item: { ...itemSummary(closed), sha: closed.sha, content: closed.content } };
      } catch (error) {
        return handleItemError(error, 'inbox_close', request, reply);
      }
    });

    app.post<{ Params: { id: string }; Body: unknown }>('/inbox/items/:id/feedback', {
      onSend: noStore,
      bodyLimit: 1024,
      schema: {
        params: itemIdParamsSchema,
        response: {
          200: itemDetailSchema,
          400: apiError, 403: apiError, 404: apiError, 409: apiError, 503: apiError,
        },
      },
    }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!ownerOnly(request, reply)) return;
      const body = parseFeedbackBody(request.body);
      if (!body) return reply.code(400).send({ error: 'rating must be up or down and expectedSha must be a 40-character lowercase hex SHA.' });
      if (!options.index) return reply.code(503).send({ error: 'Inbox feedback is unavailable.' });
      const signal = AbortSignal.timeout(20_000);
      try {
        const item = await resolveSingleItem(request.params.id, signal, reply);
        if (!item) return;
        if (item.closed) return reply.code(409).send({ error: 'Only live inbox items can be rated.' });
        if (item.sha !== body.expectedSha) {
          return reply.code(409).send({ error: 'The inbox item changed since it was read. Read it again.' });
        }
        const at = now();
        const existing = await options.index.get(item.id, signal);
        if (existing?.lastFeedbackAt && existing.lastFeedbackAt.getTime() > at.getTime()) {
          return reply.code(409).send({ error: 'Newer feedback is already recorded for this inbox item.' });
        }
        const rating = body.rating;
        const createIfMissing = existing === null;
        const saved = await options.index.setFeedback(item.id, rating, at, signal, {
          detachNudgeCard: true,
          path: item.path,
          sha: item.sha,
          expectedFeedback: existing?.lastFeedback ?? null,
          expectedFeedbackAt: existing?.lastFeedbackAt ?? null,
          createIfMissing,
        });
        if (!saved) {
          return reply.code(409).send({ error: 'The inbox item changed, was closed, or already has newer feedback. Read it again.' });
        }
        const createdMatch = { path: item.path, sha: item.sha, lastFeedback: rating, lastFeedbackAt: at } as const;
        if (createIfMissing) {
          let stillLive: InboxItem | null;
          try {
            stillLive = await options.store.read(item.path, signal);
          } catch (error) {
            await bestEffort(() => options.index!.forgetIfUnchanged(item.id, createdMatch, signal), request);
            throw error;
          }
          if (!stillLive || stillLive.closed) {
            await bestEffort(() => options.index!.forgetIfUnchanged(item.id, createdMatch, signal), request);
            return reply.code(409).send({ error: 'The inbox item was closed before feedback completed. Read it again.' });
          }
        }
        // SQL feedback is now authoritative. Update the note trail best-effort using expectedSha so
        // concurrent edits are never overwritten and transient vault failures never report false failure.
        let finalItem: InboxItem = item;
        if (existing?.lastFeedback !== rating) {
          const line = existing?.lastFeedback ? `changed the thumb to ${rating}` : `thumbs ${rating}`;
          const trailed = await bestEffort(async () => {
            const nextContent = appendTrail(item.content, line, at, item.id);
            const expectedLine = `- ${trailDay(at)}: ${line}`;
            if (withoutIdComment(item.content).trimEnd().endsWith(`\n${expectedLine}`)) return item;
            return options.store.replace(item.path, nextContent, body.expectedSha, signal);
          }, request);
          if (trailed) {
            finalItem = trailed;
            if (trailed.sha !== item.sha) {
              await bestEffort(() => options.index!.setFeedback(trailed.id, rating, at, signal, {
                path: trailed.path,
                sha: trailed.sha,
                expectedFeedback: rating,
                expectedFeedbackAt: at,
                createIfMissing: false,
              }), request);
            }
          } else {
            const latest = await bestEffort(() => options.store.read(item.path, signal), request);
            if (latest && !latest.closed) finalItem = latest;
          }
        }
        const row = await bestEffort(() => options.index!.get(finalItem.id, signal), request);
        const summaryRow = row ?? {
          lastNudgedAt: existing?.lastNudgedAt ?? null,
          lastFeedback: rating,
          lastFeedbackAt: at,
        };
        return { item: { ...itemSummary(finalItem, summaryRow), sha: finalItem.sha, content: finalItem.content } };
      } catch (error) {
        return handleItemError(error, 'inbox_feedback', request, reply);
      }
    });

    app.post<{ Body: unknown }>(inboxCapturePath, {
      bodyLimit: 16 * 1024,
      schema: {
        body: {
          type: 'object',
          properties: {
            captureId: { type: 'string', minLength: 16, maxLength: 64 },
            text: { type: 'string', minLength: 1, maxLength: MAX_RAW_CAPTURE_CHARACTERS },
            source: { type: 'string', enum: [...captureSources] },
            scope: { type: 'string', enum: ['work', 'personal'] },
          },
          required: ['captureId', 'text'],
          additionalProperties: false,
        },
        response: {
          200: {
            type: 'object',
            properties: {
              saved: savedItems,
              repeated: { type: 'boolean' },
              triaged: { type: 'boolean' },
              confirmation: { type: 'string' },
            },
            required: ['saved', 'repeated', 'triaged', 'confirmation'],
            additionalProperties: false,
          },
          400: apiError, 403: apiError, 409: apiError, 413: apiError, 429: apiError, 503: apiError,
        },
      },
    }, async (request, reply) => {
      // Owner session or the write-only capture credential; the auth hook already refused every other principal.
      if (request.inboxCaptureCredentialHash === null && !ownerOnly(request, reply)) return;
      const signal = AbortSignal.timeout(30_000);
      try {
        const result = await options.capture(request.body, signal);
        return {
          saved: result.items.map(({ id, title }) => ({ id, title })),
          repeated: result.repeated,
          triaged: result.repeated ? false : result.triaged,
          confirmation: `${result.repeated ? 'Already in Jarvis Inbox' : 'Saved to Jarvis Inbox'}: ${titleList(result.items)}.`,
        };
      } catch (error) {
        if (error instanceof InboxError) {
          if (error.code === 'invalid' || error.code === 'refused') return reply.code(400).send({ error: error.message });
          if (error.code === 'too_large') return reply.code(413).send({ error: error.message });
          if (error.code === 'conflict') return reply.code(409).send({ error: error.message });
        }
        request.log.warn({ msg: 'inbox.tool', tool: 'inbox_capture', outcome: 'error' }, 'inbox.tool');
        return reply.code(503).send({ error: unconfirmed });
      }
    });

    const credentials = options.credentials;
    if (!credentials) return;
    const credentialFailure = (error: unknown, reply: FastifyReply) => {
      if (error instanceof InboxCaptureCredentialLimit) return reply.code(409).send({ error: error.message });
      if (error instanceof RangeError) return reply.code(400).send({ error: error.message });
      if (error instanceof InboxCaptureCredentialUnavailable) return reply.code(503).send({ error: 'Capture credentials are unavailable.' });
      throw error;
    };
    const credentialInfo = {
      type: 'object',
      properties: {
        id: { type: 'string' }, label: { type: 'string' }, scope: { type: 'string' }, createdAt: { type: 'string' },
        lastUsedAt: { type: ['string', 'null'] },
      },
      required: ['id', 'label', 'scope', 'createdAt', 'lastUsedAt'],
      additionalProperties: false,
    };

    app.post<{ Body: { label: string; scope?: 'write' | 'read_write' } }>(inboxCredentialsPath, {
      bodyLimit: 1024,
      schema: {
        body: {
          type: 'object',
          properties: {
            label: { type: 'string', minLength: 1, maxLength: 40 },
            scope: { type: 'string', enum: ['write', 'read_write'] },
          },
          required: ['label'],
          additionalProperties: false,
        },
        response: {
          201: {
            type: 'object',
            properties: { credential: { type: 'string' }, id: { type: 'string' }, label: { type: 'string' }, scope: { type: 'string' } },
            required: ['credential', 'id', 'label', 'scope'],
            additionalProperties: false,
          },
          400: apiError, 403: apiError, 409: apiError, 429: apiError, 503: apiError,
        },
      },
    }, async (request, reply) => {
      if (!ownerOnly(request, reply)) return;
      try {
        // The only time the credential is shown; only its hash is stored.
        reply.header('Cache-Control', 'no-store');
        return reply.code(201).send(await credentials.issue(request.body.label, request.body.scope));
      } catch (error) { return credentialFailure(error, reply); }
    });

    app.get(inboxCredentialsPath, {
      schema: {
        response: {
          200: {
            type: 'object',
            properties: { credentials: { type: 'array', items: credentialInfo } },
            required: ['credentials'],
            additionalProperties: false,
          },
          403: apiError, 429: apiError, 503: apiError,
        },
      },
    }, async (request, reply) => {
      if (!ownerOnly(request, reply)) return;
      try { return { credentials: await credentials.list() }; } catch (error) { return credentialFailure(error, reply); }
    });

    app.delete<{ Params: { id: string } }>(`${inboxCredentialsPath}/:id`, {
      schema: {
        params: { type: 'object', properties: { id: { type: 'string', pattern: '^[0-9a-f]{12}$' } }, required: ['id'] },
        response: { 204: { type: 'null' }, 403: apiError, 404: apiError, 429: apiError, 503: apiError },
      },
    }, async (request, reply) => {
      if (!ownerOnly(request, reply)) return;
      try {
        if (!await credentials.revoke(request.params.id)) return reply.code(404).send({ error: 'No such capture credential.' });
        return reply.code(204).send();
      } catch (error) { return credentialFailure(error, reply); }
    });
  };
}
