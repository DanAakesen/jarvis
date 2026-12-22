import { htmlToText } from "./format.ts";

/**
 * Shorten, done on this PC with no service call. It never cuts a sentence short and never rewrites: it proposes removing whole lines of
 * pleasantries from a closed list ("I hope this finds you well", "Please let me know if you have any questions") and the person sees
 * exactly those lines before anything changes. A line with a number, a date, a day, a link, an address or a negation is never proposed,
 * whatever else it says. Links, formatting and the quoted history are left byte for byte as they were. The caller keeps the exact previous
 * body, so Undo rewrite is lossless.
 */
const quoteStart = /^(>|On .+ wrote:\s*$|Den .+ skrev .*:\s*$|-{2,}\s*Original)/m;
const htmlQuote = /<(blockquote|div class="gmail_quote)/i;

const FILLER: RegExp[] = [
  /^(i )?hope (this|that)( email| message| note)? finds you (well|in good health|in good spirits)$/,
  /^(i )?hope you('| a)re (doing )?(well|good|great)( (today|this week))?$/,
  /^(i )?hope (this|that) helps$/,
  /^(please )?let me know if you have any (further |other |more )?(questions|queries)$/,
  /^(please )?feel free to (reach out|contact me|get in touch)( to me)?( if you have any (further |other |more )?(questions|queries))?$/,
  /^(i )?(look|am looking) forward to (hearing from you|your reply|your response)( soon)?$/,
  /^looking forward to (hearing from you|your reply|your response)( soon)?$/,
  /^(thanks|thank you)( so much| very much)? (in advance|for your (time|help|patience|understanding))$/,
  /^(i )?(really )?appreciate your (time|help|patience|understanding)$/,
];
// Anything that carries a fact: figures, dates, days, links, addresses, conditions and negations.
const risky = /\d|https?:|www\.|@|n['’]t\b|\b(not|no|never|none|nothing|cannot|without|unless|except|only|but|however|before|after|until|deadline|today|tomorrow|tonight|yesterday|mon|tue|wed|thu|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december)\b/i;

const norm = (line: string) => line.toLowerCase().replace(/\s+/g, " ").replace(/[\s.!,]+$/, "").trim();
/** True for a whole line that is only a pleasantry from the closed list and carries no fact. */
export const removable = (line: string) => {
  const n = norm(line);
  return n.length > 0 && n.length <= 120 && !risky.test(n) && FILLER.some(r => r.test(n));
};

export type Body = { text: string; html: string | null };
/** What Shorten would do: the exact lines that go, the body as it is now (the proposal is void if it changes) and the body after. */
export type ShortenProposal = { lines: string[]; before: Body; after: Body };

/** Drops the removable lines of plain text, and one neighbouring blank line for each so no gap is left behind. */
function trimLines(written: string): { text: string; gone: string[] } {
  const lines = written.split("\n");
  const drop = new Set<number>(), gone: string[] = [];
  lines.forEach((line, i) => {
    if (!removable(line)) return;
    drop.add(i); gone.push(line.trim());
    if (i > 0 && !lines[i - 1]!.trim() && !drop.has(i - 1)) drop.add(i - 1);
    else if (i + 1 < lines.length && !lines[i + 1]!.trim()) drop.add(i + 1);
  });
  return { text: lines.filter((_, i) => !drop.has(i)).join("\n"), gone };
}

/** Removes whole simple blocks (`<div>`/`<p>` with no tag inside) from rich text. A block with a link, bold or any nested tag is left alone. */
function trimBlocks(html: string): { html: string; gone: string[] } {
  const gone: string[] = [];
  const next = html.replace(/<(div|p)(\s[^>]*)?>([^<]*)<\/\1>\s*/gi, (whole, _tag, _attrs, inner: string) => {
    const text = htmlToText(inner).trim();
    if (!removable(text)) return whole;
    gone.push(text);
    return "";
  });
  return { html: next, gone };
}

/** The lines Shorten would remove and the body that would result, or null when there is nothing it can remove safely. */
export function proposeShorter(body: Body): ShortenProposal | null {
  if (body.html) {
    const at = body.html.search(htmlQuote);
    const head = at < 0 ? body.html : body.html.slice(0, at), tail = at < 0 ? "" : body.html.slice(at);
    const cut = trimBlocks(head);
    if (!cut.gone.length) return null;
    const html = cut.html + tail;
    return { lines: cut.gone, before: body, after: { html, text: htmlToText(html) } };
  }
  const at = body.text.search(quoteStart);
  const head = at < 0 ? body.text : body.text.slice(0, at), tail = at < 0 ? "" : body.text.slice(at);
  const cut = trimLines(head);
  if (!cut.gone.length) return null;
  return { lines: cut.gone, before: body, after: { html: null, text: cut.text + tail } };
}
