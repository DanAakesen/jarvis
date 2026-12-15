import type { ConversationLanguage } from '../core/conversation-store.js';
import type { OwnerGreetingContinuity, VoiceStartupGreetingPlan } from '../pi/greeting-continuity.js';

export interface VoiceStartupGreetingController {
  /** Called immediately when GPT-Live emits `session.started`. Never blocks or introduces artificial delay. */
  onSessionStarted(sessionId?: string): void;
  /** Cancels any undelivered startup greeting (owner spoke, delegated, upstream already spoke, or session closed). */
  cancel(): void;
}

/**
 * Coordinates one protocol-compliant opening commentary (`session.commentary.append` with `delegation_id: null`)
 * when backend Voice startup greeting is enabled alongside the live Foundry `jarvis-pi-live` instruction contract.
 * Starts the bounded local SQL briefing read in parallel with session setup so `session.started` adds zero delay,
 * and skips delivery if GPT-Live already started speaking or Dan already spoke/delegated.
 */
export function createVoiceStartupGreeting(options: {
  readonly enabled: boolean;
  readonly continuity?: Pick<OwnerGreetingContinuity, 'prepareVoiceStartupGreeting'> | undefined;
  readonly language: ConversationLanguage;
  readonly carPlay?: boolean | undefined;
  readonly signal: AbortSignal;
  readonly canSpeak: () => boolean;
  readonly speak: (text: string) => void;
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
}): VoiceStartupGreetingController {
  if (!options.enabled || !options.continuity) {
    return { onSessionStarted: () => {}, cancel: () => {} };
  }

  const readController = new AbortController();
  const abortRead = () => readController.abort();
  options.signal.addEventListener('abort', abortRead, { once: true });

  let cancelled = false;
  let ready = false;
  let delivered = false;
  let readySessionId: string | undefined;
  let resolvedPlan: VoiceStartupGreetingPlan | null = null;

  const tryDeliver = () => {
    if (cancelled || delivered || !ready || !resolvedPlan || options.signal.aborted) return;
    if (!options.canSpeak()) {
      cancelled = true;
      return;
    }
    delivered = true;
    const plan = resolvedPlan;
    options.speak(plan.text);
    plan.markDelivered(readySessionId);
    options.log?.('voice.startup_greeting_sent', {
      language: options.language,
      freshness: plan.freshness,
      deduped: plan.deduped,
      spokenItemCount: plan.spokenItemCount,
    });
  };

  void options.continuity.prepareVoiceStartupGreeting({
    language: options.language,
    carPlay: options.carPlay,
    signal: readController.signal,
  }).then((plan) => {
    if (cancelled || options.signal.aborted) return;
    resolvedPlan = plan;
    tryDeliver();
  }).catch(() => {
    // Startup greeting is strictly best-effort and never breaks a Voice session.
  });

  return {
    onSessionStarted(sessionId) {
      if (cancelled || delivered || options.signal.aborted) return;
      ready = true;
      readySessionId = sessionId;
      tryDeliver();
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      readController.abort();
      options.signal.removeEventListener('abort', abortRead);
    },
  };
}
