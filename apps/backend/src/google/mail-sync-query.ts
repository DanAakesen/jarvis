import type { MailAddress, MailMessage, MailThread, MailThreadsQuery, MailUnknownSender } from '@jarvis/contracts';
import { notArchived } from './mail-read.js';
import type { MirrorMessage, ThreadQuery, Token, TokenKind } from './mail-sync-types.js';

const maxToken = 48;
const textTokens = 120;
const maxFilters = 8;

/** A body stored unavailable because a part came back shorter or longer than Gmail declared. Unlike invalid, unsupported or too large parts, a repeated read can succeed. */
export const isTruncated = (m: Pick<MirrorMessage, 'state' | 'message'>) =>
  m.state === 'unavailable' && (m.message.contentGap?.parts.some(p => p.reason === 'incomplete') ?? false);

export function words(text: string): string[] {
  return text.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 0 && w.length <= maxToken && (w.length > 1 || /\d/u.test(w)));
}

/** The words the local search matches on. Indexed once when a thread is mirrored; prefix matching happens at read time. */
export function tokensFor(thread: MailThread, messages: readonly MailMessage[]): Token[] {
  const sets: Record<TokenKind, Set<string>> = { x: new Set(), f: new Set(), t: new Set(), s: new Set(), a: new Set() };
  const add = (kind: TokenKind, values: Iterable<string>, also = true) => {
    for (const v of values) {
      sets[kind].add(v);
      if (also && kind !== 'x' && sets.x.size < textTokens * 2) sets.x.add(v);
    }
  };
  const address = (kind: 'f' | 't', a: MailAddress | MailUnknownSender) => {
    if ('unknown' in a) return add(kind, words(a.name ?? '')); // an unknown sender has no address, only display text
    const email = a.email.toLowerCase();
    if (email.length <= 64) add(kind, [email]);
    add(kind, words(email + ' ' + (a.name ?? '')));
  };
  add('s', words(thread.subject));
  for (const m of messages) {
    address('f', m.from);
    for (const a of [...m.to, ...m.cc]) address('t', a);
    add('s', words(m.subject));
    for (const file of m.attachments) add('a', words(file.name));
  }
  add('x', words(thread.snippet));
  const body = new Set<string>();
  let budget = 80_000;
  for (const m of messages) {
    if (budget <= 0 || body.size >= textTokens) break;
    const text = m.text.slice(0, Math.min(20_000, budget));
    budget -= text.length;
    for (const w of words(text)) if (body.size < textTokens) body.add(w);
  }
  add('x', body, false);
  return (Object.entries(sets) as [TokenKind, Set<string>][]).flatMap(([kind, set]) => [...set].map(token => ({ kind, token })));
}

export interface Parsed { query: Omit<ThreadQuery, 'limit' | 'cursor'>; unsupported: string[]; anywhere: boolean }
const unreadLabel = 'UNREAD';

function day(value: string): number | undefined {
  if (/^\d{9,11}$/u.test(value)) return Number(value) * 1000;
  const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/u.exec(value);
  if (!m) return undefined;
  const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(at) ? at : undefined;
}
function ago(value: string, now: number): number | undefined {
  const m = /^(\d{1,4})([dmy])$/iu.exec(value);
  if (!m) return undefined;
  const n = Number(m[1]);
  const days = { d: 1, m: 30, y: 365 }[m[2]!.toLowerCase() as 'd' | 'm' | 'y'];
  return now - n * days * 86_400_000;
}
const systemFolders: Record<string, string> = { inbox: 'INBOX', sent: 'SENT', trash: 'TRASH', spam: 'SPAM', drafts: 'DRAFT', starred: 'STARRED', important: 'IMPORTANT', unread: unreadLabel };

/**
 * The subset of Gmail search the mirror answers: words (every word must match, a word matches as a prefix),
 * from: to: cc: subject: filename:, label: in: category: is:unread|read|starred|important, has:attachment,
 * before: after: older_than: newer_than:, and a leading - to negate any of these. Anything else, such as OR,
 * parentheses, larger: or list:, is returned in `unsupported` and is not applied.
 */
