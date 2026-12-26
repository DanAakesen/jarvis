import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import {
  isGeneratedView, type GeneratedView, type GeneratedViewListItem, type GeneratedViewSource, type WorkspaceCommand, type WorkspaceSnapshot,
} from '@jarvis/contracts';
import { knowledgeGraphView } from '../vault/index.js';
import { archiveVoiceWindow } from './chat-blocks.js';
import {
  calendarPhoneRefusedNote, calendarPhoneShownNote, calendarPhoneUncertainNote, extractCalendarResultTitles, scheduleGapReason,
  type VoiceCalendarArchiveInput,
} from './native-results.js';
import type { WorkEvidence } from './tool-calls.js';
import { hasCredentialMarker } from './memory-policy.js';
import { readSettings } from './settings.js';
import { dispatchFieldsOf, ToolFailure } from './tool-registry.js';
import { isWindowsScopeUnboundForMessage, windowsTurn } from './windows-origin.js';
import { phoneTurn } from './phone-origin.js';
import type { WorkspaceCommandBroker } from './workspace-commands.js';

const turns = new WeakMap<WorkspaceCommandBroker, Map<string, { at: number; views: Map<string, WorkspaceSnapshot | undefined> }>>();
const vaultTools = new Set(['vault_search', 'vault_read', 'memory_search']);
const repoTools = new Set(['repo_overview', 'repo_list', 'repo_read', 'repo_search', 'repo_issues']);
const taskTools = new Set(['create_task', 'steer_task', 'retry_task']);

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function redactWorkContent(value: string): string {
  return value
    .replace(/(\b(?:proxy-)?authorization[ \t]*[:=][ \t]*)[^\r\n]*/giu, '$1[REDACTED]')
    .replace(/\bBearer\s+\S+/giu, '[REDACTED]')
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|$)/gu,
      (match) => match.replace(/[^\r\n]+/gu, '[REDACTED PRIVATE KEY]'))
    .replace(/(["']?\b(?:(?:[a-z0-9]+[_-])*(?:password|passwd|pwd|token|key|secret)|access[_ -]?token|refresh[_ -]?token|api[_ -]?key|access[_ -]?key|private[_ -]?key|client[_ -]?secret|accountkey|connectionstring|authorization)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s,;&]+)/giu,
      (match, prefix: string) => prefix + match.slice(prefix.length).replace(/[^\r\n]+/gu, '[REDACTED]'))
    .replace(/\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|js\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})\b/gu, '[REDACTED]')
    .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/giu, '$1[REDACTED]@');
}

function safeText(value: unknown, limit = 200): string {
  return typeof value === 'string'
    ? Array.from(redactWorkContent(value), (character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 ? ' ' : character;
    }).join('').trim().slice(0, limit) : '';
}

function escape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

/**
 * Static, value-free notes for a Google result the tool reports as incomplete (truncated or partial) or that the presenter
 * cuts to fit. They go inside the view and, as the source reason, into a partial source, so an incomplete answer is never
 * shown as the whole truth. They never repeat anything from the result. A calendar gap is worded by `scheduleGapReason`,
 * the same words the staged schedule carries.
 */
const incompleteNotes = {
  noEvents: 'No events were found in the part of the calendar that was searched.',
  noNextEvent: 'No upcoming event found in the part of your calendar that was searched.',
  uncertainSlots: 'Calendar results were incomplete, so some of these slots may not be free.',
  noSlots: 'No free slots were found in the part of the calendar that was searched.',
  moreSlots: 'More free slots exist than are shown.',
  moreMessages: 'More messages may exist than are shown.',
  noMessages: 'No matching messages were found in the part of the mailbox that was searched.',
  moreDrafts: 'More drafts may exist than are shown.',
  noDrafts: 'No drafts were found in the part of the mailbox that was searched.',
} as const;
const googleRowLimit = 50;

/** A short result with no rows: an empty search, an action's outcome, a confirmation that waits. Never a paragraph in a window. */
type GoogleStatus = { label: string; value?: string; state: 'ok' | 'warning' | 'unknown' };

/**
 * An agenda for calendar_list_events / calendar_next_event results, one list item per event (subject, then its day, time and
 * place), or undefined for any other shape. A result the tool reports as truncated or partial (some calendar could not be
 * read), or one with more events than the list holds, ends with a plain note item and is marked incomplete; an empty result is
 * a status, and never claims nothing exists when the search was incomplete.
 */
type CalendarAgendaResult =
  | { items: GeneratedViewListItem[]; incomplete?: string; displayedEvents: number; sourceEventCount: number; completeAlignment: boolean }
  | { status: GoogleStatus; incomplete?: string; displayedEvents: 0; sourceEventCount: number; completeAlignment: boolean };

