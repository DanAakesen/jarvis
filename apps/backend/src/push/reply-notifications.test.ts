import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { connect, createServer, type IncomingHttpHeaders } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import type {
  ClaimedApprovalNotificationDelivery,
  ClaimedReplyNotificationDelivery,
  ReplyNotificationApprovalClaim,
  ReplyNotificationDiagnostics,
  ReplyNotificationStore,
} from '../database/reply-notification-store.js';
import type { ApprovalNotificationSender } from './approval-notifications.js';
import {
  approvalNotificationPayload,
  createApprovalNotificationDispatcher,
  createApprovalNotificationSender,
} from './approval-notifications.js';
import {
  createReplyNotificationWorker,
  replyNotificationMaxAttempts,
  replyNotificationPayload,
  replyNotificationRetryAt,
  safeReplyNotificationPreview,
  serializeReplyNotificationEvidence,
  safeProactiveNotificationBody,
  safeProactiveNotificationTitle,
} from './reply-notifications.js';

interface FixtureDelivery extends ClaimedReplyNotificationDelivery {
  state: 'pending' | 'sending' | 'accepted' | 'failed' | 'expired' | 'invalid_token' | 'suppressed';
  nextAttemptAt: number;
  claimToken: string;
  result: string | null;
  turnMessageId?: string;
}

class DurableReplyStoreFixture implements ReplyNotificationStore {
  readonly approvals = new Set<string>();
  readonly approvalClaims: ReplyNotificationApprovalClaim[] = [];
  readonly approvalResults = new Map<string, string>();
  readonly approvalRecipients: readonly ClaimedApprovalNotificationDelivery[];
  readonly deliveries: FixtureDelivery[];

  constructor(
    deliveries: FixtureDelivery[],
    approvalRecipients: readonly ClaimedApprovalNotificationDelivery[] = [],
  ) {
    this.deliveries = deliveries;
    this.approvalRecipients = approvalRecipients;
  }

  async claimApproval(input: ReplyNotificationApprovalClaim) {
    if (this.approvals.has(input.confirmationId)) {
      return { claimed: false, deliveries: [] };
    }
    this.approvals.add(input.confirmationId);
    this.approvalClaims.push(input);
    for (const recipient of this.approvalRecipients) {
      this.approvalResults.set(`${input.confirmationId}:${recipient.registrationId}`, 'sending');
    }
    return { claimed: true, deliveries: this.approvalRecipients };
  }

  async approvalAccepted(
    _owner: string,
    confirmationId: string,
    registrationId: string,
  ): Promise<void> {
    this.approvalResults.set(`${confirmationId}:${registrationId}`, 'accepted');
    const claim = this.approvalClaims.find((candidate) => candidate.confirmationId === confirmationId);
    for (const delivery of this.deliveries) {
      if (delivery.registrationId === registrationId && delivery.turnMessageId === claim?.turnMessageId &&
          delivery.state === 'pending') {
        delivery.state = 'suppressed';
        delivery.result = 'approval_delivered';
      }
    }
  }

  async approvalFailed(
    _owner: string,
    confirmationId: string,
    registrationId: string,
    result: 'provider_rejected' | 'transport_unavailable',
  ): Promise<void> {
    this.approvalResults.set(`${confirmationId}:${registrationId}`, result);
  }

  async approvalInvalidToken(
    _owner: string,
    confirmationId: string,
    registrationId: string,
  ): Promise<void> {
    this.approvalResults.set(`${confirmationId}:${registrationId}`, 'invalid_token');
  }

  async reconciliationComplete(): Promise<boolean> {
    return [...this.approvalResults.values()].every((result) => result !== 'sending');
  }

  async claimDue(
    _owner: string,
    claimToken: string,
    now: Date,
    _leaseUntil: Date,
    limit = 20,
  ): Promise<ClaimedReplyNotificationDelivery[]> {
    for (const delivery of this.deliveries) {
      if (delivery.state === 'pending' && delivery.expiresAt <= now) {
        delivery.state = 'expired';
        delivery.result = 'expired';
      }
    }
    const due = this.deliveries.filter((delivery) =>
      delivery.state === 'pending' && delivery.nextAttemptAt <= now.getTime());
    return due.slice(0, limit).map((delivery) => {
      delivery.state = 'sending';
      delivery.claimToken = claimToken;
      delivery.attemptCount += 1;
      return { ...delivery, claimToken };
    });
  }

