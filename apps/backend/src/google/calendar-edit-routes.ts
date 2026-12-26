import { calendarFailure, calendarPattern, supportsSeries, type ICloudCalendar } from '../icloud/calendar.js';
import { eventKey, isCloud, isCloudEvent } from '../icloud/caldav.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { safeErrorFields } from '../logging.js';
import { GoogleApiError, type GoogleApiClient } from './api-client.js';
import {
  canMirrorExistingEvent,
  canMirrorNewEvent,
  hasMirrorAttendee,
  isOwnerOrganised,
  isPrimaryCalendar,
  isWorkMirrorEligibleEvent,
  isWorkMirrorOptedOut,
  mirrorVisibilityField,
  readWorkMirrorSettingsSafe,
  addedMirrorInvitation,
  mirrorInvitation,
  pendingMirrorSwap,
  WORK_MIRROR_CLEARED,
  withoutMirrorAttendee,
  withSendUpdates,
  withWorkMirrorExtendedProperty,
  WORK_MIRROR_FREE_REFUSAL,
  WORK_MIRROR_INELIGIBLE_REFUSAL,
  WORK_MIRROR_OPT_OUT_VALUE,
  type PrimaryCalendarResolver,
} from './calendar-mirror.js';
import { alignRecurrenceKind, calendarIdPattern, endSeries, eventsPath, matchesReplacement, readSplit, replacementRecurrence, SeriesRefusal } from './calendar-series.js';

interface Reminders { useDefault?: boolean; minutes?: number[] }

export interface Appointment {
  subject: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  description?: string;
  recurrence?: string[];
  reminders?: Reminders;
  transparency?: 'busy' | 'free';
  /** False keeps the event out of the work calendar; true opts back in when busy. */
  workMirror?: boolean;
  /** A Jarvis note this event is tied to; null removes the link. */
  noteId?: string | null;
}

const noteProperty = 'jarvisNoteId';
const date = { type: 'string', format: 'date' };
const instant = { type: 'string', format: 'date-time' };
const boundary = { anyOf: [date, instant] };
const calendarId = { type: 'string', pattern: calendarPattern(calendarIdPattern) };
const fields = {
  subject: { type: 'string', minLength: 1, maxLength: 500, pattern: '\\S' },
  start: boundary,
  end: boundary,
  allDay: { type: 'boolean' },
  location: { type: 'string', maxLength: 500 },
  description: { type: 'string', maxLength: 8000 },
  recurrence: { type: 'array', maxItems: 10, items: { type: 'string', minLength: 7, maxLength: 500, pattern: '^(RRULE|RDATE|EXRULE|EXDATE)(;[^:\\r\\n]+)?:[^\\r\\n]+$' } },
  calendarId,
  reminders: {
    type: 'object', additionalProperties: false,
    properties: {
      useDefault: { type: 'boolean' },
      minutes: { type: 'array', maxItems: 5, items: { type: 'integer', minimum: 0, maximum: 40320 } },
    },
  },
  transparency: { enum: ['busy', 'free'] },
  workMirror: { type: 'boolean' },
};
const noteId = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' };
const params = {
  type: 'object', required: ['id'],
  properties: { id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,1024}$' } },
};
const conditionalHeaders = {
  type: 'object', required: ['if-match'],
  properties: { 'if-match': { type: 'string', pattern: '^"[^"\\r\\n]{1,180}"$' } },
};

/** What an event says about its reminders, busy/free and linked note, in the shape the routes accept. */
export function eventExtras(event: Record<string, unknown>): Record<string, unknown> {
  const reminders = typeof event.reminders === 'object' && event.reminders !== null ? event.reminders as Record<string, unknown> : undefined;
  const overrides = Array.isArray(reminders?.overrides) ? reminders.overrides as { minutes?: unknown }[] : [];
  const privateProperties = (event.extendedProperties as { private?: Record<string, unknown> } | undefined)?.private;
  const note = privateProperties?.[noteProperty];
  return {
    transparency: event.transparency === 'transparent' ? 'free' : 'busy',
    ...(reminders ? { reminders: { useDefault: reminders.useDefault === true, minutes: overrides.map((item) => item.minutes).filter((value): value is number => typeof value === 'number') } } : {}),
    ...(typeof note === 'string' ? { noteId: note } : {}),
  };
}

