import { createHash } from 'node:crypto';
import { voiceLiveReasoningEffortOptions, voiceLiveVerbosityOptions } from '@jarvis/contracts';
import { scrollMotionAtCue } from '../core/reflex.js';
import { defaultSettings, readSettings } from '../core/settings.js';
import { briefingTurn } from '../home/briefing.js';
import type { BackendModule } from '../modules.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { VoiceFrameCaptioner } from './iphone-vision.js';
import { createLiveEntryModule, LIVE_BRIEFING_READ_MS, LIVE_ENTRY_MODULE_ID, systemLiveClock, type LiveEntryBindContext, type LiveEntryBindings } from './live-entry.js';
import { createLiveFoundryTrialPorts, type LiveFoundryTrialPorts } from './live-foundry-trial.js';
import { createLiveSpeechCues } from './live-motion-cues.js';
import { createLiveShareDiagnostics } from './live-share-diagnostics.js';
import { createLiveSharedView, LIVE_SHARED_VIEW_TOOLS } from './live-shared-view.js';
import { createLiveSpokenHistory, type LiveSpeech } from './live-spoken-replies.js';
import { createLiveBookingSpeech } from './live-booking-speech.js';
import { createLiveSpokenWords, type LiveEarlierWords, type LiveSpokenWords } from './live-spoken-words.js';
import { createLiveTrialSessionConfig, type LiveTrialFunctionTool } from './live-trial-config.js';
import { hasMixedReceipt, lookupEnd, type LiveBounds, type LiveClock } from './live-webrtc.js';
import { createPiVoiceTurns, type PiVoiceAgent } from './pi-voice.js';
import { buildRealtimeInstructions, buildRealtimeTools, foundryRealtimeEndpoint } from './realtime-protocol.js';
import {
  parseStoredVoiceSettings,
  VOICE_SETTINGS_STORAGE_KEY,
  type VoiceLiveOverrides,
  type VoiceLiveServerOptions,
} from './settings.js';
import { VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_CONTROL_WINDOWS, voiceToolIdentity, type VoiceToolExecutor, type VoiceToolRequest, type VoiceToolRun,
  type VoiceToolSettlement } from './tool-contract.js';
import { createVoiceToolExecutor } from './tool-execution.js';
import { createProactiveContextRead, createVoiceHistory } from './voice-context.js';
import { createWindowsVoiceControlTiming } from './windows-control-timing.js';

