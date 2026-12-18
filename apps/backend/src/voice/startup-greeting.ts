import type { ConversationLanguage } from '../core/conversation-store.js';
import type { OwnerGreetingContinuity, SpokenGreetingBrief, VoiceStartupGreetingPlan } from '../pi/greeting-continuity.js';

export interface VoiceStartupGreetingDelivery {
  /** What the opening rendered, as the transcript recorded it (possibly cut short when terminal is cancelled). */
  readonly text: string;
  readonly sources: readonly string[];
  readonly spokenItemCount: number;
  readonly terminal: 'completed' | 'cancelled';
}

export interface VoiceStartupGreetingController {
  /** Called immediately when GPT-Realtime 2.1 confirms `session.updated`. Never blocks or introduces artificial delay. */
  onSessionStarted(sessionId?: string): void;
  /** Stops an unsent startup read when output begins, preserving any sent plan awaiting rendered transcript evidence. */
  cancelPendingSend(): void;
  /** Cancels both unsent reads and any unrendered startup greeting because Dan started speaking or invoked a tool. */
  onOwnerInput(): void;
  /**
   * Confirms startup greeting delivery using actual rendered direct Voice transcript evidence.
   * Returns true if this rendered output satisfied a pending startup greeting.
   */
  onRenderedSpeech(sessionId: string, renderedText: string, terminal: 'completed' | 'cancelled'): boolean;
  /** Cancels everything on session close or abort. */
  cancel(): void;
}

/**
 * Coordinates one opening spoken greeting when backend Voice startup greeting is enabled on GPT-Realtime 2.1.
 * Starts the bounded local SQL briefing read in parallel with session setup so `session.updated` adds zero delay,
 * skips delivery if Realtime already started speaking or Dan already spoke, and records continuity only
 * after actual rendered direct Voice transcript evidence arrives.
 */
export function createVoiceStartupGreeting(options: {
  readonly enabled: boolean;
  readonly continuity?: Pick<OwnerGreetingContinuity, 'prepareVoiceStartupGreeting'> | undefined;
  readonly language: ConversationLanguage;
  readonly carPlay?: boolean | (() => boolean) | undefined;
  readonly signal: AbortSignal;
  readonly canSpeak: () => boolean;
  /** Sends commentary upstream and returns true only if all frames were accepted for transmission. */
  readonly speak: (text: string, brief?: SpokenGreetingBrief) => boolean;
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
  /** Told once what the opening actually said and where it came from, after its rendered transcript arrived. */
  readonly onDelivered?: (delivery: VoiceStartupGreetingDelivery) => void;
}): VoiceStartupGreetingController {
  if (!options.enabled || !options.continuity) {
    return {
      onSessionStarted: () => {},
      cancelPendingSend: () => {},
      onOwnerInput: () => {},
      onRenderedSpeech: () => false,
      cancel: () => {},
    };
  }

  const readController = new AbortController();
  const abortRead = () => readController.abort();
  options.signal.addEventListener('abort', abortRead, { once: true });

  const readCarPlay = (): boolean => (
    typeof options.carPlay === 'function' ? options.carPlay() : Boolean(options.carPlay)
  );

  let sendCancelled = false;
  let ready = false;
  let sent = false;
  let resolvedPlan: VoiceStartupGreetingPlan | null = null;
  let awaitingRenderPlan: VoiceStartupGreetingPlan | null = null;

  const stopRead = () => {
    readController.abort();
    options.signal.removeEventListener('abort', abortRead);
  };

  const tryDeliver = () => {
    if (sendCancelled || sent || !ready || !resolvedPlan || options.signal.aborted) return;
    if (!options.canSpeak()) {
      sendCancelled = true;
      return;
    }
    const plan = resolvedPlan;
    const text = readCarPlay() ? plan.carPlayText : plan.text;
    const brief = readCarPlay() ? plan.carPlayBrief : plan.brief;
    if (!text.trim()) {
      sendCancelled = true;
      return;
    }
    sent = true;
    const accepted = brief ? options.speak(text, brief) : options.speak(text);
    if (!accepted) {
      options.log?.('voice.startup_greeting_send_failed', {
        language: options.language,
        freshness: plan.freshness,
        deduped: plan.deduped,
      });
      return;
    }
    awaitingRenderPlan = plan;
    options.log?.('voice.startup_greeting_sent', {
      language: options.language,
      freshness: plan.freshness,
      deduped: plan.deduped,
      spokenItemCount: plan.spokenItemCount,
    });
  };

  void options.continuity.prepareVoiceStartupGreeting({
    language: options.language,
    carPlay: readCarPlay(),
    signal: readController.signal,
  }).then((plan) => {
    if (sendCancelled || options.signal.aborted) return;
    resolvedPlan = plan;
    tryDeliver();
  }).catch(() => {
    // Startup greeting is strictly best-effort and never breaks a Voice session.
  });

  return {
    onSessionStarted() {
      if (sendCancelled || sent || options.signal.aborted) return;
      ready = true;
      tryDeliver();
    },
    cancelPendingSend() {
      if (sendCancelled) return;
      sendCancelled = true;
      stopRead();
    },
    onOwnerInput() {
      sendCancelled = true;
      awaitingRenderPlan = null;
      stopRead();
    },
    onRenderedSpeech(sessionId, renderedText, terminal) {
      const plan = awaitingRenderPlan;
      if (!plan) return false;
      awaitingRenderPlan = null;
      const trimmed = renderedText.trim();
      if (!trimmed) return false;
      const evidence = plan.confirmRendered(sessionId, trimmed);
      // Only what the rendered words carry is attributed; the plan's own sources are what was intended, not what was said.
      const sources = evidence ? evidence.sources : [];
      const spokenItemCount = evidence ? evidence.spokenItemCount : 0;
      options.onDelivered?.({ text: trimmed, sources, spokenItemCount, terminal });
      options.log?.('voice.startup_greeting_rendered', {
        language: options.language,
        terminal,
        freshness: plan.freshness,
        deduped: plan.deduped,
        spokenItemCount,
        textLength: trimmed.length,
      });
      return true;
    },
    cancel() {
      sendCancelled = true;
      awaitingRenderPlan = null;
      stopRead();
    },
  };
}