function eventBody(input: Appointment, defaultTimeZone: string): Record<string, unknown> | undefined {
  const optional = {
    ...(input.location !== undefined ? { location: input.location } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.recurrence !== undefined && input.recurrence.length ? { recurrence: input.recurrence } : {}),
    ...(input.reminders !== undefined ? { reminders: input.reminders.useDefault === true
      ? { useDefault: true }
      : { useDefault: false, overrides: (input.reminders.minutes ?? []).map((minutes) => ({ method: 'popup', minutes })) } } : {}),
    ...(input.transparency !== undefined ? { transparency: input.transparency === 'free' ? 'transparent' : 'opaque' } : {}),
    ...(input.noteId !== undefined ? { extendedProperties: { private: { [noteProperty]: input.noteId } } } : {}),
  };
  if (input.allDay) {
    if (input.start.length !== 10 || input.end.length !== 10 || input.start >= input.end) return undefined;
    return { summary: input.subject.trim(), start: { date: input.start }, end: { date: input.end }, ...optional };
  }
  if (input.start.length <= 10 || input.end.length <= 10 || Date.parse(input.start) >= Date.parse(input.end)) return undefined;
  return {
    summary: input.subject.trim(),
    start: { dateTime: input.start, timeZone: defaultTimeZone },
    end: { dateTime: input.end, timeZone: defaultTimeZone },
    ...optional,
  };
}

function mutationError(error: unknown, reply: FastifyReply) {
  if (error instanceof SeriesRefusal) return reply.code(400).send({ error: error.message });
  if (!(error instanceof GoogleApiError)) throw error;
  const status = error.statusCode;
  if (status === 409 || status === 412) return reply.code(409).send({ error: 'Refresh the calendar to see the current event.' });
  if (status === 404 || status === 410) return reply.code(404).send({ error: 'Event no longer exists.' });
  if (status === 400) return reply.code(400).send({ error: 'Calendar rejected the event details or repeat rules. Check the recurrence lines and refresh before retrying.' });
  if (status === 403) return reply.code(403).send({ error: 'Calendar access was denied.' });
  if (status === 429) return reply.code(429).send({ error: 'Calendar is busy. Try again shortly.' });
  return reply.code(502).send({ error: 'Calendar could not confirm the change. Refresh before retrying.' });
}

