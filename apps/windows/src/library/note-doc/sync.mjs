// Brings an open editor to new text without starting over. A note that changed on the vault while the writer has unsaved edits
// (a task was ticked there) keeps those edits, the cursor and the undo steps: only the blocks that differ are replaced.
import { Slice } from "prosemirror-model";
import { parseNote } from "./index.mjs";
import { layoutNote, serializeNote } from "./serialize.mjs";

const sameAttrs = (a, b) => JSON.stringify(a.attrs) === JSON.stringify(b.attrs);

/** Makes `oldNode` (at `from` in the transaction) match `newNode`, touching only what differs. Positions before `from` never move. */
function patch(tr, from, oldNode, newNode) {
  if (oldNode.eq(newNode)) return;
  if (oldNode.type !== newNode.type || oldNode.isText) { tr.replaceWith(from, from + oldNode.nodeSize, newNode); return; }
  if (!oldNode.inlineContent && oldNode.childCount === newNode.childCount) {
    const at = [];
    oldNode.forEach((_child, offset) => at.push(from + 1 + offset));
    for (let i = oldNode.childCount - 1; i >= 0; i--) patch(tr, at[i], oldNode.child(i), newNode.child(i));
  } else {
    const start = oldNode.content.findDiffStart(newNode.content);
    if (start != null) {
      let { a: endOld, b: endNew } = oldNode.content.findDiffEnd(newNode.content);
      const overlap = start - Math.min(endOld, endNew);
      if (overlap > 0) { endOld += overlap; endNew += overlap; }
      tr.replace(from + 1 + start, from + 1 + endOld, newNode.slice(start, endNew));
    }
  }
  if (!sameAttrs(oldNode, newNode)) tr.setNodeMarkup(from, null, newNode.attrs, newNode.marks);
}

/**
 * A transaction that turns the document of `state` into the one `text` reads as, outside the undo history, or null when that
 * cannot be done exactly (the caller then replaces the whole document). The blocks that read the same in both texts are left alone.
 */
export function syncTransaction(state, text) {
  let next;
  try { next = parseNote(text); } catch { return null; }
  const old = state.doc;
  if (["lead", "tail", "eol"].some(name => old.attrs[name] !== next.attrs[name])) return null;
  const was = layoutNote(old), now = layoutNote(next);
  // A block is identified by what it writes, with the blank lines before it.
  const key = (layout, at) => layout.text.slice(at ? layout.spans[at - 1].end : 0, layout.spans[at].end);
  const oldCount = was.spans.length, newCount = now.spans.length;
  let head = 0;
  while (head < oldCount && head < newCount && key(was, head) === key(now, head)) head++;
  let tail = 0;
  while (tail < oldCount - head && tail < newCount - head && key(was, oldCount - 1 - tail) === key(now, newCount - 1 - tail)) tail++;
  const oldBlocks = oldCount - head - tail, newBlocks = newCount - head - tail;
  const tr = state.tr.setMeta("addToHistory", false);
  try {
    if (oldBlocks === newBlocks) {
      for (let i = oldBlocks - 1; i >= 0; i--) {
        const from = was.spans[head + i].from;
        patch(tr, from, old.nodeAt(from), next.nodeAt(now.spans[head + i].from));
      }
    } else {
      const from = head < oldCount ? was.spans[head].from : was.spans[oldCount - 1].to;
      const to = oldBlocks ? was.spans[oldCount - tail - 1].to : from;
      const slice = newBlocks ? next.slice(now.spans[head].from, now.spans[newCount - tail - 1].to) : Slice.empty;
      tr.replace(from, to, slice);
    }
  } catch { return null; }
  return serializeNote(tr.doc) === text ? tr : null;
}
