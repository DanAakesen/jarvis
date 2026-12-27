// The right column of the Synapse chat: one line per tool call, then the results, using the same renderers as the rest of the app.
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AppWindow, ChartBar, Code, FileText, Graph, Image, MapTrifold, Minus, PushPin, Table, X } from "@phosphor-icons/react";
import { IconButton } from "../design/Buttons";
import { BeatIcon } from "./InsightsTimeline";
import { classifyToolIcon, formatToolLabel } from "./chat-insights";
import { stepDuration, stepNote, type Step } from "./synapse-model";
import type { ResultWindow, WorkspaceDisplay } from "./useWorkspaceDisplay";

const GeneratedResult = lazy(() => import("./GeneratedResult").then(module => ({ default: module.GeneratedResult })));
const VIEW_ICONS = { chart: ChartBar, table: Table, "html-app": AppWindow, "knowledge-graph": Graph, code: Code, image: Image, map: MapTrifold } as const;

export function ResultIcon({ renderer, size }: { renderer: string; size: number }) {
  const Icon = VIEW_ICONS[renderer as keyof typeof VIEW_ICONS] ?? FileText;
  return <Icon size={size} aria-hidden="true" />;
}

function Line({ step, past }: { step: Step; past: boolean }) {
  const note = stepNote(step), running = step.state === "running";
  return <li className="jv-syn-line" data-state={step.state} data-past={past || undefined} data-syn-line={running ? step.id : undefined}>
    <span className="jv-syn-line__icon"><BeatIcon icon={classifyToolIcon(step.tool)} /></span>
    <span className="jv-syn-line__label">{formatToolLabel(step.tool)}{running && <span className="jv-sr">, running</span>}</span>
    <span className="jv-syn-line__time">{stepDuration(step)}</span>
    {note && <span className="jv-syn-line__note">{note}</span>}
  </li>;
}

function ResultCard({ result, open, front, toggle, workspace, account, onNote }: {
  result: ResultWindow; open: boolean; front: boolean; toggle: () => void; workspace: WorkspaceDisplay; account: string | null; onNote: (path: string, directory: string) => void;
}) {
  const title = result.view.title;
  return <section className="jv-syn-win" data-syn-win={result.id} data-syn-plug data-front={front || undefined} data-open={open} aria-label={title}>
    <header className="jv-syn-win__head">
      <button type="button" className="jv-syn-win__title" aria-expanded={open} onClick={toggle}><ResultIcon renderer={result.view.renderer} size={14} /><span className="jv-trunc">{title}</span></button>
      <IconButton label={(result.pinned ? "Unpin " : "Pin ") + title} title={result.pinned ? "Unpin" : "Pin"} aria-pressed={result.pinned} onClick={() => workspace.pin(result.id, !result.pinned)}><PushPin size={13} weight={result.pinned ? "fill" : "regular"} aria-hidden="true" /></IconButton>
      <IconButton label={"Minimise " + title} title="Minimise" onClick={() => workspace.minimise(result.id)}><Minus size={13} aria-hidden="true" /></IconButton>
      <IconButton label={"Close " + title} title="Close" onClick={() => workspace.close(result.id)}><X size={13} aria-hidden="true" /></IconButton>
    </header>
    {open && <div className="jv-syn-win__body"><Suspense fallback={null}><GeneratedResult result={result} account={account} onNote={onNote} onShown={workspace.reportShown} /></Suspense></div>}
  </section>;
}

export type ResultOpen = { isOpen: (id: string) => boolean; toggle: (id: string) => void };

/** The front result is open and others are a header until opened. Jarvis bringing a result forward opens it again. */
export function useResultOpen(front: string | null, revision: number | undefined): ResultOpen {
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (front) setChoices(chosen => { if (!(front in chosen)) return chosen; const { [front]: _, ...rest } = chosen; return rest; });
  }, [front, revision]);
  const isOpen = (id: string) => choices[id] ?? id === front;
  return { isOpen, toggle: id => setChoices(chosen => ({ ...chosen, [id]: !(chosen[id] ?? id === front) })) };
}

export function SynapseActions({ steps, current, workspace, results, account, onNote, drawer, live }: {
  /** Every step seen; `current` holds the newest exchange's, all shown, with up to four lines filled by faded earlier ones. */
  steps: readonly Step[];
  current: readonly Step[];
  workspace?: WorkspaceDisplay;
  results: ResultOpen;
  account: string | null;
  onNote: (path: string, directory: string) => void;
  drawer?: boolean;
  /** A Live call's own work list with its stops, which then stands in for those calls' lines. */
  live?: { node: ReactNode; keys: ReadonlySet<string> };
}) {
  const listed = (step: Step) => !!step.liveKey && !!live?.keys.has(step.liveKey);
  const ids = new Set(current.map(step => step.id));
  const earlier = steps.filter(step => !ids.has(step.id));
  const lines = [...earlier.slice(earlier.length - Math.min(earlier.length, Math.max(0, 4 - current.length))), ...current].filter(step => !listed(step));
  const windows = workspace?.display.windows.filter(window => !window.minimised) ?? [];
  const front = workspace?.display.front ?? null, revision = workspace?.display.focusRevision;
  const column = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const list = column.current, node = front ? list?.querySelector<HTMLElement>('[data-syn-win="' + CSS.escape(front) + '"]') : null;
    if (!list || !node) return;
    const top = node.offsetTop, bottom = top + node.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = Math.min(top, bottom - list.clientHeight);
  }, [front, revision]);
  return <aside ref={column} className={"jv-syn-acts" + (drawer ? " jv-syn-drawer" : "")} aria-label="Actions">
    <h3>Actions</h3>
    {lines.length > 0 && <ul className="jv-syn-lines" aria-live="polite">{lines.map(step => <Line key={step.id} step={step} past={!ids.has(step.id)} />)}</ul>}
    {live?.node}
    {!lines.length && !windows.length && !live?.keys.size && <p className="jv-syn-acts__none">Nothing running</p>}
    {workspace && windows.map(result => <ResultCard key={result.id} result={result} open={results.isOpen(result.id)} front={result.id === front}
      workspace={workspace} account={account} onNote={onNote} toggle={() => results.toggle(result.id)} />)}
  </aside>;
}
