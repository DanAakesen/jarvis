import { useEffect } from "react";
import { getMailDraft, getMailSelection, onMailContext, type DraftTarget } from "./assist.ts";
import type { Hub } from "./hub.ts";
import type { SendEvent } from "./mail-types.ts";
import { mailRuntime } from "./runtime.ts";

/** Whether a Mail account could matter to this window at all: the owner bridge is there. */
const hasMail = () => (typeof window === "undefined" ? undefined : window.jarvisWindow?.mail ? window.jarvisWindow : undefined);

/**
 * A Chat or Voice turn went out with a Mail context. Keeps the account and the saved draft (id and `MailDraft.revision`) of that
 * moment, so a later `mail_send` completion looks for that draft even after Dan opens something else.
 */
export function mailTurnSubmitted(source: "chat" | "voice", target: DraftTarget | null | undefined = getMailSelection() ? getMailDraft() : undefined) {
  if (!hasMail() || target === undefined) return;
  mailRuntime().hub.capture(source, target);
}

/**
 * A named `mail_send` completion (the Chat stream's `tool_activity`, or the `/now/events` `jarvis-activity` the feed forwards)
 * is only a trigger to ask the service. A refused call sent nothing. Mail does not have to be open, nothing is polled, nothing is
 * sent again, and no receipt or identifier in the event is read.
 */
export function mailToolFinished(event: Record<string, unknown>, source: "chat" | "voice" = "chat", hub?: Hub) {
  if ((!hub && !hasMail()) || event.toolName !== "mail_send" || event.outcome === "refused") return;
  if (event.type !== undefined && event.type !== "tool-call-finished") return;
  const id = typeof event.activityId === "string" && event.activityId ? event.activityId : undefined;
  void (hub ?? mailRuntime().hub).sendFinished({ source, id }).catch(() => {});
}

/** Any Voice tool finished: with the event stream down and a Voice turn captured, one read in case a receipt was lost. */
export function mailVoiceToolFinished() {
  if (!hasMail()) return;
  void mailRuntime().hub.voiceToolFinished().catch(() => {});
}

/** What the owner event stream tells Mail, whichever page is open: receipts, a finished `mail_send`, and the stream going up or down. */
export function mailWorkspaceEvent(hub: Hub, event: { type: string; accountId?: string; receipt?: SendEvent["receipt"]; source?: string; outcome?: string; activityId?: string }, connect: () => void) {
  if (event.type === "mail_send_receipt" && event.accountId && event.receipt) void hub.receive({ accountId: event.accountId, receipt: event.receipt });
  else if (event.type === "mail_tool_finished" && (event.source === "chat" || event.source === "voice")) mailToolFinished({ toolName: "mail_send", outcome: event.outcome, activityId: event.activityId }, event.source, hub);
  else if (event.type === "ready") { hub.setFeed(true); connect(); }
  else if (event.type === "disconnected") hub.setFeed(false);
}

/** The app-level Mail owner: recovers cancellable sends at startup and on every reconnect, and folds in every receipt event, with the Mail page closed. */
export function useMailBackground(account: string | null) {
  useEffect(() => {
    const bridge = window.jarvisWindow;
    if (!bridge?.mail || !account) return;
    const { hub, durable, sync } = mailRuntime();
    let running = false, again = false;
    const connect = async () => {
      if (running) { again = true; return; }
      running = true;
      try { do { again = false; await hub.connect().catch(() => {}); } while (again); } finally { running = false; }
    };
    // The local mailbox follows the connected account: it fills in while one is ready and stops when it is gone.
    let syncing: string | null = null;
    const follow = () => {
      if (!sync) return;
      const id = hub.status?.state === "ready" ? hub.status.accountId : null;
      if (id === syncing) return;
      syncing = id;
      if (id) void sync.start(id); else sync.stop();
    };
    const unsubscribe = hub.subscribe(follow);
    hub.setFeed(false);
    void connect();
    const stop = bridge.onWorkspaceEvent(event => mailWorkspaceEvent(hub, event, () => void connect()));
    // Whatever Voice is told about Mail is kept for the turn it may lead to.
    const stopContext = onMailContext(() => mailTurnSubmitted("voice"));
    // The Jarvis owner changed or signed out: this is when a tracked send is let go.
    return () => { stop(); stopContext(); unsubscribe(); sync?.stop(); hub.setFeed(false); hub.reset(); mailRuntime().cache.clear(); void durable?.release(); };
  }, [account]);
}
