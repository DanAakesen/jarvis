import type { FastifyBaseLogger } from 'fastify';
import type { ConversationStore } from '../core/conversation-store.js';
import { saveVoiceAttachments } from '../core/voice-press.js';
import { attachmentNote, type ConversationAttachmentContext, type ConversationAttachmentStore } from '../database/conversation-attachment-store.js';

/*
 * Quick Photo: one still image Dan takes during a Live call. The Live model takes no still image, so it gets words: the description
 * Chat's own upload made of it. He uploads it there and names it here. It is stored once as a message of his with no words, the model
 * gets a quiet note, and until he sends another or the call ends each ask hands PI the same file reference a Chat message would.
 * Nothing here reads pixels or calls vision. Never video or camera frames. The contract is in docs/ios/integration-contract.md.
 */

export const LIVE_PHOTO_TYPE = 'jarvis.live.photo';
export const LIVE_PHOTO_VERSION = 1;

export type LivePhotoStore = Pick<ConversationAttachmentStore, 'getModelContext' | 'read' | 'retentionDays'>;

export type LivePhotoRejection =
  'invalid' | 'not_ready' | 'busy' | 'conflict' | 'attachment_unavailable' | 'not_a_photo' | 'unreadable' | 'unavailable';

/** One conversation's photo. It goes on to the call that returns to that conversation after a lost socket, and nowhere else. */
export interface LiveConversationPhoto {
  /** The latest accepted photo's attachment id, with the last model session told of it. */
  current: { readonly id: string; told?: string } | undefined;
  /** Each accepted send by its `clientMessageId`. */
  readonly sends: Map<string, { readonly attachmentId: string; readonly messageId: string }>;
  writes: Promise<void>;
}

export const createLiveConversationPhoto = (): LiveConversationPhoto => ({ current: undefined, sends: new Map(), writes: Promise.resolve() });

/** What the join may hand PI for one ask. */
export interface LiveCallPhoto {
  /** Waits for a send that is still being saved. Undefined when no photo is current. */
  forAsk(): Promise<readonly ConversationAttachmentContext[] | undefined>;
}

export interface LivePhotos extends LiveCallPhoto {
  /** Handles one frame. Any other shape is refused as `invalid`, and the call goes on. */
  receive(frame: Readonly<Record<string, unknown>>): void;
  /** A model session opened: it is told of the current photo. */
  announce(): void;
  /** Resolves when every accepted frame has been handled. */
  settled(): Promise<void>;
}

