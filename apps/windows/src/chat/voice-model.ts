import { isLegacyVoiceVersionRefusal, isVoiceSettings, normalizeVoiceProfile, voiceModelAvailable, type VoiceModel } from "../ui/voice-settings.ts";

/**
 * Which Voice model this device's calls use. The server's per-device Voice profile is the only authority (Settings → Voice writes it, every Voice press reads it): nothing is kept on
 * this PC, so a relaunch reads the same answer again. `offered: false` is a server that answers the version 3 read with the legacy "unsupported version" refusal or lists no Voice
 * model: there every call is Realtime and says so ("Realtime 2.1 (available choice)").
 */
export type VoiceModelChoice = { offered: false } | { offered: true; model: VoiceModel; liveAvailable: boolean };

export function voiceModelChoice(profile: unknown): VoiceModelChoice | null {
  const normalized = normalizeVoiceProfile(profile);
  if (!isVoiceSettings(normalized)) return null;
  if (normalized.voiceModel === undefined) return { offered: false };
  return { offered: true, model: normalized.voiceModel, liveAvailable: voiceModelAvailable(normalized, "live") };
}

/** One answer to the version 3 read. Only the legacy refusal means an older server; any other refusal or odd answer is "not confirmed", never a guess. */
export function voiceModelChoiceFromRead(answer: unknown): VoiceModelChoice | null {
  return isLegacyVoiceVersionRefusal(answer) ? { offered: false } : voiceModelChoice(answer);
}

export const voiceModelMessages = Object.freeze({
  unknown: "Could not check which Voice model this device uses. Nothing started. Try again.",
  noLiveHost: "This device uses Live 1.2, but this Windows app cannot start Live. Nothing started. Choose Realtime 2.1 in Settings → Voice.",
  briefing: "Live 1.2 cannot talk about a Home message yet. Nothing started. Choose Realtime 2.1 in Settings → Voice, or continue in Chat.",
  // Home's Talk about this on a device that uses Live 1.2: the Live host takes no Home message yet, so the control says so instead of starting any other call.
  briefingTip: "Not available with Live 1.2",
  unavailable: "Live 1.2 is not available right now. Nothing started. Choose Realtime 2.1 in Settings → Voice to talk meanwhile.",
  // A server that offers no Voice model choice (for example after a rollback) leaves Realtime 2.1 as the only one: the page and the call say so, and the saved choice is not touched.
  realtimeOnly: "This server offers no Voice model choice right now. Realtime 2.1 is the available choice, and your saved choice is not changed.",
});

/** Shown beside the call's status while Realtime 2.1 runs because it is the only choice the server offers. */
export const voiceModelCallNote = "Realtime 2.1 (available choice)";

export type VoiceStartPlan = { route: "realtime"; note?: string } | { route: "live" } | { route: "refuse"; message: string };

/**
 * What one Voice press does. Realtime 2.1 is the default and the answer for a server that offers no choice; there the call is labelled as the available choice, so Dan can see which
 * model is starting. Live starts only when this device chose it, once. A press never changes provider on its own: when the choice cannot be read, Live is not reachable from this build
 * or the press carries a briefing Live has no way to take, nothing starts and the message says why.
 */
export function planVoiceStart(choice: VoiceModelChoice | null, press: { liveHost: boolean; briefing: boolean }): VoiceStartPlan {
  if (!choice) return { route: "refuse", message: voiceModelMessages.unknown };
  if (!choice.offered) return { route: "realtime", note: voiceModelCallNote };
  if (choice.model === "realtime") return { route: "realtime" };
  if (!press.liveHost) return { route: "refuse", message: voiceModelMessages.noLiveHost };
  if (press.briefing) return { route: "refuse", message: voiceModelMessages.briefing };
  if (!choice.liveAvailable) return { route: "refuse", message: voiceModelMessages.unavailable };
  return { route: "live" };
}

type Reader = () => Promise<unknown>;

export type HomeBriefingRef = { id: string; revision: string };

