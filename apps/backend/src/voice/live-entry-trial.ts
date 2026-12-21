import { createHash } from 'node:crypto';
import type { BackendModule } from '../modules.js';
import { createLiveEntryModule, LIVE_ENTRY_MODULE_ID, type LiveEntryBindContext, type LiveEntryBindings } from './live-entry.js';
import { createLiveFoundryTrialPorts, type LiveFoundryTrialPorts } from './live-foundry-trial.js';
import { createLiveSpokenWords } from './live-spoken-words.js';
import { createLiveTrialSessionConfig, type LiveTrialFunctionTool } from './live-trial-config.js';
import type { LiveBounds, LiveClock } from './live-webrtc.js';
import { createPiVoiceTurns, type PiVoiceAgent } from './pi-voice.js';
import { buildRealtimeInstructions, buildRealtimeTools, foundryRealtimeEndpoint } from './realtime-protocol.js';
import { VOICE_TOOL_ASK_JARVIS, type VoiceToolIdentity } from './tool-contract.js';
import { createVoiceToolExecutor } from './tool-execution.js';
import { createWindowsVoiceControlTiming } from './windows-control-timing.js';

/*
 * TRIAL ONLY: the application entry for ONE Live 1.2 call, and the only place that puts the Live host (`live-entry.ts`) on the
 * running backend. `index.ts` mounts it only when `JARVIS_LIVE_TRIAL_DEPLOYMENT` and `JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT` are both
 * set (config.ts) next to the Foundry project endpoint and credential; without them the backend has no `/voice/live` route. The
 * ordinary Realtime `/voice` route, its deployment and its settings are neither read nor changed.
 *
 * It adds no executor, store, auth, registry or translation layer. Per grant it builds the SAME work the Realtime relay builds:
 * `createPiVoiceTurns` over the app's own PI agent and `createVoiceToolExecutor` over the app's own tool surface, on the
 * authenticated request of the socket that opened the call (its owner, owner session and scope). Dan's typed Send is stored by
 * the app's conversation store (verified owner text) and reaches that executor through the broker; a Stop of that lookup cancels
 * exactly one PI turn, keyed `delegationId ?? callId` as the executor keys it, and never every turn (no global cancel).
 *
 * What is NOT here, and is therefore refused or absent rather than guessed:
 *  - A correction of a running Live lookup: the request carries no Live origin, so one is refused `origin_mismatch` and Dan's words
 *    are kept for him.
 *  - `control_windows` and `navigate_jarvis_ui`: the session offers `ask_jarvis` only, as `buildRealtimeTools({})` does without its
 *    Windows and navigation flags. iPhone vision, the proactive context and the earlier-voice context are not wired (no-ops).
 *  - A Windows origin on a SPOKEN request. It gets none, so the executor marks it `windowsScopeUnbound` (the calendar and the rest of
 *    the ask answer as on any call; a request to act on a Windows tab or screen does not).
 *
 * A SPOKEN `ask_jarvis`. In Live the audio goes from the device straight to Foundry and the backend never hears it, so Dan's words are
 * the provider's own input transcript read from the call's sideband (`live-spoken-words.ts`, rule G1) and nothing else; the model's
 * paraphrase of the request is never used. The words are stored once as Dan's message (the shared `addMessage`, as Realtime does),
 * pinned to the stop in view, and reach the same executor with that message id. With no transcript on the session the model is
 * told speech recognition is unavailable; with no words attributable to the delegation, to repeat. Typed Send is unchanged.
 * Joins stay off and Realtime stays separate. The Foundry credential scope is the one Microsoft Learn names for GPT-Live
 * (`https://cognitiveservices.azure.com/.default`), not Realtime's; it, the endpoint shape (T1, T2), the account host derived from
 * the project endpoint and the transcript rule are unverified against a live service.
 */

export const LIVE_TRIAL_MODULE_ID = LIVE_ENTRY_MODULE_ID;

export interface LiveTrialSettings {
  /** `session.model`: the Live deployment name. */
  readonly deployment: string;
  /** `delegation.responses.model`: the Responses deployment that answers tool turns. */
  readonly backendDeployment: string;
}