function calendarAgenda(value: Record<string, unknown>): CalendarAgendaResult | undefined {
  if (!Array.isArray(value.events)) return undefined;
  const zone = typeof value.timeZone === 'string' ? value.timeZone : 'UTC';
  try {
    const day = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long' });
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const allDay = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });
    const items: GeneratedViewListItem[] = [];
    for (const raw of value.events) {
      const event = object(raw);
      const subject = safeText(event.subject, 200) || 'Untitled event';
      const location = safeText(event.location, 120);
      const start = typeof event.start === 'string' ? event.start : '';
      const end = typeof event.end === 'string' ? event.end : '';
      let when: string;
      if (event.allDay === true) {
        const date = new Date(`${start}T12:00:00Z`);
        if (Number.isNaN(date.getTime())) return undefined;
        when = `${allDay.format(date)} · All day`;
      } else {
        const from = new Date(start);
        const to = new Date(end);
        if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return undefined;
        when = `${day.format(from)} · ${time.format(from)}–${time.format(to)}`;
      }
      items.push({ title: subject, description: location ? `${when} · ${location}` : when });
    }
    const sourceEventCount = value.events.length;
    const completeAlignment = items.length === sourceEventCount;
    const unreadable = value.partial === true;
    const cutOff = value.truncated === true || items.length > googleRowLimit;
    const reason = scheduleGapReason({ unreadable, cutOff });
    if (!items.length) {
      return unreadable || cutOff
        ? { status: { label: incompleteNotes.noEvents, state: 'warning' }, incomplete: unreadable ? reason : incompleteNotes.noEvents, displayedEvents: 0, sourceEventCount, completeAlignment }
        : { status: { label: 'No events in this period.', state: 'ok' }, displayedEvents: 0, sourceEventCount, completeAlignment };
    }
    if (!unreadable && !cutOff) return { items, displayedEvents: items.length, sourceEventCount, completeAlignment };
    const shownItems = items.slice(0, googleRowLimit - 1);
    return {
      items: [...shownItems, { title: reason }],
      incomplete: reason,
      displayedEvents: shownItems.length,
      sourceEventCount,
      completeAlignment,
    };
  } catch { return undefined; }
}

const mailDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const outcomeLabels: Record<string, string> = {
  completed: 'Done.',
  cancelled: 'Cancelled. Nothing was changed.',
  partial: 'Partly done. Check what was applied before retrying.',
};

function mailSender(value: unknown): string {
  if (typeof value === 'string') return safeText(value, 200);
  const from = object(value);
  return safeText(from.name, 200) || safeText(from.address, 254);
}

function mailReceived(value: unknown): string {
  const date = typeof value === 'string' ? new Date(value) : undefined;
  return date !== undefined && !Number.isNaN(date.getTime()) ? mailDate.format(date) : '';
}

type GooglePresentation =
  | { title: string; status: GoogleStatus; incomplete?: string; agenda?: { displayedEvents: number; sourceEventCount: number; completeAlignment: boolean } }
  | { title: string; items: GeneratedViewListItem[]; incomplete?: string; agenda?: { displayedEvents: number; sourceEventCount: number; completeAlignment: boolean } };

/**
 * A bounded list of mail rows. When the tool reports the result as truncated, or more rows came back than the list
 * holds, the last item is a plain note (so the list never exceeds googleRowLimit items) and the presentation is
 * marked incomplete. An empty incomplete result never claims that nothing exists.
 */
function mailList(
  title: string, rows: readonly unknown[], truncated: boolean, item: (raw: unknown) => GeneratedViewListItem,
  texts: { none: string; noneIncomplete: string; more: string },
): GooglePresentation {
  const incomplete = truncated || rows.length > googleRowLimit;
  const items = rows.slice(0, incomplete ? googleRowLimit - 1 : googleRowLimit).map(item);
  if (!items.length) {
    return incomplete ? { title, status: { label: texts.noneIncomplete, state: 'warning' }, incomplete: texts.noneIncomplete }
      : { title, status: { label: texts.none, state: 'ok' } };
  }
  return incomplete ? { title, items: [...items, { title: texts.more }], incomplete: texts.more } : { title, items };
}

/**
 * A clean view of a Google tool result, or undefined when it has no readable shape. Raw tool JSON, message
 * bodies and confirmation codes never go on screen; mail rows show only subject, sender and date. A result the tool
 * reports as truncated, or that does not fit, carries a static note and an `incomplete` text for the partial source.
 */