/**
 * The one Voice press, shared by the Voice button and the wake word. It holds a press from the moment it asks which model to use, so a second press (or a wake word) meanwhile starts
 * nothing: one press starts one call. `cancel` (End, a different owner) voids a press that is still choosing, so it never starts afterwards. A call that is already running is left alone.
 */
export function createVoicePress(run: {
  choice: () => Promise<VoiceModelChoice | null>;
  liveHost: () => boolean;
  liveActive: () => boolean;
  realtime: (briefing?: HomeBriefingRef, note?: string) => Promise<void>;
  live: () => Promise<void>;
  refuse: (message: string) => void;
}) {
  let epoch = 0;
  let starting = false;
  async function start(briefing?: HomeBriefingRef): Promise<void> {
    if (starting || run.liveActive()) return;
    starting = true;
    const mine = ++epoch;
    try {
      const plan = planVoiceStart(await run.choice(), { liveHost: run.liveHost(), briefing: !!briefing });
      if (mine !== epoch) return;
      if (plan.route === "refuse") run.refuse(plan.message);
      else if (plan.route === "live") await run.live();
      else await run.realtime(briefing, plan.note);
    } finally {
      if (mine === epoch) starting = false;
    }
  }
  function cancel() {
    epoch++;
    starting = false;
  }
  return { start, cancel };
}

/**
 * The device's Voice model per signed-in owner. Every press reads the server's profile again (no cache, no shared read that began before the press), bounded so the browser's user
 * activation is still valid when the microphone is asked for. An answer that cannot be confirmed (failed, slow, malformed, or a different owner by then) is `null`: the press refuses
 * and never guesses. Settings publishes the profiles it confirms, and a late answer only updates what the page shows (`liveChosen`, which Home uses to say that Talk about this is not
 * available with Live 1.2), never a press.
 */
export function createVoiceModelStore(options: { wait?: (ms: number) => Promise<void>; timeoutMs?: number } = {}) {
  const wait = options.wait ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const timeoutMs = options.timeoutMs ?? 2_500;
  let owner: string | null = null;
  let read: Reader | null = null;
  let generation = 0;
  let readSeq = 0;
  let live = false;
  const listeners = new Set<() => void>();

  function show(choice: VoiceModelChoice | null) {
    const next = !!choice && choice.offered && choice.model === "live";
    if (next === live) return;
    live = next;
    for (const listener of [...listeners]) listener();
  }

  function reset() {
    generation++;
    show(null);
  }

  /** Follows the signed-in owner. A different owner starts from nothing; the same owner keeps what it knows. */
  function bind(account: string | null, reader: Reader | null) {
    if (account !== owner) { owner = account; reset(); }
    read = account ? reader : null;
  }

  /** A profile the server confirmed (a read or a save receipt) for this owner. */
  function publish(account: string | null, profile: unknown) {
    if (!account || account !== owner) return;
    const choice = voiceModelChoice(profile);
    if (choice) show(choice);
  }

  /** One fresh read. Settles with the owner's answer, or null when it failed or the owner changed meanwhile. */
  function ask(): Promise<VoiceModelChoice | null> {
    const reader = read;
    if (!reader) return Promise.resolve(null);
    const mine = generation, seq = ++readSeq;
    return new Promise<unknown>(resolve => resolve(reader())).then(voiceModelChoiceFromRead, () => null).then(choice => {
      if (mine !== generation) return null;
      if (choice && seq === readSeq) show(choice);
      return choice;
    });
  }

  function resolve(): Promise<VoiceModelChoice | null> {
    return Promise.race([ask(), wait(timeoutMs).then(() => null)]);
  }

  return {
    bind,
    publish,
    refresh: () => { void ask(); },
    resolve,
    reset: () => { owner = null; read = null; reset(); },
    /** True while the server last confirmed Live 1.2 as this device's Voice model. It only draws a state; a press always reads the choice again. */
    liveChosen: () => live,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

export type VoiceModelStore = ReturnType<typeof createVoiceModelStore>;

/** The one store the app uses: Settings publishes into it and the Voice press reads from it. */
export const voiceModels: VoiceModelStore = createVoiceModelStore();