/*
 * TRIAL ONLY: the application entry for ONE Live 1.2 call, and the only place that puts the Live host (`live-entry.ts`) on the
 * running backend. `index.ts` mounts it only when `JARVIS_LIVE_TRIAL_DEPLOYMENT` and `JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT` are both
 * set (config.ts) next to the Foundry project endpoint and credential; without them the backend has no `/voice/live` route. The
 * ordinary Realtime `/voice` route, its deployment and its settings are neither changed nor applied to a Live call. A call reads
 * the Live preferences both devices share (voice, reasoning effort, verbosity) once, on its first offer, so a change applies to
 * the next call. An unset preference is left out of the session body, so the service default applies. There is no opening greeting:
 * Learn documents nothing that makes Live speak first, and a session-level commentary was not audible on the first real call
 * (`live-typed-input.ts`, T12).
 *
 * It adds no executor, store, auth, registry or translation layer. Per grant it builds the SAME work the Realtime relay builds:
 * `createPiVoiceTurns` over the app's own PI agent and `createVoiceToolExecutor` over the app's own tool surface, on the
 * authenticated request of the socket that opened the call (its owner, owner session and scope). Dan's typed Send is stored by
 * the app's conversation store (verified owner text) and reaches that executor through the broker; a Stop of that lookup cancels
 * exactly one PI turn, keyed `delegationId ?? callId` as the executor was given it, and never every turn (no global cancel). For a
 * model's ask that key is the turn's own id (the provider session's epoch and its delegation), so a reused delegation id is another turn.
 *
 * What is NOT here, and is therefore refused or absent rather than guessed:
 *  - A correction of a running Live lookup: Live joins are off, so none reaches `PiVoiceTurns.correct`, and the Live turn carries no
 *    Live grant identity (`PiVoiceTurn.live`) either. A correction that is ever wired must compute its origin with the executor's own
 *    `voiceTurnOrigin` plus that identity, never a second rule; until then Dan's words are kept for him.
 *  - `navigate_jarvis_ui`: the session offers `ask_jarvis`, the two shared-view tools (`live-shared-view.ts`: `watch_for_change`,
 *    `report_observation`) and, only for a call whose first offer named a verified Windows origin, `control_windows`, built by the same
 *    `buildRealtimeTools`/`buildRealtimeInstructions` flags Realtime uses (`control_windows` also covers Jarvis's own screens). The Live
 *    wire has no frame that carries a UI-navigation session, a screen capture or iPhone
 *    vision to the backend (the camera and screen share is WebRTC video sent to Foundry, which the documented contract describes
 *    only as audio input, so what the model perceives is unproven), so those inputs are no-ops
 *    here. The iPhone's origin needs no frame: the executor derives it on the server (`phoneVoiceOrigin`).
 *    The one exception is a typed Send that names the picture Dan's client uploaded at that moment (`input_text.visual`,
 *    `live-typed-visual.ts`): it is captioned once, for that message only, when the host has `vision`. Speech still gets no picture.
 *
 * A Windows Mail selection comes from the revisioned call context. Capture it with the first speech cue, never at dispatch.
 * What IS carried from the first offer: a Windows origin on a SPOKEN request is the one the offer named and the host verified
 * (`LiveEntryBindContext.windowsOrigin`), re-read per request so a revoked shared-tab grant is gone. A TYPED request gets the same
 * origin from the host (`createLiveTypedWorkspace`), with the `liveWork` name `typed_<messageId>`. A call whose offer named none gets
 * none, so the executor marks it `windowsScopeUnbound` (the calendar and the rest of the ask answer as on any call; a request to act
 * on a Windows tab or screen does not). The Home card the offer named (`homeBriefingRef`, either scope) is read again by the first ask
 * that reaches dispatch and goes to PI as that turn's selection, exactly as Chat's and Realtime's does (see `bindLiveWork`). No
 * instruction or model text changes: whether GPT-Live delegates a question about the briefing instead of answering from its own
 * memory is the model's choice and is unproven.
 *
 * What Dan shares (`live-shared-view.ts`): the two side tools run on the Live host, not in the Voice executor. `report_observation`
 * works with no earlier registration; `watch_for_change` records Dan's own verified words once. Both end with the call and with each
 * share change, and the Instructions text (`voice.sharedViewInstruction`) is read once per call. It goes to BOTH places the contract has for
 * text, `session.instructions` (the Live voice model) and `delegation.responses.instructions` (the backend model); the tools go only
 * to `delegation.responses.tools`, so only a delegation can call them. Both places also get the fixed language rule
 * (`LIVE_LANGUAGE_CONTINUITY_INSTRUCTION`) on every call. `live-share-diagnostics.ts` logs, as counts and fixed words,
 * whether the share began, whether the model delegated with nothing from Dan, which tool it called, what the tool answered and
 * whether the model spoke after; never a word.
 *
 * What IS shared with the Realtime relay (`voice-context.ts`): the owner's proactive context (read per PI turn, bounded, and absent
 * when unreadable) and the earlier-turn context (Dan's verified words and PI's own successful answers; never the model's speech,
 * which Live does not cut into turns). Both reach PI as notes and change no instruction or tool.
 *
 * A SPOKEN `ask_jarvis`. In Live the audio goes from the device straight to Foundry and the backend never hears it, so Dan's words are
 * the provider's own input transcript read from the call's sideband (`live-spoken-words.ts`, rule G1) and nothing else; the model's
 * paraphrase of the request is never used. The words are in History once as Dan's message (the message already stored that holds them,
 * below, or else one written for the request), pinned to the stop in view, and reach the same executor with that message id. With no
 * transcript on the session the model is told speech recognition is unavailable; with no words attributable to the delegation, to
 * repeat. PI's confirmed answer to that request is stored once, after it, as a Jarvis message with `model: 'pi'` and `replyToTurnId`
 * set to Dan's message (what Chat stores for PI's reply), only while the job is still current: a lookup Dan stopped, a turn that was
 * superseded, a failure and a call that ended leave no answer. It is PI's result, not a transcript. Typed Send stores its own message
 * and answer (the host); what was said before it is written first.
 *
 * What was SAID (`live-spoken-replies.ts`): the provider's transcripts of both sides are stored as messages, in the order they started:
 * Dan's as his messages whether or not they ask for anything, the model's as Jarvis messages with the Live deployment as `model`, as
 * Realtime stores its spoken turns. Jarvis's is what the provider generated, never proof Dan heard it, so it is never marked heard or
 * interrupted. Exact repeats and the first readback of an itemized booking are kept as the PI answer alone. Storing speech starts
 * no PI turn and no action and sends no push. No audio, video or picture is stored, and no instruction changes.
 * Joins stay off and Realtime stays separate. The Foundry credential scope is the one Microsoft Learn names for GPT-Live
 * (`https://cognitiveservices.azure.com/.default`), not Realtime's; it, the endpoint shape (T1, T2), the account host derived from
 * the project endpoint and the transcript rule are unverified against a live service.
 */

export const LIVE_TRIAL_MODULE_ID = LIVE_ENTRY_MODULE_ID;

/**
 * Dan's approved Live-only rule (#3027): a shared view can make the model speak with no new words from him. It is in every call's
 * body, not in the editable shared-view setting, so a blank or edited setting keeps it. Switching language stays as before.
 */
export const LIVE_LANGUAGE_CONTINUITY_INSTRUCTION = 'Maintain the conversation language when starting video or changing the scene.';

/** What Chat stores on PI's reply: the answer is PI's own result, not a provider's transcript of speech. */
const LIVE_ANSWER_MODEL = 'pi';

/** As the Realtime relay bounds the transcripts it stores for one session. */
const MAX_LIVE_SPEECH_MESSAGES = 1_000;

export interface LiveTrialSettings {
  /** `session.model`: the Live deployment name. */
  readonly deployment: string;
  /** `delegation.responses.model`: the Responses deployment that answers tool turns. */
  readonly backendDeployment: string;
}

export interface LiveTrialModuleOptions {
  readonly trial: LiveTrialSettings;
  readonly ports: LiveFoundryTrialPorts;
  /** The app's `/screen/frames` captioner, so a typed Send can name what it shows. Absent: typed input stays words only. */
  readonly vision?: VoiceFrameCaptioner;
  readonly clock?: LiveClock;
  readonly bounds?: LiveBounds;
}

/** The part of the Azure credential this needs, so a test or another host can supply its own. */
export interface LiveTrialCredential {
  getToken(scope: string): Promise<{ readonly token: string } | null>;
}