/** Direct owner gestures edit the same Google resource as the conversational Calendar tools. */
export function registerCalendarEdits(
  app: FastifyInstance,
  google: GoogleApiClient,
  defaultTimeZone: string,
  now: () => Date = () => new Date(),
  primaryCalendar: PrimaryCalendarResolver | undefined,
  cloud: ICloudCalendar,
) {
  const readMirror = (request: { log?: { warn?: (obj: unknown, msg: string) => void } }) =>
    readWorkMirrorSettingsSafe(
      app.settingsStore,
      (error) => request.log?.warn?.(safeErrorFields(error), 'calendar.work_mirror_settings_read_failed'),
    );
  const resolvePrimary = async (calendarId: string | undefined, needed: boolean): Promise<string | undefined> => {
    if (!needed || calendarId === undefined || calendarId === 'primary') return undefined;
    return primaryCalendar?.resolve();
  };

  // Fastify strips unknown fields during validation. Never silently drop an unsupported iCloud edit.
  const validateCloud = async (request: { body: unknown; params: unknown }, reply: FastifyReply) => {
    const body = request.body as Record<string, unknown> | null;
    if (typeof body?.calendarId !== 'string' || !isCloud(body.calendarId)) return;
    const editing = Object.hasOwn(request.params as object, 'id');
    if (Object.keys(body).some((key) => !Object.hasOwn(fields, key) && key !== 'noteId' && key !== (editing ? 'scope' : 'id'))) {
      return reply.code(400).send({ error: 'Unsupported iCloud field. Guest and alarm changes are unavailable.' });
    }
  };

  app.post<{ Body: Appointment & { id: string; calendarId?: string } }>('/calendar/events', {
    preValidation: validateCloud,
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['subject', 'start', 'end', 'allDay', 'id'],
      properties: { ...fields, noteId, id: { type: 'string', pattern: '^[a-f0-9]{32}$' } },
    } },
  }, async (request, reply) => {
    const body = eventBody(request.body, defaultTimeZone);
    if (!body) return reply.code(400).send({ error: 'Choose a valid event interval.' });
    try {
      if (isCloud(request.body.calendarId)) {
        const id = eventKey(request.body.calendarId!, request.body.id);
        try {
          await cloud.write(request.body.calendarId, id, request.body);
          app.nowEventHub.publish({ type: 'refresh' });
          return reply.code(201).send({ id });
        } catch (error) { return calendarFailure(error, reply); }
      }
      const mirror = await readMirror(request);
      const primaryCalendarId = await resolvePrimary(
        request.body.calendarId,
        Boolean(mirror.email || request.body.workMirror !== undefined),
      );
      const primary = isPrimaryCalendar(request.body.calendarId, primaryCalendarId);
      if (request.body.workMirror !== undefined && !primary) {
        return reply.code(400).send({ error: WORK_MIRROR_INELIGIBLE_REFUSAL });
      }
      if (request.body.workMirror === true && request.body.transparency === 'free') {
        return reply.code(400).send({ error: WORK_MIRROR_FREE_REFUSAL });
      }
      if (primary && request.body.workMirror === false) {
        body.extendedProperties = withWorkMirrorExtendedProperty(body.extendedProperties, WORK_MIRROR_OPT_OUT_VALUE);
      }
      const mirrorEmail = mirror.email;
      const shouldMirror = Boolean(
        mirrorEmail && primary && request.body.workMirror !== false &&
        canMirrorNewEvent(body, now(), defaultTimeZone, request.body.calendarId, primaryCalendarId),
      );
      const writeBody = shouldMirror
        ? {
          ...body,
          id: request.body.id,
          ...mirrorInvitation(body, mirrorEmail!),
          ...mirrorVisibilityField(body, mirror.privateVisibility),
        }
        : { ...body, id: request.body.id };
      await google.request('calendar', withSendUpdates(eventsPath(request.body.calendarId), shouldMirror ? 'all' : undefined), {
        method: 'POST', body: writeBody, signal: AbortSignal.timeout(20_000),
      });
      app.nowEventHub.publish({ type: 'refresh' });
      return reply.code(201).send({ id: request.body.id });
    } catch (error) { return mutationError(error, reply); }
  });

  type Change = Appointment & { calendarId?: string; scope?: 'following' };
  const changeOptions = {
    preValidation: validateCloud,
    schema: { params, headers: conditionalHeaders, body: {
      type: 'object', additionalProperties: false, required: ['subject', 'start', 'end', 'allDay'],
      properties: { ...fields, noteId: { anyOf: [noteId, { type: 'null' }] }, scope: { enum: ['following'] } },
    } },
  };
  app.post<{ Params: { id: string }; Body: Change }>('/calendar/events/:id/keep-original', changeOptions, async (request, reply) => {
    const token = request.headers['x-jarvis-recovery'];
    if (!supportsSeries(request.headers) || typeof token !== 'string' || !/^[a-f0-9]{32}$/u.test(token) ||
        !isCloud(request.body.calendarId) || !isCloudEvent(request.params.id) || request.body.scope !== 'following') {
      return reply.code(400).send({ error: 'Send the original iCloud split and its recovery token.' });
    }
    try {
      await cloud.keepOriginal(request.body.calendarId, request.params.id, request.body, String(request.headers['if-match']), token);
      return reply.send({ resolution: 'original_kept' });
    } catch (error) { return calendarFailure(error, reply); }
  });
  app.patch<{ Params: { id: string }; Body: Change }>('/calendar/events/:id', changeOptions, async (request, reply) => {
    const body = eventBody({
      subject: request.body.subject,
      start: request.body.start,
      end: request.body.end,
      allDay: request.body.allDay,
      ...(request.body.location !== undefined ? { location: request.body.location } : {}),
      ...(request.body.description !== undefined ? { description: request.body.description } : {}),
      ...(request.body.recurrence !== undefined ? { recurrence: request.body.recurrence } : {}),
      ...(request.body.reminders !== undefined ? { reminders: request.body.reminders } : {}),
      ...(request.body.transparency !== undefined ? { transparency: request.body.transparency } : {}),
      ...(request.body.noteId !== undefined && (request.body.scope !== 'following' || request.body.noteId !== null) ? { noteId: request.body.noteId } : {}),
    }, defaultTimeZone);
    if (!body) return reply.code(400).send({ error: 'Choose a valid event interval.' });
    if (isCloud(request.body.calendarId) || isCloudEvent(request.params.id)) {
      try {
        if (Object.hasOwn(request.query as object, 'scope')) {
          return reply.code(400).send({ error: 'Send the edit scope in the request body.' });
        }
        await cloud.write(request.body.calendarId, request.params.id, request.body, String(request.headers['if-match']),
          false, supportsSeries(request.headers));
        app.nowEventHub.publish({ type: 'refresh' });
        return reply.code(204).send();
      } catch (error) { return calendarFailure(error, reply); }
    }
    const collection = eventsPath(request.body.calendarId);
    const ifMatch = String(request.headers['if-match']);
    try {
      const mirrorSettings = await readMirror(request);
      const primaryCalendarId = await resolvePrimary(
        request.body.calendarId,
        Boolean(mirrorSettings.email || mirrorSettings.guardEmails.length > 0 || request.body.workMirror !== undefined),
      );
      const primary = isPrimaryCalendar(request.body.calendarId, primaryCalendarId);
      const mirror = primary ? mirrorSettings : undefined;
      const mirrorEmail = mirror?.email;
      if (request.body.scope === 'following') {
        const signal = AbortSignal.timeout(30_000);
        const split = await readSplit(google, request.body.calendarId ?? 'primary', request.params.id, ifMatch, signal, mirror?.guardEmails);
        const splitEligible = isWorkMirrorEligibleEvent(split.master, { calendarId: request.body.calendarId, primaryCalendarId });
        if (request.body.workMirror !== undefined && !splitEligible) {
          return reply.code(400).send({ error: WORK_MIRROR_INELIGIBLE_REFUSAL });
        }
        const effectiveFree = request.body.transparency !== undefined
          ? request.body.transparency === 'free'
          : split.instance.transparency === 'transparent';
        if (request.body.workMirror === true && effectiveFree) {
          return reply.code(400).send({ error: WORK_MIRROR_FREE_REFUSAL });
        }
        const zone = (split.master.start as { timeZone?: unknown } | undefined)?.timeZone;
        const timeZone = typeof zone === 'string' && zone ? zone : defaultTimeZone;
        if (!request.body.allDay) {
          body.start = { ...(body.start as object), timeZone };
          body.end = { ...(body.end as object), timeZone };
        }
        const later = replacementRecurrence(split, request.body, timeZone);
        if (later.length) body.recurrence = later; else delete body.recurrence;
        const note = (split.instance.extendedProperties as { private?: Record<string, unknown> } | undefined)?.private?.[noteProperty];
        for (const [key, value] of Object.entries({
          location: split.instance.location, description: split.instance.description, reminders: split.instance.reminders,
          transparency: split.instance.transparency,
          extendedProperties: typeof note === 'string' && request.body.noteId !== null ? { private: { [noteProperty]: note } } : undefined,
        })) if (body[key] === undefined && value !== undefined) body[key] = value;
        const inheritedOptOut = isWorkMirrorOptedOut(split.instance) ||
          (isWorkMirrorOptedOut(split.master) && !hasMirrorAttendee(split.instance, mirrorEmail));
        const optOutNewSeries = request.body.workMirror === false ||
          (request.body.workMirror !== true && inheritedOptOut);
        if (splitEligible && optOutNewSeries) {
          body.extendedProperties = withWorkMirrorExtendedProperty(body.extendedProperties, WORK_MIRROR_OPT_OUT_VALUE);
        }
        const shouldMirrorNew = Boolean(
          mirrorEmail && splitEligible && !optOutNewSeries &&
          canMirrorNewEvent(body, now(), timeZone, request.body.calendarId, primaryCalendarId),
        );
        if (shouldMirrorNew) {
          Object.assign(body, mirrorInvitation(body, mirrorEmail!));
          const visibility = split.instance.visibility ?? split.master.visibility;
          Object.assign(body, mirrorVisibilityField({ visibility }, mirror!.privateVisibility));
        }
        // The new series goes in first under a fixed id: if closing the old one fails, a retry finds it and finishes the job.
        try {
          await google.request('calendar', withSendUpdates(collection, shouldMirrorNew ? 'all' : undefined), {
            method: 'POST', body: { ...body, id: split.newId }, signal,
          });
        } catch (error) {
          if (!(error instanceof GoogleApiError) || error.statusCode !== 409) throw error;
          const saved = await google.request('calendar', collection + '/' + split.newId, { signal });
          if (saved.id !== split.newId || !matchesReplacement(saved, body)) {
            const reason = saved.status === 'cancelled' ? 'The later series was cancelled.'
              : 'The later series has different details. Check the calendar for overlapping dates.';
            return reply.code(409).send({ error: reason + ' The original is unchanged. Change one occurrence or the whole series instead.' });
          }
        }
        const endOptions = mirrorEmail &&
          (hasMirrorAttendee(split.master, mirrorEmail) || hasMirrorAttendee(split.instance, mirrorEmail))
          ? { sendUpdates: 'all' as const } : undefined;
        await endSeries(google, request.body.calendarId ?? 'primary', split, signal, endOptions);
        app.nowEventHub.publish({ type: 'refresh' });
        return reply.code(200).send({ id: split.newId });
      }
      if (request.body.recurrence?.length === 0) body.recurrence = [];
      const existing = await google.request('calendar', collection + '/' + request.params.id, { signal: AbortSignal.timeout(20_000) });
      const eligible = isWorkMirrorEligibleEvent(existing, { calendarId: request.body.calendarId, primaryCalendarId });
      if (request.body.workMirror !== undefined && !eligible) {
        return reply.code(400).send({ error: WORK_MIRROR_INELIGIBLE_REFUSAL });
      }
      const effectiveFree = request.body.transparency !== undefined
        ? request.body.transparency === 'free'
        : existing.transparency === 'transparent';
      if (request.body.workMirror === true && effectiveFree) {
        return reply.code(400).send({ error: WORK_MIRROR_FREE_REFUSAL });
      }
      if (request.body.recurrence !== undefined) {
        if (typeof existing.recurringEventId === 'string') {
          return reply.code(400).send({ error: 'Repeat settings can only be changed for the whole series.' });
        }
      }
      const existingStart = typeof existing.start === 'object' && existing.start !== null
        ? existing.start as Record<string, unknown> : undefined;
      const wasAllDay = typeof existingStart?.date === 'string';
      const kindChanged = wasAllDay !== request.body.allDay;
      const existingZone = typeof existingStart?.timeZone === 'string' && existingStart.timeZone !== 'UTC'
        ? existingStart.timeZone : defaultTimeZone;
      let resolvedZone = existingZone;
      if (request.body.allDay) {
        if (kindChanged) {
          // Google Calendar PATCH merges start/end with the existing event; null clears the opposite kind only when switching.
          body.start = { date: request.body.start, dateTime: null, timeZone: null };
          body.end = { date: request.body.end, dateTime: null, timeZone: null };
        }
      } else {
        const zone = existingStart?.timeZone;
        const existingRecurrence = Array.isArray(existing.recurrence) && existing.recurrence.length > 0;
        const startingSeries = request.body.recurrence !== undefined && request.body.recurrence.length > 0 && !existingRecurrence;
        const rebaseLegacyTimeZone = startingSeries && (typeof zone !== 'string' || zone === 'UTC');
        resolvedZone = rebaseLegacyTimeZone ? defaultTimeZone : typeof zone === 'string' ? zone : defaultTimeZone;
        if (kindChanged) {
          body.start = { date: null, dateTime: request.body.start, timeZone: resolvedZone };
          body.end = { date: null, dateTime: request.body.end, timeZone: resolvedZone };
        } else {
          body.start = { ...(body.start as Record<string, unknown>), timeZone: resolvedZone };
          body.end = { ...(body.end as Record<string, unknown>), timeZone: resolvedZone };
        }
      }
      if (request.body.recurrence === undefined && kindChanged && Array.isArray(existing.recurrence)) {
        const existingRecurrence = existing.recurrence.filter((line): line is string => typeof line === 'string');
        if (existingRecurrence.length) {
          const existingTimedStart = typeof existingStart?.dateTime === 'string' ? existingStart.dateTime : undefined;
          body.recurrence = alignRecurrenceKind(
            existingRecurrence,
            request.body.allDay,
            request.body.allDay ? existingZone : resolvedZone,
            request.body.allDay ? existingTimedStart : request.body.start,
          );
        }
      }
      const wasOptedOut = isWorkMirrorOptedOut(existing);
      const optedOut = request.body.workMirror === false || (request.body.workMirror !== true && wasOptedOut);
      if (eligible && request.body.workMirror === false) {
        body.extendedProperties = withWorkMirrorExtendedProperty(body.extendedProperties, WORK_MIRROR_OPT_OUT_VALUE);
      } else if (eligible && request.body.workMirror === true && wasOptedOut) {
        body.extendedProperties = withWorkMirrorExtendedProperty(body.extendedProperties, null);
      }
      let sendUpdates: 'all' | undefined;
      if (mirrorEmail) {
        const alreadyMirrored = hasMirrorAttendee(existing, mirrorEmail);
        if ((effectiveFree || optedOut) && alreadyMirrored && isOwnerOrganised(existing) &&
            (request.body.workMirror === false || addedMirrorInvitation(existing, mirrorEmail))) {
          body.attendees = withoutMirrorAttendee(existing.attendees, mirrorEmail);
          if (!optedOut) body.extendedProperties = withWorkMirrorExtendedProperty(body.extendedProperties, WORK_MIRROR_CLEARED);
          sendUpdates = 'all';
        } else if (!alreadyMirrored && !optedOut && !pendingMirrorSwap(existing, mirror!.retiringEmails) && canMirrorExistingEvent(
          { ...existing, ...body, extendedProperties: undefined },
          now(),
          defaultTimeZone,
          { calendarId: request.body.calendarId, primaryCalendarId, allowOccurrence: request.body.workMirror === true },
        )) {
          Object.assign(body, mirrorInvitation({ ...body, attendees: existing.attendees }, mirrorEmail));
          Object.assign(body, mirrorVisibilityField(existing, mirror!.privateVisibility));
          sendUpdates = 'all';
        } else if (alreadyMirrored && !effectiveFree && !optedOut) {
          sendUpdates = 'all';
        }
      }
      await google.request('calendar', withSendUpdates(collection + '/' + request.params.id, sendUpdates), {
        method: 'PATCH', body, ifMatch, signal: AbortSignal.timeout(20_000),
      });
      app.nowEventHub.publish({ type: 'refresh' });
      return reply.code(204).send();
    } catch (error) { return mutationError(error, reply); }
  });

  app.delete<{ Params: { id: string }; Querystring: { calendarId?: string; scope?: 'following' } }>('/calendar/events/:id', {
    schema: {
      params, headers: conditionalHeaders,
      querystring: { type: 'object', additionalProperties: false, properties: { calendarId, scope: { enum: ['following'] } } },
    },
  }, async (request, reply) => {
    try {
      if (isCloud(request.query.calendarId) || isCloudEvent(request.params.id)) {
        try {
          await cloud.write(request.query.calendarId, request.params.id, undefined, String(request.headers['if-match']), request.query.scope === 'following');
          app.nowEventHub.publish({ type: 'refresh' });
          return reply.code(204).send();
        } catch (error) { return calendarFailure(error, reply); }
      }
      const signal = AbortSignal.timeout(30_000);
      const mirrorSettings = await readMirror(request);
      const primaryCalendarId = await resolvePrimary(
        request.query.calendarId,
        Boolean(mirrorSettings.email || mirrorSettings.guardEmails.length > 0),
      );
      const primary = isPrimaryCalendar(request.query.calendarId, primaryCalendarId);
      const mirror = primary ? mirrorSettings : undefined;
      const mirrorEmail = mirror?.email;
      if (request.query.scope === 'following') {
        const split = await readSplit(
          google, request.query.calendarId ?? 'primary', request.params.id, String(request.headers['if-match']), signal, mirror?.guardEmails,
        );
        const endOptions = mirrorEmail &&
          (hasMirrorAttendee(split.master, mirrorEmail) || hasMirrorAttendee(split.instance, mirrorEmail))
          ? { sendUpdates: 'all' as const } : undefined;
        await endSeries(google, request.query.calendarId ?? 'primary', split, signal, endOptions);
      } else {
        let sendUpdates: 'all' | undefined;
        if (mirrorEmail) {
          const existing = await google.request('calendar', eventsPath(request.query.calendarId) + '/' + request.params.id, { signal });
          if (hasMirrorAttendee(existing, mirrorEmail)) sendUpdates = 'all';
        }
        await google.request('calendar', withSendUpdates(eventsPath(request.query.calendarId) + '/' + request.params.id, sendUpdates), {
          method: 'DELETE', ifMatch: String(request.headers['if-match']), signal,
        });
      }
      app.nowEventHub.publish({ type: 'refresh' });
      return reply.code(204).send();
    } catch (error) { return mutationError(error, reply); }
  });
}