  async accepted(id: string, claimToken: string): Promise<void> {
    this.finish(id, claimToken, 'accepted', 'accepted');
  }

  async retry(id: string, claimToken: string, nextAttemptAt: Date): Promise<void> {
    const delivery = this.delivery(id, claimToken);
    delivery.state = 'pending';
    delivery.nextAttemptAt = nextAttemptAt.getTime();
    delivery.result = 'transient';
  }

  async failed(id: string, claimToken: string, result: 'provider_rejected' | 'retry_exhausted'): Promise<void> {
    this.finish(id, claimToken, 'failed', result);
  }

  async expired(id: string, claimToken: string): Promise<void> {
    this.finish(id, claimToken, 'expired', 'expired');
  }

  async invalidateRegistration(
    _owner: string,
    registrationId: string,
    deliveryId: string,
    claimToken: string,
  ): Promise<void> {
    this.delivery(deliveryId, claimToken);
    for (const delivery of this.deliveries) {
      if (delivery.registrationId === registrationId &&
          (delivery.state === 'pending' || delivery.state === 'sending')) {
        delivery.state = 'invalid_token';
        delivery.result = 'apns_invalid_token';
      }
    }
  }

  async messageDeliveryState(
    _owner: string,
    messageId: string,
  ): Promise<'sent' | 'queued' | 'refused' | 'failed' | 'no_devices'> {
    const rows = this.deliveries.filter((row) => row.messageId === messageId);
    if (rows.length === 0) return 'no_devices';
    if (rows.some((row) => row.state === 'accepted')) return 'sent';
    if (rows.some((row) => row.state === 'pending' || row.state === 'sending')) return 'queued';
    if (rows.some((row) => row.state === 'invalid_token' || (row.state === 'failed' && row.result === 'provider_rejected'))) {
      return 'refused';
    }
    return 'failed';
  }

  async diagnostics(): Promise<ReplyNotificationDiagnostics> {
    return {
      pending: this.deliveries.filter((row) => row.state === 'pending' || row.state === 'sending').length,
      accepted: this.deliveries.filter((row) => row.state === 'accepted').length,
      failed: this.deliveries.filter((row) => row.state === 'failed').length,
      expired: this.deliveries.filter((row) => row.state === 'expired').length,
      invalidToken: this.deliveries.filter((row) => row.state === 'invalid_token').length,
      suppressed: this.deliveries.filter((row) => row.state === 'suppressed').length,
      lastFailureAt: null,
    };
  }

  private delivery(id: string, claimToken: string): FixtureDelivery {
    const delivery = this.deliveries.find((candidate) =>
      candidate.id === id && candidate.claimToken === claimToken);
    if (!delivery) throw new Error('Stale fixture lease');
    return delivery;
  }

  private finish(
    id: string,
    claimToken: string,
    state: FixtureDelivery['state'],
    result: string,
  ): void {
    const delivery = this.delivery(id, claimToken);
    delivery.state = state;
    delivery.result = result;
  }
}

function delivery(overrides: Partial<FixtureDelivery> = {}): FixtureDelivery {
  return {
    id: randomUUID(),
    claimToken: '',
    registrationId: randomUUID(),
    deviceToken: 'ab'.repeat(32),
    sessionId: '41',
    messageId: '42',
    notificationId: 'reply-42',
    preview: 'Design review moved to 10:30',
    proactiveText: null,
    subscriptionSummary: null,
    expiresAt: new Date('2026-11-20T05:00:00.000Z'),
    attemptCount: 0,
    state: 'pending',
    nextAttemptAt: Date.parse('2026-11-20T04:00:00.000Z'),
    result: null,
    ...overrides,
  };
}

const logger = () => ({ info: vi.fn(), warn: vi.fn() });

