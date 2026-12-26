import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowsClockwise, CaretDown, CaretRight } from "@phosphor-icons/react";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { calendarChoices, savedSelection, sourceLabel, validList, type SourceList } from "./calendar-sources";

const preview = (): SourceList => ({ status: "ok", calendars: [] });
const key = "calendar-visibility";

export function useCalendarSources(account: string | null) {
  const api = window.jarvisWindow;
  const enabled = !!api && !!account;
  const list = useWorkspaceRead(account, "calendarSources", {}, preview, validList, enabled);
  const choices = useMemo(() => calendarChoices(list.error ? undefined : list.data), [list.data, list.error]);
  const [stored, setStored] = useState<{ owner: string; ids: string[]; error?: string }>();
  const change = useRef(0);
  useEffect(() => {
    const seq = ++change.current;
    setStored(undefined);
    if (!api || !account) return;
    void api.workspace("loadLocal", { owner: account, key }).then(savedSelection).then(ids => {
      if (seq === change.current) setStored({ owner: account, ids });
    }).catch(() => {
      if (seq === change.current) setStored({ owner: account, ids: ["primary"], error: "Could not read the choices saved on this PC." });
    });
    return () => { change.current++; };
  }, [api, account]);
  const selected = enabled ? (stored?.owner === account ? stored.ids : undefined) : ["primary"];
  const loading = !selected || (list.loading && !list.data);
  const missing = (selected ?? []).filter(id => !choices.has(id));
  // An unavailable or deselected calendar must never turn into an implicit primary read.
  const ids = !selected || (loading && missing.length) ? null : selected.filter(id => choices.has(id)).sort().join(",");
  const warning = !loading && missing.length ? "Some selected calendars are unavailable." : "";
  const toggle = (id: string) => {
    if (!api || !account || !selected || loading) return;
    const ids = selected.includes(id) ? selected.filter(value => value !== id) : [...selected, id];
    const seq = ++change.current;
    setStored({ owner: account, ids });
    void api.workspace("saveLocal", { owner: account, key, value: ids }).catch(() => {
      if (seq === change.current) setStored({ owner: account, ids, error: "These choices could not be saved on this PC." });
    });
  };
  return { enabled, choices, selected, ids, loading, missing, toggle, warning, refresh: list.refresh,
    error: stored?.owner === account ? stored.error : undefined,
    notice: list.error ? "Could not load the calendar list." : list.data?.status === "needs_consent" ?
      "Google only allows the primary calendar." : ["unavailable", "needs_sign_in"].includes(list.data?.iCloud ?? "") ?
        "iCloud calendars are unavailable." : "" };
}

export function CalendarSources({ sources, retry, onChange }: {
  sources: ReturnType<typeof useCalendarSources>; retry: () => void; onChange: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { enabled, choices, selected = [], loading, missing, notice, error } = sources;
  function toggle(id: string) { onChange(); sources.toggle(id); }
  if (!enabled) return null;
  const atLimit = selected.length >= 20 || [...choices.keys()].some(id => !selected.includes(id) && [...selected, id].join(",").length > 5000);
  return <section className="jv-panel jv-calsources" aria-label="Calendars">
    <header className="jv-panel__head">
      <button type="button" className="jv-btn jv-btn--sm" aria-expanded={open} aria-label="Calendars" onClick={() => setOpen(!open)}>
        {open ? <CaretDown aria-hidden="true" /> : <CaretRight aria-hidden="true" />} Calendars
        <span className="jv-count">{loading ? "…" : selected.length - missing.length}</span>
      </button>
      <span className="jv-grow" />
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Refresh calendars" disabled={loading} onClick={retry}>
        <ArrowsClockwise size={15} aria-hidden="true" />
      </button>
    </header>
    {open && <div className="jv-scroll" role="group" aria-label="Show calendars on this PC">
      {[...choices.values()].map(item => {
        const checked = selected.includes(item.id);
        const label = sourceLabel(item) + (item.readOnly ? " · Read only" : "");
        return <label key={item.id} title={label}>
          <input type="checkbox" checked={checked} disabled={loading || (!checked &&
            (selected.length >= 20 || [...selected, item.id].join(",").length > 5000))} onChange={() => toggle(item.id)} />
          <span className="jv-trunc">{label}</span>
        </label>;
      })}
      {!loading && missing.map((id, i) => <label key={id}><input type="checkbox" checked onChange={() => toggle(id)} />
        {id.startsWith("icloud:") ? "iCloud" : "Google"} · Unavailable {i + 1}</label>)}
      {atLimit && <div className="jv-panel__foot">Hide a calendar before adding another.</div>}
    </div>}
    {(error || notice) && <footer role="status" className="jv-panel__foot">{error ?? notice}</footer>}
    {!loading && !selected.includes("primary") && <footer className="jv-panel__foot">New events go to Google primary.</footer>}
  </section>;
}
