import type { KeyboardEvent, RefObject } from "react";
import { ArrowClockwise, ArrowCounterClockwise, BracketsSquare, Code, CodeBlock, Link, ListBullets, ListChecks, ListNumbers, Minus, Quotes, Table, TextB, TextHOne, TextHThree, TextHTwo, TextIndent, TextItalic, TextOutdent, TextStrikethrough, type Icon } from "@phosphor-icons/react";
import { continueList, indentLines, insertBlock, linkSelection, markLines, table, toggleWrap, wrapSelection } from "./note-marks.mjs";

type Edit = { text: string; start: number; end: number };
type Change = (text: string, start: number, end: number) => Edit | undefined;

/** Writes an edit into the field as typing, so Ctrl+Z takes it back; only the part that differs is replaced. */
function apply(field: HTMLTextAreaElement, next: Edit, onChange: (text: string) => void) {
  const old = field.value;
  let head = 0, tail = 0;
  const most = Math.min(old.length, next.text.length);
  while (head < most && old[head] === next.text[head]) head++;
  while (tail < most - head && old[old.length - 1 - tail] === next.text[next.text.length - 1 - tail]) tail++;
  const middle = next.text.slice(head, next.text.length - tail);
  field.focus({ preventScroll: true });
  if (old !== next.text) {
    field.setSelectionRange(head, old.length - tail);
    const typed = middle ? document.execCommand("insertText", false, middle) : document.execCommand("delete");
    if (!typed) onChange(next.text);
  }
  // The field takes the new text in the same turn when it was typed, and one render later when it was not.
  const place = () => field.setSelectionRange(next.start, next.end);
  if (field.value === next.text) place(); else requestAnimationFrame(place);
}
function run(field: HTMLTextAreaElement | null, change: Change, onChange: (text: string) => void) {
  if (!field) return false;
  const next = change(field.value, field.selectionStart, field.selectionEnd);
  if (next) apply(field, next, onChange);
  return !!next;
}

const wrap = (open: string, close = open): Change => (text, start, end) => toggleWrap(text, start, end, open, close);
const lines = (kind: string): Change => (text, start, end) => markLines(text, start, end, kind);
const codeBlock: Change = (text, start, end) => {
  const chosen = text.slice(start, end);
  return insertBlock(text, start, end, "```\n" + chosen + "\n```", [4, 4 + chosen.length]);
};
const tools: ({ label: string; keys?: string; Icon: Icon; change: Change } | null)[] = [
  { label: "Heading 1", Icon: TextHOne, change: lines("h1") },
  { label: "Heading 2", Icon: TextHTwo, change: lines("h2") },
  { label: "Heading 3", Icon: TextHThree, change: lines("h3") },
  null,
  { label: "Bold", keys: "Ctrl+B", Icon: TextB, change: wrap("**") },
  { label: "Italic", keys: "Ctrl+I", Icon: TextItalic, change: wrap("*") },
  { label: "Strikethrough", Icon: TextStrikethrough, change: wrap("~~") },
  { label: "Code", Icon: Code, change: wrap("`") },
  null,
  { label: "Bullet list", Icon: ListBullets, change: lines("bullet") },
  { label: "Numbered list", Icon: ListNumbers, change: lines("number") },
  { label: "Task list", Icon: ListChecks, change: lines("task") },
  { label: "Indent", keys: "Tab", Icon: TextIndent, change: (text, start, end) => indentLines(text, start, end) },
  { label: "Outdent", keys: "Shift+Tab", Icon: TextOutdent, change: (text, start, end) => indentLines(text, start, end, true) },
  null,
  { label: "Quote", Icon: Quotes, change: lines("quote") },
  { label: "Code block", Icon: CodeBlock, change: codeBlock },
  { label: "Table", Icon: Table, change: (text, start, end) => insertBlock(text, start, end, table, [2, 10]) },
  { label: "Divider", Icon: Minus, change: (text, start, end) => insertBlock(text, start, end, "---") },
  null,
  { label: "Link", keys: "Ctrl+K", Icon: Link, change: linkSelection },
  { label: "Link to a note", Icon: BracketsSquare, change: (text, start, end) => wrapSelection(text, start, end, "[[", "]]") },
];
const shortcuts: Record<string, Change> = { b: wrap("**"), i: wrap("*"), k: linkSelection };
const listLine = /^[ \t]*([-*+] |\d+[.)] )/;

/** The writing keys of the note body: Ctrl+B, Ctrl+I, Ctrl+K, Enter that carries a list on, and Tab that moves a list item in or out. */
export function noteKeys(event: KeyboardEvent<HTMLTextAreaElement>, onChange: (text: string) => void) {
  if (event.nativeEvent.isComposing || event.altKey) return;
  const field = event.currentTarget, command = event.ctrlKey || event.metaKey;
  let change: Change | undefined;
  if (command && !event.shiftKey) change = shortcuts[event.key.toLowerCase()];
  else if (command) return;
  else if (event.key === "Enter" && !event.shiftKey) change = continueList;
  else if (event.key === "Tab") {
    // Tab keeps its usual job of leaving the field, except on a list item.
    const from = field.value.lastIndexOf("\n", field.selectionStart - 1) + 1;
    if (listLine.test(field.value.slice(from))) change = (text, start, end) => indentLines(text, start, end, event.shiftKey);
  }
  if (change && run(field, change, onChange)) event.preventDefault();
}

export function NoteToolbar({ field, onChange }: { field: RefObject<HTMLTextAreaElement | null>; onChange: (text: string) => void }) {
  const history = (command: "undo" | "redo") => { field.current?.focus({ preventScroll: true }); document.execCommand(command); };
  // The buttons must not take the focus, or the selection they work on would be lost.
  return <div className="jv-lib-tools" role="toolbar" aria-label="Formatting" onMouseDown={event => event.preventDefault()}>
    <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Undo" title="Undo (Ctrl+Z)" onClick={() => history("undo")}><ArrowCounterClockwise size={15} aria-hidden="true" /></button>
    <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Redo" title="Redo (Ctrl+Y)" onClick={() => history("redo")}><ArrowClockwise size={15} aria-hidden="true" /></button>
    {tools.map((tool, index) => tool
      ? <button type="button" className="jv-icon-btn jv-icon-btn--sm" key={tool.label} aria-label={tool.label} title={tool.label + (tool.keys ? " (" + tool.keys + ")" : "")}
        onClick={() => run(field.current, tool.change, onChange)}><tool.Icon size={15} aria-hidden="true" /></button>
      : <span className="jv-lib-tools__gap" key={index} aria-hidden="true" />)}
  </div>;
}
