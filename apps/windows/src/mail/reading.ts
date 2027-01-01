import type { MailAdapter } from "./mail-types.ts";

type PictureHost = NonNullable<NonNullable<Window["jarvisWindow"]>["mailPictures"]>;

/**
 * The formatted view of opened messages, for one connected account. Only the reader asks, for a message it shows expanded; no list,
 * preview, search or sync does. Read pages are kept in memory for this window, so opening a message again does not read it again (the
 * app keeps its pictures). A failed read is not kept, so the next opening tries again.
 */
export type Reading = ReturnType<typeof createReading>;

function recent<T>(limit: number) {
  const kept = new Map<string, { value: Promise<T>; done?: T }>();
  return {
    peek: (key: string) => kept.get(key)?.done,
    read(key: string, load: () => Promise<T>) {
      const held = kept.get(key);
      if (held) return held.value;
      const entry: { value: Promise<T>; done?: T } = { value: load() };
      kept.set(key, entry);
      if (kept.size > limit) kept.delete(kept.keys().next().value!);
      entry.value.then(value => { entry.done = value; }, () => { if (kept.get(key) === entry) kept.delete(key); });
      return entry.value;
    },
  };
}

export function createReading(adapter: Pick<MailAdapter, "presentation">, host?: PictureHost) {
  const pages = recent<string | null>(20);
  const key = (threadId: string, messageId: string) => threadId + "\n" + messageId;
  return {
    /** The page already read: undefined when it was not. */
    peek: (threadId: string, messageId: string) => pages.peek(key(threadId, messageId)),
    page: (threadId: string, messageId: string) => pages.read(key(threadId, messageId), () => adapter.presentation(threadId, messageId)),
    /** One opened message's remote pictures: a local address for each (none without the app), and `close` cancels what is still to load. */
    pictures(urls: string[]) {
      const opened = host && urls.length ? host.open(urls).catch(() => null) : Promise.resolve(null);
      return { urls: opened.then(o => o?.urls ?? []), close: () => void opened.then(o => o ? host!.close(o.id) : undefined).catch(() => {}) };
    },
  };
}