export function googlePresentation(tool: string, value: Record<string, unknown>): GooglePresentation | undefined {
  const title = tool.startsWith('mail_') ? 'Mail' : 'Calendar';
  const status = value.status;
  if (status === 'awaiting_confirmation') {
    return typeof value.summary === 'string'
      ? { title, status: { label: 'Waiting for your confirmation.', value: safeText(value.summary, 500), state: 'unknown' } } : undefined;
  }
  if ((status === 'completed' || status === 'cancelled' || status === 'partial') && typeof value.summary === 'string') {
    return { title, status: { label: outcomeLabels[status]!, value: safeText(value.summary, 500), state: status === 'partial' ? 'warning' : 'ok' } };
  }
  const truncated = value.truncated === true;
  const partial = value.partial === true;
  const agenda = calendarAgenda(value);
  if (agenda !== undefined) {
    const meta = {
      displayedEvents: agenda.displayedEvents,
      sourceEventCount: agenda.sourceEventCount,
      completeAlignment: agenda.completeAlignment,
    };
    return 'items' in agenda
      ? { title, items: agenda.items, ...(agenda.incomplete !== undefined ? { incomplete: agenda.incomplete } : {}), agenda: meta }
      : { title, status: agenda.status, ...(agenda.incomplete !== undefined ? { incomplete: agenda.incomplete } : {}), agenda: meta };
  }
  if (tool === 'calendar_next_event' && 'event' in value) {
    if (value.event === null) {
      return truncated || partial
        ? { title, status: { label: incompleteNotes.noNextEvent, state: 'warning' }, incomplete: partial ? scheduleGapReason({ unreadable: true, cutOff: truncated }) : incompleteNotes.noNextEvent }
        : { title, status: { label: 'No upcoming event in the next 60 days.', state: 'ok' } };
    }
    const next = calendarAgenda({ timeZone: value.timeZone, events: [value.event], truncated: value.truncated, partial: value.partial });
    if (next === undefined) return undefined;
    const meta = {
      displayedEvents: next.displayedEvents,
      sourceEventCount: next.sourceEventCount,
      completeAlignment: next.completeAlignment,
    };
    return 'items' in next
      ? { title, items: next.items, ...(next.incomplete !== undefined ? { incomplete: next.incomplete } : {}), agenda: meta }
      : { title, status: next.status, ...(next.incomplete !== undefined ? { incomplete: next.incomplete } : {}), agenda: meta };
  }
  if (tool === 'mail_search' && Array.isArray(value.messages)) {
    return mailList('Mail results', value.messages, truncated, (raw) => {
      const message = object(raw);
      const description = [mailSender(message.from), mailReceived(message.receivedDateTime)].filter(Boolean).join(' · ');
      return { title: safeText(message.subject, 200) || '(no subject)', ...(description ? { description } : {}) };
    }, { none: 'No matching messages found.', noneIncomplete: incompleteNotes.noMessages, more: incompleteNotes.moreMessages });
  }
  if (tool === 'mail_list_drafts' && Array.isArray(value.drafts)) {
    return mailList('Mail drafts', value.drafts, truncated, (raw) => {
      const draft = object(raw);
      const to = safeText(draft.to, 300);
      return { title: safeText(draft.subject, 200) || '(no subject)', ...(to ? { description: `To ${to}` } : {}) };
    }, { none: 'No drafts found.', noneIncomplete: incompleteNotes.noDrafts, more: incompleteNotes.moreDrafts });
  }
  if (tool === 'calendar_find_free_slots' && Array.isArray(value.slots)) {
    const length = Number.isSafeInteger(value.durationMinutes) ? `${String(value.durationMinutes)}-minute ` : '';
    const items: GeneratedViewListItem[] = value.slots.slice(0, googleRowLimit).flatMap((raw) => {
      const slot = object(raw);
      const from = safeText(slot.startLocal, 60);
      const to = safeText(slot.endLocal, 60);
      return from && to ? [{ title: `${from} to ${to}` }] : [];
    });
    const cut = value.slots.length > googleRowLimit;
    const uncertain = truncated || partial;
    if (!items.length) {
      return uncertain || cut ? { title: 'Free time', status: { label: incompleteNotes.noSlots, state: 'warning' }, incomplete: incompleteNotes.noSlots }
        : { title: 'Free time', status: { label: `No free ${length}slots found in that period.`, state: 'ok' } };
    }
    // Free time is computed from the events the tool read, so an incomplete event list can show busy time as free.
    const note = [...(uncertain ? [incompleteNotes.uncertainSlots] : []), ...(cut ? [incompleteNotes.moreSlots] : [])].join(' ');
    const title = length ? `Free ${length}slots` : 'Free time';
    return note
      ? { title, items: [...items.slice(0, googleRowLimit - 1), { title: note.slice(0, 200) }], incomplete: note }
      : { title, items };
  }
  return undefined;
}