export interface LivePhotosOptions {
  readonly store: ConversationStore;
  /** Absent where the server cannot keep and describe a photo. */
  readonly files: LivePhotoStore | undefined;
  readonly ownerObjectId: string;
  /** The conversation of a call that can take a photo now: undefined before `ready` and once the call ended. */
  readonly conversation: () => string | undefined;
  /** Read each time, because a call learns that it is a return only after its socket opened. */
  readonly state: () => LiveConversationPhoto;
  readonly send: (frame: Readonly<Record<string, unknown>> & { readonly type: string }) => void;
  /** A message was added to History. */
  readonly saved: () => void;
  /** The Live model session that can take a quiet note now, if any. `note` is false when it was not taken. */
  readonly model: () => { readonly session: string; readonly note: (content: string) => boolean } | undefined;
  readonly log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ATTACHMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const KEYS = new Set(['type', 'clientMessageId', 'jarvisSessionId', 'attachmentId']);
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
// The largest image the tools that look at a photo will read.
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_CONTEXT_CHARS = 2_000;
// Keeps the quiet append within its 500-token limit.
const MAX_NOTE_CONTEXT_CHARS = 1_000;
const MAX_QUEUED = 2;
const LABEL = 'Latest still photo Dan sent in this Live call, not video. Vision description:';

const failureName = (error: unknown) => (error instanceof Error ? error.name.slice(0, 60) : 'unknown');

const still = (photo: ConversationAttachmentContext, max: number): ConversationAttachmentContext =>
  ({ ...photo, context: `${LABEL}\n${photo.context.slice(0, max)}` });

export function createLivePhotos(options: LivePhotosOptions): LivePhotos {
  const owner = options.ownerObjectId.toLowerCase();
  let queued = 0;

  const readStored = async (files: LivePhotoStore, attachmentId: string): Promise<ConversationAttachmentContext | undefined> => {
    const found = await files.read(owner, attachmentId);
    if (!found) return undefined;
    const { id, name, contentType, size, status, content } = found;
    return { id, name, contentType, size, status, context: content };
  };

  // A resend of a stored photo finds it already linked, where only the linked read reaches it.
  const find = async (files: LivePhotoStore, id: string) => (await files.getModelContext(owner, [id]))[0] ?? await readStored(files, id);

  // Logs carry only the fixed outcome: never the photo, its name, what it shows or an id.
  const refuse = (reply: (result: Readonly<Record<string, unknown>>) => void, reason: LivePhotoRejection) => {
    options.log.warn({ outcome: reason }, 'voice.live_entry.photo');
    reply({ status: 'rejected', reason });
  };

  // The current photo's stored record, read each time so one Dan deleted or that expired is dropped.
  const held = async (state: LiveConversationPhoto): Promise<ConversationAttachmentContext | undefined> => {
    const current = state.current;
    if (!current || !options.files) return undefined;
    try {
      const photo = await readStored(options.files, current.id);
      if (!photo) {
        if (state.current === current) state.current = undefined;
        options.log.info({ outcome: 'gone' }, 'voice.live_entry.photo');
      }
      return photo;
    } catch (error) {
      options.log.warn({ outcome: 'read_failed', failure: failureName(error) }, 'voice.live_entry.photo');
      return undefined;
    }
  };

  // Once per photo and model session.
  const tell = async (state: LiveConversationPhoto): Promise<void> => {
    const current = state.current;
    if (!current || !options.model()) return;
    const photo = await held(state);
    const model = options.model();
    if (!photo || !model || current.told === model.session) return;
    if (model.note(attachmentNote(still(photo, MAX_NOTE_CONTEXT_CHARS)))) current.told = model.session;
  };

  const save = async (
    state: LiveConversationPhoto,
    files: LivePhotoStore,
    clientMessageId: string,
    attachmentId: string,
    reply: (result: Readonly<Record<string, unknown>>) => void,
  ): Promise<void> => {
    // A repeat of an accepted send is answered again and leaves a newer photo current.
    const earlier = state.sends.get(clientMessageId);
    if (earlier) {
      if (earlier.attachmentId !== attachmentId) refuse(reply, 'conflict');
      else reply({ status: 'accepted', attachmentId, messageId: earlier.messageId });
      return;
    }
    try {
      // Read before the write: once linked, the photo has left the unlinked read.
      const photo = await find(files, attachmentId);
      // Asked again after the read: a call that ended meanwhile writes nothing.
      const sessionId = options.conversation();
      if (sessionId === undefined) {
        options.log.info({ outcome: 'grant_ended' }, 'voice.live_entry.photo');
        return;
      }
      if (!photo) {
        refuse(reply, 'attachment_unavailable');
        return;
      }
      if (!PHOTO_TYPES.has(photo.contentType)) {
        refuse(reply, 'not_a_photo');
        return;
      }
      // Without a description there is nothing to ground the call with, and a file name never stands in for one.
      if (photo.status !== 'ready' || !photo.context.trim() || photo.size > MAX_PHOTO_BYTES) {
        refuse(reply, 'unreadable');
        return;
      }
      const result = await saveVoiceAttachments(options.store, {
        owner, id: clientMessageId, sessionId, attachmentIds: [attachmentId], retentionDays: files.retentionDays,
      });
      if (result.status !== 'stored' && result.status !== 'saved') {
        refuse(reply, result.status === 'conflict' ? 'conflict' : 'attachment_unavailable');
        return;
      }
      const messageId = result.status === 'stored' ? result.message.id : result.saved.messageId;
      state.sends.set(clientMessageId, { attachmentId, messageId });
      state.current = { id: attachmentId };
      options.log.info({ outcome: result.status }, 'voice.live_entry.photo');
      if (result.status === 'stored') options.saved();
      reply({ status: 'accepted', attachmentId, messageId });
      await tell(state);
    } catch (error) {
      // The write may or may not have happened; the same ids are safe to send again.
      options.log.warn({ outcome: 'failed', failure: failureName(error) }, 'voice.live_entry.photo');
      reply({ status: 'rejected', reason: 'unavailable' });
    }
  };

  return {
    receive(frame) {
      const { jarvisSessionId } = frame;
      const clientMessageId = typeof frame.clientMessageId === 'string' && UUID.test(frame.clientMessageId) ? frame.clientMessageId : undefined;
      const attachmentId = typeof frame.attachmentId === 'string' ? frame.attachmentId.toLowerCase() : '';
      const reply = (result: Readonly<Record<string, unknown>>) => {
        options.send({ type: `${LIVE_PHOTO_TYPE}.receipt`, ...(clientMessageId === undefined ? {} : { clientMessageId }), ...result });
      };
      if (!Object.keys(frame).every(key => KEYS.has(key)) || clientMessageId === undefined ||
          typeof jarvisSessionId !== 'string' || !jarvisSessionId || !ATTACHMENT_ID.test(attachmentId)) {
        refuse(reply, 'invalid');
        return;
      }
      const files = options.files;
      const conversation = options.conversation();
      // The frame names the conversation the photo was taken in, so it never lands in another.
      const refusal: LivePhotoRejection | undefined = !files ? 'unavailable'
        : conversation === undefined ? 'not_ready'
          : jarvisSessionId !== conversation ? 'conflict'
            : queued >= MAX_QUEUED ? 'busy' : undefined;
      if (refusal || !files) {
        refuse(reply, refusal ?? 'unavailable');
        return;
      }
      queued += 1;
      const state = options.state();
      // One at a time, so a repeated frame finds the first one's receipt and the last photo sent stays current.
      state.writes = state.writes.then(() => save(state, files, clientMessageId, attachmentId, reply)).finally(() => { queued -= 1; });
    },
    announce() {
      const state = options.state();
      state.writes = state.writes.then(() => tell(state));
    },
    async forAsk() {
      const state = options.state();
      await state.writes;
      if (options.conversation() === undefined) return undefined;
      const photo = await held(state);
      return photo ? [still(photo, MAX_CONTEXT_CHARS)] : undefined;
    },
    settled: () => options.state().writes,
  };
}
