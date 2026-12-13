import { usePageState, usePageTopic } from "../design/PageMemory";
import { Loading } from "../design/Loading";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, CheckCircle, FileText, MagnifyingGlass, Minus, NotePencil, PencilSimple, Plus, WarningCircle, X } from "@phosphor-icons/react";
import { GraphCloud, type GraphCloudHandle } from "./GraphCloud";
import type { CloudData } from "./graph-cloud";
import { previewGraph, validGraph, type Graph } from "../chat/DesktopGraph";
import { SearchPane, type Detail } from "../chat/SearchPane";
import type { PaneSize } from "../chat/PaneResizer";
import { formatDate, type Library, type Note, type Task } from "../library/useLibrary";
import { useNoteSearch } from "../library/useNoteSearch";
import { keepEditing } from "../library/NotesDesktop";
import { NoteContextMenu, useNoteMenu } from "../library/NoteMenu";
import { MarkdownText } from "../ui/MarkdownText";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { openMarkdown } from "../../shared/vault-note.mjs";
import { layoutBrain, rankMatches } from "./brain-layout.mjs";
import "../design/search.css";

type Props = { onDetail?: (open: boolean) => void; pane?: PaneSize; library: Library; reduced: boolean; account: string | null; navigate: (section: "tasks" | "notes") => void };
/** The colours of the folders, in the approved order: the largest folder takes the first. */
const palette: [number, number, number][] = [[242, 154, 58], [120, 199, 253], [183, 75, 33], [63, 125, 240], [241, 233, 220], [142, 245, 119], [102, 146, 122]];
/** The top-level folder of a path in the vault. */
const top = (directory: string) => directory.split("/")[0] || "Vault";

