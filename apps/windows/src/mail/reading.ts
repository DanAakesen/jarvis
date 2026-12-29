import type { MailAdapter } from "./mail-types.ts";

/**
 * The formatted view of opened messages and their pictures, for one connected account. Only the reader asks, for a message it shows
 * expanded; no list, preview, search or sync does. Kept in memory for this window, so opening a message again neither reads it nor
 * fetches its pictures again. A failed read or picture is not kept, so the next opening tries again.
 */
export type Reading = ReturnType<typeof createReading>;

function recent<T>(limit: number) {
  const kept = new Map<string, { value: Promise<T>; done?: T }>();
  return {
    peek: (key: string) => kept.get(key)?.done,
    read(key: string, load: () => Promise<T>, keep: (value: T) => boolean = () => true) {
      const held = kept.get(key);
      if (held) return held.value;
      const entry: { value: Promise<T>; done?: T } = { value: load() };
      kept.set(key, entry);
      if (kept.size > limit) kept.delete(kept.keys().next().value!);
      const drop = () => { if (kept.get(key) === entry) kept.delete(key); };
      entry.value.then(value => { if (keep(value)) entry.done = value; else drop(); }, drop);
      return entry.value;
    },
  };
}

export function createReading(adapter: Pick<MailAdapter, "presentation">, fetchPicture?: (url: string) => Promise<string | null>) {
  const pages = recent<string | null>(20), pictures = recent<string | null>(60);
  const key = (threadId: string, messageId: string) => threadId + "\n" + messageId;
  return {
    /** The page already read: undefined when it was not. */
    peek: (threadId: string, messageId: string) => pages.peek(key(threadId, messageId)),
    page: (threadId: string, messageId: string) => pages.read(key(threadId, messageId), () => adapter.presentation(threadId, messageId)),
    /** A remote picture as a `data:` URL, or null when it could not be loaded. */
    picture: (url: string) => fetchPicture ? pictures.read(url, () => fetchPicture(url).catch(() => null), value => value !== null) : Promise.resolve(null),
  };
}
