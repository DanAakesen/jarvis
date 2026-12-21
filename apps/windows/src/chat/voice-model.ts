import { isVoiceSettings, voiceModelAvailable, type VoiceModel } from "../ui/voice-settings.ts";

/**
 * Which Voice model this device's calls use. The server's per-device Voice profile is the only authority (Settings → Voice writes it, this reads it): nothing is kept on this PC,
 * so a relaunch reads the same answer again. `offered: false` is a server that lists no Voice model, where every call is Realtime and the explicit Live entry stays.
 */
export type VoiceModelChoice = { offered: false } | { offered: true; model: VoiceModel; liveAvailable: boolean };

export function voiceModelChoice(profile: unknown): VoiceModelChoice | null {
  if (!isVoiceSettings(profile)) return null;
  if (profile.voiceModel === undefined) return { offered: false };
  return { offered: true, model: profile.voiceModel, liveAvailable: voiceModelAvailable(profile, "live") };
}

export const voiceModelMessages = Object.freeze({
  unknown: "Could not check which Voice model this device uses. Nothing started. Try again.",
  noLiveHost: "This device uses Live 1.2, but this Windows app cannot start Live. Nothing started. Choose Realtime 2.1 in Settings → Voice.",
  briefing: "Live 1.2 cannot open a briefing yet. Nothing started. Choose Realtime 2.1 in Settings → Voice, or ask in Chat.",
  unavailable: "Live 1.2 is not available right now. Nothing started. Choose Realtime 2.1 in Settings → Voice to talk meanwhile.",
});

export type VoiceStartPlan = { route: "realtime" } | { route: "live" } | { route: "refuse"; message: string };

/**
 * What one Voice press does. Realtime 2.1 is the default and the answer for a server that offers no choice. Live starts only when this device chose it, once. A press never
 * changes provider on its own: when the choice cannot be read, Live is not reachable from this build or the press carries a briefing Live has no way to take, nothing starts and
 * the message says why.
 */
export function planVoiceStart(choice: VoiceModelChoice | null, press: { liveHost: boolean; briefing: boolean }): VoiceStartPlan {
  if (!choice) return { route: "refuse", message: voiceModelMessages.unknown };
  if (!choice.offered || choice.model === "realtime") return { route: "realtime" };
  if (!press.liveHost) return { route: "refuse", message: voiceModelMessages.noLiveHost };
  if (press.briefing) return { route: "refuse", message: voiceModelMessages.briefing };
  if (!choice.liveAvailable) return { route: "refuse", message: voiceModelMessages.unavailable };
  return { route: "live" };
}

type Reader = () => Promise<unknown>;
type Known = { choice: VoiceModelChoice; at: number };

const endpointMissing = (error: unknown) => error instanceof Error && /^Jarvis returned HTTP (404|405)\./.test(error.message);

export type HomeBriefingRef = { id: string; revision: string };

/**
 * The one Voice press, shared by the Voice button and the wake word. It holds a press from the moment it asks which model to use, so a second press (or a wake word) meanwhile starts
 * nothing: one press starts one call. `cancel` (End, a different owner) voids a press that is still choosing, so it never starts afterwards. A call that is already running is left alone.
 */
export function createVoicePress(run: {
  choice: () => Promise<VoiceModelChoice | null>;
  liveHost: () => boolean;
  liveActive: () => boolean;
  realtime: (briefing?: HomeBriefingRef) => Promise<void>;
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
      else await run.realtime(briefing);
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
 * The device's Voice model as the page last saw it, per signed-in owner. Settings publishes every confirmed profile; a press uses what is known while it is fresh and otherwise
 * reads once (bounded), keeping the last confirmed answer when that read fails. A failed read with nothing known is `null`, never a guess.
 */
export function createVoiceModelStore(options: { now?: () => number; wait?: (ms: number) => Promise<void>; freshMs?: number; timeoutMs?: number } = {}) {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const freshMs = options.freshMs ?? 60_000;
  const timeoutMs = options.timeoutMs ?? 2_500;
  let owner: string | null = null;
  let read: Reader | null = null;
  let known: Known | null = null;
  let inflight: Promise<void> | null = null;
  let generation = 0;
  let offers = false;
  const listeners = new Set<() => void>();

  function remember(choice: VoiceModelChoice) {
    known = { choice, at: now() };
    const next = choice.offered;
    if (next !== offers) {
      offers = next;
      for (const listener of [...listeners]) listener();
    }
  }

  function reset() {
    generation++;
    known = null;
    inflight = null;
    if (offers) {
      offers = false;
      for (const listener of [...listeners]) listener();
    }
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
    if (choice) remember(choice);
  }

  function refresh(): Promise<void> {
    if (!read) return Promise.resolve();
    if (inflight) return inflight;
    const mine = generation, ask = read;
    const run: Promise<void> = ask().then(profile => {
      if (mine !== generation) return;
      const choice = voiceModelChoice(profile);
      if (choice) remember(choice);
    }, error => {
      // A server with no Windows voice settings at all offers no choice, which is the answer, not a failure to check.
      if (mine === generation && endpointMissing(error)) remember({ offered: false });
    }).finally(() => { if (inflight === run) inflight = null; });
    inflight = run;
    return run;
  }

  /** A choice the page may still act on: fresh, and not a Live that was last seen unavailable (that one is read again before a press is refused). */
  function usable(): boolean {
    if (!known || now() - known.at >= freshMs) return false;
    const { choice } = known;
    return !(choice.offered && choice.model === "live" && !choice.liveAvailable);
  }

  async function resolve(): Promise<VoiceModelChoice | null> {
    if (usable()) return known!.choice;
    const asked = refresh();
    await Promise.race([asked, wait(timeoutMs)]);
    return known?.choice ?? null;
  }

  return {
    bind,
    publish,
    refresh: () => { void refresh(); },
    resolve,
    reset: () => { owner = null; read = null; reset(); },
    /** True while the server is known to offer the Voice model choice; the explicit Live entry is shown otherwise. */
    offersChoice: () => offers,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

export type VoiceModelStore = ReturnType<typeof createVoiceModelStore>;

/** The one store the app uses: Settings publishes into it and the Voice press reads from it. */
export const voiceModels: VoiceModelStore = createVoiceModelStore();
