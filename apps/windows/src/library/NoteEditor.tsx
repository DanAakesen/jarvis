import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { baseKeymap, chainCommands, newlineInCode } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { inputRules, undoInputRule } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import { EditorState, TextSelection, type Plugin, type Transaction } from "prosemirror-state";
import { isInTable, tableEditing } from "prosemirror-tables";
import { EditorView, type NodeView } from "prosemirror-view";
import "prosemirror-view/style/prosemirror.css";
import * as edit from "./note-doc/commands.mjs";
import { layoutNote, parseNote, schema, serializeNote } from "./note-doc/index.mjs";
import { cellPaste, preparePastedHtml } from "./note-doc/paste.mjs";
import { band, bandKey, blockRules, edgeParagraphs, placeholder, wikilinks, withEdges } from "./note-doc/plugins.mjs";
import { syncTransaction } from "./note-doc/sync.mjs";
import { TableControls } from "./NoteTableControls";
import { PhotoView } from "./NotePhotoView";
import { photoOf } from "./note-doc/images.mjs";

/** What the toolbar and the table controls need from the open editor. */
export type NoteEditorApi = {
  view: EditorView;
  host: HTMLElement;
  /** Calls the listener after every state the editor takes, so a control can follow the selection. */
  subscribe: (listener: () => void) => () => void;
  /** Tells every listener that the editor changed from outside, as when its text was replaced. */
  refresh: () => void;
  /** Ctrl+K asks the toolbar to open its link row. */
  askLink: () => void;
  onAskLink: (listener: () => void) => () => void;
};

type Props = {
  /** The Markdown of the note body. The editor writes edits back through onChange as Markdown text. */
  value: string;
  onChange: (text: string) => void;
  onOpenNote: (target: string) => void;
  /** A problem the writer should see, such as a link that could not be opened. */
  onProblem: (message: string) => void;
  onReady: (api: NoteEditorApi | null) => void;
  /** The vault path of the open note, which lets its pictures load. Without one (sample data) a picture stays a label. */
  notePath?: string;
  /**
   * Ticking a task asks the host first, because the vault completes tasks (a repeat continues, a done date is written). Answers true
   * when the host took the tick, false when the editor should change the text itself.
   */
  onTask?: (tick: { line: number; text: string; done: boolean }) => boolean;
  /** Changes each time the vault changed the note by completing a task, so the new text is taken in place and nothing resets. */
  carry?: number;
  label?: string;
  placeholderText?: string;
};

/** A table is drawn in its own scrolling box, so a wide one never pushes the note out of its column. */
class GridView implements NodeView {
  dom = document.createElement("div");
  contentDOM: HTMLElement;
  private table = document.createElement("table");
  constructor() {
    this.dom.className = "jv-grid-wrap";
    this.table.className = "jv-grid";
    this.dom.appendChild(this.table);
    this.contentDOM = this.table.appendChild(document.createElement("tbody"));
  }
  update(node: { type: unknown }) { return node.type === schema.nodes.table; }
  ignoreMutation(record: MutationRecord | { type: "selection"; target: Node }) {
    return record.type === "attributes" && (record.target === this.dom || record.target === this.table);
  }
}

