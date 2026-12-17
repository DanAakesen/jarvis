import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { createMemoryProactiveStore } from './store.js';
import { createMemoryOwnerReminderStore } from './owner-reminder-store.js';
import { registerProactiveRoutes } from './routes.js';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';

async function buildReminderApp(now: () => Date, withStore = true) {
  const app = Fastify();
  app.decorateRequest('principal', undefined);
  app.addHook('preHandler', async (request) => {
    const auth = request.headers.authorization;
    if (auth === 'Bearer owner') {
      request.principal = { objectId: OWNER_ID, displayName: 'Dan', tenantId: 't' };
    } else if (auth === 'Bearer other') {
      request.principal = { objectId: OTHER_ID, displayName: 'Other', tenantId: 't' };
    }
  });
  const ownerReminders = withStore ? createMemoryOwnerReminderStore(now) : undefined;
  registerProactiveRoutes(app, {
    store: createMemoryProactiveStore(OWNER_ID),
    ownerObjectId: OWNER_ID,
    todoWritesEnabled: false,
    alertsEnabled: false,
    pushEnabled: true,
    databaseAvailable: true,
    registerItemDetail: false,
    now,
    ...(ownerReminders ? { ownerReminders } : {}),
  });
  await app.ready();
  return { app, ownerReminders };
}