/** The audience Microsoft Learn names for GPT-Live ("Use GPT-Live for real-time voice", WebRTC: `DefaultAzureCredential`, `Authorization: Bearer`). Not Realtime's `FOUNDRY_VOICE_SCOPE`. */
export const LIVE_TRIAL_SCOPE = 'https://cognitiveservices.azure.com/.default';

/** `https://<account>.openai.azure.com`, from the same project endpoint the Realtime connector reads and validates. */
export const liveTrialBaseUrl = (projectEndpoint: string): string => `https://${new URL(foundryRealtimeEndpoint(projectEndpoint)).hostname}`;

export function createLiveTrialPorts(options: { readonly projectEndpoint: string; readonly credential: LiveTrialCredential }): LiveFoundryTrialPorts {
  return createLiveFoundryTrialPorts({
    baseUrl: liveTrialBaseUrl(options.projectEndpoint),
    allowRemote: true,
    credential: async () => {
      const token = await options.credential.getToken(LIVE_TRIAL_SCOPE);
      if (!token) throw new Error('live_trial_identity_unavailable');
      return { Authorization: `Bearer ${token.token}` };
    },
  });
}

type LiveTrialApp = Parameters<BackendModule['registerRoutes']>[0];

interface SpokenRequest {
  readonly text: string;
  readonly messageId: string;
}

// A reconnect is a new provider session, which may reuse a delegation id: the broker's epoch of the session is part of the turn.
const liveTurnId = (epoch: number, delegationId: string) => `live-turn:${epoch}:${delegationId}`;

/** The saved Live preferences. Unreadable settings are logged and fail the call: no defaults are used instead. */
async function readLivePreferences(app: LiveTrialApp): Promise<VoiceLiveOverrides> {
  try {
    const stored = parseStoredVoiceSettings(await app.settingsStore?.readInternal?.(VOICE_SETTINGS_STORAGE_KEY));
    return stored.shared.live ?? {};
  } catch (error) {
    app.log.warn({ failure: 'live_settings_unreadable' }, 'voice.live_entry.failed');
    throw error;
  }
}

/**
 * What Azure documents for the backend model on the Responses API ("Azure OpenAI reasoning models", read 2026-12-22):
 * `reasoning.effort` and `text.verbosity` for the GPT-6 models, `none` on only the three named here, and no `minimal`.
 * A refused value fails the whole call, so any other model, or an unreadable catalogue, offers nothing.
 */
const DOCUMENTED_BACKEND_MODEL = /^gpt-6(?:\.\d+)?-(?:astra|sol|luna|terra)$/u;
const BACKEND_MODELS_WITH_NONE: ReadonlySet<string> = new Set(['gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-terra']);
const NO_BACKEND_OPTIONS: VoiceLiveServerOptions = { reasoningEfforts: [], verbosities: [] };

async function offeredBackendOptions(app: LiveTrialApp, deployment: string): Promise<VoiceLiveServerOptions> {
  try {
    const entry = (await app.modelCatalogue.read()).deployments.find(candidate => candidate.name === deployment);
    const model = entry?.model.toLowerCase() ?? '';
    if (!entry || !DOCUMENTED_BACKEND_MODEL.test(model)) return NO_BACKEND_OPTIONS;
    const listed: readonly string[] = entry.reasoningEfforts;
    return {
      reasoningEfforts: voiceLiveReasoningEffortOptions.filter(effort =>
        listed.includes(effort) && (effort !== 'none' || BACKEND_MODELS_WITH_NONE.has(model))),
      verbosities: voiceLiveVerbosityOptions,
    };
  } catch {
    return NO_BACKEND_OPTIONS;
  }
}

