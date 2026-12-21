import { createAdapter } from "./adapter.ts";
import { createFixture } from "./fixture.ts";
import { createHub, type Hub } from "./hub.ts";
import { createMailCache, type MailCache } from "./mail-cache.ts";
import type { MailAdapter, Receipt, SendEvent } from "./mail-types.ts";
import type { Pending, Storage } from "./sends.ts";

/**
 * The one Mail runtime of the app window: the adapter for the connected account and the app-level hub.
 * In the app the adapter talks to the owner service through `window.jarvisWindow.mail`. Without that bridge (the dev server
 * and the Electron fixtures) the synthetic Mail service answers, and every screen says so: sample data, never real mail.
 */
type Runtime = { hub: Hub; cache: MailCache; adapterFor: (accountId: string | null) => MailAdapter; sample: boolean; fixture: ReturnType<typeof createFixture> | null };
let runtime: Runtime | null = null;

/** Only what a lost answer needs to find its send again: the key, the draft and its revision. Never mail content. */
const storageFor = (accountId: string): Storage => {
  const name = "jarvis.windows.mail.sends." + accountId;
  return {
    get() {
      try {
        const parsed = JSON.parse(localStorage.getItem(name) ?? "[]");
        return Array.isArray(parsed) ? parsed.filter((p): p is Pending => typeof p?.key === "string" && typeof p.draftId === "string" && typeof p.revision === "string") : [];
      } catch { return []; }
    },
    set(items) { try { localStorage.setItem(name, JSON.stringify(items)); } catch { /* A lost record only costs the recovery of one send. */ } },
  };
};

export function mailRuntime(): Runtime {
  if (runtime) return runtime;
  const bridge = typeof window !== "undefined" ? window.jarvisWindow?.mail : undefined;
  if (bridge) {
    const adapterFor = (id: string | null) => createAdapter((operation, input) => bridge(operation, input), () => id);
    runtime = { hub: createHub({ adapterFor, storage: storageFor }), cache: createMailCache(), adapterFor, sample: false, fixture: null };
  } else {
    const fixture = createFixture({});
    const adapterFor = (id: string | null) => createAdapter(fixture.transport, () => id);
    runtime = { hub: createHub({ adapterFor, storage: storageFor }), cache: createMailCache(), adapterFor, sample: true, fixture };
  }
  return runtime;
}

/** Tests and the fixtures replace the runtime; the app never does. */
export function resetMailRuntime(next: Runtime | null = null) { runtime?.hub.dispose(); runtime = next; }

export type { Receipt, SendEvent };
