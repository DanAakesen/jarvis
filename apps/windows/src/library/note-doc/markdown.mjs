// Clipboard images and saved notes must agree on exactly where Markdown syntax ends.
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";

const processor = unified().use(remarkParse).use(remarkGfm);
export const parseSource = text => processor.parse(text);

/** Only an entire image can be replaced by its caption. Anything else must keep its visible text. */
export function imageLabel(raw) {
  if (!raw.startsWith("![") || !raw.endsWith(")")) return null;
  const blocks = parseSource(raw).children;
  if (blocks.length !== 1 || blocks[0].type !== "paragraph" || blocks[0].children.length !== 1) return null;
  const node = blocks[0].children[0];
  if (node.type !== "image" || node.position.start.offset !== 0 || node.position.end.offset !== raw.length) return null;
  return node.alt || "Image";
}
