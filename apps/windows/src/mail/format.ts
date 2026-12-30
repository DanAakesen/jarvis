import type { Address, Sender, UnknownSender } from "./mail-types.ts";

const bidi = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g;
// eslint-disable-next-line no-control-regex
const control = /[\u0000-\u001f\u007f]/g;
const email = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\.]{2,}$/;

export const isEmail = (value: string) => value.length <= 254 && email.test(value) && !value.includes("..");
/** Text from a mail header, safe to draw: no direction overrides or control characters. */
export const plain = (value: string) => value.replace(bidi, "").replace(control, " ").replace(/\s+/g, " ").trim();
const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
/** A code point that is plain text: not a control, a surrogate, a direction control, a byte-order mark or past Unicode. */
const drawable = (code: number) => code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code < 0xa0) && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) && !(code >= 0x200b && code <= 0x200f) && !(code >= 0x202a && code <= 0x202e) && !(code >= 0x2060 && code <= 0x2069) && code !== 0x061c && code !== 0xfeff && (code & 0xfffe) !== 0xfffe;
/**
 * Gmail snippets arrive HTML-escaped (`Don&#39;t`, `&amp;`). This turns the six common names and valid numeric references into the
 * characters they stand for, once, as text: the output is never parsed again (`&amp;lt;` becomes `&lt;`, not `<`), nothing is
 * rendered or fetched, and anything unknown or not drawable stays as written.
 */
export const decodeEntities = (value: string) => value.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,4}));/g, (whole, dec?: string, hex?: string, name?: string) => {
  if (name) return Object.hasOwn(named, name) ? named[name] : whole;
  const code = dec ? Number(dec) : parseInt(hex!, 16);
  return drawable(code) ? (code === 0xa0 ? " " : String.fromCodePoint(code)) : whole;
});
/**
 * What an empty list says. When the answer may be partial (the mirror is still syncing, a term was left out, or the list is a saved copy)
 * it says nothing was found yet, never that nothing exists.
 */
export const emptyWords = (state: { query: string; unreadOnly: boolean; partial: boolean; stale: boolean }, name: string) =>
  state.partial || state.stale ? "Nothing found yet. Mail is still syncing or this search is not exhaustive, so more results may exist."
    : state.query ? "No conversation matches that search."
    : state.unreadOnly ? "Nothing unread in " + name + "."
    : name === "Needs reply" ? "Nothing looks like it needs a reply."
    : name === "Waiting for others" ? "Nothing looks like it is waiting on someone."
    : name + " is empty.";
export const nameOf = (address: Address) => plain(address.name ?? "") || plain(address.email);
export const initials = (address: Address) => {
  const words = nameOf(address).replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((words[0]?.[0] ?? "?") + (words.length > 1 ? words[words.length - 1][0] : "")).toUpperCase();
};
export const sameAddress = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export const people = (list: Address[]) => list.map(nameOf).join(", ");
/** Whether the address has a name of its own, as opposed to only the address that nameOf falls back to. */
export const hasName = (address: Address) => { const name = plain(address.name ?? ""); return !!name && !sameAddress(name, address.email); };
/** Every address in full, as "Name <address>" or the bare address, so a name can never stand in for where mail goes. */
export const fullAddresses = (list: Address[]) => list.map(a => hasName(a) ? plain(a.name!) + " <" + plain(a.email) + ">" : plain(a.email)).join(", ");
/** Whether two messages go to the same people (To and Cc together, in any order). */
export const sameRecipients = (a: { to: Address[]; cc: Address[] }, b: { to: Address[]; cc: Address[] }) => {
  const key = (m: { to: Address[]; cc: Address[] }) => [...m.to, ...m.cc].map(x => x.email.trim().toLowerCase()).sort().join("\n");
  return key(a) === key(b);
};
/**
 * Whether each message's own head should name its sender. When every message comes from one person that is said once, by the bar above the letter;
 * otherwise the first message and every change of sender name theirs, and a message from the same sender as the one before stays quiet.
 */
export const saysSender = (messages: { from: Sender }[]) => {
  const one = messages.every(m => sameSender(m.from, messages[0]!.from));
  return messages.map((m, i) => !one && (i === 0 || !sameSender(m.from, messages[i - 1]!.from)));
};

/**
 * Whether a sender has a verified address. `{unknown: true}` is the service's word for one it could not verify; since contract 922cbb8b2 it also carries
 * `email: ""` so older clients keep working. An object with no or an empty address (the earlier shape, or a malformed answer) is treated the same,
 * so nothing here ever reads `.email` of a sender that has none.
 */
