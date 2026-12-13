/** Puts a line mark (a heading, a list item, a task) at the start of the line the caret is on, or takes it off again. */
export function markLine(text, at, mark) {
  const start = text.lastIndexOf("\n", at - 1) + 1;
  const marked = text.startsWith(mark, start);
  const caret = Math.max(start, at + (marked ? -mark.length : mark.length));
  return {
    text: text.slice(0, start) + (marked ? "" : mark) + text.slice(start + (marked ? mark.length : 0)),
    start: caret,
    end: caret,
  };
}
/** Puts the two marks around the selection and keeps the selection on the words inside. */
export function wrapSelection(text, start, end, open, close = open) {
  return {
    text: text.slice(0, start) + open + text.slice(start, end) + close + text.slice(end),
    start: start + open.length,
    end: end + open.length,
  };
}

const lineMark = /^([ \t]*)(#{1,6} |> |[-*+] \[[ xX]\] |[-*+] |\d+[.)] )?/;
const kinds = { bullet: /^[-*+] $/, task: /^[-*+] \[[ xX]\] $/, number: /^\d+[.)] $/, quote: /^> $/ };
const kindOf = mark => !mark ? "" : mark.startsWith("#") ? "h" + (mark.length - 1) : Object.keys(kinds).find(kind => kinds[kind].test(mark));
const markOf = (kind, index) => kind === "bullet" ? "- " : kind === "task" ? "- [ ] " : kind === "number" ? index + 1 + ". " : kind === "quote" ? "> " : "#".repeat(+kind.slice(1)) + " ";
/** The lines the selection touches: where they start and end in the text. */
function span(text, start, end) {
  const from = text.lastIndexOf("\n", start - 1) + 1;
  const last = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const stop = text.indexOf("\n", last);
  return [from, stop < 0 ? text.length : stop];
}
function replaceLines(text, start, end, change) {
  const [from, to] = span(text, start, end);
  const lines = text.slice(from, to).split("\n"), next = change(lines).join("\n");
  const moved = next.length - (to - from);
  return { text: text.slice(0, from) + next + text.slice(to), ...(start === end ? { start: Math.max(from, start + moved), end: Math.max(from, start + moved) } : { start: from, end: from + next.length }) };
}
/** Makes every selected line a heading ("h1" to "h6"), a "bullet", "number" or "task" item or a "quote"; lines that all are one already become plain text again. */
export function markLines(text, start, end, kind) {
  return replaceLines(text, start, end, lines => {
    const used = lines.length === 1 ? [0] : lines.flatMap((line, index) => line.trim() ? [index] : []);
    const all = used.every(index => kindOf(lineMark.exec(lines[index])[2]) === kind);
    return lines.map((line, index) => {
      const at = used.indexOf(index);
      if (at < 0) return line;
      const [whole, indent] = lineMark.exec(line);
      return indent + (all ? "" : markOf(kind, at)) + line.slice(whole.length);
    });
  });
}
/** Moves the selected lines one step in, or one step out. */
export function indentLines(text, start, end, out = false) {
  return replaceLines(text, start, end, lines => lines.map(line => out ? line.replace(/^(\t| {1,4})/, "") : line.trim() || lines.length === 1 ? "\t" + line : line));
}
/** Puts the two marks around the selection, or takes them off when they are already there. */
export function toggleWrap(text, start, end, open, close = open) {
  if (text.slice(start - open.length, start) === open && text.slice(end, end + close.length) === close) {
    return { text: text.slice(0, start - open.length) + text.slice(start, end) + text.slice(end + close.length), start: start - open.length, end: end - open.length };
  }
  return wrapSelection(text, start, end, open, close);
}
/** Makes the selection a link and leaves the caret where the next thing is typed: the words, or the address. */
export function linkSelection(text, start, end) {
  const at = start === end ? start + 1 : end + 3;
  return { text: text.slice(0, start) + "[" + text.slice(start, end) + "]()" + text.slice(end), start: at, end: at };
}
/** Puts a block (a table, a code block, a rule) on lines of its own; `select` is the part of the block left selected. */
export function insertBlock(text, start, end, block, select = [block.length, block.length]) {
  const before = text.slice(0, start), after = text.slice(end);
  const lead = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const trail = after.startsWith("\n\n") ? "" : after.startsWith("\n") || !after ? "\n" : "\n\n";
  const base = start + lead.length;
  return { text: before + lead + block + trail + after, start: base + select[0], end: base + select[1] };
}
export const table = "| Column 1 | Column 2 |\n| --- | --- |\n|  |  |";
/** What Enter does at the end of a list item, task or quote: the next one starts, and an empty one ends the list. Undefined on any other line. */
export function continueList(text, start, end) {
  if (start !== end) return;
  const from = text.lastIndexOf("\n", start - 1) + 1;
  const found = /^([ \t]*)([-*+] \[[ xX]\] |[-*+] |\d+[.)] |> )(.*)$/.exec(text.slice(from, start));
  if (!found) return;
  const [, indent, mark, rest] = found;
  if (!rest.trim() && (text[start] === "\n" || start === text.length)) return { text: text.slice(0, from) + text.slice(start), start: from, end: from };
  const next = "\n" + indent + (/^\d/.test(mark) ? parseInt(mark) + 1 + mark.replace(/^\d+/, "") : mark.replace(/\[[xX]\]/, "[ ]"));
  return { text: text.slice(0, start) + next + text.slice(start), start: start + next.length, end: start + next.length };
}
