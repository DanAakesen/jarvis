import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import { redo, undo } from "prosemirror-history";
import type { EditorState, Transaction } from "prosemirror-state";
import { ArrowClockwise, ArrowCounterClockwise, BracketsSquare, Code, CodeBlock, Link, ListBullets, ListChecks, ListNumbers, Minus, Quotes, Table, TextB, TextHOne, TextHThree, TextHTwo, TextIndent, TextItalic, TextOutdent, TextStrikethrough, type Icon } from "@phosphor-icons/react";
import * as edit from "./note-doc/commands.mjs";
import { schema } from "./note-doc/index.mjs";
import type { NoteEditorApi } from "./NoteEditor";

type Command = (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean;
type Tool = { label: string; keys?: string; Icon: Icon; command: Command; on?: (state: EditorState) => boolean };

const { bullet_list, ordered_list } = schema.nodes;
const { strong, em, strike, code } = schema.marks;

const tools: (Tool | null)[] = [
  { label: "Heading 1", Icon: TextHOne, command: edit.heading(1), on: state => edit.blockInfo(state).heading === 1 },
  { label: "Heading 2", Icon: TextHTwo, command: edit.heading(2), on: state => edit.blockInfo(state).heading === 2 },
  { label: "Heading 3", Icon: TextHThree, command: edit.heading(3), on: state => edit.blockInfo(state).heading === 3 },
  null,
  { label: "Bold", keys: "Ctrl+B", Icon: TextB, command: edit.markToggles.strong, on: state => edit.markActive(state, strong) },
  { label: "Italic", keys: "Ctrl+I", Icon: TextItalic, command: edit.markToggles.em, on: state => edit.markActive(state, em) },
  { label: "Strikethrough", Icon: TextStrikethrough, command: edit.markToggles.strike, on: state => edit.markActive(state, strike) },
  { label: "Code", Icon: Code, command: edit.markToggles.code, on: state => edit.markActive(state, code) },
  null,
  { label: "Bullet list", Icon: ListBullets, command: edit.toggleList(bullet_list), on: state => edit.blockInfo(state).list === "bullet_list" && !edit.blockInfo(state).task },
  { label: "Numbered list", Icon: ListNumbers, command: edit.toggleList(ordered_list), on: state => edit.blockInfo(state).list === "ordered_list" },
  { label: "Task list", Icon: ListChecks, command: edit.toggleTaskList, on: state => edit.blockInfo(state).task },
  { label: "Indent", keys: "Tab", Icon: TextIndent, command: edit.indent },
  { label: "Outdent", keys: "Shift+Tab", Icon: TextOutdent, command: edit.outdent },
  null,
  { label: "Quote", Icon: Quotes, command: edit.blockquote, on: state => edit.blockInfo(state).quote },
  { label: "Code block", Icon: CodeBlock, command: edit.codeBlock, on: state => edit.blockInfo(state).code },
  { label: "Table", Icon: Table, command: edit.insertTable },
  { label: "Divider", Icon: Minus, command: edit.rule },
  null,
  { label: "Link to a note", Icon: BracketsSquare, command: edit.noteLink },
];

const tableTools: { label: string; command: Command; danger?: boolean }[] = [
  { label: "Row above", command: edit.rowAbove },
  { label: "Row below", command: edit.rowBelow },
  { label: "Column left", command: edit.columnLeft },
  { label: "Column right", command: edit.columnRight },
  { label: "Delete row", command: edit.removeRow },
  { label: "Delete column", command: edit.removeColumn },
  { label: "Delete table", command: edit.removeTable, danger: true },
];

const none = () => () => {};

/** The formatting tools of the note: every button runs the same command the keyboard runs, and is off where the command does not apply. */
export function NoteToolbar({ editor }: { editor: NoteEditorApi | null }) {
  const subscribe = useCallback((notify: () => void) => editor ? editor.subscribe(notify) : none(), [editor]);
  const state = useSyncExternalStore(subscribe, () => editor?.view.state ?? null);
  const [linking, setLinking] = useState(false);
  const [href, setHref] = useState("");
  const input = useRef<HTMLInputElement>(null);

  const startLink = useCallback(() => {
    if (!editor) return;
    setHref(edit.currentLink(editor.view.state)?.mark.attrs.href ?? "");
    setLinking(true);
    requestAnimationFrame(() => input.current?.select());
  }, [editor]);
  useEffect(() => editor?.onAskLink(startLink), [editor, startLink]);
  useEffect(() => { if (!editor) setLinking(false); }, [editor]);

  const run = (command: Command) => {
    if (!editor) return;
    command(editor.view.state, editor.view.dispatch);
    editor.view.focus();
  };
  const closeLink = () => { setLinking(false); editor?.view.focus(); };
  const applyLink = () => { run(edit.setLink(href)); setLinking(false); };
  const link = state ? edit.currentLink(state) : null;
  const can = (command: Command) => !!state && command(state);
  const linkable = can(edit.setLink("x"));

  // The buttons must not take the focus, or the selection they work on would be lost.
  const keep = (event: MouseEvent) => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); };
  return <>
    <div className="jv-lib-tools" role="toolbar" aria-label="Formatting" onMouseDown={keep}>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Undo" title="Undo (Ctrl+Z)" disabled={!can(undo)} onClick={() => run(undo)}><ArrowCounterClockwise size={15} aria-hidden="true" /></button>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Redo" title="Redo (Ctrl+Y)" disabled={!can(redo)} onClick={() => run(redo)}><ArrowClockwise size={15} aria-hidden="true" /></button>
      {tools.map((tool, index) => {
        if (!tool) return <span className="jv-lib-tools__gap" key={index} aria-hidden="true" />;
        const enabled = can(tool.command), on = !!state && !!tool.on?.(state);
        return <button type="button" key={tool.label} className={"jv-icon-btn jv-icon-btn--sm" + (on ? " is-on" : "")} aria-label={tool.label}
          aria-pressed={tool.on ? on : undefined} disabled={!enabled}
          title={tool.label + (tool.keys ? " (" + tool.keys + ")" : "") + (enabled ? "" : " — not available here")}
          onClick={() => run(tool.command)}><tool.Icon size={15} aria-hidden="true" /></button>;
      })}
      <button type="button" className={"jv-icon-btn jv-icon-btn--sm" + (link || linking ? " is-on" : "")} aria-label="Link" aria-pressed={linking} aria-expanded={linking}
        disabled={!linkable} title={"Link (Ctrl+K)" + (linkable ? "" : " — not available here")} onClick={() => linking ? closeLink() : startLink()}><Link size={15} aria-hidden="true" /></button>
    </div>
    {linking && <div className="jv-lib-tools jv-lib-tools--row" role="group" aria-label="Link" onMouseDown={keep}>
      <label className="jv-field jv-lib-linkfield">
        <span className="jv-sr">Link address</span>
        <input ref={input} value={href} placeholder="Web address or note name" spellCheck={false} autoComplete="off"
          onChange={event => setHref(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); if (href.trim()) applyLink(); }
            else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeLink(); }
          }} />
      </label>
      <button type="button" className="jv-btn jv-btn--sm" disabled={!href.trim()} onClick={applyLink}>{link ? "Update link" : "Add link"}</button>
      <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" disabled={!link} title={link ? undefined : "The cursor is not in a link"} onClick={() => { run(edit.removeLink); setLinking(false); }}>Remove link</button>
      <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={closeLink}>Close</button>
    </div>}
    {state && edit.blockInfo(state).table && <div className="jv-lib-tools jv-lib-tools--row" role="toolbar" aria-label="Table" onMouseDown={keep}>
      {tableTools.map(tool => {
        const enabled = can(tool.command);
        return <button type="button" key={tool.label} className={"jv-btn jv-btn--sm jv-btn--ghost" + (tool.danger ? " jv-btn--danger" : "")} disabled={!enabled}
          title={enabled ? undefined : tool.label === "Delete row" ? "The header row stays" : "Not available here"} onClick={() => run(tool.command)}>{tool.label}</button>;
      })}
    </div>}
  </>;
}