/** Wraps each query term found in the text in a mark. */
function Marked({ text, terms }: { text: string; terms: string[] }) {
  if (!terms.length) return <>{text}</>;
  const pattern = new RegExp("(" + terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")", "gi");
  return <>{text.split(pattern).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part)}</>;
}
/** A task title as plain text: the vault keeps Markdown emphasis in it. */
const plain = (title: string) => title.replace(/\*\*|__|`/g, "");
/** A short piece of the note around the first term, or its opening line. */
function snippet(body: string, terms: string[]) {
  const flat = body.replace(/\s+/g, " ").trim(), lower = flat.toLocaleLowerCase();
  const at = terms.map(term => lower.indexOf(term)).filter(i => i >= 0).sort((a, b) => a - b)[0];
  if (at === undefined) return flat.slice(0, 90);
  const start = Math.max(0, at - 30);
  return (start ? "…" : "") + flat.slice(start, start + 96) + (start + 96 < flat.length ? "…" : "");
}

/** Search: the vault as a round cloud of notes and tasks, grouped by its top-level folders, with the search field under it.
 *  A query turns the cloud to the matches and lists them by folder on the right, above the selected item. */
export function SearchView({ onDetail, pane, library, reduced, account, navigate }: Props) {
  const read = useWorkspaceRead<Graph>(account, "graph", {}, previewGraph, validGraph);
  const [text, setText] = usePageState("text", ""), [query, setQuery] = usePageState("query", "");
  const [showNotes, setShowNotes] = usePageState("notes", true), [showTasks, setShowTasks] = usePageState("tasks", true), folder = "";
  const [selected, setSelected] = usePageState("selection", ""), [off, setOff] = usePageState<ReadonlySet<string>>("groups", new Set());
  const [detail, setDetail] = useState<Detail>(), [width, setWidth] = useState(40), [limit, setLimit] = usePageState("limit", 80), [texts, setTexts] = useState<Record<string, string>>({});
  useEffect(() => { onDetail?.(!!detail); }, [detail, onDetail]);
  const canvas = useRef<GraphCloudHandle>(null);
  // The width of the right panel, dragged at its left edge and remembered.
  const [side, setSideState] = useState(() => { try { return Number(localStorage.getItem("jarvis.windows.search.side")) || 360; } catch { return 360; } });
  const setSide = (width: number) => { const next = Math.round(Math.max(260, Math.min(720, width))); setSideState(next); try { localStorage.setItem("jarvis.windows.search.side", String(next)); } catch { /* It then lasts for this session. */ } };
  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), text.trim() ? 160 : 0);
    return () => clearTimeout(timer);
  }, [text]);
  const previous = useRef(query);
  useEffect(() => {
    if (previous.current !== query) { setDetail(undefined); setLimit(80); setSelected(""); previous.current = query; }
  }, [query, setSelected, setLimit]);
  useEffect(() => { setTexts({}); }, [account, library.revision]);

  const graph = read.data;
  const openTasks = library.tasks.items.filter(task => !task.done);
  const taskKey = openTasks.map(task => task.id + ":" + task.noteId + ":" + task.title).join("|");
  const brain = useMemo(() => {
    if (!graph) return null;
    const byPath = new Map(graph.nodes.map(node => [node.path, node.id]));
    return { ...layoutBrain(graph.nodes, graph.edges, openTasks.map(task => ({ id: task.id, title: plain(task.title), noteId: byPath.get(task.noteId) ?? "" }))), byPath };
  }, [graph, taskKey]);

  // The same matching as before the redesign: the vault index for notes when online, plain text for the rest.
  const indexed = useNoteSearch(account, query, library.revision);
  const menu = useNoteMenu();
  const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const has = (...fields: string[]) => { const all = fields.join(" ").toLocaleLowerCase(); return terms.every(term => all.includes(term)); };
  const inFolder = (path: string) => !folder || path === folder || path.startsWith(folder + "/");
  const found: Note[] = !query ? [] : library.remote && indexed.connected ? menu.visible(indexed.rows, library.notes.items) : library.notes.items.filter(note => has(note.title, note.folder, note.body));
  const notes = showNotes ? found.filter(note => inFolder(note.folder)) : [];
  const tasks = query && showTasks ? library.tasks.items.filter(task => (!folder || inFolder(task.noteId.split("/").slice(0, -1).join("/")) || library.taskScope(task) === folder) && has(task.title, task.due, task.priority, library.taskScope(task))) : [];
  const pending = !!query && showNotes && indexed.pending;
  // The cloud: every note and open task is a point in the group of its top-level folder.
  const cloud = useMemo(() => {
    if (!graph) return null;
    const folderOf = new Map(graph.nodes.map(item => [item.id, top(item.directory)]));
    // A template's title is a placeholder ({{title}}); its file name says what it is.
    const named = (item: { title: string; path: string }) => /\{\{.*\}\}/.test(item.title) || !item.title.trim() ? item.path.split("/").pop()!.replace(/\.md$/i, "") : item.title;
    const points = [...graph.nodes.map(item => ({ id: item.id, name: named(item), group: top(item.directory), deg: item.degree })),
      ...openTasks.map(task => { const note = brain?.byPath.get(task.noteId) ?? ""; return { id: "task:" + task.id, name: plain(task.title), group: folderOf.get(note) ?? top(task.noteId.split("/").slice(0, -1).join("/")), deg: note ? 1 : 0, note }; })];
    const sizes = new Map<string, number>();
    for (const point of points) sizes.set(point.group, (sizes.get(point.group) ?? 0) + 1);
    const ordered = [...sizes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    // More folders than colours: the smallest share the last colour as "Other".
    const names = ordered.length > palette.length ? [...ordered.slice(0, palette.length - 1).map(([name]) => name), "Other"] : ordered.map(([name]) => name);
    const groupOf = (name: string) => { const at = names.indexOf(name); return at < 0 ? names.length - 1 : at; };
    const at = new Map(points.map((point, i) => [point.id, i]));
    const links: [number, number][] = [];
    for (const edge of graph.edges) { const a = at.get(edge.source), b = at.get(edge.target); if (a !== undefined && b !== undefined && a !== b) links.push([a, b]); }
    points.forEach((point, i) => { const note = "note" in point ? at.get(point.note as string) : undefined; if (note !== undefined) links.push([i, note]); });
    const counts = names.map(() => 0);
    const data: CloudData = { groups: names.map((name, i) => ({ name, rgb: palette[i] })), nodes: points.map(point => { const k = groupOf(point.group); counts[k]++; return { id: point.id, name: point.name, k, deg: point.deg }; }), links };
    return { data, counts, groupOf, group: new Map(points.map(point => [point.id, groupOf(point.group)])) };
  }, [graph, taskKey, brain]);
  const hiddenGroups = useMemo(() => new Set(cloud ? cloud.data.groups.map((group, i) => off.has(group.name) ? i : -1).filter(i => i >= 0) : []), [cloud, off]);
  const shown = (id: string) => !cloud || !hiddenGroups.has(cloud.group.get(id) ?? -1);
  const ids = brain && query && !pending ? [...notes.map(note => brain.byPath.get(note.id) ?? ""), ...tasks.map(task => "task:" + task.id)] : [];
  const wave = query + "\n" + ids.join("\n");
  const matches = useMemo(() => brain && query && !pending ? rankMatches(brain, ids, query) : null, [brain, wave, pending]);
  const matchIds = useMemo(() => matches && brain ? new Set(matches.map(i => brain.nodes[i].id)) : null, [matches, brain]);
  // A new set of results selects its best match.
  useEffect(() => {
    if (pending || !brain || !query) return;
    setSelected(id => matchIds?.has(id) ? id : matches?.length ? brain.nodes[matches[0]].id : "");
  }, [matches, matchIds, brain, query, pending, setSelected]);

  const node = brain && selected ? brain.nodes[brain.index.get(selected) ?? -1] : undefined;
  const chosenTask = selected.startsWith("task:") ? library.tasks.items.find(task => "task:" + task.id === selected) : undefined;
  const chosenNote = !chosenTask && node ? library.notes.items.find(note => note.id === node.path) ?? { id: node.path, title: node.title, folder: node.directory, body: "", pinned: false } : undefined;
  usePageTopic(chosenTask?.title || chosenNote?.title || query);
  function openNote(note: Pick<Note, "id" | "folder">) { library.setFolder(note.folder); library.notes.setQuery(""); void library.notes.open(note.id); navigate("notes"); }
  function openTask(task: Task) { library.setScope("All"); library.tasks.setQuery(""); library.tasks.open(task.id); navigate("tasks"); }
  function open(id: string) {
    const task = library.tasks.items.find(item => "task:" + item.id === id), target = brain?.nodes[brain.index.get(id) ?? -1];
    if (task) openTask(task); else if (target) openNote({ id: target.path, folder: target.directory });
  }
  function choose(id: string) { setSelected(id); canvas.current?.turnTo(id); }
  function editNote(note: Pick<Note, "id" | "folder">, parent?: Detail) { library.notes.close(); void library.notes.open(note.id); setDetail({ kind: "Note", note, parent, open: () => openNote(note) }); }
  function editTask(task: Task) { library.tasks.open(task.id); setDetail({ kind: "Task", task, open: () => openTask(task) }); }
  const host = document.querySelector<HTMLElement>(".desktop-columns");
  const stamp = graph && !Number.isNaN(Date.parse(graph.updatedAt)) ? new Date(graph.updatedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "";
  const taskLine = (task: Task) => [task.done ? "done" : task.due ? formatDate(task.due) : "", task.time, task.priority && task.priority !== "none" ? task.priority : "", library.taskScope(task)].filter(Boolean).join(" · ");
  // Online, the list of notes carries no text, so the preview reads the selected note. Nothing else changes: the note is not opened in Notes.
  const wanted = chosenNote && !chosenNote.body && window.jarvisWindow && account ? chosenNote.id : "";
  useEffect(() => {
    if (!wanted || texts[wanted] !== undefined) return;
    let current = true;
    window.jarvisWindow!.workspace<{ path: string; content: string }>("note", { path: wanted })
      .then(data => { if (current) setTexts(all => ({ ...all, [wanted]: typeof data.content === "string" ? openMarkdown(data.content, wanted).body : "" })); })
      .catch(() => { if (current) setTexts(all => ({ ...all, [wanted]: "" })); });
    return () => { current = false; };
  }, [wanted]);
  const body = chosenNote ? chosenNote.body || texts[chosenNote.id] || "" : "";
  const noteTasks = chosenNote ? library.tasks.items.filter(task => task.noteId === chosenNote.id) : [];
  const linked = node && brain ? node.links.map(i => brain.nodes[i]).filter(item => item.kind === "note") : [];
  const home = chosenTask && brain ? brain.nodes[brain.index.get(brain.byPath.get(chosenTask.noteId) ?? "") ?? -1] : undefined;

  // The matches, grouped by top-level folder in the order of the chips.
  const rows = query && !pending && cloud ? [
    ...notes.map(note => ({ id: brain?.byPath.get(note.id) ?? note.id, note, task: undefined as Task | undefined })),
    ...tasks.map(task => ({ id: "task:" + task.id, note: undefined as Note | undefined, task })),
  ].filter(row => shown(row.id)) : [];
  // Before anything is typed the side shows the first notes of the vault, so there is somewhere to start from.
  const starts = query || !cloud ? [] : library.notes.rows.map(note => ({ id: brain?.byPath.get(note.id) ?? note.id, note })).filter(row => shown(row.id)).slice(0, 8);
  const results: ReactNode = !query ? <>
      <p className="jv-sub jv-graph__hint">Type under the graph to search, or click a point.</p>
      {starts.length > 0 && <div role="group" aria-label="Jump back in"><div className="jv-ghead">Jump back in</div>
        {starts.map(({ id, note }) => <button type="button" key={id} className={"jv-res" + (selected === id ? " is-selected" : "")} onClick={() => choose(id)} onDoubleClick={() => openNote(note)} {...menu.bind(note)}>
          <FileText aria-hidden="true" /><span><b>{note.title || "Untitled note"}</b><small>{note.folder || "Vault"}</small></span></button>)}</div>}
    </>
    : indexed.error ? <p className="jv-sub jv-graph__hint" role="alert">{indexed.error} <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={indexed.retry}>Retry search</button></p>
    : pending ? <Loading rows={4} />
    : !rows.length ? <p className="jv-sub jv-graph__hint">Nothing matches.</p>
    : cloud!.data.groups.map((group, k) => {
      const mine = rows.filter(row => (cloud!.group.get(row.id) ?? cloud!.data.groups.length - 1) === k);
      if (!mine.length) return null;
      return <div key={group.name}>
        <div className="jv-ghead"><i className="jv-key" style={{ "--c": "rgb(" + group.rgb.join(",") + ")", borderRadius: "50%" } as React.CSSProperties} />{group.name}<span className="jv-count">{mine.length}</span></div>
        {mine.slice(0, limit).map(({ id, note, task }) => note
          ? <button type="button" key={id} className={"jv-res" + (selected === id ? " is-selected" : "")} onClick={() => choose(id)} onDoubleClick={() => openNote(note)} {...menu.bind(note)}>
            <FileText aria-hidden="true" /><span><b><Marked text={note.title} terms={terms} /></b><small>{note.folder || "Vault"}{note.body ? <> · <Marked text={snippet(note.body, terms)} terms={terms} /></> : null}</small></span></button>
          : <button type="button" key={id} className={"jv-res" + (selected === id ? " is-selected" : "") + (task!.done ? " is-done" : "")} onClick={() => choose(id)} onDoubleClick={() => openTask(task!)}>
            <CheckCircle aria-hidden="true" /><span><b><Marked text={plain(task!.title)} terms={terms} /></b><small>{taskLine(task!)}</small></span></button>)}
        {mine.length > limit && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => setLimit(n => n + 80)}>Show more</button>}
      </div>;
    });

  const preview = chosenTask ? <section className="jv-graph__chosen" aria-label="Selected task">
    <header className="jv-panel__head"><h3>Task</h3><span className="jv-sub">{library.taskScope(chosenTask)}</span><span className="jv-grow" />
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Edit here" title="Edit here" onClick={() => editTask(chosenTask)}><PencilSimple size={14} aria-hidden="true" /></button>
      <button type="button" className="jv-btn jv-btn--sm" onClick={() => openTask(chosenTask)}>Open in Tasks</button>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Close preview" title="Close preview" onClick={() => setSelected("")}><X size={14} aria-hidden="true" /></button></header>
    <div className="jv-panel__body"><article className="jv-doc">
      <h1><Marked text={plain(chosenTask.title)} terms={terms} /></h1>
      <div className="jv-doc__task"><button type="button" className="jv-check" role="checkbox" aria-checked={chosenTask.done} aria-label={(chosenTask.done ? "Reopen " : "Complete ") + plain(chosenTask.title)} onClick={() => library.toggleTask(chosenTask.id)}><Check weight="bold" aria-hidden="true" /></button>
        <span>{chosenTask.done ? "Done" : "Open"}</span><span className="jv-task__meta">{[chosenTask.due ? formatDate(chosenTask.due) : "No date", chosenTask.time].filter(Boolean).join(" ")}</span></div>
      {chosenTask.notes && <p>{chosenTask.notes}</p>}
      {home && <><h2>In note</h2><div className="jv-doc__links"><button type="button" className="jv-link" onClick={() => choose(home.id)}>{home.title}</button></div></>}
    </article></div>
    <footer className="jv-panel__foot"><span>{[chosenTask.priority && chosenTask.priority !== "none" ? chosenTask.priority + " priority" : "", chosenTask.noteId].filter(Boolean).join(" · ") || "No note"}</span></footer>
  </section> : chosenNote ? <section className="jv-graph__chosen" aria-label="Selected note">
    <header className="jv-panel__head"><h3>Note</h3><span className="jv-sub">{chosenNote.folder || "Vault"}</span><span className="jv-grow" />
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Edit here" title="Edit here" onClick={() => editNote(chosenNote)}><PencilSimple size={14} aria-hidden="true" /></button>
      <button type="button" className="jv-btn jv-btn--sm" onClick={() => openNote(chosenNote)}>Open in Notes</button>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Close preview" title="Close preview" onClick={() => setSelected("")}><X size={14} aria-hidden="true" /></button></header>
    <div className="jv-panel__body"><article className="jv-doc">
      <h1><Marked text={chosenNote.title} terms={terms} /></h1>
      {body ? <MarkdownText source={body.length > 1600 ? body.slice(0, 1600) + "…" : body} /> : wanted && texts[wanted] === undefined ? <Loading shape="text" rows={5} bare /> : <p className="jv-faint">Open the note to read it.</p>}
      {noteTasks.length > 0 && <><h2>Tasks</h2>{noteTasks.map(task => <div className="jv-doc__task" key={task.id}>
        <button type="button" className="jv-check" role="checkbox" aria-checked={task.done} aria-label={(task.done ? "Reopen " : "Complete ") + plain(task.title)} onClick={() => library.toggleTask(task.id)}><Check weight="bold" aria-hidden="true" /></button>
        <span><Marked text={plain(task.title)} terms={terms} /></span><span className="jv-task__meta">{task.due ? formatDate(task.due) : ""}</span></div>)}</>}
      {linked.length > 0 && <><h2>Linked</h2><div className="jv-doc__links">{linked.slice(0, 24).map(item => <button type="button" className="jv-link" key={item.id} onClick={() => choose(item.id)}>{item.title}</button>)}</div></>}
    </article></div>
    <footer className="jv-panel__foot"><span>{linked.length} linked {linked.length === 1 ? "note" : "notes"} · {noteTasks.length} {noteTasks.length === 1 ? "task" : "tasks"}</span></footer>
  </section> : null;

  const noteHits = notes.length, taskHits = tasks.length;
  const label = !brain ? "Graph of the vault." : matches ? "Graph of the vault. " + matches.length + " nodes match: " + noteHits + (noteHits === 1 ? " note" : " notes") + " and " + taskHits + (taskHits === 1 ? " task." : " tasks.") : "Graph of the vault: " + brain.counts.notes + " notes and " + brain.counts.tasks + " tasks.";
  return <div className="jv jv-search-page jv-graph-page">
    <header className="jv-pagehead"><h1>Search</h1>
      {brain ? <span className={"jv-fresh" + (read.error ? " is-stale" : "")} title={read.error || undefined}>{stamp ? "Vault indexed " + stamp + " · " : ""}{brain.counts.notes} notes · {brain.counts.tasks} tasks · {brain.counts.links} links</span>
        : read.error ? <span className="jv-fresh is-failed">Vault not loaded</span> : null}
    </header>
    <div className="jv-graph" style={{ "--side": side + "px" } as React.CSSProperties}>
      <section className="jv-graph__stage" aria-label="Graph of the vault: notes and tasks by folder">
        {cloud && cloud.data.nodes.length > 0 && <GraphCloud ref={canvas} data={cloud.data} matches={matchIds} hidden={hiddenGroups} selected={selected} still={reduced} label={label}
          onPick={id => { if (id) setSelected(id); }} />}
        {!cloud && <div className="jv-brain__state">{read.error ? <div className="jv-empty"><WarningCircle className="is-critical" aria-hidden="true" /><strong>The vault could not be loaded</strong><span>{read.error}</span>
          <button type="button" className="jv-btn jv-btn--sm" onClick={read.refresh}>Retry</button></div> : <Loading shape="graph" />}</div>}
        {cloud && !cloud.data.nodes.length && <div className="jv-brain__state"><div className="jv-empty"><NotePencil aria-hidden="true" /><strong>The vault is empty</strong><span>Notes and their tasks appear here once there are some.</span></div></div>}
        {cloud && cloud.data.nodes.length > 0 && <span className="jv-row jv-graph__zoom">
          <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Zoom out" title="Zoom out" onClick={() => canvas.current?.zoomBy(1 / 1.4)}><Minus size={14} aria-hidden="true" /></button>
          <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Zoom in" title="Zoom in" onClick={() => canvas.current?.zoomBy(1.4)}><Plus size={14} aria-hidden="true" /></button>
          <button type="button" className="jv-btn jv-btn--sm" title="Back to the whole graph" onClick={() => canvas.current?.home()}>Reset</button></span>}
        <div className="jv-graph__bar">
          <label className="jv-field jv-field--lg"><MagnifyingGlass aria-hidden="true" />
            <input autoFocus type="search" value={text} maxLength={500} placeholder="Search notes and tasks" aria-label="Search the vault" onChange={event => setText(event.target.value)}
              onKeyDown={event => { if (event.key === "Escape" && text) { event.stopPropagation(); event.preventDefault(); setText(""); } else if (event.key === "Enter" && selected) open(selected); }} />
            {text && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Clear search" onClick={() => setText("")}><X size={14} aria-hidden="true" /></button>}
          </label>
          <div className="jv-brain__chips">
            <button type="button" className="jv-chip" aria-pressed={showNotes} onClick={() => setShowNotes(!showNotes)}><FileText aria-hidden="true" />Notes{query && showNotes && !pending ? <em>{noteHits}</em> : null}</button>
            <button type="button" className="jv-chip" aria-pressed={showTasks} onClick={() => setShowTasks(!showTasks)}><CheckCircle aria-hidden="true" />Tasks{query && showTasks ? <em>{taskHits}</em> : null}</button>
          </div>
        </div>
      </section>
      <aside className="jv-panel jv-graph__side" aria-label="Folders and results">
        <div role="separator" aria-orientation="vertical" aria-label="Resize the results panel" tabIndex={0} aria-valuenow={side} aria-valuemin={260} aria-valuemax={720} className="jv-graph__grip"
          onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
          onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) setSide(event.currentTarget.parentElement!.getBoundingClientRect().right - event.clientX); }}
          onDoubleClick={() => setSide(360)}
          onKeyDown={event => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); setSide(side + (event.key === "ArrowLeft" ? 24 : -24)); } }} />
        <header className="jv-graph__folders" aria-label="Folders">
          {cloud?.data.groups.map((group, k) => <button type="button" key={group.name} className="jv-chip" aria-pressed={!off.has(group.name)} title={off.has(group.name) ? "Show " + group.name : "Hide " + group.name}
            onClick={() => setOff(old => { const next = new Set(old); if (!next.delete(group.name)) next.add(group.name); return next; })}>
            <i className="jv-key" style={{ "--c": "rgb(" + group.rgb.join(",") + ")", borderRadius: "50%" } as React.CSSProperties} />{group.name}<em>{cloud.counts[k]}</em></button>)}
        </header>
        <div className="jv-graph__results">{results}</div>
        {preview}
      </aside>
    </div>
    {host && detail && <SearchPane library={library} origin="Search" source={id => editNote({ id, folder: id.split("/").slice(0, -1).join("/") }, detail.kind === "Task" ? detail : undefined)}
      pane={pane ?? { width, setWidth }} reduced={reduced} host={host} detail={detail}
      back={() => setDetail(detail.kind === "Note" ? detail.parent : undefined)} close={() => setDetail(undefined)}>{null}</SearchPane>}
    <NoteContextMenu menu={menu} library={library} onEdit={note => { keepEditing(); openNote(note); }}
      onDeleted={note => { if (selected === (brain?.byPath.get(note.id) ?? note.id)) setSelected(""); if (detail?.kind === "Note" && detail.note.id === note.id) setDetail(undefined); read.refresh(); }} />
  </div>;
}
