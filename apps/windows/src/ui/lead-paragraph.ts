type Node = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: Node[] };

/** The longest first paragraph that still reads as a spoken opening line. */
export const LEAD_MAX_CHARS = 140;
/** A lead longer than this is still a lead, but reads at a calmer size than a short opening line. */
export const LEAD_SHORT_CHARS = 64;

function plain(node: Node): string | null {
  if (node.type === "text") return node.value ?? "";
  if (node.type !== "element" || !["strong", "em", "p", "a"].includes(node.tagName ?? "")) return null;
  let text = "";
  for (const child of node.children ?? []) {
    const part = plain(child);
    if (part === null) return null;
    text += part;
  }
  return text;
}

/**
 * Rehype plugin: marks the reply's own opening paragraph as a lead when it is a short, clean sentence that is followed by more
 * content. It only adds a class. The text, links, code, tables and lists of the reply are never changed, split or shortened.
 */
export function markLeadParagraph() {
  return (tree: Node) => {
    const blocks = (tree.children ?? []).filter(node => node.type === "element");
    const first = blocks[0];
    if (blocks.length < 2 || first?.tagName !== "p") return;
    const text = plain(first)?.trim();
    if (!text || text.length > LEAD_MAX_CHARS || text.includes("\n") || /[:;]$/.test(text)) return;
    if ((text.match(/[.!?…](?=\s|$)/g) ?? []).length > 2) return;
    const className = Array.isArray(first.properties?.className) ? first.properties.className : [];
    first.properties = { ...first.properties, className: [...className, "jv-lead", ...(text.length > LEAD_SHORT_CHARS ? ["jv-lead--long"] : [])] };
    splitLead(first);
  };
}

const span = (name: string, value: string): Node => ({ type: "element", tagName: "span", properties: { className: [name] }, children: [{ type: "text", value }] });

/** A plain two-sentence lead is wrapped as two spans so the second phrase can carry the accent. The words stay exactly as written. */
function splitLead(lead: Node) {
  const [only] = lead.children ?? [];
  if (lead.children?.length !== 1 || only.type !== "text" || !only.value) return;
  const cut = only.value.match(/^(\s*\S.*?[.!?…])(\s+)(\S[\s\S]*)$/);
  if (!cut || /[.!?…](?=\s)/.test(cut[3].slice(0, -1))) return;
  lead.children = [span("jv-lead__a", cut[1]), { type: "text", value: cut[2] }, span("jv-lead__b", cut[3])];
}

const MOMENT = /(?<![\w.:])(?:(?:[01]?\d|2[0-3]):[0-5]\d(?:\s?[ap]\.?m\.?)?|(?:1[0-2]|[1-9])\s?[ap]\.?m\.?)(?![\w:])/gi;

/**
 * Rehype plugin: wraps genuine clock times in the reply's own words (18:35, 6:30 pm, 7am) so Interactive Chat can tint them.
 * Code, preformatted text and links keep their text untouched, and no word is added, moved or removed.
 */
export function markMoments() {
  const visit = (node: Node) => {
    if (node.type === "element" && ["code", "pre", "a", "script", "style"].includes(node.tagName ?? "")) return;
    const children: Node[] = [];
    for (const child of node.children ?? []) {
      if (child.type !== "text" || !child.value) { visit(child); children.push(child); continue; }
      let from = 0;
      for (const match of child.value.matchAll(MOMENT)) {
        if (match.index > from) children.push({ type: "text", value: child.value.slice(from, match.index) });
        children.push(span("jv-time", match[0]));
        from = match.index + match[0].length;
      }
      if (from === 0) children.push(child);
      else if (from < child.value.length) children.push({ type: "text", value: child.value.slice(from) });
    }
    if (node.children) node.children = children;
  };
  return (tree: Node) => visit(tree);
}