function codeView(tool: string, input: Record<string, unknown>, result: Record<string, unknown>): GeneratedView {
  const rows = Array.isArray(result.results) ? result.results.map(object) : [];
  const match = tool === 'repo_search' ? rows[0] : undefined;
  const readme = object(result.readme);
  let content: string;
  if (tool === 'repo_read') content = typeof result.content === 'string' ? result.content : '';
  else if (tool === 'repo_search') {
    content = rows.map((row) => `${safeText(row.path, 1024)}:${row.line ?? ''} ${typeof row.snippet === 'string' ? row.snippet : ''}`).join('\n');
    if (!content) content = safeText(result.message) || 'No readable matches returned.';
  } else if (tool === 'repo_list') {
    content = (Array.isArray(result.entries) ? result.entries.map(object) : [])
      .map((entry) => `${safeText(entry.type)} ${safeText(entry.path, 1024)}`).join('\n') || 'No entries returned.';
  } else if (tool === 'repo_issues') {
    content = rows.map((row) => `#${row.number ?? ''} ${safeText(row.state)} ${safeText(row.title, 500)}`).join('\n') || 'No issues returned.';
  } else content = typeof readme.excerpt === 'string' ? readme.excerpt : JSON.stringify(result.tree ?? []);
  const bounded = escape(redactWorkContent(content)).split(/\r\n|\r|\n/u).slice(0, 400).join('\n').slice(0, 160_000);
  const startLine = tool === 'repo_read' && Number.isSafeInteger(result.startLine) && Number(result.startLine) > 0
    ? Number(result.startLine) : 1;
  return {
    version: 1,
    title: 'Code',
    renderer: 'code',
    source: { id: 'factory.projects', status: 'complete', updatedAt: new Date().toISOString() },
    data: {
      repo: escape(safeText(result.repository)),
      path: escape(safeText(result.path ?? readme.path ?? match?.path ?? input.path, 1024) || '.').slice(0, 2048),
      content: bounded,
      startLine,
      ...(typeof result.commit === 'string' ? { ref: escape(safeText(result.commit)).slice(0, 200) } : {}),
      ...(tool === 'repo_search' ? {
        query: escape(safeText(input.query)).slice(0, 500),
        highlight: rows.slice(0, 400).map((_, index) => ({ from: index + 1, to: index + 1 })),
      } : tool === 'repo_read' && bounded ? {
        highlight: [{ from: startLine, to: startLine + bounded.split('\n').length - 1 }],
      } : {}),
    },
  };
}

/** Presentation has its own bounded lifetime and never delays a tool, except the one live calendar list for the asking phone, which is awaited within the 10 s command limit so the model hears how it went. */
export type PresentationSurface = 'chat' | 'voice' | 'carplay';

/** What an awaited delivery to the asking phone tells the tool result: words for the model and whether a window was confirmed. */
export interface PresentationOutcome {
  readonly note?: string;
  readonly shown?: boolean;
}
export type FinishPresentation = (
  result: unknown,
  successful: boolean,
  nativeCalendar?: VoiceCalendarArchiveInput,
) => Promise<PresentationOutcome> | void;

/** A small, owner-only projection. Neither graph queries nor text snippets are evidence of an item read. */
export function workItems(tool: string, result: unknown, calendar?: VoiceCalendarArchiveInput) {
  const value = object(result);
  const names = new Set<string>();
  const add = (title: unknown) => {
    if (names.size > 3 || typeof title !== 'string' || title.length > 1024 ||
        hasCredentialMarker(title) || redactWorkContent(title) !== title ||
        /https?:\/\/|\b(?:code|kode|pin)\b.*\d|\b\d{5,8}\b|\p{Cf}/iu.test(title)) return;
    const name = title.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 100).replace(/\p{Cs}/gu, '').trimEnd();
    if (name && !/^(?:\(no (?:subject|title)\)|untitled event|\d+ calendar events?)$/iu.test(name)) names.add(name);
  };
  const rows = (items: unknown, field: (row: Record<string, unknown>) => unknown) => {
    if (Array.isArray(items)) for (const item of items.slice(0, 50)) add(field(object(item)));
  };
  const note = (path: unknown) => typeof path === 'string' ? path.split('/').pop()?.replace(/\.md$/iu, '') : undefined;
  if (calendarReadTools.has(tool)) {
    rows(value.events, event => event.subject);
    add(object(value.event).subject);
  } else if (tool.startsWith('calendar_') && calendar?.payload.kind === 'calendar' &&
      calendar.fallbackView.renderer === 'list') {
    // Includes verified members of a partial write. Never use the requested title or confirmation summary.
    rows(calendar.fallbackView.data.items, item => item.title);
  } else switch (tool) {
    case 'mail_search': rows(value.messages, message => message.subject); break;
    case 'mail_list_drafts': rows(value.drafts, draft => draft.subject); break;
    case 'mail_archive': case 'mail_label': case 'mail_draft_reply': case 'mail_update_draft':
      if (value.status === 'completed') add(value.subject);
      break;
    case 'vault_read': case 'vault_write': add(note(value.path)); break;
    case 'vault_search': rows(value.results, item => note(item.path)); break;
    case 'memory_search': case 'memory_list': rows(value.memories, item => item.key); break;
    case 'vault_task_create': case 'vault_task_edit': case 'vault_task_complete': add(value.text); break;
    case 'repo_read': add(value.path); break;
    case 'repo_overview': add(value.repository); break;
    case 'repo_list': rows(value.entries, entry => entry.path); break;
    case 'repo_search': rows(value.results, entry => entry.path); break;
    case 'repo_issues': case 'search_web': rows(value.results, entry => entry.title); break;
    case 'weather': add(object(value.location).name); break;
    case 'health_query':
      rows(value.items, item => item.metric_name ?? item.workout_type ?? item.metricName ?? item.workoutType ?? item.name ?? item.title);
      break;
    default: return {};
  }
  return {
    ...(names.size ? { itemNames: [...names].slice(0, 3) } : {}),
    ...(names.size > 3 || value.partial === true || value.truncated === true || value.mayHaveMore === true ? { incomplete: true as const } : {}),
  };
}

