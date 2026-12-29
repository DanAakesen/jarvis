import type { FastifyBaseLogger, FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { BackendModule } from '../modules.js';
import type { ApprovalNotificationSender } from '../push/approval-notifications.js';
import {
  forgetGroceryToken, groceryChangeKinds, groceryChangeView, groceryKeyHash, groceryLinkStatuses, groceryReceiptStatuses,
  groceryView, GroceryError, linkGroceryList, requestGroceryChange, syncGroceryList, unlinkGroceryList,
  type GroceryChangeRequest, type GroceryItem, type GroceryRecord, type GroceryState,
} from './state.js';
import type { GroceryStore } from './store.js';
import { createGroceryTool } from './tool.js';

export const groceryWakePayload = Buffer.from(JSON.stringify({ aps: { 'content-available': 1 }, groceries: true }));
const wakeExpiryMs = 60 * 60_000;
/** The whole list travels in one request, so a phone sync past this is refused and the last complete sync stays. */
export const groceryPhoneBodyLimit = 8 * 1024 * 1024;

export interface GroceriesModuleOptions {
  readonly store: GroceryStore;
  readonly sender?: ApprovalNotificationSender;
  readonly logger?: Pick<FastifyBaseLogger, 'warn'>;
  readonly now?: () => number;
}

/** A content-free hint to the linked phone only. Without a token, or if APNs fails, the phone catches up when opened. */
export function createGroceryWake({ store, sender, logger, now = Date.now }: GroceriesModuleOptions): () => Promise<void> {
  return async () => {
    if (!sender) return;
    try {
      const token = (await store.read()).link?.apnsToken;
      if (!token) return;
      const result = await sender.send(
        token, groceryWakePayload, now() + wakeExpiryMs, AbortSignal.timeout(6_000), 'jarvis.groceries', 'background');
      if (result.invalidToken) await store.apply(record => forgetGroceryToken(record, token));
      else if (!result.accepted) logger?.warn('groceries.wake_unavailable');
    } catch {
      logger?.warn('groceries.wake_unavailable');
    }
  };
}

const uuid = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' } as const;
/** Titles and names have no length cap: only the request body limits bound them, so a long Apple row stays editable. */
const revision = { type: 'string', minLength: 1, maxLength: 500 } as const;
const object = <Properties extends Record<string, unknown>>(properties: Properties, optional: readonly string[] = []) => ({
  type: 'object', additionalProperties: false, properties,
  required: Object.keys(properties).filter(key => !optional.includes(key)),
}) as const;

const itemSchema = object({ id: uuid, title: { type: 'string' }, completed: { type: 'boolean' }, revision });
const changeFields = {
  requestId: uuid, kind: { type: 'string', enum: groceryChangeKinds }, itemId: uuid,
  title: { type: 'string', pattern: '\\S' }, expectedRevision: revision, afterRequestId: uuid,
} as const;
const optionalChangeFields = ['itemId', 'title', 'expectedRevision', 'afterRequestId'];
const name = { type: 'string', minLength: 1 } as const;
const items = { type: 'array', maxItems: 20_000, items: itemSchema } as const;
const apnsToken = { type: 'string', pattern: '^(?:[0-9a-fA-F]{2}){32,256}$' } as const;

const bodies = {
  changes: object({ linkId: uuid, ...changeFields }, optionalChangeFields),
  link: object({ linkId: uuid, previousLinkId: { ...uuid, type: ['string', 'null'] }, name, items, apnsToken }, ['apnsToken']),
  sync: object({
    linkId: uuid, name, status: { type: 'string', enum: groceryLinkStatuses }, items,
    receipts: {
      type: 'array', maxItems: 5_000,
      items: object({ requestId: uuid, status: { type: 'string', enum: groceryReceiptStatuses } }),
    },
    apnsToken,
  }, ['apnsToken']),
  linked: object({ linkId: uuid }),
};

const stateSchema = object({
  link: {
    type: 'object', nullable: true, additionalProperties: false, required: ['id', 'name', 'status', 'syncedAt'],
    properties: { id: { type: 'string' }, name: { type: 'string' }, status: { type: 'string' }, syncedAt: { type: 'string' } },
  },
  items: {
    type: 'array',
    items: object({ id: { type: 'string' }, title: { type: 'string' }, completed: { type: 'boolean' }, revision: { type: 'string' } }),
  },
  changes: {
    type: 'array',
    items: object({
      requestId: { type: 'string' }, kind: { type: 'string' }, itemId: { type: 'string' }, title: { type: 'string' },
      expectedRevision: { type: 'string' }, afterRequestId: { type: 'string' }, status: { type: 'string' },
      superseded: { type: 'boolean' },
    }, [...optionalChangeFields, 'superseded']),
  },
});
const errorSchema = object({ error: { type: 'string' } });
const response = { 200: stateSchema, 400: errorSchema, 403: errorSchema, 409: errorSchema, 413: errorSchema, 429: errorSchema, 503: errorSchema };

function oversizedOrInvalid(error: FastifyError, _request: FastifyRequest, reply: FastifyReply) {
  if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || error.validation?.some(issue => issue.keyword === 'maxItems')) {
    return reply.code(413).send({ error: 'grocery_payload_too_large' });
  }
  if (error.validation) return reply.code(400).send({ error: 'grocery_payload_invalid' });
  return reply.send(error);
}