const external = /^(?:https?:|mailto:|tel:)/i;
type Command = (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean;

export function NoteEditor({ value, onChange, onOpenNote, onProblem, onReady, onTask, notePath, carry = 0, label = "Note body", placeholderText = "Write a note…" }: Props) {
  const mount = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const api = useRef<NoteEditorApi | null>(null);
  const [open, setOpen] = useState<NoteEditorApi | null>(null);
  const plugins = useRef<Plugin[]>([]);
  const emitted = useRef(value);
  const carried = useRef(carry);
  const latest = useRef({ onChange, onOpenNote, onProblem, onReady, onTask, notePath });
  useLayoutEffect(() => { latest.current = { onChange, onOpenNote, onProblem, onReady, onTask, notePath }; });

  useEffect(() => {
    const element = mount.current, wrap = host.current;
    if (!element || !wrap) return;
    const listeners = new Set<() => void>(), linkAsks = new Set<() => void>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let regain: ReturnType<typeof setInterval> | undefined;
    const notify = () => listeners.forEach(run => run());

    const openWeb = (url: string) => {
      if (window.jarvisWindow?.openWebLink) void window.jarvisWindow.openWebLink(url).catch(() => latest.current.onProblem("Could not open this link in your browser."));
      else window.open(url, "_blank", "noopener,noreferrer");
    };
    const openTarget = (target: string) => {
      if (external.test(target)) openWeb(target);
      else if (!/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(target)) latest.current.onOpenNote(target);
    };

    const inCell = (state: EditorState) => isInTable(state);
    // The host answers a tick by writing to the vault, which locks the form and takes the focus. Give it back once the form is open again.
    const regainFocus = () => {
      if (!view.hasFocus()) return;
      let waited = 0, locked = false;
      clearInterval(regain);
      regain = setInterval(() => {
        waited += 50;
        const inert = !!view.dom.closest("[inert]");
        locked ||= inert;
        const done = view.isDestroyed || waited > 20000 || (!locked && waited > 1000) || (locked && !inert);
        if (!done) return;
        clearInterval(regain);
        if (!view.isDestroyed && locked && !inert && (!document.activeElement || document.activeElement === document.body)) view.focus();
      }, 50);
    };
    // A tick is asked of the host, which knows the task's reminders and repeats. Without a host (sample data) it only changes the text.
    const tick = (pos: number) => {
      const target = edit.tickTarget(view.state, pos);
      if (!target) { latest.current.onProblem("This task could not be matched to its line. Save the note, then try again."); return true; }
      if (latest.current.onTask?.({ line: target.line, text: target.text, done: target.done })) regainFocus();
      else view.dispatch(target.tr);
      return true;
    };
    const tickAtCursor: Command = state => {
      const { $from } = state.selection;
      const depth = edit.itemDepth($from);
      return !!depth && $from.node(depth).attrs.task != null && tick($from.before(depth));
    };
    // Alt+Shift+Arrow is kept for the table even where it does nothing, so it never falls through to Back and Forward.
    const tableKey = (command: Command): Command => (state, dispatch) => { command(state, dispatch); return true; };
    const enter = chainCommands(edit.enterInCell, edit.enterInList, baseKeymap.Enter);
    const shiftEnter = chainCommands((state: EditorState) => inCell(state), edit.hardBreak, newlineInCode);
    const { "Mod-Enter": _saveKey, ...base } = baseKeymap;

    plugins.current = [
      history(),
      inputRules({ rules: blockRules() }),
      keymap({ Backspace: undoInputRule }),
      keymap({
        "Mod-z": undo, "Mod-y": redo, "Shift-Mod-z": redo,
        "Mod-b": edit.markToggles.strong, "Mod-i": edit.markToggles.em,
        "Mod-k": () => { handle?.askLink(); return true; },
        "Shift-Mod-x": tickAtCursor,
        Enter: enter, "Shift-Enter": shiftEnter,
        Tab: edit.tab(1), "Shift-Tab": edit.tab(-1),
        "Alt-Shift-ArrowDown": tableKey(edit.rowBelow), "Alt-Shift-ArrowUp": tableKey(edit.rowAbove),
        "Alt-Shift-ArrowRight": tableKey(edit.columnRight), "Alt-Shift-ArrowLeft": tableKey(edit.columnLeft),
      }),
      cellPaste(), tableEditing(),
      edgeParagraphs(), wikilinks(), placeholder(placeholderText), band(),
      keymap(base),
    ];

    const view = new EditorView({ mount: element }, {
      state: withEdges(EditorState.create({ doc: parseNote(emitted.current), plugins: plugins.current })),
      attributes: { class: "jv-note-editor", role: "textbox", "aria-multiline": "true", "aria-label": label },
      transformPastedHTML: preparePastedHtml,
      nodeViews: {
        table: () => new GridView(),
        // A picture of this vault is drawn as the picture; anything else returns nothing and keeps the schema's own label.
        raw_inline: node => {
          const path = latest.current.notePath;
          const photo = path && window.jarvisWindow ? photoOf(node.attrs.raw, node.attrs.kind) : null;
          return (photo ? new PhotoView(node, path!, photo) : undefined) as unknown as NodeView;
        },
      },
      dispatchTransaction(tr) {
        const next = view.state.apply(tr);
        view.updateState(next);
        if (tr.docChanged) {
          const text = serializeNote(next.doc);
          if (text !== emitted.current) {
            emitted.current = text;
            // The parent must hold the new text before the next key, or a quick typist would meet an old copy.
            flushSync(() => latest.current.onChange(text));
          }
        }
        notify();
      },
      handleDOMEvents: {
        mousedown(_view, event) {
          const box = (event.target as Element).closest?.(".jv-note-task__box");
          if (!box) return false;
          // The tick goes to the vault when the host knows the task, and is a plain text change otherwise.
          event.preventDefault();
          const item = box.closest("li");
          let at = -1;
          view.state.doc.descendants((node, pos) => {
            if (at < 0 && node.type === schema.nodes.list_item && view.nodeDOM(pos) === item) at = pos;
            return at < 0;
          });
          if (at >= 0) tick(at);
          return true;
        },
        click(_view, event) {
          const target = event.target as Element;
          if (target.closest?.(".jv-note-task__box")) { event.preventDefault(); return true; }
          if (!event.ctrlKey && !event.metaKey) return false;
          const wiki = target.closest?.(".jv-wikilink") as HTMLElement | null;
          const link = target.closest?.("a.jv-link-mark");
          const to = wiki?.dataset.target ?? link?.getAttribute("href");
          if (!to) return false;
          event.preventDefault();
          openTarget(to);
          return true;
        },
      },
    });
    Object.defineProperty(view.dom, "noteMarkdown", { get: () => serializeNote(view.state.doc), configurable: true });
    const reveal = (event: Event) => {
      const { start, length } = (event as CustomEvent<{ start: number; length: number }>).detail;
      const stop = start + Math.max(length, 1);
      const hit = layoutNote(view.state.doc).spans.filter(span => span.start < stop && span.end > start);
      if (!hit.length) return;
      view.dispatch(view.state.tr.setMeta(bandKey, { set: hit.map(({ from, to }) => ({ from, to })) }));
      (view.nodeDOM(hit[0].from) as HTMLElement | null)?.scrollIntoView?.({ block: "center", behavior: "auto" });
      clearTimeout(timer);
      timer = setTimeout(() => { if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(bandKey, { clear: true })); }, 4000);
    };
    view.dom.addEventListener("jarvis-note-reveal", reveal);

    const handle: NoteEditorApi = {
      view, host: wrap,
      refresh: notify,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      askLink: () => linkAsks.forEach(run => run()),
      onAskLink: listener => { linkAsks.add(listener); return () => { linkAsks.delete(listener); }; },
    };
    api.current = handle;
    setOpen(handle);
    latest.current.onReady(handle);
    return () => {
      clearTimeout(timer);
      clearInterval(regain);
      view.dom.removeEventListener("jarvis-note-reveal", reveal);
      api.current = null;
      setOpen(null);
      latest.current.onReady(null);
      view.destroy();
    };
  }, []);

  // Text that arrives from outside (a voice change, Discard) replaces what is shown. When the vault completed a task, the new text is
  // taken in place instead: the cursor, the scroll position, an open table and the undo steps all stay.
  useLayoutEffect(() => {
    const current = api.current;
    const inPlace = carried.current !== carry;
    carried.current = carry;
    if (!current || value === emitted.current) return;
    emitted.current = value;
    const tr = inPlace ? syncTransaction(current.view.state, value) : null;
    if (tr) current.view.dispatch(tr);
    else current.view.updateState(withEdges(EditorState.create({ doc: parseNote(value), plugins: plugins.current })));
    current.refresh();
  }, [value, carry]);

  // The table controls come before the text, so Shift+Tab from the first cell of a table reaches them.
  return <div className="jv-note-editor-host" ref={host}>
    {open && <TableControls api={open} />}
    <div ref={mount} />
  </div>;
}

/** The selection as positions in the editor document, to return to it later. */
export const selectionOf = (editor: NoteEditorApi) => ({ start: editor.view.state.selection.from, end: editor.view.state.selection.to });

export function selectIn(editor: NoteEditorApi, start: number, end: number) {
  const { doc, tr } = editor.view.state;
  const clamp = (pos: number) => doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  editor.view.dispatch(tr.setSelection(TextSelection.between(clamp(start), clamp(end))).scrollIntoView());
}
