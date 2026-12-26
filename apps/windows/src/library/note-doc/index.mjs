// The note body as an editor document and back. Nothing is converted when a note is opened: the document keeps the source of
// every block, and the writer only produces new text for blocks that were edited.
import { readBlocks, readAsSource } from "./parse.mjs";
import { serializeNote, layoutNote } from "./serialize.mjs";

export { schema, sigOf } from "./schema.mjs";
export { serializeNote, layoutNote };

/**
 * Reads a note body. If the document would not write back to exactly the same text, the note opens as one source block, so
 * opening and saving can never change a note that was not edited.
 */
export function parseNote(source) {
  try {
    const doc = readBlocks(source);
    if (serializeNote(doc) === source) return doc;
  } catch { /* falls through to the source block */ }
  return readAsSource(source);
}