describe('reply notification contract', () => {
  it('cleans and bounds useful lock-screen reply text', () => {
    expect(safeReplyNotificationPreview('  Design review\n moved\u0081  to 10:30  '))
      .toBe('Design review moved to 10:30');
    expect([...safeReplyNotificationPreview('x'.repeat(500))]).toHaveLength(160);
    expect(serializeReplyNotificationEvidence({ category: 'work', evidenceSources: ['calendar'] }))
      .toBe('{"category":"work","evidenceSources":["calendar"]}');
    expect(() => serializeReplyNotificationEvidence({ secret: 'private' })).toThrow('Invalid');
  });

  it.each([
    'Your health result is ready',
    'The medical review is complete',
    'The diagnosis changed',
    'Medication was updated',
    'Your banking balance changed',
    'Your account settings changed',
    'The account number is available',
    'Card number 4242 4242 4242 4242',
    'SSN 123-45-6789',
    'Your social security number is available',
    'Passport number AB123456',
    'The date of birth is 12 May 1985',
    'Your medicin needs renewal',
    'Bankkontoens saldo er opdateret',
  ])('keeps ordinary personal context visible in preview %s', (text) => {
    expect(safeReplyNotificationPreview(text)).toBe(text);
  });

  it.each([
    `My password is ${'x'.repeat(20)}`,
    'Your OTP is 123456',
    'The one-time code is 123456',
    'Your verification code is 123456',
    'The security code is 123456',
    'The two-factor code is 123456',
    'CVV 123',
    'CVC 456',
    'The card verification code is 789',
    `ghp_${'x'.repeat(24)}`,
  ])('retains the existing credential fallback for secret preview %s', (text) => {
    expect(safeReplyNotificationPreview(text)).toBe('New reply from Jarvis');
  });

  it('keeps ordinary work and accounting language visible', () => {
    expect(safeReplyNotificationPreview('The accounting model is ready for review.'))
      .toBe('The accounting model is ready for review.');
  });

  it('shows a Markdown link in a reply preview as its label and cuts at a word boundary', () => {
    const url = 'https://example.test/files/Quarterly%20Plan_(draft)%20v2.md?token=a%2Fb';
    expect(safeReplyNotificationPreview(`**Done:** see [the _final_ plan](${url}) today`))
      .toBe('Done: see the final plan today');
    const preview = safeReplyNotificationPreview(`Read [the plan](${url}) ${'words '.repeat(60)}`);
    expect([...preview].length).toBeLessThanOrEqual(160);
    expect(preview.startsWith('Read the plan words words')).toBe(true);
    expect(preview).toMatch(/ words…$/u);
  });

  it('keeps installed-client alerts and gates Focus levels by kind and registration', () => {
    const approval = { id: 'a'.repeat(43), summary: 'Review', actionKind: 'other' as const,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), showActions: false, timeZone: 'UTC' };
    const legacy = JSON.parse(approvalNotificationPayload(approval).toString());
    const capable = JSON.parse(approvalNotificationPayload({ ...approval, reminderActions: true }).toString());
    expect(legacy.aps).not.toHaveProperty('interruption-level');
    expect(capable.aps).toEqual({ ...legacy.aps, 'interruption-level': 'time-sensitive' });
    expect(capable.aps.category).toBe('jarvis.approval.private');
    for (const [kind, extra, level] of [
      ['reply', {}, 'active'], ['proactive', { proactiveText: 'Update' }, 'active'],
      ['morning', { proactiveText: 'Brief', morningCheckIn: true }, 'passive'],
      ['factory', { factory: true }, 'passive'],
    ] as const) {
      const input = { ...delivery(), ...extra };
      const old = JSON.parse(replyNotificationPayload(input).toString());
      const updated = JSON.parse(replyNotificationPayload({ ...input, reminderActions: true }).toString());
      expect(old.aps).toMatchObject({ category: 'jarvis.reply', 'thread-id': 'jarvis.' + kind, sound: 'default' });
      expect(old.aps).not.toHaveProperty('interruption-level');
      expect(updated.aps['interruption-level']).toBe(level);
      expect(updated.aps.sound).toBe(level === 'passive' ? undefined : 'default');
      expect(updated.aps.alert).toEqual(old.aps.alert);
    }
  });

  it('carries the exact session and message identity', () => {
    const payload = JSON.parse(replyNotificationPayload({
      ...delivery(), notificationTitle: 'A proactive subject',
    }).toString('utf8'));
    expect(payload).toMatchObject({
      kind: 'reply',
      sessionID: '41',
      messageID: '42',
      aps: {
        category: 'jarvis.reply',
        alert: { title: 'Jarvis', body: 'Design review moved to 10:30' },
      },
    });
    // Only a message Jarvis started may show a banner in an open app.
    expect(payload).not.toHaveProperty('proactive');
  });

  it('keeps a full multiline proactive message in the alert and deep-links to the exact message', () => {
    const proactiveText = 'Good morning, Dan.\n\nYou have an early meeting. Leave by 08:15.';
    const messageId = '9007199254740993';
    const payload = JSON.parse(replyNotificationPayload({
      ...delivery(), messageId, proactiveText, notificationTitle: 'Morning check-in',
    }).toString('utf8'));
    expect(payload).toEqual({
      kind: 'reply', proactive: true, sessionID: '41', messageID: messageId,
      aps: {
        'thread-id': 'jarvis.proactive', category: 'jarvis.reply', sound: 'default', 'content-available': 1,
        alert: { title: 'Morning check-in', body: proactiveText },
      },
    });
  });

  it('hands APNs one alert with a background wake and no badge, for older and current registrations', async () => {
    const requests: { headers: IncomingHttpHeaders; body: Buffer }[] = [];
    const server = createServer();
    server.on('stream', (stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      stream.on('end', () => {
        requests.push({ headers, body: Buffer.concat(chunks) });
        stream.respond({ ':status': 200 });
        stream.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const now = Date.parse('2026-11-20T04:00:00.000Z');
      const signingKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        .privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const sender = await createApprovalNotificationSender(
        { teamId: 'TEAM', keyId: 'KEY', environment: 'sandbox', signingKey },
        () => now,
        () => connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
      );
      const proactiveText = 'alpha beta gamma '.repeat(400);
      const capable = { reminderActions: true, interactive: true };
      const store = new DurableReplyStoreFixture([
        delivery({ notificationId: 'older-short' }),
        delivery({ notificationId: 'current-short', ...capable }),
        delivery({ notificationId: 'older-full', proactiveText }),
        delivery({ notificationId: 'current-full', proactiveText, questionId: randomUUID(), ...capable }),
      ]);

      await createReplyNotificationWorker(randomUUID(), { store, sender }, logger(), { now: () => now }).runOnce();

      expect(store.deliveries.map((row) => row.state)).toEqual(Array(4).fill('accepted'));
      expect(requests.map(({ headers }) => headers['apns-collapse-id']))
        .toEqual(['older-short', 'current-short', 'older-full', 'current-full']);
      for (const { headers, body } of requests) {
        expect(headers).toMatchObject({ 'apns-push-type': 'alert', 'apns-priority': '10' });
        expect(body.length).toBeLessThanOrEqual(4096);
        const payload = JSON.parse(body.toString('utf8'));
        expect(payload).toMatchObject({ kind: 'reply', sessionID: '41', messageID: '42' });
        expect(payload.aps['content-available']).toBe(1);
        expect(payload.aps).toHaveProperty('alert.body');
        expect(payload.aps).not.toHaveProperty('badge');
      }
      // The long cases really are at the size edge, so the flag is counted inside the limit.
      expect(Math.min(requests[2]!.body.length, requests[3]!.body.length)).toBeGreaterThan(4070);
    } finally {
      server.close();
    }
  });

  it('sends a proactive message as plain text while the stored Chat text keeps its Markdown', () => {
    const url = 'https://example.test/files/Quarterly%20Plan_(draft)%20v2.md?token=a%2Fb&x=%28y%29';
    const proactiveText = `## Plan\n\n- Review [the **final** plan](${url}) before 10:00\n- Call _Anna_ about \`room 4\``;
    const input = { ...delivery(), proactiveText, notificationTitle: 'Review [the plan](https://example.test/x)' };
    const alert = JSON.parse(replyNotificationPayload(input).toString('utf8')).aps.alert;
    expect(alert).toEqual({
      title: 'Review the plan',
      body: 'Plan\n\nReview the final plan before 10:00\nCall Anna about room 4',
    });
    expect(JSON.stringify(alert)).not.toMatch(/https?:|\]\(|\*\*/u);
    expect(input.proactiveText).toBe(proactiveText);
  });

  it('cuts a long proactive message at a word boundary within the APNs payload limit', () => {
    const text = `Read [the plan](https://example.test/plan_(v2)%20x) now. ${'alpha beta gamma '.repeat(400)}`;
    const payload = JSON.parse(replyNotificationPayload({ ...delivery(), proactiveText: text }).toString('utf8'));
    const body: string = payload.aps.alert.body;
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(4096);
    expect(body.startsWith('Read the plan now. alpha beta gamma')).toBe(true);
    expect(body).toMatch(/(?:alpha|beta|gamma)…$/u);
    expect(body).not.toContain('example.test');
  });

  it('preserves proactive text up to the APNs payload limit without splitting a grapheme', () => {
    const text = `${'Morning 🌅 '.repeat(900)}\nFinal line.`;
    const payload = JSON.parse(replyNotificationPayload({ ...delivery(), proactiveText: text }).toString('utf8'));
    const { title, body } = payload.aps.alert;
    expect(title).toBe('Proactive update');
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(4096);
    expect(body.startsWith('Morning 🌅 Morning 🌅 ')).toBe(true);
    expect(body.endsWith('…')).toBe(true);
    expect(body).not.toContain('Final line.');
    expect(Buffer.from(body, 'utf8').toString('utf8')).toBe(body);
  });

  it.each([
    [{ morningCheckIn: true }, 'Morning check-in'],
    [{ proactiveRunId: 'azure-cost:2026-12-06' }, 'Azure costs'],
    [{ proactiveRunId: 'tibo-reset:1953' }, 'X account update'],
    [{ proactiveCategory: 'travel' }, 'Travel update'],
    [{ proactiveCategory: 'clash' }, 'Calendar conflict'],
  ])('derives a useful title for an older queued message from its type: %j', (context, title) => {
    const payload = JSON.parse(replyNotificationPayload({
      ...delivery(), proactiveText: 'A multiline update.\nWith more context.', ...context,
    }).toString('utf8'));
    expect(payload.aps.alert).toEqual({ title, body: 'A multiline update.\nWith more context.' });
  });

  it('omits empty and credential-like explicit titles and bounds other titles', () => {
    expect(safeProactiveNotificationTitle('   ')).toBeUndefined();
    expect(safeProactiveNotificationTitle(`Token: ghp_${'x'.repeat(24)}`)).toBeUndefined();
    expect([...(safeProactiveNotificationTitle('Calendar update '.repeat(8)) ?? '')].length).toBeLessThanOrEqual(60);
  });

  it('shows a generic body instead of the message when the details belong in Chat only, and still deep-links to the message', () => {
    const proactiveText = 'I archived the email "Quarterly numbers" from Maria Jensen.';
    const payload = JSON.parse(replyNotificationPayload({
      ...delivery(), messageId: '9007199254740993', proactiveText,
      notificationTitle: 'Jarvis made a change', notificationBody: 'Open Chat for details.',
    }).toString('utf8'));
    expect(payload).toMatchObject({
      sessionID: '41', messageID: '9007199254740993',
      aps: { alert: { title: 'Jarvis made a change', body: 'Open Chat for details.' } },
    });
    expect(JSON.stringify(payload)).not.toContain('Quarterly');
    expect(safeProactiveNotificationBody(`Token: ghp_${'x'.repeat(24)}`)).toBeUndefined();
    expect([...(safeProactiveNotificationBody('Calendar update '.repeat(20)) ?? '')].length).toBeLessThanOrEqual(100);
  });

  it('uses bounded backoff and stops after the attempt limit', () => {
    expect(replyNotificationRetryAt(1, 1_000, 100_000)).toBe(2_000);
    expect(replyNotificationRetryAt(4, 1_000, 100_000)).toBe(61_000);
    expect(replyNotificationRetryAt(1, 1_000, 1_500)).toBe(1_500);
    expect(replyNotificationRetryAt(replyNotificationMaxAttempts, 1_000, 100_000)).toBeNull();
  });

  it('claims approval suppression by confirmation and exact turn identity', async () => {
    const confirmationId = 'a'.repeat(43);
    const registrationId = randomUUID();
    const duplicateReply = delivery({ registrationId, turnMessageId: '41' });
    const store = new DurableReplyStoreFixture([duplicateReply], [{
      confirmationId,
      registrationId,
      deviceToken: 'ab'.repeat(32),
      showActions: true,
      timeZone: 'Europe/Copenhagen',
    }]);
    const sender: ApprovalNotificationSender = {
      send: vi.fn(async () => ({ accepted: true, invalidToken: false, statusCode: 200 })),
    };
    const dispatch = createApprovalNotificationDispatcher(
      randomUUID(),
      {
        store: {
          upsert: async () => 'saved',
          list: async () => [],
          remove: async () => undefined,
          invalidate: async () => undefined,
        },
        sender,
        replyNotifications: store,
      },
      logger(),
    );
    const confirmation = {
      id: confirmationId,
      actionKind: 'calendar_change' as const,
      summary: 'Move design review',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      turnMessageId: '41',
    };

    await Promise.all([dispatch(confirmation), dispatch(confirmation)]);
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(1));
    expect(store.approvalClaims).toEqual([{
      owner: expect.any(String),
      confirmationId,
      turnMessageId: '41',
      expiresAt: expect.any(Date),
    }]);
    expect(store.approvalResults.get(`${confirmationId}:${registrationId}`)).toBe('accepted');
    expect(duplicateReply.state).toBe('suppressed');
  });

  it('keeps the corresponding reply deliverable when that device approval failed', async () => {
    const confirmationId = 'b'.repeat(43);
    const registrationId = randomUUID();
    const reply = delivery({ registrationId, turnMessageId: '41' });
    const store = new DurableReplyStoreFixture([reply], [{
      confirmationId,
      registrationId,
      deviceToken: 'ab'.repeat(32),
      showActions: true,
      timeZone: 'Europe/Copenhagen',
    }]);
    const dispatch = createApprovalNotificationDispatcher(
      randomUUID(),
      {
        store: {
          upsert: async () => 'saved',
          list: async () => [],
          remove: async () => undefined,
          invalidate: async () => undefined,
        },
        sender: { send: async () => ({
          accepted: false, invalidToken: false, retryable: false, statusCode: 403,
        }) },
        replyNotifications: store,
      },
      logger(),
    );

    await dispatch({
      id: confirmationId,
      actionKind: 'calendar_change',
      summary: 'Move design review',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      turnMessageId: '41',
    });
    expect(store.approvalResults.get(`${confirmationId}:${registrationId}`)).toBe('provider_rejected');
    expect(reply.state).toBe('pending');
  });

  it('waits for the exact turn approval before reply outbox completion', async () => {
    const confirmationId = 'c'.repeat(43);
    const registrationId = randomUUID();
    const store = new DurableReplyStoreFixture([], [{
      confirmationId,
      registrationId,
      deviceToken: 'ab'.repeat(32),
      showActions: true,
      timeZone: 'Europe/Copenhagen',
    }]);
    let release!: (result: { accepted: boolean; invalidToken: boolean; statusCode: number }) => void;
    const send = vi.fn(async () => await new Promise<{
      accepted: boolean;
      invalidToken: boolean;
      statusCode: number;
    }>((resolve) => { release = resolve; }));
    const dispatch = createApprovalNotificationDispatcher(
      randomUUID(),
      {
        store: {
          upsert: async () => 'saved',
          list: async () => [],
          remove: async () => undefined,
          invalidate: async () => undefined,
        },
        sender: { send },
        replyNotifications: store,
      },
      logger(),
    );
    const sending = dispatch({
      id: confirmationId,
      actionKind: 'calendar_change',
      summary: 'Move design review',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      turnMessageId: '41',
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    let reconciled = false;
    const waiting = dispatch.waitForTurn('41').then(() => { reconciled = true; });
    await Promise.resolve();
    expect(reconciled).toBe(false);
    release({ accepted: true, invalidToken: false, statusCode: 200 });
    await sending;
    await waiting;
    expect(reconciled).toBe(true);
  });

  it('does not reinterpret approval-result persistence failure as Apple rejection', async () => {
    const confirmationId = 'd'.repeat(43);
    const registrationId = randomUUID();
    const store = new DurableReplyStoreFixture([], [{
      confirmationId,
      registrationId,
      deviceToken: 'ab'.repeat(32),
      showActions: true,
      timeZone: 'Europe/Copenhagen',
    }]);
    vi.spyOn(store, 'approvalAccepted').mockRejectedValue(new Error('sql unavailable'));
    const failedWrite = vi.spyOn(store, 'approvalFailed');
    const log = logger();
    const dispatch = createApprovalNotificationDispatcher(
      randomUUID(),
      {
        store: {
          upsert: async () => 'saved',
          list: async () => [],
          remove: async () => undefined,
          invalidate: async () => undefined,
        },
        sender: { send: async () => ({
          accepted: true, invalidToken: false, statusCode: 200,
        }) },
        replyNotifications: store,
      },
      log,
      Date.now,
      { persistenceRetryDelaysMs: [0], reconciliationAttempts: 1 },
    );

    await dispatch({
      id: confirmationId,
      actionKind: 'calendar_change',
      summary: 'Move design review',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      turnMessageId: '41',
    });
    expect(failedWrite).not.toHaveBeenCalled();
    expect(store.approvalAccepted).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith('approval_notification.persistence_unavailable');
    expect(store.approvalResults.get(`${confirmationId}:${registrationId}`)).toBe('sending');
    await expect(dispatch.waitForTurn('41')).rejects.toThrow('Approval notification outcome');
    expect(log.warn).toHaveBeenCalledWith('approval_notification.accepted_outcome_unavailable');
  });

  it('idempotently retries accepted outcome persistence before unblocking the turn', async () => {
    const confirmationId = 'e'.repeat(43);
    const registrationId = randomUUID();
    const duplicateReply = delivery({ registrationId, turnMessageId: '41' });
    const store = new DurableReplyStoreFixture([duplicateReply], [{
      confirmationId,
      registrationId,
      deviceToken: 'ab'.repeat(32),
      showActions: true,
      timeZone: 'Europe/Copenhagen',
    }]);
    const accepted = store.approvalAccepted.bind(store);
    const acceptedWrite = vi.spyOn(store, 'approvalAccepted')
      .mockRejectedValueOnce(new Error('temporary sql failure'))
      .mockImplementation(accepted);
    const dispatch = createApprovalNotificationDispatcher(
      randomUUID(),
      {
        store: {
          upsert: async () => 'saved',
          list: async () => [],
          remove: async () => undefined,
          invalidate: async () => undefined,
        },
        sender: { send: async () => ({
          accepted: true, invalidToken: false, statusCode: 200,
        }) },
        replyNotifications: store,
      },
      logger(),
      Date.now,
      { persistenceRetryDelaysMs: [0], reconciliationAttempts: 1 },
    );

    const confirmation = {
      id: confirmationId,
      actionKind: 'calendar_change' as const,
      summary: 'Move design review',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      turnMessageId: '41',
    };
    await dispatch(confirmation);
    await dispatch.waitForTurn('41');
    expect(acceptedWrite).toHaveBeenCalledTimes(2);
    expect(store.approvalResults.get(`${confirmationId}:${registrationId}`)).toBe('accepted');
    expect(duplicateReply.state).toBe('suppressed');
  });

  it('survives a worker restart and sends the stable identity only until accepted', async () => {
    let timestamp = Date.parse('2026-11-20T04:00:00.000Z');
    const durable = new DurableReplyStoreFixture([delivery({
      proactiveText: 'Good morning, Dan.\nYour first meeting is at 09:00.',
      notificationTitle: 'Morning check-in',
    })]);
    const identities: string[] = [];
    const payloads: string[] = [];
    let attempts = 0;
    const sender: ApprovalNotificationSender = {
      send: vi.fn(async (_token, payload, _expiresAt, _signal, notificationId) => {
        attempts += 1;
        identities.push(notificationId!);
        payloads.push(payload.toString('utf8'));
        return attempts === 1
          ? { accepted: false, invalidToken: false, retryable: true, statusCode: 503 }
          : { accepted: true, invalidToken: false, statusCode: 200 };
      }),
    };

    const first = createReplyNotificationWorker(
      randomUUID(), { store: durable, sender }, logger(), { now: () => timestamp },
    );
    expect(await first.runOnce()).toBe(1);
    expect(durable.deliveries[0]?.state).toBe('pending');
    expect(durable.deliveries[0]?.attemptCount).toBe(1);

    timestamp += 1_000;
    const restarted = createReplyNotificationWorker(
      randomUUID(), { store: durable, sender }, logger(), { now: () => timestamp },
    );
    expect(await restarted.runOnce()).toBe(1);
    expect(durable.deliveries[0]?.state).toBe('accepted');
    expect(await restarted.runOnce()).toBe(0);
    expect(identities).toEqual(['reply-42', 'reply-42']);
    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toBe(payloads[1]);
    expect(JSON.parse(payloads[0]!).aps.alert).toEqual({
      title: 'Morning check-in', body: 'Good morning, Dan.\nYour first meeting is at 09:00.',
    });
  });

  it('invalidates a rejected token and skips queued deliveries for that registration', async () => {
    const registrationId = randomUUID();
    const durable = new DurableReplyStoreFixture([
      delivery({ registrationId }),
      delivery({ registrationId, messageId: '43', notificationId: 'reply-43' }),
    ]);
    const send = vi.fn(async () => ({
      accepted: false,
      invalidToken: true,
      statusCode: 410,
    }));
    const worker = createReplyNotificationWorker(
      randomUUID(),
      { store: durable, sender: { send } },
      logger(),
      { now: () => Date.parse('2026-11-20T04:00:00.000Z') },
    );

    expect(await worker.runOnce()).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(durable.deliveries.map(({ state }) => state)).toEqual(['invalid_token', 'invalid_token']);
  });

  it('does not retry permanent Apple rejection or expired rows', async () => {
    const durable = new DurableReplyStoreFixture([delivery()]);
    const sender: ApprovalNotificationSender = {
      send: vi.fn(async () => ({
        accepted: false,
        invalidToken: false,
        retryable: false,
        statusCode: 403,
      })),
    };
    const worker = createReplyNotificationWorker(
      randomUUID(),
      { store: durable, sender },
      logger(),
      { now: () => Date.parse('2026-11-20T04:00:00.000Z') },
    );

    await worker.runOnce();
    await worker.runOnce();
    expect(sender.send).toHaveBeenCalledTimes(1);
    expect(durable.deliveries[0]?.state).toBe('failed');

    const expired = new DurableReplyStoreFixture([
      delivery({ expiresAt: new Date('2026-11-20T03:59:00.000Z') }),
    ]);
    expect(await createReplyNotificationWorker(
      randomUUID(), { store: expired, sender }, logger(),
      { now: () => Date.parse('2026-11-20T04:00:00.000Z') },
    ).runOnce()).toBe(0);
    expect(expired.deliveries[0]?.state).toBe('expired');
  });

  it('leaves the leased reply recoverable when accepted-result persistence fails', async () => {
    const durable = new DurableReplyStoreFixture([delivery()]);
    const acceptedWrite = vi.spyOn(durable, 'accepted').mockRejectedValue(new Error('sql unavailable'));
    const terminalWrite = vi.spyOn(durable, 'failed');
    const log = logger();
    const worker = createReplyNotificationWorker(
      randomUUID(),
      {
        store: durable,
        sender: { send: async () => ({
          accepted: true, invalidToken: false, statusCode: 200,
        }) },
      },
      log,
      { now: () => Date.parse('2026-11-20T04:00:00.000Z') },
    );

    expect(await worker.runOnce()).toBe(0);
    expect(acceptedWrite).toHaveBeenCalledTimes(1);
    expect(terminalWrite).not.toHaveBeenCalled();
    expect(durable.deliveries[0]?.state).toBe('sending');
    expect(log.warn).toHaveBeenCalledWith('reply_notification.persistence_unavailable');
  });

  it('classifies an APNs transport throw as transient without exposing it as a provider rejection', async () => {
    const durable = new DurableReplyStoreFixture([delivery()]);
    const worker = createReplyNotificationWorker(
      randomUUID(),
      {
        store: durable,
        sender: { send: async () => { throw new Error('connection reset with private response text'); } },
      },
      logger(),
      { now: () => Date.parse('2026-11-20T04:00:00.000Z') },
    );

    expect(await worker.runOnce()).toBe(1);
    expect(durable.deliveries[0]).toMatchObject({
      state: 'pending',
      result: 'transient',
      attemptCount: 1,
    });
  });

  it.each([
    { label: 'sent', response: { accepted: true, invalidToken: false, statusCode: 200 }, expected: 'sent' },
    { label: 'refused', response: { accepted: false, invalidToken: false, retryable: false, statusCode: 403 }, expected: 'refused' },
    { label: 'queued on retryable failure', response: { accepted: false, invalidToken: false, retryable: true, statusCode: 503 }, expected: 'queued' },
  ])('deliverMessage reports true push outcome: $label', async ({ response, expected }) => {
    const durable = new DurableReplyStoreFixture([delivery({ messageId: '99', notificationId: 'reply-99' })]);
    const worker = createReplyNotificationWorker(
      randomUUID(),
      { store: durable, sender: { send: async () => response } },
      logger(),
      { now: () => Date.parse('2026-11-20T04:00:00.000Z') },
    );
    expect(await worker.deliverMessage('99')).toBe(expected);
  });

  it('deliverMessage reports no_devices when no delivery rows exist for the message', async () => {
    const durable = new DurableReplyStoreFixture([]);
    const worker = createReplyNotificationWorker(
      randomUUID(),
      { store: durable, sender: { send: vi.fn() } },
      logger(),
      { now: () => Date.parse('2026-11-20T04:00:00.000Z') },
    );
    expect(await worker.deliverMessage('100')).toBe('no_devices');
  });
});