/** Item evidence belongs to the tool receipt even with no PC. Only Voice needs a separate work window. */
export function startWorkPresentation(
  tool: string,
  rawInput: unknown,
  request: FastifyRequest,
  activityId: string,
  turnId: string,
  signal: AbortSignal,
  surface: PresentationSurface,
) {
  const startedAt = Date.now();
  let endedAt: number | undefined;
  const evidence = (result: unknown, calendar?: VoiceCalendarArchiveInput): WorkEvidence | undefined => {
    if (!/^[1-9]\d{0,18}$/u.test(turnId)) return undefined;
    const timing = { activityId, startedAt, endedAt: endedAt ?? Date.now() };
    if (signal.aborted) return timing;
    try { return { ...timing, ...workItems(tool, result, calendar) }; }
    catch { return timing; }
  };
  let finish: FinishPresentation = () => {};
  if (surface !== 'chat') {
    try { finish = beginWorkPresentation(tool, rawInput, request, activityId, turnId, signal, surface).finish; }
    catch { /* Work windows are independent of receipts. */ }
  }
  const finishTool: FinishPresentation = (...args) => {
    endedAt ??= Date.now();
    return finish(...args);
  };
  return { finish: finishTool, evidence };
}

const calendarReadTools: ReadonlySet<string> = new Set(['calendar_today_agenda', 'calendar_list_events', 'calendar_next_event']);

interface BuiltGoogleView {
  readonly view: GeneratedView;
  readonly agenda?: {
    readonly displayedEvents: number;
    readonly sourceEventCount: number;
    readonly completeAlignment: boolean;
  };
}

function resolveVoiceCalendarPayload(
  value: Record<string, unknown>,
  built: BuiltGoogleView,
  nativeCalendar: VoiceCalendarArchiveInput | undefined,
): VoiceCalendarArchiveInput['payload'] | null {
  if (!nativeCalendar || nativeCalendar.payload.kind !== 'calendar') return null;
  if (built.agenda) {
    const { displayedEvents, sourceEventCount, completeAlignment } = built.agenda;
    const events = nativeCalendar.payload.events;
    if (displayedEvents <= 0 || !completeAlignment || !nativeCalendar.exactIndexAlignment) return null;
    if (sourceEventCount !== events.length) return null;
    if (displayedEvents === events.length) return nativeCalendar.payload;
    if (displayedEvents < events.length) {
      return { kind: 'calendar', events: events.slice(0, displayedEvents) };
    }
    return null;
  }
  if (value.status === 'completed' || value.status === 'partial') {
    return nativeCalendar.payload;
  }
  return null;
}