export interface LiveTrialModuleOptions {
  readonly trial: LiveTrialSettings;
  readonly ports: LiveFoundryTrialPorts;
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

/** One grant's work: the app's own PI turns and tool executor for the authenticated request that opened the call. */
function bindLiveWork(app: LiveTrialApp, context: LiveEntryBindContext): LiveEntryBindings {
  const { request } = context;
  const piAgent = app.piAgent as PiVoiceAgent | null;
  // Neither is ever missing on the real route; without them there is no owner session to act for, so the call fails before it starts.
  if (!request || !piAgent) throw new Error('live_trial_work_unavailable');
  const piTurns = createPiVoiceTurns({
    agent: piAgent,
    now: () => performance.now(),
    signal: context.signal,
    speak: () => undefined,
    busy: () => undefined,
    log: turn => { app.log.info({ ...turn, channel: 'voice' }, 'voice.pi_turn'); },
  });
  const executor = createVoiceToolExecutor({
    app,
    request,
    log: app.log,
    clock: { now: () => performance.now() },
    language: 'en',
    sessionSignal: context.signal,
    ownerId: context.ownerObjectId,
    ownerSessionId: request.ownerSession?.id,
    uiNavSessionId: context.grant.jarvisSessionId,
    voiceScope: context.scope,
    piTurns,
    windowsControlTiming: createWindowsVoiceControlTiming({ enabled: false, now: () => performance.now(), sendClient: () => undefined, log: app.log }),
    iphoneVision: undefined,
    captureWindowsScreen: () => undefined,
    getActiveUiNavSession: () => undefined,
    emitToolState: () => undefined,
    refreshProactiveContext: () => Promise.resolve(undefined),
    formatVoiceConversationContext: () => undefined,
  });
  const transcript = createLiveSpokenWords();
  // One stored message per delegation: a second call of the same utterance, or a concurrent one, shares the first write.
  const spoken = new Map<string, Promise<SpokenRequest>>();
  const storeSpoken = (delegationId: string, text: string): Promise<SpokenRequest> => {
    const view = context.acceptRequest();
    const pending = (async (): Promise<SpokenRequest> => {
      const message = await context.store.addMessage({
        sessionId: context.grant.jarvisSessionId,
        role: 'dan',
        text,
        model: null,
        sourceItemId: `live-spoken:${createHash('sha256').update(`${context.grant.grantId}:${delegationId}`).digest('hex')}`,
        signal: context.signal,
      });
      if (!message) throw new Error('live_trial_spoken_not_stored');
      context.anchorRequest(message.id, view);
      return { text, messageId: message.id };
    })();
    spoken.set(delegationId, pending);
    pending.catch(() => { if (spoken.get(delegationId) === pending) spoken.delete(delegationId); });
    return pending;
  };
  return {
    executor,
    // Only a dispatched lookup reaches this, with its own identity. The PI turn is keyed as the executor keys it.
    stopRunningWork: (identity: VoiceToolIdentity, tool: string) => {
      if (tool === VOICE_TOOL_ASK_JARVIS) piTurns.cancel(identity.delegationId ?? identity.callId);
    },
    observeProvider: event => { transcript.observe(event); },
    resolveOwnerWords: async call => {
      const { delegationId } = call.identity;
      const stored = spoken.get(delegationId);
      let words: SpokenRequest;
      if (stored) words = await stored;
      else {
        const heard = transcript.read(delegationId);
        if (heard.status === 'no_transcript') return { kind: 'unavailable', recognitionDown: true };
        if (heard.status === 'uncorrelated') return { kind: 'uncorrelated' };
        words = await storeSpoken(delegationId, heard.text);
      }
      return {
        kind: 'final',
        // No `windowsOrigin`: nothing here can verify a Windows tab for speech, so the executor marks the call `windowsScopeUnbound`.
        words: { turnId: `live-turn:${delegationId}`, text: words.text, messageId: words.messageId, sessionId: context.grant.jarvisSessionId, carPlay: false, typed: false },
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
      const instructions = buildRealtimeInstructions({ language: 'en' });
      const entry = createLiveEntryModule({
        enabled: true,
        ports: options.ports,
        sessionConfig: createLiveTrialSessionConfig({
          liveDeployment: options.trial.deployment,
          instructions,
          backend: { deployment: options.trial.backendDeployment, instructions, tools: buildRealtimeTools({}) as unknown as readonly LiveTrialFunctionTool[] },
        }),
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.bounds ? { bounds: options.bounds } : {}),
        bind: context => bindLiveWork(app, context),
        // The database-backed usage store records each call's provider-reported seconds and closure (migration 0158); absent without a database.
        ...(app.usageStore ? { usage: app.usageStore } : {}),
      });
      await entry.registerRoutes(app, pluginOptions);
    },
  };
}