/** One grant's work: the app's own PI turns and tool executor for the authenticated request that opened the call. */
function bindLiveWork(app: LiveTrialApp, context: LiveEntryBindContext, speech: { readonly deployment: string; readonly clock: LiveClock }): LiveEntryBindings {
  const { request } = context;
  const piAgent = app.piAgent as PiVoiceAgent | null;
  // Neither is ever missing on the real route; without them there is no owner session to act for, so the call fails before it starts.
  if (!request || !piAgent) throw new Error('live_trial_work_unavailable');
  const bookings = createLiveBookingSpeech();
  const piTurns = createPiVoiceTurns({
    agent: piAgent,
    onCalendarBatchDispatch: bookings.dispatch,
    onIncompleteCalendarBatch: bookings.incomplete,
    now: () => performance.now(),
    signal: context.signal,
    speak: () => undefined,
    busy: () => undefined,
    log: turn => { app.log.info({ ...turn, channel: 'voice', transport: 'live' }, 'voice.pi_turn'); },
  });
  // The same two notes the Realtime relay gives its PI turns, from the same owner (`voice-context.ts`). Only verified material goes in.
  // Stored order: two asks can reach PI in another order than Dan spoke them.
  const history = createVoiceHistory({ storedOrder: true });
  const proactiveContext = createProactiveContextRead({
    reader: () => app.proactiveConversationContext,
    ownerId: context.ownerObjectId,
    signal: context.signal,
    unavailable: failure => { app.log.warn({ failure }, 'voice.live_entry.proactive_context_unavailable'); },
  });
  const askExecutor = createVoiceToolExecutor({
    app,
    request,
    log: app.log,
    clock: { now: () => performance.now() },
    language: 'en',
    sessionSignal: context.signal,
    ownerId: context.ownerObjectId,
    ownerSessionId: request.ownerSession?.id,
    liveGrantId: context.grant.grantId,
    uiNavSessionId: context.grant.jarvisSessionId,
    voiceScope: context.scope,
    piTurns,
    windowsControlTiming: createWindowsVoiceControlTiming({ enabled: false, now: () => performance.now(), sendClient: () => undefined, log: app.log }),
    iphoneVision: undefined,
    captureWindowsScreen: () => undefined,
    getActiveUiNavSession: () => undefined,
    emitToolState: () => undefined,
    refreshProactiveContext: proactiveContext,
    formatVoiceConversationContext: history.format,
    // As on Realtime: PI is told which saved messages those turns are, once the writes already under way are done.
    voiceConversationMessageIds: async turnId => {
      const saved = history.quotedMessageIds(turnId);
      await writes;
      return saved();
    },
  });
  const answerTo = (turnId: string) => `jarvis:${turnId}`;
  // The one reply a spoken request is saved under, its answer or the line that says a lost connection cut it off.
  const answerKey = (turnId: string) => `live-answer:${createHash('sha256').update(`${context.grant.grantId}:${turnId}`).digest('hex')}`;
  // Dan's verified words (spoken or typed) enter the history as his turn starts, and PI's own successful answer as the reply to it.
  // Whether Dan HEARD that answer is not known on Live, so a Jarvis line is what Jarvis answered.
  // A SPOKEN answer is also stored once in the conversation, below, as PI's own result.
  //
  // The Home card the call was opened from (`context.homeBriefing`) goes to PI for the FIRST ask that reaches dispatch, as Chat's and
  // Realtime's briefing does: the shared executor asks `resolveBriefing` just before it hands the turn over, and nothing else is
  // asked of Home. A card Home no longer holds (a newer briefing, a feedback, a refresh) or cannot answer for is never replaced
  // by another: the ask is abandoned before PI is called, the model stays silent, and the client is told (`stale`, `unavailable`).
  // Asks are serialized by the Live lane, so only one reads this at a time. The ask that was never dispatched leaves it for the next.
  let pending = context.homeBriefing;
  // A saved message can hold more of Dan's words than PI was asked: follow-up context quotes the message its id names.
  const savedWords = new Map<string, string>();
  // The provider session each spoken turn was asked in.
  const turnEpochs = new Map<string, number>();
  // Words a request left behind, given to its PI turn as context once.
  const earlierWords = new Map<string, readonly LiveEarlierWords[]>();
  const activeAsks = new Set<VoiceToolRun>();
  const executor: VoiceToolExecutor = {
    execute: async run => {
      const { request: asked } = run;
      const isAsk = asked.tool === VOICE_TOOL_ASK_JARVIS;
      if (isAsk) {
        const epoch = turnEpochs.get(asked.turnId);
        // One line for the sentences one saved message holds, named as it so the continuity note does not repeat them.
        const lines: { text: string; readonly working: boolean; readonly messageId: string | undefined }[] = [];
        for (const { start, text, working } of earlierWords.get(asked.turnId) ?? []) {
          const messageId = epoch === undefined ? undefined : await replies.storedAt(epoch, start);
          const last = lines.at(-1);
          if (last && last.working === working && last.messageId === messageId) last.text += ` ${text}`;
          else lines.push({ text, working, messageId });
        }
        earlierWords.delete(asked.turnId);
        for (const [index, { text, working, messageId }] of lines.entries()) {
          const key = `earlier:${asked.turnId}:${index}`;
          history.record('dan', key, text, undefined, working ? 'said while Jarvis was working, not sent as a request' : 'not sent as a request');
          if (messageId !== undefined) history.stored('dan', key, messageId);
        }
        history.record('dan', asked.turnId, savedWords.get(asked.messageId) ?? asked.text);
        history.stored('dan', asked.turnId, asked.messageId);
      }
      const card = isAsk ? pending : undefined;
      // The card went stale between the check just made and the gateway's own read of it: the turn fails before PI sees it.
      const late: { status?: 'stale' | 'unavailable' } = {};
      const forRun: VoiceToolRun = card
        ? {
            ...run,
            resolveBriefing: async captureSignal => {
              const item = await card.port.resolve(card.ref, AbortSignal.any([captureSignal, AbortSignal.timeout(LIVE_BRIEFING_READ_MS)])).catch(() => 'unavailable' as const);
              if (captureSignal.aborted) return 'abandon';
              if (typeof item === 'string') {
                pending = undefined;
                card.report(item);
                return 'abandon';
              }
              return briefingTurn(card.ref, card.port, () => !context.signal.aborted, status => {
                late.status = status;
                card.report(status);
              });
            },
            dispatched: () => {
              run.dispatched();
              if (pending !== card) return;
              pending = undefined;
              card.report('bound');
            },
          }
        : run;
      // The PI turn is cancelled by this key, so a model's ask is keyed by its turn and not by the provider's delegation id alone.
      const rekeyed = isAsk && asked.delegationId !== undefined;
      if (isAsk) activeAsks.add(run);
      let handed = false;
      let settlement: VoiceToolSettlement;
      try {
        settlement = await askExecutor.execute(rekeyed ? { ...forRun, request: { ...asked, delegationId: asked.turnId } } : forRun)
          .finally(() => activeAsks.delete(run));
        handed = !late.status && settlement.kind === 'output';
      } finally {
        // PI is done with it: what Dan says from here is no longer said while it works.
        const askedIn = turnEpochs.get(asked.turnId);
        if (askedIn !== undefined && asked.delegationId) wordsIn(askedIn).workEnded(asked.delegationId, isAsk && handed);
      }
      if (late.status) return { kind: 'abandoned' };
      if (isAsk && settlement.kind === 'output' && !settlement.visualAnswer && (lookupEnd(settlement) === 'answered' || hasMixedReceipt(settlement))) {
        const { answer } = settlement.output;
        if (typeof answer === 'string') {
          history.record('jarvis', answerTo(asked.turnId), answer, asked.turnId);
          // A typed press stores its own answer (the host's `saveTypedAnswer`). A spoken answer is stored only while the job is still
          // Dan's: one he stopped, one a newer turn replaced and one whose grant ended (the signal covers all three) has no answer to keep.
          if (answer.trim() && run.isCurrent() && !run.signal.aborted) {
            // A replay can supply a prior receipt without dispatching a new insert.
            if (settlement.itemizedBooking) bookings.incomplete(asked.messageId);
            // A typed answer reaches the model only once the host has stored it.
            const epoch = turnEpochs.get(asked.turnId);
            replies.answered(epoch, answer, asked.typed ? () => Promise.resolve(true)
              : () => storeAnswer(asked, answer, settlement.itemizedBooking, run.replyStopped),
            settlement.verifiedAction, asked.delegationId,
            !asked.typed && epoch !== undefined && asked.delegationId && settlement.output.ok === true
              ? transcripts.get(epoch)?.inputEnd(asked.delegationId) : undefined);
            if (settlement.itemizedBooking && epoch !== undefined && asked.delegationId) {
              replies.bookingReadback(epoch, { delegationId: asked.delegationId });
            }
          }
        }
      }
      // The result goes back under the provider's own identity.
      return rekeyed && settlement.kind === 'output' ? { ...settlement, identity: voiceToolIdentity(asked) } : settlement;
    },
    arrive: run => askExecutor.arrive?.(run),
  };
  // Dan's words are read per provider session: each counts its timeline from zero and names its own delegations.
  const transcripts = new Map<number, LiveSpokenWords>();
  const wordsIn = (epoch: number): LiveSpokenWords => {
    let words = transcripts.get(epoch);
    if (!words) {
      transcripts.set(epoch, words = createLiveSpokenWords({
        stop: {
          clock: speech.clock, onStop: () => context.spokenStop(epoch), saidElsewhere: context.saidElsewhere,
          onUnclear: () => context.unclearStop(epoch),
        },
      }));
    }
    return words;
  };
  context.signal.addEventListener('abort', () => { for (const words of transcripts.values()) words.end(); }, { once: true });
  const makeCues = (epoch: number) => createLiveSpeechCues(wordsIn(epoch), () => {
    const origin = context.windowsOrigin?.();
    return { origin, mail: context.mail?.(), motion: origin ? scrollMotionAtCue(request, origin) : undefined };
  });
  const cues = new Map<number, ReturnType<typeof makeCues>>();
  const cuesIn = (epoch: number) => {
    let current = cues.get(epoch);
    if (!current) cues.set(epoch, current = makeCues(epoch));
    return current;
  };
  // Messages, Dan's and Jarvis's, are written one after another and never on the audio path: the model gets a result as soon as the
  // executor settles. A delegated request the call has not stored yet waits for them, so History keeps the order of the call.
  let writes: Promise<unknown> = Promise.resolve();
  const failureName = (error: unknown) => (error instanceof Error ? error.name.replace(/[^A-Za-z0-9_]/gu, '').slice(0, 60) || 'Error' : 'unknown');
  // The PI row belongs to the delegation. A lost acknowledgement must never turn the same answer into a speech row.
  // Only retry storage, under the same guarded key. Neither a receipt nor a transcript says what Dan heard.
  const answered = new Map<string, Promise<boolean>>();
  const storeAnswer = (asked: VoiceToolRequest, text: string, itemizedBooking?: true, stopped?: () => boolean, closing = false): Promise<boolean> => {
    const earlier = answered.get(asked.turnId);
    if (earlier) return earlier;
    const save = async () => {
      // This exact PI answer can already be in the deliberate close drain while an
      // earlier transcript is writing. Recheck its authority when it reaches the queue head.
      if (asked.sessionId !== context.grant.jarvisSessionId ||
          (itemizedBooking ? !context.canRetryBookingAnswer(stopped) : context.signal.aborted)) {
        app.log.warn({ outcome: 'grant_ended' }, 'voice.live_entry.answer_stored');
        return false;
      }
      const input = {
        sessionId: asked.sessionId,
        role: 'jarvis' as const,
        text,
        model: LIVE_ANSWER_MODEL,
        replyToTurnId: asked.messageId,
        sourceItemId: answerKey(asked.turnId),
      };
      try {
        const message = await context.store.addMessage(input).catch(error => {
          if (itemizedBooking ? !context.canRetryBookingAnswer(stopped) : context.signal.aborted) throw error;
          // The same store operation returns the original row if the first insert landed. Never search History by text.
          return context.store.addMessage(input);
        });
        if (!message || message.role !== input.role || message.sessionId !== input.sessionId ||
            message.replyToTurnId !== input.replyToTurnId || message.model !== input.model || message.text !== input.text) {
          throw new Error('live_trial_answer_not_stored');
        }
        history.stored('jarvis', answerTo(asked.turnId), message.id);
        app.log.info({ outcome: 'stored' }, 'voice.live_entry.answer_stored');
        app.nowEventHub.publish({ type: 'refresh' });
        return true;
      } catch (error) {
        app.log.warn({ outcome: 'failed', failure: failureName(error) }, 'voice.live_entry.answer_stored');
        return false;
      }
    };
    // At End the request is already stored. Admit its exact answer synchronously into the bounded drain.
    const write = closing ? save() : writes.then(save);
    answered.set(asked.turnId, write);
    writes = write;
    return write;
  };
  // The model's own speech, as the provider transcribed it. It is written even as the grant ends (`allowEndedSession`): it was said
  // during the call, and storing it starts no work. Text only: nothing is pushed, and no PI turn or action follows from it.
  let speechMessages = 0;
  const storeSpeech = (said: LiveSpeech): void => {
    speechMessages += 1;
    const sequence = speechMessages;
    if (sequence > MAX_LIVE_SPEECH_MESSAGES) {
      if (sequence === MAX_LIVE_SPEECH_MESSAGES + 1) app.log.warn({ outcome: 'limit' }, 'voice.live_entry.speech_stored');
      return;
    }
    writes = writes.then(async () => {
      // A matched readback belongs to the PI write even when storage is disabled or its outcome is unknown.
      if (said.voices) {
        const stored = await said.voices;
        app.log.info({ outcome: stored ? 'voiced_answer' : 'answer_unconfirmed',
          ...(stored && said.transcriptGapMs !== undefined ? { scope: context.scope, transcriptGapMs: said.transcriptGapMs } : {}) }, 'voice.live_entry.speech_stored');
        return;
      }
      try {
        const message = await context.store.addMessage({
          sessionId: context.grant.jarvisSessionId,
          role: 'jarvis',
          text: said.text,
          model: speech.deployment,
          sourceItemId: said.source + createHash('sha256').update(`${context.grant.grantId}:${sequence}`).digest('hex'),
          allowEndedSession: true,
          ...(said.interrupted ? { interrupted: true } : {}),
        });
        if (!message) throw new Error('live_trial_speech_not_stored');
        app.log.info({ outcome: 'stored' }, 'voice.live_entry.speech_stored');
        app.nowEventHub.publish({ type: 'refresh' });
      } catch (error) {
        app.log.warn({ outcome: 'failed', failure: failureName(error) }, 'voice.live_entry.speech_stored');
      }
    });
  };
  // Dan's own speech, as the provider transcribed it, whether or not it asks for anything. It is stored as his words and nothing
  // else: no PI turn, action or push follows from it. Resolves with the message id, or nothing when it could not be stored.
  let heardMessages = 0;
  const storeHeard = (text: string): Promise<string | undefined> => {
    heardMessages += 1;
    const sequence = heardMessages;
    if (sequence > MAX_LIVE_SPEECH_MESSAGES) {
      if (sequence === MAX_LIVE_SPEECH_MESSAGES + 1) app.log.warn({ outcome: 'limit', stage: 'heard' }, 'voice.live_entry.speech_stored');
      return Promise.resolve(undefined);
    }
    const write = writes.then(async () => {
      try {
        const message = await context.store.addMessage({
          sessionId: context.grant.jarvisSessionId,
          role: 'dan',
          text,
          model: null,
          sourceItemId: `live-spoken:${createHash('sha256').update(`${context.grant.grantId}:heard:${sequence}`).digest('hex')}`,
          allowEndedSession: true,
        });
        if (!message) throw new Error('live_trial_heard_not_stored');
        app.log.info({ outcome: 'stored', stage: 'heard' }, 'voice.live_entry.speech_stored');
        app.nowEventHub.publish({ type: 'refresh' });
        return message.id;
      } catch (error) {
        app.log.warn({ outcome: 'failed', stage: 'heard', failure: failureName(error) }, 'voice.live_entry.speech_stored');
        return undefined;
      }
    });
    writes = write;
    return write;
  };
  const replies = createLiveSpokenHistory({ clock: speech.clock, emit: storeSpeech, heard: storeHeard, bookingState: bookings.snapshot });
  context.signal.addEventListener('abort', () => { replies.end(); }, { once: true });
  if (context.signal.aborted) replies.end();
  // One stored message per delegation: a second call of the same utterance, or a concurrent one, shares the first write.
  const spoken = new Map<string, Promise<SpokenRequest>>();
  const storeSpoken = (epoch: number, delegationId: string, text: string): Promise<SpokenRequest> => {
    const turnId = liveTurnId(epoch, delegationId);
    const view = context.acceptRequest();
    // When History already takes these words in a message of Dan's, that message is the request: never a second copy.
    const span = wordsIn(epoch).window(delegationId);
    const claimed = span && replies.claim(epoch, span.from, span.until);
    const pending = (async (): Promise<SpokenRequest> => {
      const held = await claimed?.stored;
      if (claimed && held !== undefined) {
        context.signal.throwIfAborted();
        context.anchorRequest(held, view);
        // Saved apart before the sentence was whole, the message holds only a part of the request: quote the request.
        savedWords.set(held, claimed.text.includes(text) ? claimed.text : text);
        return { text, messageId: held };
      }
      await writes;
      const message = await context.store.addMessage({
        sessionId: context.grant.jarvisSessionId,
        role: 'dan',
        text,
        model: null,
        sourceItemId: `live-spoken:${createHash('sha256').update(`${context.grant.grantId}:${epoch}:${delegationId}`).digest('hex')}`,
        signal: context.signal,
      });
      if (!message) throw new Error('live_trial_spoken_not_stored');
      context.anchorRequest(message.id, view);
      return { text, messageId: message.id };
    })();
    spoken.set(turnId, pending);
    pending.catch(() => { if (spoken.get(turnId) === pending) spoken.delete(turnId); });
    return pending;
  };
  // What Dan shares: the model's own observations and any "when X, do Y" he asked for, on one lifecycle with the call. The grant ending
  // ends every watch, and nothing more is accepted.
  const sharedView = createLiveSharedView({
    request,
    origin: () => context.windowsOrigin?.(),
    sharing: context.sharing,
  });
  context.signal.addEventListener('abort', () => { sharedView.end(); }, { once: true });
  if (context.signal.aborted) sharedView.end();
  // What the call showed of it, as counts and fixed words only (`live-share-diagnostics.ts`); it observes and decides nothing.
  const diagnostics = createLiveShareDiagnostics({ log: app.log, now: () => performance.now(), sharing: context.sharing });
  return {
    executor,
    sideTools: epoch => sharedView.sideTools(epoch).map(tool => diagnostics.tool(tool, epoch)),
    // The share record the tools judge by is updated first, so nothing logged can delay a stop or a switch.
    onLifecycle: event => { sharedView.lifecycle(event); replies.lifecycle(event); diagnostics.lifecycle(event); },
    // Only a dispatched lookup reaches this, with its own identity and the epoch it was asked in. The PI turn is keyed as the executor
    // was given it: a model's ask by its turn (above), a typed lookup by its call id.
    stopRunningWork: (identity, tool, epoch) => {
      if (tool !== VOICE_TOOL_ASK_JARVIS) return;
      piTurns.cancel(identity.delegationId === undefined ? identity.callId : liveTurnId(epoch, identity.delegationId));
    },
    observeProvider: (event, epoch) => { wordsIn(epoch).observe(event); cuesIn(epoch).observe(event); replies.observe(event, epoch); diagnostics.provider(event, epoch); },
    stopPending: () => { sharedView.conditions.stopAll(); },
    flushSpokenStop: () => { for (const words of transcripts.values()) words.flushStop(); },
    cutHeard: () => { for (const words of transcripts.values()) words.cutHeard(); },
    saysStop: () => [...transcripts.values()].some(words => words.saysStop()),
    captureBookingAnswers() {
      for (const run of activeAsks) {
        if (!run.isCurrent() || run.signal.aborted || run.replyStopped?.()) continue;
        const asked = run.request;
        const text = piTurns.bookingAtEnd(asked.messageId, asked.delegationId === undefined ? asked.callId : asked.turnId);
        if (!text) continue;
        if (asked.typed) void run.keepTypedBooking?.(text);
        else void storeAnswer(asked, text, true, run.replyStopped, true);
      }
    },
    pendingAnswers: () => [...answered.values()],
    cutOffSpeech: () => replies.cut().then(() => writes),
    historyWritten: everything => {
      if (everything) replies.flush();
      return writes;
    },
    spokenRequest: (epoch, delegationId) => {
      const turnId = liveTurnId(epoch, delegationId);
      return spoken.get(turnId)?.then(
        words => ({ messageId: words.messageId, answerKey: answerKey(turnId), answered: answered.get(turnId) }),
        () => undefined);
    },
    // A typed message follows what was said before it.
    beforeTypedSave: () => { replies.flush(); return writes; },
    typedAnswerStored: (turnId, messageId) => { history.stored('jarvis', answerTo(turnId), messageId); },
    typedMessageSent: epoch => {
      const sent = wordsIn(epoch).typedMessageSent();
      const lag = sent.audioLagMs;
      app.log.info({ outcome: lag === undefined ? 'no_audio' : 'audio', epoch, ...(lag === undefined ? {} : { lagMs: lag }) }, 'voice.live_entry.typed_boundary');
      return sent;
    },
    typedAnswerHandedOff: (epoch, eventId, itemizedBooking) => {
      wordsIn(epoch).typedAnswerHandedOff(eventId);
      if (itemizedBooking) replies.bookingReadback(epoch, { eventId });
    },
    resolveOwnerWords: async call => {
      const { delegationId } = call.identity;
      const turnId = liveTurnId(call.epoch, delegationId);
      turnEpochs.set(turnId, call.epoch);
      if (wordsIn(call.epoch).onlyTypedAnswer(delegationId)) {
        app.log.info({ outcome: 'refused', epoch: call.epoch }, 'voice.live_entry.typed_delegation');
        return { kind: 'typed_answer' };
      }
      const stored = spoken.get(turnId);
      let words: SpokenRequest;
      if (stored) words = await stored;
      else {
        // A "Stop" still being waited out is decided first, so nothing it covers is dispatched.
        const waiting = wordsIn(call.epoch).pendingStop();
        if (waiting) await waiting;
        // A delegation can precede the end of the sentence. Include its already received continuation
        // before storing the request and choosing a control, just as for PI. Live emits no turn-final event.
        const finish = call.tool === VOICE_TOOL_ASK_JARVIS || call.tool === VOICE_TOOL_CONTROL_WINDOWS;
        const heard = wordsIn(call.epoch).read(delegationId, finish);
        if (heard.status === 'stopped') return { kind: 'stopped' };
        if (heard.status === 'no_transcript') return { kind: 'unavailable', recognitionDown: true };
        if (heard.status === 'uncorrelated') return { kind: 'uncorrelated' };
        if (heard.status === 'taken') return { kind: 'taken', by: heard.by };
        // A control can be handed on to PI, so what Dan says while it runs is kept for the next request too.
        if (finish) wordsIn(call.epoch).workStarted(delegationId);
        if (call.tool === VOICE_TOOL_ASK_JARVIS) {
          const left = wordsIn(call.epoch).earlier(delegationId);
          if (left.length) earlierWords.set(turnId, left);
        }
        words = await storeSpoken(call.epoch, delegationId, heard.text);
      }
      // Where Dan was as his words arrived, as the host verified it (`windowsOrigin` getter; a revoked tab grant is gone); none when it
      // could not be verified, so the executor marks the call `windowsScopeUnbound`. Never the client's own words.
      const cue = cuesIn(call.epoch).at(delegationId);
      const windowsOrigin = cue ? cue.origin && context.windowsOrigin?.(cue.origin) : context.windowsOrigin?.();
      const expectedMotion = windowsOrigin ? cue?.motion : undefined;
      return {
        kind: 'final',
        words: {
          turnId, text: words.text, messageId: words.messageId, sessionId: context.grant.jarvisSessionId, carPlay: false, typed: false,
          wholeWords: () => wordsIn(call.epoch).readOn(delegationId),
          ...(windowsOrigin ? { windowsOrigin } : {}),
          ...(cue?.mail ? { mail: cue.mail } : {}),
          ...(expectedMotion !== undefined ? { expectedMotion } : {}),
        },
      };
    },
  };
}

