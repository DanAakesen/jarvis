import type { ConversationStore } from '../core/conversation-store.js';
import { saveTypedAnswer } from '../core/voice-press.js';
import type { LiveLedgerEntry } from './live-webrtc.js';
import { VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_CONTROL_WINDOWS } from './tool-contract.js';

/*
 * What a lost connection or a service stop cut off (#2910). A request that had not ended, or whose answer never reached History,
 * gets one reply under Dan's own words through the path its answer would have used, so a saved answer stays the only reply.
 * Nothing is run again. Stop answers for the work Dan stopped, and a typed message that never started keeps History's unsent
 * mark. A process that dies without stopping writes no line.
 */

export const LIVE_INTERRUPTED_STARTED =
  'The connection dropped before I could confirm how this ended. If it was something to change or send, check it before asking again.';
export const LIVE_INTERRUPTED_NOT_STARTED =
  'The connection dropped before I started this, so nothing was done. Ask again if you still want it.';

const CUT_CHARACTERS = 500;

/**
 * The turn a lost connection cut off, for the Live model of a call that goes on in the conversation: what Dan had said and what
 * Jarvis had said of its reply, as quiet data that asks for nothing. Nothing when the conversation's last reply was not cut off.
 */
export async function interruptedTurn(store: ConversationStore, sessionId: string): Promise<string | undefined> {
  const { messages } = await store.getHistory({ limit: 8, sessionId, excludeLiveTranscripts: true });
  const cut = (row: (typeof messages)[number]) => row.role === 'jarvis' &&
    (row.interrupted || row.text === LIVE_INTERRUPTED_STARTED || row.text === LIVE_INTERRUPTED_NOT_STARTED);
  const last = [...messages].reverse().find(row => row.role === 'jarvis');
  if (!last || !cut(last)) return undefined;
  const asked = messages.find(row => row.id === last.replyToTurnId)
    ?? messages.slice(0, messages.indexOf(last)).reverse().find(row => row.role === 'dan');
  const replies = messages.slice(asked ? messages.indexOf(asked) + 1 : messages.indexOf(last)).filter(cut);
  const clip = (text: string) => text.slice(0, CUT_CHARACTERS);
  return JSON.stringify({ jarvis_live_interrupted: {
    ...(asked ? { dan: clip(asked.text) } : {}), jarvis: replies.map(row => clip(row.text)),
  } });
}

/** Dan's stored words for a spoken request and the key its one reply is saved under. */
export interface LiveSpokenRequest {
  readonly messageId: string;
  readonly answerKey: string;
  /** The write of its answer, when one was started: true once saved. */
  readonly answered: Promise<boolean> | undefined;
}

/** The tools that carry a request of Dan's. */
const REQUESTS: ReadonlySet<string> = new Set([VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_CONTROL_WINDOWS]);

export interface LiveInterruption {
  readonly store: ConversationStore;
  readonly owner: string;
  readonly sessionId: string;
  /** Provider calls the loss reached, as they stood when it happened. */
  readonly calls: readonly LiveLedgerEntry[];
  readonly spokenRequest: ((epoch: number, delegationId: string) => Promise<LiveSpokenRequest | undefined> | undefined) | undefined;
  /** Message ids of typed turns that had started and had not ended. */
  readonly typed: readonly string[];
  /** Answer writes already under way, waited for so a saved answer stays the only reply. */
  readonly writes: readonly Promise<unknown>[];
  readonly written: () => void;
  readonly onError: (error: unknown) => void;
}

/** Call it in the same turn as the loss: it reads which requests those calls belong to before anything is aborted. */
export function tellInterrupted(options: LiveInterruption): Promise<void> {
  const { store, sessionId } = options;
  const requests = new Map<string, { calls: LiveLedgerEntry[]; request: Promise<LiveSpokenRequest | undefined> | undefined }>();
  for (const call of options.calls) {
    if (!REQUESTS.has(call.tool)) continue;
    const key = `${call.epoch}/${call.delegationId}`;
    const found = requests.get(key);
    if (found) found.calls.push(call);
    else requests.set(key, { calls: [call], request: options.spokenRequest?.(call.epoch, call.delegationId) });
  }
  const writes = Promise.allSettled(options.writes);

  const spoken = async ({ calls, request }: { calls: LiveLedgerEntry[]; request: Promise<LiveSpokenRequest | undefined> | undefined }) => {
    const words = await request;
    if (!words) return;
    const saved = await words.answered;
    // A call the model already had an answer for is cut off only when saving that answer failed.
    if (saved || (saved === undefined && calls.every(call => call.outcome === 'answered'))) return;
    const text = calls.some(call => call.dispatched) ? LIVE_INTERRUPTED_STARTED : LIVE_INTERRUPTED_NOT_STARTED;
    const message = await store.addMessage({ sessionId, role: 'jarvis', text, model: 'pi', replyToTurnId: words.messageId,
      sourceItemId: words.answerKey });
    if (message?.text === text) options.written();
  };
  const typed = async (messageId: string) => {
    // A typed request is linked to one reply, so the line itself is marked as unfinished: a client does not read it as the answer.
    const result = await saveTypedAnswer(store, { owner: options.owner, sessionId, requestMessageId: messageId,
      text: LIVE_INTERRUPTED_STARTED, model: null, interrupted: true });
    if (result.status === 'stored') options.written();
  };
  return writes.then(async () => {
    const results = await Promise.allSettled([...[...requests.values()].map(spoken), ...options.typed.map(typed)]);
    for (const result of results) if (result.status === 'rejected') options.onError(result.reason);
  });
}
