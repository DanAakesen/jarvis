import type { CalendarEntry } from "../chat/calendar-data";

type Source = { id: string; name: string; source: "google" | "icloud"; primary?: boolean; readOnly?: boolean; accessRole?: string };
export type SourceList = { calendars: Source[]; status: string; iCloud?: string };
export type CalendarPage = { events: CalendarEntry[]; truncated?: boolean; failedCalendarIds?: string[]; incompleteCalendarIds?: string[] };

// Keep the Google primary alias, including on accounts that have not granted calendar-list access.
const primary: Source = { id: "primary", source: "google", name: "Primary", primary: true };
const validId = (id: unknown): id is string => typeof id === "string" && /^(?:(?!\.+$)[A-Za-z0-9._@#+-]{1,256}|icloud:[A-Za-z0-9_-]{16})$/.test(id);
export const validList = (value: SourceList) => Array.isArray(value?.calendars) && ["ok", "needs_consent"].includes(value.status);
export const sourceLabel = (source: Source) => (source.source === "icloud" ? "iCloud" : "Google") + " · " + source.name;

export function calendarChoices(list?: SourceList) {
  const options = new Map([[primary.id, primary]]);
  for (const item of list?.calendars ?? []) {
    if (!validId(item?.id) || typeof item.name !== "string" ||
        item.source !== (item.id.startsWith("icloud:") ? "icloud" : "google")) continue;
    const id = item.primary && item.source === "google" ? primary.id : item.id;
    options.set(id, { ...item, id, readOnly: item.readOnly === true || !["owner", "writer"].includes(item.accessRole ?? "") });
  }
  return options;
}

export function savedSelection(value: unknown): string[] {
  if (value == null) return ["primary"];
  if (!Array.isArray(value) || !value.every(validId) || value.length > 20 || value.join(",").length > 5000) {
    throw Error("Invalid calendar selection.");
  }
  return [...new Set(value)];
}

// IDs are local to a provider calendar. Never put this UI key into a request.
export function eventKey(event: Pick<CalendarEntry, "id" | "calendarId" | "source">) {
  const calendar = event.calendarId ?? "primary";
  return JSON.stringify([event.source ?? (calendar.startsWith("icloud:") ? "icloud" : "google"), calendar, event.id]);
}

export function rangeParams(from: string, to: string, selection: string) {
  return { from, to, ...(selection === "primary" ? {} : { calendarIds: selection }) };
}

export function selectedPage(page: CalendarPage, ids: string, options: ReturnType<typeof calendarChoices>) {
  const selected = new Set(ids.split(","));
  const unavailable = new Set([...(page.failedCalendarIds ?? []), ...(page.incompleteCalendarIds ?? [])]);
  const events: CalendarEntry[] = [];
  for (const event of page.events) {
    const id = event.calendarId ?? "primary";
    const source = options.get(id);
    if (!selected.has(id) || !source || (event.source && event.source !== source.source) ||
        (!event.calendarId && ids !== "primary") ||
        (source.source === "icloud" && !event.id.startsWith("icloud_" + id.slice(7) + "_"))) {
      unavailable.add(id);
      continue;
    }
    events.push(source.readOnly ? { ...event, readOnly: true } : event);
  }
  const names = [...unavailable].map(id => options.get(id)).filter(item => item !== undefined).map(sourceLabel);
  const warning = unavailable.size ? "Incomplete calendar data" + (names.length ? " for " + names.join(", ") : "") + "." : "";
  return { events, warning, truncated: !!page.truncated };
}