export const isKnown = (sender: Sender): sender is Address => typeof (sender as Address)?.email === "string" && (sender as Address).email.length > 0 && (sender as UnknownSender).unknown !== true;
/** The service's own word for a sender it could not verify (as opposed to a blank one on an old draft row). */
export const isUnknown = (sender: Sender) => (sender as UnknownSender)?.unknown === true;
/** Unknown senders are never "the same" as anyone, not even each other: a name in a header is not an identity. */
export const sameSender = (a: Sender, b: Sender) => isKnown(a) && isKnown(b) && sameAddress(a.email, b.email);
export const UNKNOWN_SENDER = "Unknown sender";
/** What to call a sender: its name or address, or "Unknown sender". The header name of an unknown sender is shown apart (`unknownName`), never as who it is. */
export const senderName = (sender: Sender) => isKnown(sender) ? nameOf(sender) : UNKNOWN_SENDER;
/** The header text an unknown sender came with, as plain text only. Empty when there is none or the sender is known. */
export const unknownName = (sender: Sender) => isKnown(sender) ? "" : plain((sender as UnknownSender)?.name ?? "");
export const senderInitials = (sender: Sender) => isKnown(sender) ? initials(sender) : "?";
export const senderFull = (sender: Sender) => isKnown(sender) ? fullAddresses([sender]) : UNKNOWN_SENDER + (unknownName(sender) ? " (named “" + unknownName(sender) + "”, no verified address)" : "");

/** "Anna Example <anna@example.test>, bo@example.test" into addresses; what is not an address is returned apart so the field can say so. */
export function parseAddresses(text: string): { ok: Address[]; bad: string[] } {
  const ok: Address[] = [], bad: string[] = [];
  const parts: string[] = [];
  let part = "", quoted = false, angle = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === "<") angle = true;
    if (!quoted && ch === ">") angle = false;
    if (!quoted && !angle && (ch === "," || ch === ";" || ch === "\n")) { parts.push(part); part = ""; } else part += ch;
  }
  parts.push(part);
  for (const raw of parts.map(p => p.trim()).filter(Boolean)) {
    const named = /^(.*?)\s*<([^<>]+)>$/.exec(raw);
    const address = (named ? named[2] : raw).trim(), name = named ? plain(named[1].replace(/^"|"$/g, "")) : "";
    if (!isEmail(address)) bad.push(raw);
    else if (!ok.some(a => sameAddress(a.email, address))) ok.push(name ? { name, email: address } : { email: address });
  }
  return { ok, bad };
}

const risky = new Set(["exe", "msi", "bat", "cmd", "com", "scr", "pif", "js", "jse", "vbs", "vbe", "wsf", "wsh", "ps1", "psm1", "lnk", "jar", "hta", "reg", "dll", "cpl", "msc", "iso", "img", "appx", "msix", "docm", "xlsm", "pptm"]);
/** A file name from mail, safe to draw and to offer as a download name: no path, no direction overrides, no trailing dots. */
export function fileName(name: string) {
  const base = plain(name).split(/[\\/]/).pop()!.replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/, "");
  return base.slice(0, 120) || "attachment";
}
/** An attachment that can run code on Windows, or hide that it can (a double extension). The owner is asked before saving it. */
export const riskyFile = (name: string) => {
  const parts = fileName(name).toLowerCase().split(".");
  return parts.length > 1 && risky.has(parts[parts.length - 1]);
};
export const size = (bytes: number) => bytes < 1024 ? bytes + " B" : bytes < 1048576 ? Math.round(bytes / 1024) + " kB" : (bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0) + " MB";

/** Time today, the weekday within the last week, the date after that. */
export function shortDate(value: string, now = new Date()) {
  const date = new Date(value);
  if (Number.isNaN(+date)) return "";
  const day = (d: Date) => Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86_400_000);
  const age = day(now) - day(date);
  if (age === 0) return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (age === 1) return "Yesterday";
  if (age > 1 && age < 7) return date.toLocaleDateString(undefined, { weekday: "short" });
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}
export const longDate = (value: string) => Number.isNaN(+new Date(value)) ? "" : new Date(value).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const textToHtml = (text: string) => text.split(/\n/).map(line => "<div>" + (escape(line) || "<br>") + "</div>").join("");

// The blocks the service reads a draft's HTML by: each starts and ends a line, so neighbouring words and links never join.
const blocks = new Set("address article aside blockquote br caption center dd details dialog dir div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li main menu nav ol p pre section summary table tbody td tfoot th thead tr ul".split(" "));
// A comment, an element whose content is never read, or one tag (a ">" inside a quoted attribute stays in it).
const markup = /<!--[\s\S]*?(?:-->|$)|<(head|title|script|style|template|noscript|svg|math|object|iframe|audio|video|canvas|textarea|select|button)\b(?:"[^"]*"|'[^']*'|[^'">])*(?<!\/)>[\s\S]*?(?:<\/\1\s*>|$)|<(\/?)([a-z][^\s/>]*)(?:"[^"]*"|'[^']*'|[^'">])*>|<![^>]*>/gi;

