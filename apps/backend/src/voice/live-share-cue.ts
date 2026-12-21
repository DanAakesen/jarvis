/*
 * What a visible cue may do while Dan shares his screen in a Live call: stop the scroll he already asked to stop at it, and nothing
 * else. Offline: it holds no socket, clock or model; the host gives it the share state and the stop.
 *
 * The case. Dan shares a tab and says "scroll down and stop when you see the Pricing heading". The video goes from his device to
 * Foundry, so the backend never sees a frame. When the model sees the heading it calls `ask_jarvis` again with NO new utterance, and
 * G1 (live-spoken-words.ts) reads that call as `uncorrelated`: no words of Dan's belong to it, so the adapter answers "please repeat"
 * and the scroll runs on. This module is the one place that turns that call into a stop, under four limits:
 *
 *   - Only Dan's own words authorise it. They are the verified words of an earlier `ask_jarvis` call made while he was sharing, kept
 *     per epoch (at most `LIVE_SHARE_CUE_MAX_WORDS`, newest first). The model's `request` argument is never read, and a cue with no
 *     such words is `uncorrelated` as before.
 *   - Only a scroll stop. Each kept request goes to the existing Decision call against exactly ONE target, "stop the continuous scroll
 *     on the shared tab" (`stopSharedScrollForTurn`): the words authorise the stop only when Decision reads them as that stop, and
 *     the app's receipt alone says it stopped. This starts no PI turn, opens nothing and changes nothing else on the page.
 *   - Only while he shares. The share lifecycle event (`stopped`, `revoked`) and the end of the epoch drop every kept request, and a
 *     cue with no share running is `uncorrelated`. The conversation, the grant and the epoch are untouched.
 *   - Only the shared browser tab. A camera has no stoppable motion on the backend, so a camera cue is `uncorrelated` too.
 *
 * The cue is answered by the host (`answered`), not run by the executor, so it never joins the `ask_jarvis` lane: it neither waits
 * behind a lookup that is running nor holds one up. A request is used up once its stop was sent (confirmed or not), so a second call
 * for the same sighting sends no second stop. A later scroll needs a later request of Dan's.
 *
 * Unproven: whether the model emits that call on a visual cue at all, and whether Decision reads a conditional request such as
 * "stop when you see X" as a stop. Both are Foundry-side and are simulated in the tests.
 */
import type { ScrollStopResult } from '../core/reflex.js';
import type { LiveOwnerWordsResult } from './live-delegation.js';
import { liveWorkName, type LiveWorkName } from './live-device-stop.js';
import type { LiveGrantedToolCall, LiveLifecycleEvent, LiveShareSource } from './live-webrtc.js';
import type { VoiceToolOutput } from './tool-contract.js';

export const LIVE_SHARE_CUE_MAX_WORDS = 3;

/** The one source a cue can act on: the shared browser tab. */
const CUE_SOURCE: LiveShareSource = 'screen';

export interface LiveShareCuePorts {
  /** What Dan is sharing right now: the transport's own `snapshot().sharing`. */
  readonly sharing: () => readonly LiveShareSource[];
  /**
   * The scoped scroll stop for one kept request, or undefined when the host has nothing to stop with (not a Windows call, no shared
   * tab, no Decision). `work` names the call that carried the words and is only the turn's identity: it is never sent as a stamp.
   */
  readonly stop: (turn: { readonly text: string; readonly work: LiveWorkName; readonly signal: AbortSignal }) => Promise<ScrollStopResult | undefined>;
}

export interface LiveShareCue {
  /** Dan's verified words for a call made while he shares. Anything but `final` words, or no share, keeps nothing. */
  remember(call: LiveGrantedToolCall, owner: LiveOwnerWordsResult): void;
  /** The answer for a call that has no spoken request, or undefined to leave it to the ordinary `uncorrelated` answer. */
  resolve(call: LiveGrantedToolCall, signal: AbortSignal): Promise<LiveOwnerWordsResult | undefined>;
  /** Every lifecycle event of the transport, so a share that ends takes its kept requests with it. */
  lifecycle(event: LiveLifecycleEvent): void;
}

interface Standing {
  readonly work: LiveWorkName;
  readonly text: string;
}

/** What the model reads. `stopped` carries the app's confirmed receipt; the other two say plainly that nothing was confirmed. */
function cueOutput(result: ScrollStopResult): VoiceToolOutput {
  if (result.status === 'stopped') {
    return { ok: true, status: 'stopped', message: result.outcome.reply, outcome: result.outcome };
  }
  if (result.status === 'unconfirmed') {
    return {
      ok: false,
      status: 'unconfirmed',
      ...(result.outcomeUnknown ? { uncertainEffect: true, doNotRetry: true } : {}),
      message: 'The stop was sent but not confirmed. Do not say it stopped.',
      outcome: result.outcome,
    };
  }
  return { ok: false, status: 'not_stopped', reason: result.reason, message: 'Nothing was stopped. Do not say it was.' };
}

export function createLiveShareCue(ports: LiveShareCuePorts): LiveShareCue {
  let standing: Standing[] = [];
  const watching = () => ports.sharing().includes(CUE_SOURCE);
  const spend = (entry: Standing) => { standing = standing.filter(held => held !== entry); };

  return {
    remember(call, owner) {
      if (owner.kind !== 'final' || !watching()) return;
      const text = owner.words.text.trim();
      if (!text) return;
      const work = liveWorkName(call);
      standing = [{ work, text }, ...standing.filter(held => held.work.callId !== work.callId)].slice(0, LIVE_SHARE_CUE_MAX_WORDS);
    },

    async resolve(call, signal) {
      for (const entry of standing.filter(held => held.work.liveGrantId === call.grantId && held.work.epoch === call.epoch)) {
        // Re-read each time: the share may end while an earlier request waits on Decision.
        if (!watching() || signal.aborted) return undefined;
        const result = await ports.stop({ text: entry.text, work: entry.work, signal });
        if (!result) return undefined;
        // These words are not a stop of this scroll: try the next, and answer the call as before when none is.
        if (result.status === 'not_stopped' && result.reason === 'not_addressed') continue;
        if (result.status !== 'not_stopped') spend(entry);
        return { kind: 'answered', output: cueOutput(result) };
      }
      return undefined;
    },

    lifecycle(event) {
      if (event.kind === 'ended' || (event.kind === 'share' && event.source === CUE_SOURCE && event.state !== 'started')) standing = [];
    },
  };
}