/** Phone-only routes prove the current link with the secret that phone generated for it. Only its hash is kept. */
function phoneKeyHash(request: FastifyRequest): string {
  const key = request.headers['x-grocery-key'];
  if (typeof key !== 'string' || !/^[A-Za-z0-9_+/=-]{32,256}$/u.test(key)) throw new GroceryError('grocery_key_rejected', 409);
  return groceryKeyHash(key);
}

function requireUniqueIds(list: readonly GroceryItem[]) {
  if (new Set(list.map(item => item.id)).size !== list.length) throw new GroceryError('grocery_change_invalid', 400);
}

export function createGroceriesModule(options: GroceriesModuleOptions): BackendModule {
  const { store, now = Date.now } = options;
  const wake = createGroceryWake(options);
  const timestamp = () => new Date(now()).toISOString();

  async function answer(app: FastifyInstance, request: FastifyRequest, reply: FastifyReply, run: () => Promise<GroceryRecord>,
    view: (record: GroceryRecord) => GroceryState = groceryView) {
    reply.header('Cache-Control', 'private, no-store');
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    try {
      return reply.send(view(await run()));
    } catch (error) {
      if (error instanceof GroceryError) return reply.code(error.statusCode).send({ error: error.code });
      request.log.warn('groceries.request_failed');
      return reply.code(503).send({ error: 'grocery_unavailable' });
    }
  }

  return {
    id: 'groceries',
    tools: [createGroceryTool(store, () => { void wake(); }, now)],
    registerRoutes: async (app) => {
      // Client edits keep the app's ordinary body limit; only the phone sends the whole list.
      const client = { errorHandler: oversizedOrInvalid };
      const phone = { bodyLimit: groceryPhoneBodyLimit, errorHandler: oversizedOrInvalid };

      app.get('/groceries', { schema: { response } }, (request, reply) => answer(app, request, reply, () => store.read()));

      app.post<{ Body: GroceryChangeRequest }>('/groceries/changes', { ...client, schema: { body: bodies.changes, response } },
        (request, reply) => answer(app, request, reply, async () => {
          const record = await store.apply(current => requestGroceryChange(current, request.body));
          if (record.changes.some(change => change.requestId === request.body.requestId && change.status === 'pending')) void wake();
          return record;
        }, record => groceryChangeView(record, request.body)));

      app.post<{ Body: { linkId: string } }>('/groceries/refresh', { ...client, schema: { body: bodies.linked, response } },
        (request, reply) => answer(app, request, reply, async () => {
          const record = await store.read();
          if (record.link?.id !== request.body.linkId) throw new GroceryError('grocery_link_changed', 409);
          void wake();
          return record;
        }));

      app.post<{ Body: Parameters<typeof linkGroceryList>[1] }>('/groceries/link', { ...phone, schema: { body: bodies.link, response } },
        (request, reply) => answer(app, request, reply, () => {
          const keyHash = phoneKeyHash(request);
          requireUniqueIds(request.body.items);
          return store.apply(current => linkGroceryList(current, request.body, keyHash, timestamp()));
        }));

      app.post<{ Body: Parameters<typeof syncGroceryList>[1] }>('/groceries/sync', { ...phone, schema: { body: bodies.sync, response } },
        (request, reply) => answer(app, request, reply, () => {
          const keyHash = phoneKeyHash(request);
          requireUniqueIds(request.body.items);
          return store.apply(current => syncGroceryList(current, request.body, keyHash, timestamp()));
        }));

      app.post<{ Body: { linkId: string } }>('/groceries/unlink', { ...client, schema: { body: bodies.linked, response } },
        (request, reply) => answer(app, request, reply, () => {
          const keyHash = phoneKeyHash(request);
          return store.apply(current => unlinkGroceryList(current, request.body.linkId, keyHash));
        }));
    },
  };
}