/** The words of a draft's HTML, and each line of them with where its markup begins. */
function reading(html: string) {
  let text = "", line = "", at = -1, open = -1, last = 0;
  const lines: { words: string; at: number }[] = [];
  const write = (to: number) => {
    const words = decodeEntities(html.slice(last, to)).replace(/\u00a0/g, " ");
    if (at < 0 && words.trim()) at = open < 0 ? last : open;
    text += words; line += words;
  };
  const end = () => {
    if (!line.trim()) return;
    lines.push({ words: line.replace(/\s+/g, " ").trim(), at });
    line = ""; at = open = -1;
  };
  for (const match of html.matchAll(markup)) {
    write(match.index);
    last = match.index + match[0].length;
    const tag = match[3]?.toLowerCase(), closing = match[2] === "/";
    if (!tag) continue;
    if (blocks.has(tag)) {
      end();
      if (tag === "br" || (text && !text.endsWith("\n"))) text += "\n";
    }
    if (closing) { if (!line.trim()) open = -1; }
    else if (open < 0 && tag !== "br") open = match.index;
  }
  write(html.length); end();
  return { text: text.trim(), lines };
}
export const htmlToText = (html: string) => reading(html).text;

/** Whether writing `word` as plain text leads where `href` leads. */
function leadsTo(href: string, word: string) {
  const shown = word.replace(/^[(<[{"']+/, "").replace(/[)>\]}"'.,;:!?]+$/, "");
  if (/^(?:mailto|tel):/i.test(href)) return shown.toLowerCase() === href.slice(href.indexOf(":") + 1).toLowerCase();
  // An address written without a scheme is read as http.
  try { return new URL(/^https?:\/\//i.test(shown) ? shown : "http://" + shown).href === new URL(href).href; } catch { return false; }
}

const inline = "(?:<\\/?(?:a|b|strong|i|em|u|s|strike|del|ins|span|font|small|sub|sup|code)\\b[^>]*>)*";
const joinsBefore = new RegExp("[\\p{L}\\p{N}]" + inline + "$", "u"), joinsAfter = new RegExp("^" + inline + "[\\p{L}\\p{N}]", "u");

/**
 * The service saves a draft's words and tags, never a link's address, and refuses a link whose words are not its address. So each link
 * is written as plain words with its destination readable beside or instead of them.
 */
export function spellOutLinks(html: string) {
  return html.replace(/<a\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/a>/gi, (link: string, attributes: string, inner: string, at: number) => {
    const found = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
    const href = found ? decodeEntities(found[1] ?? found[2]!).trim() : "";
    if (!href || href.startsWith("#")) return link;
    const address = /^(?:mailto:[^?#]*|tel:.*)$/i.test(href) ? href.slice(href.indexOf(":") + 1) : href;
    const bare = (value: string) => value.replace(/^(?:https?:\/\/|mailto:|tel:)/i, "").replace(/\/$/, "").toLowerCase();
    const before = html.slice(0, at), rest = html.slice(at + link.length);
    const alone = (value: string) => (joinsBefore.test(before) ? " " : "") + value + (joinsAfter.test(rest) ? " " : "");
    const words = htmlToText(inner);
    if (!/\s/.test(words) && leadsTo(href, words)) return alone(inner);
    if (words && bare(words) === bare(address)) return alone(escape(address));
    const after = htmlToText(rest.slice(0, address.length * 2 + 200)).split(/\s+/)[0]!;
    if (words.split(/\s+/).some(word => leadsTo(href, word)) || leadsTo(href, after)) return inner;
    if (!words) return inner + alone(escape(address));
    return inner + " (" + escape(address) + ")" + (joinsAfter.test(rest) ? " " : "");
  });
}

// Where quoted history starts: a ">" mark, "On … wrote:" or "Den … skrev …:" (which may wrap once), a forwarded or Outlook header.
const quoteLine = /^(?:>|On [^\n]{0,200}?(?:\n[^\n]{0,120}?)?\bwrote\s*:[ \t]*$|Den [^\n]{0,200}?(?:\n[^\n]{0,120}?)?\bskrev\b[^\n]*:[ \t]*$|-{2,}[ \t]*(?:Original|Forwarded|Videresendt|Oprindelig)|(?:From|Fra):[^\n]*\n(?:Sent|Sendt|Date|Dato):)/m;
export const quoteAt = (text: string) => text.search(quoteLine);
/** Where the quoted history starts in a draft's HTML, attribution included, or -1. */
export function quoteAtHtml(html: string) {
  const { lines } = reading(html);
  const words = lines.map(l => l.words).join("\n"), found = quoteAt(words);
  const line = found < 0 ? -1 : lines[words.slice(0, found).split("\n").length - 1]!.at;
  const block = html.search(/<blockquote\b/i);
  return line < 0 ? block : block < 0 ? line : Math.min(line, block);
}