describe('Owner reminder HTTP routes', () => {
  it('enforces owner auth, private no-store, task separation, and Copenhagen schedule fields on GET /proactive/reminders', async () => {
    const current = new Date('2026-04-20T07:00:00.000Z'); // 09:00 Europe/Copenhagen (CEST)
    const { app, ownerReminders } = await buildReminderApp(() => current);
    try {
      expect(ownerReminders).toBeDefined();
      const createdOneOff = await ownerReminders!.create({
        idempotencyKey: 'task-one-off',
        taskIdentity: 'Tasks/General.md#call-dentist',
        taskTitle: 'Call dentist',
        fireAt: new Date('2026-04-20T12:00:00.000Z'),
        localTime: '14:00',
        anchorDate: null,
        cadence: null,
        untilTaskDone: false,
      }, current);
      await ownerReminders!.create({
        idempotencyKey: 'task-recurring',
        taskIdentity: 'Tasks/General.md#take-vitamins',
        taskTitle: 'Take vitamins',
        fireAt: new Date('2026-04-21T06:00:00.000Z'),
        localTime: '08:00',
        anchorDate: '2026-04-21',
        cadence: 'daily',
        untilTaskDone: true,
      }, current);
      // Calendar event alerts must stay separate from task reminders.
      await ownerReminders!.planCalendarEventAlert({
        idempotencyKey: 'cal-alert-1',
        occurrenceIdentity: 'primary:evt1:2026-04-20T15:00:00Z',
        calendarId: 'primary',
        eventId: 'evt1',
        eventStart: new Date('2026-04-20T15:00:00.000Z'),
        allDay: false,
        minutesBefore: 15,
        usesDefault: false,
        place: 'Office',
        title: 'Team sync',
        fireAt: new Date('2026-04-20T14:45:00.000Z'),
        localTime: '16:45',
      }, current);

      const forbidden = await app.inject({
        method: 'GET',
        url: '/proactive/reminders',
        headers: { authorization: 'Bearer other' },
      });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.headers['cache-control']).toBe('private, no-store');

      const res = await app.inject({
        method: 'GET',
        url: '/proactive/reminders',
        headers: { authorization: 'Bearer owner' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const body = res.json();
      expect(body.available).toBe(true);
      expect(body.timeZone).toBe('Europe/Copenhagen');
      expect(body.upcomingCount).toBe(2);
      expect(body.recentCount).toBe(0);
      expect(body.reminders).toHaveLength(2);

      const oneOff = body.reminders.find((r: { id: string }) => r.id === createdOneOff.schedule.id);
      expect(oneOff).toMatchObject({
        entityType: 'reminder',
        kind: 'task',
        taskReference: { identity: 'Tasks/General.md#call-dentist', title: 'Call dentist' },
        schedule: {
          timeZone: 'Europe/Copenhagen',
          recurring: false,
          nextOccurrenceAt: '2026-04-20T12:00:00.000Z',
        },
        cancelGuard: {
          canCancel: true,
          requiresSeriesConfirmation: false,
          supportedScopes: ['single'],
        },
      });
      expect(oneOff.revision).toMatch(/^[a-f0-9]{64}$/u);

      const recurring = body.reminders.find((r: { title: string }) => r.title === 'Take vitamins');
      expect(recurring).toMatchObject({
        schedule: { recurring: true, cadence: 'daily', untilTaskDone: true },
        cancelGuard: {
          canCancel: true,
          requiresSeriesConfirmation: true,
          supportedScopes: ['single', 'series'],
        },
      });
    } finally {
      await app.close();
    }
  });

  it('guards stale revisions, recurring series confirmation, single-occurrence skips, and retry idempotency on POST /proactive/reminders/:id/cancel', async () => {
    let current = new Date('2026-04-20T07:00:00.000Z');
    const { app, ownerReminders } = await buildReminderApp(() => current);
    try {
      expect(ownerReminders).toBeDefined();
      const oneOff = (await ownerReminders!.create({
        idempotencyKey: 'cancel-one-off',
        taskIdentity: 'Tasks/General.md#renew-passport',
        taskTitle: 'Renew passport',
        fireAt: new Date('2026-04-20T13:00:00.000Z'),
        localTime: '15:00',
        anchorDate: null,
        cadence: null,
        untilTaskDone: false,
      }, current)).schedule;
      const recurring = (await ownerReminders!.create({
        idempotencyKey: 'cancel-recurring',
        taskIdentity: 'Tasks/General.md#water-plants',
        taskTitle: 'Water plants',
        fireAt: new Date('2026-04-21T07:00:00.000Z'), // 09:00 CEST
        localTime: '09:00',
        anchorDate: '2026-04-21',
        cadence: 'weekly',
        untilTaskDone: false,
      }, current)).schedule;

      const listRes = await app.inject({
        method: 'GET',
        url: '/proactive/reminders',
        headers: { authorization: 'Bearer owner' },
      });
      const listBody = listRes.json();
      const oneOffView = listBody.reminders.find((r: { id: string }) => r.id === oneOff.id);
      const recurringView = listBody.reminders.find((r: { id: string }) => r.id === recurring.id);

      // 1. Stale revision rejected with 409 and authoritative current reminder
      const staleRes = await app.inject({
        method: 'POST',
        url: `/proactive/reminders/${oneOff.id}/cancel`,
        headers: { authorization: 'Bearer owner' },
        payload: { expectedRevision: '0'.repeat(64) },
      });
      expect(staleRes.statusCode).toBe(409);
      expect(staleRes.json().error).toBe('reminder_changed');
      expect(staleRes.json().reminder.revision).toBe(oneOffView.revision);

      // 2. Valid one-off cancel succeeds; exact retry is idempotent without duplicate side effects
      const cancelRes = await app.inject({
        method: 'POST',
        url: `/proactive/reminders/${oneOff.id}/cancel`,
        headers: { authorization: 'Bearer owner' },
        payload: { expectedRevision: oneOffView.revision },
      });
      expect(cancelRes.statusCode).toBe(200);
      expect(cancelRes.headers['cache-control']).toBe('private, no-store');
      expect(cancelRes.json()).toMatchObject({
        cancelled: true,
        alreadyCancelled: false,
        reminder: { state: 'cancelled' },
      });

      const retryRes = await app.inject({
        method: 'POST',
        url: `/proactive/reminders/${oneOff.id}/cancel`,
        headers: { authorization: 'Bearer owner' },
        payload: { expectedRevision: oneOffView.revision },
      });
      expect(retryRes.statusCode).toBe(200);
      expect(retryRes.json()).toMatchObject({
        cancelled: true,
        alreadyCancelled: true,
        reminder: { state: 'cancelled' },
      });

      // 3. Recurring reminder refuses accidental full-series cancel without explicit confirmation
      const unconfirmedSeries = await app.inject({
        method: 'POST',
        url: `/proactive/reminders/${recurring.id}/cancel`,
        headers: { authorization: 'Bearer owner' },
        payload: { expectedRevision: recurringView.revision },
      });
      expect(unconfirmedSeries.statusCode).toBe(409);
      expect(unconfirmedSeries.json().error).toBe('recurring_series_confirmation_required');

      // 4. Recurring single-occurrence skip advances fireAt to next weekly occurrence without cancelling series
      current = new Date('2026-04-20T07:05:00.000Z');
      const skipSingle = await app.inject({
        method: 'POST',
        url: `/proactive/reminders/${recurring.id}/cancel`,
        headers: { authorization: 'Bearer owner' },
        payload: { expectedRevision: recurringView.revision, scope: 'single' },
      });
      expect(skipSingle.statusCode).toBe(200);
      expect(skipSingle.json()).toMatchObject({
        cancelledScope: 'single',
        skippedOccurrenceAt: '2026-04-21T07:00:00.000Z',
        reminder: { state: 'scheduled', schedule: { fireAt: '2026-04-28T07:00:00.000Z' } },
      });

      // 5. Explicit recurring series cancel with fresh revision and confirmSeries: true cancels the series
      const freshRevision = skipSingle.json().reminder.revision;
      const cancelSeries = await app.inject({
        method: 'POST',
        url: `/proactive/reminders/${recurring.id}/cancel`,
        headers: { authorization: 'Bearer owner' },
        payload: { expectedRevision: freshRevision, scope: 'series', confirmSeries: true },
      });
      expect(cancelSeries.statusCode).toBe(200);
      expect(cancelSeries.json()).toMatchObject({
        cancelledScope: 'series',
        reminder: { state: 'cancelled', schedule: { nextOccurrenceAt: null } },
      });
    } finally {
      await app.close();
    }
  });
});
