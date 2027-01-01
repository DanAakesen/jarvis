import { createAdapter } from "./adapter.ts";
import { createDurable, type Durable } from "./durable.ts";
import { createFixture } from "./fixture.ts";
import { bridgeBlobs } from "./mailbox.ts";
import { parkedPointers } from "./parked.ts";
import { createSyncEngine, type SyncEngine } from "./sync.ts";
import { createHub, type Hub } from "./hub.ts";
import { createMailCache, type MailCache } from "./mail-cache.ts";
import type { MailAdapter, Receipt, SendEvent } from "./mail-types.ts";
import type { Pending, Storage } from "./sends.ts";
import type { Writing } from "./useMail.ts";

/**
 * The one Mail runtime of the app window: the adapter for the connected account and the app-level hub.
 * In the app the adapter talks to the owner service through `window.jarvisWindow.mail`. Without that bridge (the dev server
 * and the Electron fixtures) the synthetic Mail service answers, and every screen says so: sample data, never real mail.
 */
type Runtime = { hub: Hub; cache: MailCache; adapterFor: (accountId: string | null) => MailAdapter; sample: boolean; fixture: ReturnType<typeof createFixture> | null; durable?: Durable; sync?: SyncEngine };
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
    const rawFor = (id: string | null) => createAdapter((operation, input) => bridge(operation, input), () => id);
    // Mail is read from the owner's encrypted local copy first when the owner service offers one; without it the service answers every call.
    const store = window.jarvisWindow?.mailbox;
    const durable = store ? createDurable({ blobs: bridgeBlobs((operation, input) => store(operation, input)), base: rawFor, pointers: parkedPointers }) : undefined;
    const adapterFor = durable ? (id: string | null) => durable.adapterFor(id) : rawFor;
    runtime = { hub: createHub({ adapterFor, storage: storageFor }), cache: createMailCache(), adapterFor, sample: false, fixture: null, durable, sync: durable ? createSyncEngine(durable) : undefined };
  } else {
    const fixture = createFixture({});
    const adapterFor = (id: string | null) => createAdapter(fixture.transport, () => id);
    runtime = { hub: createHub({ adapterFor, storage: storageFor }), cache: createMailCache(), adapterFor, sample: true, fixture };
  }
  return runtime;
}

/** A draft Mail has not saved yet when its page closed, kept until it is saved or Mail takes it back. Jarvis asks before closing while one waits. */
let unsaved: { writing: Writing; release: () => void } | null = null;
export function holdUnsaved(writing: Writing) {
  unsaved?.release();
  const guard = (event: BeforeUnloadEvent) => {
    window.jarvisWindow?.reportUnsaved?.("a Mail draft with unsaved changes");
    event.preventDefault();
    event.returnValue = "Unsaved changes";
  };
  if (window.jarvisWindow) window.addEventListener("beforeunload", guard);
  unsaved = { writing, release: () => window.removeEventListener("beforeunload", guard) };
}
/** True when that writing was still waiting and is now let go; false when Mail has it back. */
export function releaseUnsaved(writing: Writing) {
  if (unsaved?.writing !== writing) return false;
  unsaved.release(); unsaved = null;
  return true;
}
export function takeUnsaved(accountId: string): Writing | null {
  const writing = unsaved?.writing.accountId === accountId ? unsaved.writing : null;
  if (writing) releaseUnsaved(writing);
  return writing;
}
export const isUnsaved = (writing: Writing) => unsaved?.writing === writing;

/** Tests and the fixtures replace the runtime; the app never does. */
export function resetMailRuntime(next: Runtime | null = null) { unsaved?.release(); unsaved = null; runtime?.sync?.stop(); runtime?.durable?.dispose(); runtime?.hub.dispose(); runtime = next; }

export type { Receipt, SendEvent };