function beginWorkPresentation(tool: string, rawInput: unknown, request: FastifyRequest, activityId: string, turnId: string, signal: AbortSignal, surface: 'voice' | 'carplay') {
  const app = request.server;
  // Captured now: the tool route runs this inside the turn's authenticated Windows origin, and the result arrives later outside it.
  const requester = windowsTurn.getStore();
  const windowsRequester = requester?.ownerId === app.ownerObjectId ? requester : undefined;
  // The same for the iPhone a Voice turn came from; it is re-entered for every delivery because those run later, outside the turn.
  const phoneStore = phoneTurn.getStore();
  const phoneOrigin = !requester && phoneStore?.ownerId === app.ownerObjectId ? phoneStore : undefined;
  // A Windows-scoped turn whose app was never identified stays off every device: the scope names a surface, not authority.
  const unboundScope = isWindowsScopeUnboundForMessage(app.ownerObjectId, turnId);
  // The asking phone is the iPhone whose owner session carries this Voice turn; with it gone there is no device to answer on.
  const askingPhone = () => surface === 'voice' && !requester && !unboundScope && phoneOrigin
    ? app.workspaceCommands.originatingPhone(phoneOrigin) : undefined;
  const input = object(rawInput);
  const google = tool.startsWith('calendar_') || tool.startsWith('mail_');
  const calendar = tool.startsWith('calendar_');
  const selected = vaultTools.has(tool) || repoTools.has(tool) || taskTools.has(tool) || google || tool === 'web_search' || tool === 'search_web';
  const buildGoogleView = (value: Record<string, unknown>): BuiltGoogleView | undefined => {
    const shown = googlePresentation(tool, value);
    if (!shown) return undefined;
    // An incomplete result is a partial source with the same static note as the in-view line.
    const updatedAt = new Date().toISOString();
    const incomplete = shown.incomplete;
    const source: GeneratedViewSource = incomplete === undefined
      ? { id: 'now', status: 'complete', updatedAt }
      : { id: 'now', status: 'partial', updatedAt, reason: incomplete };
    const view: GeneratedView = 'items' in shown
      ? { version: 1, title: shown.title, renderer: 'list', source, data: { items: shown.items } }
      : { version: 1, title: shown.title, renderer: 'status', source, data: shown.status };
    return { view, ...(shown.agenda ? { agenda: shown.agenda } : {}) };
  };
  const archiveVoiceCalendar = (
    value: Record<string, unknown>,
    nativeCalendar: VoiceCalendarArchiveInput | undefined,
    built?: BuiltGoogleView,
  ) => {
    if (!calendar || !app.conversationStore?.saveVoiceWindow) return;
    const viewId = `google-${turnId}`;
    const recordCalendar = (fallbackView?: GeneratedView) => {
      const titles = extractCalendarResultTitles(value, fallbackView);
      if (titles) {
        app.nativeResults?.recordVoiceCalendarView(app.ownerObjectId, turnId, viewId, titles);
      }
    };
    if (calendarReadTools.has(tool)) {
      // A read has one presentation: the calendar visual when Dan asked to see it, and nothing otherwise.
      if (nativeCalendar?.payload.kind === 'calendar-schedule' && isGeneratedView(nativeCalendar.fallbackView)) {
        recordCalendar(nativeCalendar.fallbackView);
        void archiveVoiceWindow({ app, turnId }, viewId, nativeCalendar.fallbackView, { ...nativeCalendar.payload, viewId }).catch(() => {});
      }
      return;
    }
    const resolved = built ?? buildGoogleView(value);
    if (resolved) {
      if (!isGeneratedView(resolved.view)) return;
      recordCalendar(resolved.view);
      const payload = resolveVoiceCalendarPayload(value, resolved, nativeCalendar);
      void archiveVoiceWindow({ app, turnId }, viewId, resolved.view, payload).catch(() => {});
      return;
    }
    if (nativeCalendar && isGeneratedView(nativeCalendar.fallbackView)) {
      recordCalendar(nativeCalendar.fallbackView);
      void archiveVoiceWindow({ app, turnId }, viewId, nativeCalendar.fallbackView, nativeCalendar.payload).catch(() => {});
      return;
    }
    if (tool === 'calendar_delete_event' && value.status === 'completed') {
      const deleteView: GeneratedView = {
        version: 1,
        title: 'Calendar updated',
        renderer: 'status',
        source: { id: 'now', status: 'complete', updatedAt: new Date().toISOString() },
        data: { label: 'Calendar event deleted.', state: 'ok' },
      };
      if (isGeneratedView(deleteView)) {
        void archiveVoiceWindow({ app, turnId }, viewId, deleteView, null).catch(() => {});
      }
    }
  };
  const disconnectedVoiceCalendar = surface === 'voice' && calendar && !app.workspaceCommands.isConnected(app.ownerObjectId);
  if (!selected || (surface !== 'carplay' && !app.workspaceCommands.isConnected(app.ownerObjectId) && !disconnectedVoiceCalendar) || signal.aborted) {
    return { finish: () => {} };
  }
  if (disconnectedVoiceCalendar) {
    return {
      finish(result: unknown, successful: boolean, nativeCalendar?: VoiceCalendarArchiveInput) {
        if (!successful || signal.aborted) return;
        try {
          archiveVoiceCalendar(object(result), nativeCalendar);
        } catch { /* Never change the tool outcome for a presentation failure. */ }
      },
    };
  }
  const publish = (event: Parameters<typeof app.jarvisActivityHub.publish>[0]) => {
    try { app.jarvisActivityHub.publish(event); } catch { /* Presentation is best effort. */ }
  };
  const deliver = (command: WorkspaceCommand, options?: { readonly archiveInVoiceHistory?: boolean }) => {
    if (signal.aborted) return Promise.resolve(false);
    return phoneTurn.run(phoneOrigin, () => app.workspaceCommands.execute(app.ownerObjectId, command, AbortSignal.timeout(10_000), options))
      .then(() => true, () => false);
  };
  const turnState = () => {
    let ownerTurns = turns.get(app.workspaceCommands);
    if (!ownerTurns) { ownerTurns = new Map(); turns.set(app.workspaceCommands, ownerTurns); }
    for (const [id, state] of ownerTurns) if (Date.now() - state.at > 600_000) ownerTurns.delete(id);
    let state = ownerTurns.get(turnId);
    if (!state) {
      if (ownerTurns.size >= 128) ownerTurns.delete(ownerTurns.keys().next().value!);
      state = { at: Date.now(), views: new Map() };
      ownerTurns.set(turnId, state);
    }
    return { ownerTurns, state };
  };
  const showView = (viewId: string, view: GeneratedView, archivePayload: VoiceCalendarArchiveInput['payload'] | null = null, desktopOnly = false) => {
    if (!isGeneratedView(view)) return;
    if (surface === 'carplay') {
      void archiveVoiceWindow({ app, turnId }, viewId, view, archivePayload).catch(() => {});
      return;
    }
    const { ownerTurns, state } = turnState();
    const phone = desktopOnly ? undefined : askingPhone();
    const cached = state.views.has(viewId) ? state : viewId === 'knowledge-graph'
      ? [...ownerTurns.values()].find((turn) => turn.views.has(viewId)) : undefined;
    const snapshot = phone ? phone.snapshot : app.workspaceCommands.snapshot(app.ownerObjectId);
    const existsInSnapshot = snapshot?.windows.some((window) => window.viewId === viewId);
    const existing = snapshot && snapshot !== cached?.views.get(viewId)
      ? existsInSnapshot : Boolean(cached) || existsInSnapshot;
    for (const turn of ownerTurns.values()) turn.views.delete(viewId);
    state.views.set(viewId, snapshot);
    const deliverOptions = surface === 'voice' && calendar ? { archiveInVoiceHistory: false } : undefined;
    // The asking phone is addressed by kind, so a Windows app connected at the same time never receives its answer.
    const target = desktopOnly ? { target: 'desktop' as const } : phone ? { target: 'phone' as const } : {};
    void deliver({
      commandId: randomUUID(), operation: existing ? 'update' : 'create', viewId, view, ...target,
    }, deliverOptions).then((applied) => {
      if (applied) void deliver({ commandId: randomUUID(), operation: 'focus', viewId, ...target });
      else state.views.delete(viewId);
    }).catch(() => {});
  };
  /**
   * The calendar visual of an explicit show request. The archived Chat block keeps the text fallback list and the verified
   * payload, and the live window is the same payload for the desktop only. A phone cannot draw it, so the phone that asked is
   * sent the list version instead (`presentCalendarOnPhone`), never the schedule renderer.
   * It never depends on the work-activity setting, so a slow settings read cannot turn a visual into an archive-only record.
   */
  const presentCalendarSchedule = (value: Record<string, unknown>, nativeCalendar: VoiceCalendarArchiveInput | undefined): Promise<PresentationOutcome> | undefined => {
    archiveVoiceCalendar(value, nativeCalendar);
    if (surface !== 'voice' || nativeCalendar?.payload.kind !== 'calendar-schedule' || !isGeneratedView(nativeCalendar.fallbackView)) return undefined;
    // Only the authenticated Windows app that asked gets the live schedule. A turn without that origin never reaches a desktop:
    // `target: "desktop"` alone would pick whichever desktop reported last.
    if (!windowsRequester) return presentCalendarOnPhone(nativeCalendar);
    const viewId = `google-${turnId}`;
    const { timeZone, range, complete, events } = nativeCalendar.payload;
    const data = { viewId, timeZone, range, complete, events };
    const updatedAt = new Date().toISOString();
    const source: GeneratedViewSource = data.complete
      ? { id: 'now', status: 'complete', updatedAt }
      : { id: 'now', status: 'partial', updatedAt, reason: nativeCalendar.incompleteReason ?? scheduleGapReason({}) };
    // The origin also scopes the open-or-update check to that app's own snapshot and routes both commands to its connection.
    windowsTurn.run(windowsRequester, () => showView(viewId, {
      version: 1, title: nativeCalendar.fallbackView.title, renderer: 'calendar-schedule', source, data,
    }, null, true));
    return undefined;
  };
  /**
   * Opens the list version of an explicit calendar request on the phone that asked and says how it went. The command is awaited
   * once, with no retry: a client refusal tells the model to answer in words, and an unknown result is neither claimed nor resent.
   * The archive was already written once by `archiveVoiceCalendar`, so this never archives.
   */
  const presentCalendarOnPhone = async (nativeCalendar: VoiceCalendarArchiveInput): Promise<PresentationOutcome> => {
    // Never rejects: when the caller does not await it (a phone appeared after the tool ran) nothing is left unhandled.
    try {
      const phone = askingPhone();
      if (!phone || signal.aborted || !isGeneratedView(nativeCalendar.fallbackView)) return {};
      const viewId = `google-${turnId}`;
      const { state } = turnState();
      try {
        await phoneTurn.run(phoneOrigin, () => app.workspaceCommands.execute(app.ownerObjectId, {
          commandId: randomUUID(), operation: state.views.has(viewId) ? 'update' : 'create', viewId,
          view: nativeCalendar.fallbackView, target: 'phone',
        }, AbortSignal.timeout(10_000), { archiveInVoiceHistory: false }));
        state.views.set(viewId, phone.snapshot);
        return { shown: true, note: calendarPhoneShownNote };
      } catch (error) {
        const dispatchState = dispatchFieldsOf(error)?.dispatchState;
        if (dispatchState === 'sent_refused') return { note: calendarPhoneRefusedNote };
        // Nothing reached the phone: the Chat archive is all there is, and the model already knows that.
        if (dispatchState === 'not_sent' || (dispatchState === undefined && !(error instanceof ToolFailure))) return {};
        return { note: calendarPhoneUncertainNote };
      }
    } catch {
      return {};
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const enabled = Promise.race([
    (app.settingsStore ? readSettings(app.settingsStore) : Promise.resolve(undefined))
      .then((settings) => settings?.presentation.showWork !== false),
    new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 250); }),
  ]).catch(() => false).finally(() => { clearTimeout(timer); });
  const kind = vaultTools.has(tool) ? 'vault_search'
    : tool === 'repo_search' ? 'repo_search' : repoTools.has(tool) ? 'repo_read'
      : taskTools.has(tool) ? 'task' : tool.startsWith('web_') || tool === 'search_web' ? 'web_search' : 'other';
  const text = vaultTools.has(tool) ? (tool === 'vault_read' ? 'Reading your vault note' : 'Searching your vault')
    : repoTools.has(tool) ? (tool === 'repo_search' ? 'Searching your code' : 'Reading your code')
      : taskTools.has(tool) ? 'Working on your task'
        : google ? (calendar ? 'Preparing your calendar view' : 'Preparing your mail view') : 'Searching the web';
  const started = enabled.then((show) => {
    if (!show || signal.aborted) return false;
    publish({ type: 'work-started', activityId, kind, text });
    return true;
  });
  return {
    finish(result: unknown, successful: boolean, nativeCalendar?: VoiceCalendarArchiveInput): Promise<PresentationOutcome> | void {
      let outcome: Promise<PresentationOutcome> | undefined;
      const done = started.then((show) => {
        if (!show) {
          if (surface === 'voice' && successful && !signal.aborted) {
            try {
              if (calendarReadTools.has(tool)) outcome = presentCalendarSchedule(object(result), nativeCalendar);
              else archiveVoiceCalendar(object(result), nativeCalendar);
            } catch { /* Best effort. */ }
          }
          return;
        }
        try {
          if (!successful || signal.aborted) return;
          const value = object(result);
          if (vaultTools.has(tool)) {
            const paths = tool === 'vault_read' ? [safeText(value.path, 1024)]
              : (Array.isArray(value.results) ? value.results.map(object) : []).map((row) => safeText(row.path, 1024));
            showView('knowledge-graph', knowledgeGraphView(safeText(input.query ?? input.path, 500), paths.filter(Boolean)));
          } else if (repoTools.has(tool)) showView(`code-${turnId}`, codeView(tool, input, value));
          else if (taskTools.has(tool) && surface !== 'carplay') {
            const taskId = value.id ?? input.taskId;
            if (typeof taskId === 'string' && /^[1-9]\d{0,18}$/u.test(taskId) && BigInt(taskId) <= 9_223_372_036_854_775_807n) {
              void deliver({ commandId: randomUUID(), operation: 'navigate', page: 'factory', taskId });
            }
          } else if (calendarReadTools.has(tool)) {
            outcome = presentCalendarSchedule(value, nativeCalendar);
          } else if (google) {
            const built = buildGoogleView(value);
            if (built) {
              const payload = calendar ? resolveVoiceCalendarPayload(value, built, nativeCalendar) : null;
              showView(`google-${turnId}`, built.view, payload);
              if (surface === 'voice') archiveVoiceCalendar(value, nativeCalendar, built);
            } else if (calendar) {
              archiveVoiceCalendar(value, nativeCalendar);
            }
          }
        } catch { /* Never change the tool outcome for a presentation failure. */ }
        finally { publish({ type: 'work-finished', activityId }); }
      }).catch(() => {});
      // Only an explicit phone calendar visual is awaited; every other presentation stays fire-and-forget.
      if (!(surface === 'voice' && successful && nativeCalendar?.payload.kind === 'calendar-schedule' && askingPhone())) {
        void done;
        return;
      }
      return done.then(() => outcome).then((value) => value ?? {}, () => ({}));
    },
  };
}
