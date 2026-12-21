import { useEffect, useState } from "react";

/** Whole seconds until `until` (never below zero), counting down while it is set. */
export function useSecondsLeft(until: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until === null) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [until]);
  return until === null ? null : Math.max(0, Math.ceil((until - now) / 1000));
}

/**
 * The quiet line shown while Gmail asks for a pause and Mail will read the list again by itself. It is a status, not an alarm;
 * the rows already on screen stay. The count is for the eye only, so a screen reader hears the sentence once, not every second.
 */
export function MailBusy({ until, what = "this list", empty = false }: { until: number; what?: string; empty?: boolean }) {
  const left = useSecondsLeft(until);
  const when = left === null || left <= 0 ? "now" : <>in <span aria-hidden="true">{left}&nbsp;s</span><span className="jv-sr">a moment</span></>;
  return <p className="jv-lib-note jv-mail-busy" role="status">
    {empty ? <>Gmail is busy. Reading {what} again {when}.</> : <>Gmail is busy, so {what} may be out of date. Refreshing {when}.</>}
  </p>;
}