export function parseSearch(text: string, now = Date.now()): Parsed {
  const query: Parsed['query'] = { labels: [], notLabels: [], terms: [] };
  const unsupported: string[] = [];
  let anywhere = false;
  const parts = text.match(/-?(?:\w+:)?(?:"[^"]*"|\S+)/gu) ?? [];
  for (const part of parts) {
    const not = part.startsWith('-') && part.length > 1;
    const body = not ? part.slice(1) : part;
    const op = /^(\w+):(.*)$/su.exec(body);
    const bare = (op?.[2] ?? body).replace(/^"|"$/gu, '');
    const word = (kind: TokenKind, value: string, exact = false) => {
      if (exact && /@/u.test(value) && /^[^\s@]+@[^\s@]+$/u.test(value)) { query.terms.push({ kind, token: value.toLowerCase(), exact: true, not }); return; }
      const list = words(value);
      if (!list.length) { unsupported.push(part.slice(0, 128)); return; }
      for (const token of list) query.terms.push({ kind, token, exact: false, not });
    };
    if (!op) {
      if (/^(or|and)$/iu.test(body) || /^[(){}]+$/u.test(body) || /^[({].*|.*[)}]$/u.test(body)) { unsupported.push(part.slice(0, 128)); continue; }
      word('x', bare);
      continue;
    }
    const name = op[1]!.toLowerCase();
    const label = (id: string) => (not ? query.notLabels : query.labels).push(id);
    switch (name) {
      case 'from': word('f', bare, true); break;
      case 'to': case 'cc': case 'bcc': if (name === 'bcc') unsupported.push(part.slice(0, 128)); else word('t', bare, true); break;
      case 'subject': word('s', bare); break;
      case 'filename': word('a', bare); break;
      case 'label': case 'category': {
        const value = bare.toLowerCase();
        if (name === 'category') label('CATEGORY_' + value.toUpperCase());
        else if (systemFolders[value]) label(systemFolders[value]!);
        else label(bare);
        if (['trash', 'spam'].includes(value)) anywhere = true;
        break;
      }
      case 'in': {
        const value = bare.toLowerCase();
        if (value === 'anywhere') { anywhere = !not; break; }
        if (value === 'trash' || value === 'spam') anywhere = true;
        const id = systemFolders[value];
        if (id) label(id); else unsupported.push(part.slice(0, 128));
        break;
      }
      case 'is': {
        const value = bare.toLowerCase();
        if (value === 'unread' || value === 'read') (value === 'unread' !== not ? query.labels : query.notLabels).push(unreadLabel);
        else if (value === 'starred' || value === 'important') label(systemFolders[value]!);
        else unsupported.push(part.slice(0, 128));
        break;
      }
      case 'has':
        if (bare.toLowerCase() === 'attachment') query.hasAttachment = !not;
        else unsupported.push(part.slice(0, 128));
        break;
      case 'before': case 'after': case 'older': case 'newer': {
        const at = day(bare);
        if (at === undefined || not) { unsupported.push(part.slice(0, 128)); break; }
        if (name === 'before') query.beforeMs = at; else if (name === 'after') query.afterMs = at;
        break;
      }
      case 'older_than': case 'newer_than': {
        const at = ago(bare, now);
        if (at === undefined || not) { unsupported.push(part.slice(0, 128)); break; }
        if (name === 'older_than') query.beforeMs = at; else query.afterMs = at;
        break;
      }
      default: unsupported.push(part.slice(0, 128));
    }
  }
  // Bounded work per request: a search past these limits answers with the first ones and says so.
  for (const [name, list] of [['terms', query.terms], ['labels', query.labels], ['-labels', query.notLabels]] as const) {
    if (list.length > maxFilters) { unsupported.push(`more than ${maxFilters} ${name}`); list.length = maxFilters; }
  }
  return { query, unsupported: [...new Set(unsupported)].slice(0, 16), anywhere };
}

/** The mirror query for a folder and optional search, equal to what the same /mail/threads request asks Gmail. */
export function folderQuery(q: Pick<MailThreadsQuery, 'folder' | 'labelId' | 'q' | 'limit' | 'cursor'>, cursor: ThreadQuery['cursor'], now = Date.now()) {
  const parsed = parseSearch(q.q ?? '', now);
  const query: ThreadQuery = { ...parsed.query, labels: [...parsed.query.labels], notLabels: [...parsed.query.notLabels], limit: q.limit, ...(cursor ? { cursor } : {}) };
  const open = parsed.anywhere || q.folder === 'spam' || q.folder === 'trash';
  switch (q.folder) {
    case 'inbox': query.labels.push('INBOX'); break;
    case 'starred': query.labels.push('STARRED'); break;
    case 'sent': query.labels.push('SENT'); break;
    case 'spam': query.labels.push('SPAM'); break;
    case 'trash': query.labels.push('TRASH'); break;
    case 'label': query.labels.push(q.labelId!); break;
    // Archive membership is per message: one archived message lists a conversation that also has Inbox or Sent ones.
    case 'archive': query.anyMessageWithout = [...notArchived, ...(open ? [] : ['TRASH', 'SPAM'])]; break;
    case 'needs_reply': query.labels.push('INBOX'); query.needsReply = true; break;
    case 'waiting': query.labels.push('SENT'); query.waiting = true; break;
    case 'drafts': query.labels.push('DRAFT'); break;
  }
  // A message in the Inbox is never also in Trash or Spam, Archive excludes them per message above, and Waiting is
  // decided by the last message alone: in none of these may a binned sibling hide a conversation.
  const bySibling = q.folder !== 'archive' && q.folder !== 'waiting' && !query.labels.includes('INBOX');
  if (!open && bySibling) for (const hidden of ['TRASH', 'SPAM']) if (!query.labels.includes(hidden) && !query.notLabels.includes(hidden)) query.notLabels.push(hidden);
  return { query, unsupported: parsed.unsupported };
}
