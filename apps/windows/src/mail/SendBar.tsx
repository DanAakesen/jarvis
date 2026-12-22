import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CheckCircle, PaperPlaneTilt, WarningCircle, X } from "@phosphor-icons/react";
import { mailRuntime } from "./runtime.ts";
import { isFinal, type Entry } from "./sends.ts";
import "./mail-send.css";

const none: Entry[] = [];
const subscribeNone = () => () => {};

/** What each send state says. A state the service has not confirmed is never worded as done. */
export function sendLine(entry: Entry, left: number): { text: string; tone: "info" | "ok" | "error" } {
  if (entry.status === "queued" && !entry.expired) return { text: left > 0 ? "Sending in " + left + " s" : "Sending", tone: "info" };
  switch (entry.status) {
    case "queued": case "sending": return { text: "Sending", tone: "info" };
    case "sent": return { text: "Message sent", tone: "ok" };
    case "cancelled": return { text: "Send cancelled. The message is still a draft.", tone: "ok" };
    case "failed": return { text: "The message was not sent. It is still a draft.", tone: "error" };
    default: return { text: "Jarvis could not confirm this send. Check Sent before you send it again.", tone: "error" };
  }
}

/**
 * The Undo bar of the app window. It is mounted with the app, not with the Mail page, so a send from Chat, Voice or Mail shows
 * its Undo wherever you are. It follows the service's receipts and its original deadline.
 */
export function SendBar({ account, openMail }: { account: string | null; openMail?: () => void }) {
  const live = !window.jarvisWindow || !!account;
  const runtime = live ? mailRuntime() : null;
  const hub = runtime?.hub;
  useSyncExternalStore(hub ? hub.subscribe : subscribeNone, () => hub?.status ?? null);
  const sends = hub?.sends ?? null;
  const entries = useSyncExternalStore(sends ? sends.subscribe : subscribeNone, () => sends?.snapshot() ?? none);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [clock, setClock] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const finished = useRef(new Map<string, number>());

  const visible = useMemo(() => entries.filter(e => !dismissed.has(e.sendId)), [entries, dismissed]);

  // The one timer: the next deadline, then a once-a-second display tick while an Undo is open.
  useEffect(() => {
    if (!sends) return;
    const open = entries.some(e => e.status === "queued" && !e.expired);
    if (!open) return;
    const timer = window.setInterval(() => { setClock(c => c + 1); const next = sends.nextDeadline(); if (next !== null && Date.now() >= next) void sends.tick(); }, 1000);
    return () => window.clearInterval(timer);
  }, [sends, entries]);

  // A finished send stays for a few seconds; a problem stays until it is dismissed.
  useEffect(() => {
    const timers: number[] = [];
    for (const e of entries) {
      if (!isFinal(e.status) || e.status === "failed" || e.status === "uncertain" || dismissed.has(e.sendId) || finished.current.has(e.sendId)) continue;
      finished.current.set(e.sendId, Date.now());
      timers.push(window.setTimeout(() => setDismissed(d => new Set(d).add(e.sendId)), 6000));
    }
    return () => { for (const t of timers) clearTimeout(t); };
  }, [entries, dismissed]);

  useEffect(() => { setDismissed(new Set()); finished.current.clear(); setFailed(null); }, [account]);

  if (!sends || !visible.length) return null;
  void clock;
  const dismiss = (id: string) => setDismissed(d => new Set(d).add(id));
  const undo = async (entry: Entry) => {
    setBusy(entry.sendId); setFailed(null);
    try { await sends.cancel(entry.sendId); }
    catch { setFailed(entry.sendId); }
    finally { setBusy(null); }
  };
  return <div className="jv jv-send-stack" aria-label="Mail sending">{visible.slice(0, 3).map(entry => {
    const left = Math.max(0, Math.ceil((Date.parse(entry.cancelUntil) - Date.now()) / 1000));
    const line = sendLine(entry, left);
    const Icon = line.tone === "error" ? WarningCircle : line.tone === "ok" ? CheckCircle : PaperPlaneTilt;
    const canUndo = entry.status === "queued" && !entry.expired;
    return <div key={entry.sendId} className="jv jv-toast jv-send">
      <Icon size={18} aria-hidden="true" />
      <span role={line.tone === "error" ? "alert" : "status"}>{failed === entry.sendId ? "Undo could not be confirmed. Jarvis is checking the send." : line.text}</span>
      {canUndo && <button type="button" className="jv-btn jv-btn--sm" disabled={busy === entry.sendId} onClick={() => void undo(entry)}>Undo</button>}
      {(entry.status === "cancelled" || entry.status === "failed") && openMail && <button type="button" className="jv-btn jv-btn--sm" onClick={() => { openMail(); dismiss(entry.sendId); }}>Open Mail</button>}
      {!canUndo && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Dismiss" onClick={() => dismiss(entry.sendId)}><X size={14} /></button>}
    </div>;
  })}</div>;
}