export function createLiveTrialModule(options: LiveTrialModuleOptions): BackendModule {
  return {
    id: LIVE_TRIAL_MODULE_ID,
    tools: [],
    registerRoutes: async (app, pluginOptions) => {
      // Like Realtime's "PI is not set up" refusal, but before any call can start: there is no work to run, so there is no route.
      if (!app.piAgent) {
        app.log.warn({ failure: 'pi_unavailable' }, 'voice.live_entry.failed');
        return;
      }
      // The same Voice instructions and tools Realtime builds: `control_windows` only for a call whose first offer named a verified Windows
      // origin, and the model is told either way what this surface can control.
      const work = (windows: boolean, pcAppsAvailable = false) => ({
        instructions: buildRealtimeInstructions({ language: 'en', windowsControlAvailable: windows, pcAppsAvailable }),
        tools: [...(buildRealtimeTools({ windowsControlAvailable: windows, pcAppsAvailable }) as unknown as readonly LiveTrialFunctionTool[]), ...LIVE_SHARED_VIEW_TOOLS],
      });
      const withoutWindows = work(false);
      const withWindows = work(true);
      const withPcApps = work(true, true);
      const configFor = ({ tools }: ReturnType<typeof work>, text: string, live: VoiceLiveOverrides = {}) => createLiveTrialSessionConfig({
        liveDeployment: options.trial.deployment,
        instructions: text,
        ...(live.voice === undefined ? {} : { voice: live.voice }),
        backend: {
          deployment: options.trial.backendDeployment,
          instructions: text,
          tools,
          ...(live.reasoningEffort === undefined ? {} : { reasoningEffort: live.reasoningEffort }),
          ...(live.verbosity === undefined ? {} : { verbosity: live.verbosity }),
        },
      });
      // Built once here as well, so a wrong deployment name or tool still fails at start-up, as it did before the body was read per call.
      for (const variant of [withoutWindows, withWindows, withPcApps]) configFor(variant, variant.instructions);
      // One session body per call, read when Dan's first offer arrives, so an edit to his shared-view Instructions applies to the next call. A blank
      // one (he removed it) drops only the text: the two tools stay, because a share can still be reported on and a watch still registered.
      const sessionBody = async (_grant: unknown, call: { readonly windows: boolean; readonly origin?: WindowsTurnOrigin }) => {
        let shared: string = defaultSettings.voice.sharedViewInstruction;
        if (app.settingsStore) {
          try { shared = (await readSettings(app.settingsStore)).voice.sharedViewInstruction; } catch {
            app.log.warn({ failure: 'shared_view_instruction_unreadable' }, 'voice.live_entry.failed');
          }
        }
        const live = await readLivePreferences(app);
        const pcApps = call.origin !== undefined && app.workspaceCommands.desktopPc.opensAppsFor(call.origin);
        const variant = !call.windows ? withoutWindows : pcApps ? withPcApps : withWindows;
        const text = [variant.instructions, LIVE_LANGUAGE_CONTINUITY_INSTRUCTION, shared.trim()].filter(Boolean).join('\n\n');
        return configFor(variant, text, live)();
      };
      const entry = createLiveEntryModule({
        enabled: true,
        ports: options.ports,
        sessionConfig: sessionBody,
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.bounds ? { bounds: options.bounds } : {}),
        ...(options.vision ? { vision: options.vision } : {}),
        bind: context => bindLiveWork(app, context, { deployment: options.trial.deployment, clock: options.clock ?? systemLiveClock }),
        // The database-backed usage store records each call's provider-reported seconds and closure (migration 0158); absent without a database.
        ...(app.usageStore ? { usage: app.usageStore } : {}),
      });
      await entry.registerRoutes(app, pluginOptions);
      // Settings report Live as selectable only once its call route exists; a missing PI agent returned above.
      app.liveVoiceAvailability.options = () => offeredBackendOptions(app, options.trial.backendDeployment);
      app.liveVoiceAvailability.enabled = true;
    },
  };
}
