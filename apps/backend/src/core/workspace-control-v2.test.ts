import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isWorkspaceModelCommand,
  isWorkspaceSnapshot,
  type WorkspaceCalendarAvailability,
  type WorkspaceCommand,
  type WorkspaceControlContext,
  type WorkspaceSnapshot,
} from '@jarvis/contracts';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import { runFastPathToolCall } from './tool-origin.js';
import { bindWindowsTurn, releaseWindowsTurn, windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';
import {
  WINDOWS_V2_PROACTIVE_SNAPSHOT_REFRESH_MS,
  WINDOWS_V2_STALE_RECONNECT_COOLDOWN_MS,
  WindowsV2ClientRefusal,
  WindowsV2DispatchError,
  WindowsV2Refusal,
  WorkspaceCommandBroker,
  workspaceCommandTool,
} from './workspace-commands.js';
import {
  computeWindowsV2CommandDigest,
  createTrustedCalendarAvailability,
  createTrustedWindowsNotePath,
  isTrustedCalendarAvailability,
  isTrustedWindowsNotePath,
  v2RecordSignature,
  verifyCalendarAvailabilityForPeriod,
  type WindowsControlV2Request,
  type WindowsShowDataV2Request,
  type WorkspaceControlContextV2,
} from './workspace-control-v2.js';

const owner = 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef';
const otherOwner = '9f11a204-882c-414b-9e6d-2b60cf3c8821';
const defaultNowMs = Date.parse('2026-04-19T09:00:00.000Z'); // 2026-04-19 11:00 Europe/Copenhagen (CEST, UTC+2)

function v2ControlContext(overrides: Partial<WorkspaceControlContext> = {}): WorkspaceControlContext {
  return {
    version: 2,
    revision: 'rev-1',
    surface: 'today',
    targets: [
      { ref: 'btn-sync', label: 'Sync now', actions: ['activate'] },
      { ref: 'tg-focus', label: 'Focus mode', actions: ['enable', 'disable'], checked: false },
      { ref: 'tg-quiet', label: 'Quiet hours', actions: ['enable', 'disable'], checked: true },
      { ref: 'draft-1', label: 'Morning note draft', actions: ['append', 'replace', 'save'] },
      { ref: 'tile-a', label: 'Steps tile', actions: ['grow', 'shrink', 'move-before', 'move-after'] },
      { ref: 'tile-b', label: 'Sleep tile', actions: ['grow', 'shrink', 'move-before', 'move-after'] },
      { ref: 'nav-cal', label: 'Calendar', actions: ['open', 'select'] },
    ],
    recent: [
      { ref: 'recent-1', label: 'Previous note', actions: ['open', 'resume'] },
    ],
    showData: [
      { topic: 'steps', periods: ['today', 'week'] },
      { topic: 'sleep', periods: ['week', 'month'] },
      { topic: 'training', periods: ['week', 'month', 'last_month'], muscle: true },
      { topic: 'usage', periods: ['week', 'month'] },
      { topic: 'tasks', periods: ['today', 'tomorrow'], scopes: ['all', 'personal'], filters: ['overdue'] },
      { topic: 'calendar', periods: ['today', 'tomorrow', 'week'], filters: ['free'] },
      { topic: 'note' },
    ],
    ...overrides,
  };
}

function v2Snapshot(overrides: Partial<WorkspaceControlContext> = {}): WorkspaceSnapshot {
  return {
    windows: [],
    contextPanelOpen: false,
    device: { kind: 'desktop' },
    controlContext: v2ControlContext(overrides),
  };
}

function v1Snapshot(): WorkspaceSnapshot {
  return {
    windows: [],
    contextPanelOpen: false,
    device: { kind: 'desktop' },
    controlContext: {
      revision: 'rev-v1',
      surface: 'today',
      targets: [{ ref: 'nav-cal', label: 'Calendar', actions: ['open', 'select'] }],
      recent: [{ ref: 'recent-1', label: 'Previous note', actions: ['resume'] }],
    },
  };
}

function copenhagenDay(
  startUtc: string,
  endUtc: string,
  slots: Array<{ start: string; end: string }> = [],
  minimumMinutes = 60,
): WorkspaceCalendarAvailability {
  return {
    timeZone: 'Europe/Copenhagen',
    start: startUtc,
    end: endUtc,
    minimumMinutes,
    slots,
  };
}

function createHarness(initialNowMs = defaultNowMs) {
  let nowMs = initialNowMs;
  const broker = new WorkspaceCommandBroker(() => nowMs);
  const clientId = randomUUID();
  const origin: WindowsTurnOrigin = { ownerId: owner, clientId, surface: 'desktop' };
  const sent: Array<{ event: string; command?: WorkspaceCommand; commandId?: string }> = [];
  const conn = broker.connect(owner, (event, data) => {
    if (event === 'workspace-command') sent.push({ event, command: data.command, commandId: data.command.commandId });
    else if (event === 'workspace-cancel') sent.push({ event, commandId: data.commandId });
    return true;
  }, false, clientId);
  expect(broker.updateSnapshot(owner, conn.sessionId, v2Snapshot(), clientId)).toBe(true);
  return {
    broker,
    clientId,
    origin,
    conn,
    sent,
    now: () => nowMs,
    advanceClock: (deltaMs: number) => { nowMs += deltaMs; },
    setClock: (nextMs: number) => { nowMs = nextMs; },
  };
}

describe('Windows control v2 broker (#2563)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('preserves v1 clients for legacy controls while refusing v2 binding on v1 snapshots', async () => {
    const broker = new WorkspaceCommandBroker(() => defaultNowMs);
    const clientId = randomUUID();
    const sent: WorkspaceCommand[] = [];
    const conn = broker.connect(owner, (event, data) => {
      if (event === 'workspace-command') sent.push(data.command);
      return true;
    }, false, clientId);
    expect(broker.updateSnapshot(owner, conn.sessionId, v1Snapshot(), clientId)).toBe(true);

    const origin: WindowsTurnOrigin = { ownerId: owner, clientId, surface: 'desktop' };
    const binding = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(binding).toMatchObject({ ok: false, code: 'v1_client' });

    const commandId = randomUUID();
    const pending = windowsTurn.run(origin, () => broker.execute(owner, {
      commandId,
      operation: 'control',
      revision: 'rev-v1',
      ref: 'nav-cal',
      action: 'open',
      target: 'desktop',
    }, new AbortController().signal));
    expect(sent).toHaveLength(1);
    // Legacy v1 ack without x-jarvis-windows-client continues to work.
    expect(broker.acknowledge(owner, conn.sessionId, commandId, true)).toEqual({ status: 'accepted' });
    await expect(pending).resolves.toBeUndefined();
  });

  it('rejects non-Windows v2 snapshots and isolates multiple connected clients', async () => {
    const { broker, clientId, origin, conn, sent } = createHarness();
    const secondClientId = randomUUID();
    const secondSent: WorkspaceCommand[] = [];
    const secondConn = broker.connect(owner, (event, data) => {
      if (event === 'workspace-command') secondSent.push(data.command);
      return true;
    }, false, secondClientId);
    expect(broker.updateSnapshot(owner, secondConn.sessionId, v2Snapshot(), secondClientId)).toBe(true);

    const browserConn = broker.connect(owner, () => true, true);
    expect(broker.updateSnapshot(owner, browserConn.sessionId, v2Snapshot())).toBe(false);

    const phoneConn = broker.connect(owner, () => true, false);
    expect(broker.updateSnapshot(owner, phoneConn.sessionId, {
      ...v2Snapshot(),
      device: { kind: 'phone' },
    })).toBe(false);

    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    const pending = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      new AbortController().signal,
    ));

    // Only originating session receives the command; unrelated Windows client receives nothing.
    expect(sent).toHaveLength(1);
    expect(secondSent).toHaveLength(0);

    const commandId = sent[0]!.commandId!;
    // Spoofed acknowledgements from another session, wrong owner, or supplied-but-mismatched client ID are rejected.
    expect(broker.acknowledge(owner, secondConn.sessionId, commandId, true, undefined, undefined, undefined, undefined, secondClientId)).toEqual({ status: 'stale' });
    expect(broker.acknowledge(otherOwner, conn.sessionId, commandId, true, undefined, undefined, undefined, undefined, clientId)).toEqual({ status: 'stale' });
    expect(broker.acknowledge(owner, conn.sessionId, commandId, true, undefined, undefined, undefined, undefined, secondClientId)).toEqual({ status: 'stale' });

    // Real originating session acknowledges headerless (matching installed workspace-feed.mjs sendReceipt)
    // and resolves the receipt with the verified bound clientId.
    expect(broker.acknowledge(owner, conn.sessionId, commandId, true)).toEqual({ status: 'accepted' });
    await expect(pending).resolves.toMatchObject({
      applied: true,
      commandId,
      operation: 'control',
      action: 'activate',
      revision: 'rev-1',
      ref: 'btn-sync',
      sessionId: conn.sessionId,
      clientId,
    });

    // Explicit matching clientId header is also accepted when supplied.
    const secondPending = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      new AbortController().signal,
    ));
    const secondCommandId = sent[1]!.commandId!;
    expect(broker.acknowledge(owner, conn.sessionId, secondCommandId, true, undefined, undefined, undefined, undefined, clientId)).toEqual({ status: 'accepted' });
    await expect(secondPending).resolves.toMatchObject({
      applied: true,
      commandId: secondCommandId,
      sessionId: conn.sessionId,
      clientId,
    });
  });

  it('refuses ambiguous duplicate Windows client IDs and mismatched active Windows turn origins', async () => {
    const { broker, clientId, origin } = createHarness();
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    // Cross-origin active turn must be refused before delivery.
    const otherOrigin: WindowsTurnOrigin = { ownerId: owner, clientId: randomUUID(), surface: 'desktop' };
    await expect(windowsTurn.run(otherOrigin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      new AbortController().signal,
    ))).rejects.toBeInstanceOf(ToolRefusal);

    // Second connection reusing same clientId creates ambiguity -> fail closed.
    const dup = broker.connect(owner, () => true, false, clientId);
    broker.updateSnapshot(owner, dup.sessionId, v2Snapshot(), clientId);
    expect(windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin))).toMatchObject({ ok: false, code: 'ambiguous_client' });
    expect(windowsTurn.run(origin, () => broker.validateWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }))).toMatchObject({
      ok: false,
      code: 'ambiguous_client',
    });
  });

  it('fails closed on stale revision, reconnect with same clientId, freshness/binding bounds, invalid overrides, and same-revision drift while accepting identical refreshes and idle screens', () => {
    const initialMs = Date.parse('2026-04-19T09:00:00.000Z');
    const { broker, clientId, origin, conn, advanceClock, setClock } = createHarness(initialMs);

    windowsTurn.run(origin, () => {
    // 1. Unchanged idle screen (published 20m ago, within 30m SSE stream lifetime) is accepted when freshly bound.
    advanceClock(20 * 60_000);
    const idleBound = broker.bindWindowsControlV2(origin);
    expect(idleBound.ok).toBe(true);
    if (!idleBound.ok) return;
    expect(Object.isFrozen(idleBound.value.controlContext)).toBe(true);
    expect(Object.isFrozen(idleBound.value.controlContext.targets)).toBe(true);
    expect(broker.validateWindowsControlV2(
      idleBound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
    )).toEqual({ ok: true, value: undefined });

    // Invalid freshness/binding overrides are rejected fail-closed.
    for (const invalidOptions of [
      { maxSnapshotAgeMs: 0 },
      { maxSnapshotAgeMs: -1 },
      { maxSnapshotAgeMs: Number.NaN },
      { maxSnapshotAgeMs: Number.POSITIVE_INFINITY },
      { maxSnapshotAgeMs: 31 * 60_000 },
      { maxBindingAgeMs: 0 },
      { maxBindingAgeMs: -5 },
      { maxBindingAgeMs: Number.POSITIVE_INFINITY },
      { maxBindingAgeMs: 61_000 },
    ]) {
      expect(broker.bindWindowsControlV2(origin, invalidOptions)).toMatchObject({ ok: false, code: 'invalid_command' });
      expect(broker.validateWindowsControlV2(
        idleBound.value,
        { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
        invalidOptions,
      )).toMatchObject({ ok: false, code: 'invalid_command' });
    }

    // 2. Default snapshot lifetime (>30m) fails closed even without an explicit maxSnapshotAgeMs override.
    advanceClock(11 * 60_000); // 31m since initial snapshot
    expect(broker.bindWindowsControlV2(origin)).toMatchObject({ ok: false, code: 'stale_snapshot' });

    // 3. Explicit shorter freshness override and default binding lifetime (>60s even after identical snapshot refresh).
    setClock(initialMs);
    const freshSnap = v2Snapshot();
    broker.updateSnapshot(owner, conn.sessionId, freshSnap, clientId);
    const bound = broker.bindWindowsControlV2(origin);
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    // Identical refresh within binding lifetime is accepted.
    advanceClock(10_000);
    broker.updateSnapshot(owner, conn.sessionId, v2Snapshot(), clientId);
    expect(broker.readBoundWindowsControlV2Context(bound.value).ok).toBe(true);
    expect(broker.validateWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
    )).toEqual({ ok: true, value: undefined });

    // Explicit shorter maxSnapshotAgeMs override rejects stale snapshot.
    advanceClock(15_000);
    expect(broker.validateWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      { maxSnapshotAgeMs: 5_000 },
    )).toMatchObject({ ok: false, code: 'stale_snapshot' });

    // Default binding lifetime (>60s) rejects even after an identical snapshot refresh.
    advanceClock(40_000); // 65s since bound
    broker.updateSnapshot(owner, conn.sessionId, v2Snapshot(), clientId);
    expect(broker.readBoundWindowsControlV2Snapshot(bound.value)).toMatchObject({ ok: false, code: 'stale_snapshot' });
    expect(broker.validateWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
    )).toMatchObject({ ok: false, code: 'stale_snapshot' });

    // 4. Same-revision drift across surface, target ref, label, actions, checked state, showData capabilities,
    //    view, and active focus is rejected before/after async reads, while unrelated background browser title
    //    refreshes and unrelated selection changes do not falsely reject non-selection operations.
    const snapWithWindow = (overrides?: Partial<WorkspaceSnapshot>, contextOverrides?: Partial<WorkspaceControlContextV2>): WorkspaceSnapshot => ({
      windows: [
        { viewId: 'win-1', title: 'Morning Draft', front: true, selection: 'hello' },
        { viewId: 'web-11111111-2222-4333-8444-555555555555', title: 'Background News', front: false },
      ],
      contextPanelOpen: false,
      view: { page: 'home', focusedViewId: 'win-1' },
      device: { kind: 'desktop' },
      controlContext: v2ControlContext(contextOverrides),
      ...overrides,
    });
    broker.updateSnapshot(owner, conn.sessionId, snapWithWindow(), clientId);
    const driftBound = broker.bindWindowsControlV2(origin);
    expect(driftBound.ok).toBe(true);
    if (!driftBound.ok) return;

    // Identical refresh, background browser title refresh, and unrelated selection changes still pass for non-selection operations.
    broker.updateSnapshot(owner, conn.sessionId, snapWithWindow(), clientId);
    expect(broker.readBoundWindowsControlV2Context(driftBound.value).ok).toBe(true);

    const unrelatedSameRevisionRefreshes: Array<{ name: string; snapshot: WorkspaceSnapshot }> = [
      {
        name: 'background browser title refresh',
        snapshot: snapWithWindow({
          windows: [
            { viewId: 'win-1', title: 'Morning Draft', front: true, selection: 'hello' },
            { viewId: 'web-11111111-2222-4333-8444-555555555555', title: '(3) Breaking News', front: false },
          ],
        }),
      },
      {
        name: 'unrelated selection change',
        snapshot: snapWithWindow({
          windows: [
            { viewId: 'win-1', title: 'Morning Draft', front: true, selection: 'changed selection' },
            { viewId: 'web-11111111-2222-4333-8444-555555555555', title: 'Background News', front: false },
          ],
        }),
      },
    ];
    for (const refresh of unrelatedSameRevisionRefreshes) {
      broker.updateSnapshot(owner, conn.sessionId, refresh.snapshot, clientId);
      expect(broker.readBoundWindowsControlV2Context(driftBound.value), refresh.name).toMatchObject({ ok: true });
      expect(broker.readBoundWindowsControlV2Snapshot(driftBound.value), refresh.name).toMatchObject({ ok: true });
      expect(broker.validateWindowsControlV2(driftBound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }), refresh.name).toMatchObject({ ok: true });
      expect(broker.validateWindowsControlV2(driftBound.value, { revision: 'rev-1', ref: 'draft-1', action: 'append', text: 'extra' }), refresh.name).toMatchObject({ ok: true });
      expect(broker.validateWindowsControlV2(driftBound.value, { revision: 'rev-1', ref: 'draft-1', action: 'save' }), refresh.name).toMatchObject({ ok: true });
      expect(broker.validateWindowsShowDataV2(driftBound.value, { topic: 'steps', period: 'today' }), refresh.name).toMatchObject({ ok: true });
    }

    const sameRevisionDrifts: Array<{ name: string; snapshot: WorkspaceSnapshot; code: string }> = [
      { name: 'surface', snapshot: snapWithWindow(undefined, { surface: 'notes' }), code: 'stale_revision' },
      {
        name: 'ref',
        snapshot: snapWithWindow(undefined, {
          targets: v2ControlContext().targets.map((t) => (t.ref === 'btn-sync' ? { ...t, ref: 'btn-sync-2' } : t)),
        }),
        code: 'stale_revision',
      },
      {
        name: 'label',
        snapshot: snapWithWindow(undefined, {
          targets: v2ControlContext().targets.map((t) => (t.ref === 'btn-sync' ? { ...t, label: 'Refresh now' } : t)),
        }),
        code: 'stale_revision',
      },
      {
        name: 'actions',
        snapshot: snapWithWindow(undefined, {
          targets: v2ControlContext().targets.map((t) => (t.ref === 'btn-sync' ? { ...t, actions: ['open'] } : t)),
        }),
        code: 'stale_revision',
      },
      {
        name: 'checked',
        snapshot: snapWithWindow(undefined, {
          targets: v2ControlContext().targets.map((t) => (t.ref === 'tg-focus' ? { ...t, checked: true } : t)),
        }),
        code: 'stale_revision',
      },
      {
        name: 'showData capabilities',
        snapshot: snapWithWindow(undefined, {
          showData: [{ topic: 'steps', periods: ['today'] }],
        }),
        code: 'stale_revision',
      },
      {
        name: 'view drift',
        snapshot: snapWithWindow({
          view: { page: 'notes', focusedViewId: 'win-1' },
        }),
        code: 'stale_revision',
      },
      {
        name: 'contextPanelOpen drift',
        snapshot: snapWithWindow({
          contextPanelOpen: true,
        }),
        code: 'stale_revision',
      },
      {
        name: 'front window focus switch',
        snapshot: snapWithWindow({
          windows: [
            { viewId: 'win-1', title: 'Morning Draft', front: false, selection: 'hello' },
            { viewId: 'web-11111111-2222-4333-8444-555555555555', title: 'Background News', front: true },
          ],
        }),
        code: 'stale_revision',
      },
      {
        name: 'second front window ambiguity',
        snapshot: snapWithWindow({
          windows: [
            { viewId: 'win-1', title: 'Morning Draft', front: true, selection: 'hello' },
            { viewId: 'web-11111111-2222-4333-8444-555555555555', title: 'Background News', front: true },
          ],
        }),
        code: 'stale_revision',
      },
      {
        name: 'front window minimised',
        snapshot: snapWithWindow({
          windows: [
            { viewId: 'win-1', title: 'Morning Draft', state: 'minimised', front: true, selection: 'hello' },
            { viewId: 'web-11111111-2222-4333-8444-555555555555', title: 'Background News', front: false },
          ],
        }),
        code: 'stale_revision',
      },
    ];

    for (const drift of sameRevisionDrifts) {
      broker.updateSnapshot(owner, conn.sessionId, drift.snapshot, clientId);
      expect(broker.readBoundWindowsControlV2Context(driftBound.value), drift.name)
        .toMatchObject({ ok: false, code: drift.code });
      expect(broker.readBoundWindowsControlV2Snapshot(driftBound.value), drift.name)
        .toMatchObject({ ok: false, code: drift.code });
      expect(broker.validateWindowsControlV2(
        driftBound.value,
        { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      ), drift.name).toMatchObject({ ok: false, code: drift.code });
    }

    // 5. Revision change during async work.
    broker.updateSnapshot(owner, conn.sessionId, v2Snapshot({ revision: 'rev-2' }), clientId);
    expect(broker.validateWindowsControlV2(
      driftBound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
    )).toMatchObject({ ok: false, code: 'stale_revision' });

    // 6. Disconnect + reconnect with identical clientId and revision must fail because sessionId changed.
    conn.close();
    const reconnected = broker.connect(owner, () => true, false, clientId);
    broker.updateSnapshot(owner, reconnected.sessionId, snapWithWindow(), clientId);
    expect(broker.validateWindowsControlV2(
      driftBound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
    )).toMatchObject({ ok: false, code: 'session_changed' });
    });
  });

  it('enforces visible targets, checked toggle state, movable siblings, and verbatim draft/explicit save rules', async () => {
    const { broker, clientId, origin, conn, sent } = createHarness();
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    windowsTurn.run(origin, () => {
    // Extended actions must target visible targets, never recent entries.
    expect(broker.validateWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'recent-1', action: 'activate' }))
      .toMatchObject({ ok: false, code: 'target_not_visible' });

    // Toggle checked checks.
    expect(broker.validateWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'tg-focus', action: 'disable' }))
      .toMatchObject({ ok: false, code: 'toggle_already_disabled' });
    expect(broker.validateWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'tg-quiet', action: 'enable' }))
      .toMatchObject({ ok: false, code: 'toggle_already_enabled' });
    expect(broker.validateWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'tg-focus', action: 'enable' }))
      .toEqual({ ok: true, value: undefined });

    // Sibling move checks: cannot move relative to self, recent, or non-movable visible target.
    expect(broker.validateWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'tile-a', action: 'move-before', relativeRef: 'tile-a' }))
      .toMatchObject({ ok: false, code: 'invalid_sibling' });
    expect(broker.validateWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'tile-a', action: 'move-before', relativeRef: 'btn-sync' }))
      .toMatchObject({ ok: false, code: 'invalid_sibling' });
    expect(broker.validateWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'tile-a', action: 'move-after', relativeRef: 'tile-b' }))
      .toEqual({ ok: true, value: undefined });
    });

    // Draft append/replace preserve verbatim text and never trigger save implicitly; save is explicit.
    const verbatimText = '  Keep leading and trailing spaces\nLine 2  ';
    const appendPromise = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'draft-1', action: 'append', text: verbatimText },
      new AbortController().signal,
    ));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.command).toMatchObject({
      operation: 'control',
      action: 'append',
      ref: 'draft-1',
      text: verbatimText,
    });
    broker.acknowledge(owner, conn.sessionId, sent[0]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    await expect(appendPromise).resolves.toMatchObject({ applied: true, action: 'append' });

    const replacePromise = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'draft-1', action: 'replace', match: 'Line 2', text: 'Line two' },
      new AbortController().signal,
    ));
    broker.acknowledge(owner, conn.sessionId, sent[1]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    await expect(replacePromise).resolves.toMatchObject({ applied: true, action: 'replace' });

    const savePromise = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'draft-1', action: 'save' },
      new AbortController().signal,
    ));
    broker.acknowledge(owner, conn.sessionId, sent[2]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    await expect(savePromise).resolves.toMatchObject({ applied: true, action: 'save' });

    // Extra/excess properties rejected even from unchecked JS callers.
    expect(windowsTurn.run(origin, () => broker.validateWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'draft-1', action: 'save', text: 'unexpected' } as unknown as WindowsControlV2Request,
    ))).toMatchObject({ ok: false, code: 'invalid_command' });
  });

  it('requires active matching turn origin and live snapshot selection immediately before replace dispatch', async () => {
    const { broker, clientId, origin, conn, sent } = createHarness();
    const withSelection = (selection?: string, viewId = 'draft-win'): WorkspaceSnapshot => ({
      windows: [{
        viewId,
        title: 'Morning note draft',
        front: true,
        ...(selection !== undefined ? { selection } : {}),
      }],
      contextPanelOpen: false,
      device: { kind: 'desktop' },
      controlContext: v2ControlContext(),
    });

    expect(broker.updateSnapshot(owner, conn.sessionId, withSelection('old phrase'), clientId)).toBe(true);
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    expect(bound.value.snapshotSelection).toEqual({ text: 'old phrase', viewId: 'draft-win' });

    // Outside windowsTurn -> BOTH v2 dispatch paths fail closed with missing_origin, zero dispatch.
    await expect(broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      new AbortController().signal,
    )).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'missing_origin' });
    await expect(broker.dispatchWindowsShowDataV2(
      bound.value,
      { topic: 'steps', period: 'today' },
      new AbortController().signal,
    )).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'missing_origin' });

    // Valid desktop origin succeeds while single-field mismatches for owner, clientId, or surface each fail closed with origin_disconnected.
    const validDesktopOrigin: WindowsTurnOrigin = { ownerId: owner, clientId, surface: 'desktop' };
    const wrongOwnerOrigin: WindowsTurnOrigin = { ownerId: 'other-owner', clientId, surface: 'desktop' };
    const wrongClientOrigin: WindowsTurnOrigin = { ownerId: owner, clientId: randomUUID(), surface: 'desktop' };
    const wrongWidgetSurfaceOrigin: WindowsTurnOrigin = { ownerId: owner, clientId, surface: 'widget' };
    const wrongBrowserSurfaceOrigin: WindowsTurnOrigin = { ownerId: owner, clientId, surface: 'browser' };

    for (const badOrigin of [
      wrongOwnerOrigin,
      wrongClientOrigin,
      wrongWidgetSurfaceOrigin,
      wrongBrowserSurfaceOrigin,
    ]) {
      await expect(windowsTurn.run(badOrigin, async () => {
        await Promise.resolve();
        return broker.dispatchWindowsControlV2(
          bound.value,
          { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
          new AbortController().signal,
        );
      })).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'origin_disconnected' });
      await expect(windowsTurn.run(badOrigin, async () => {
        await Promise.resolve();
        return broker.dispatchWindowsShowDataV2(
          bound.value,
          { topic: 'steps', period: 'today' },
          new AbortController().signal,
        );
      })).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'origin_disconnected' });
    }
    expect(sent).toHaveLength(0);

    // Valid desktop origin dispatches cleanly once.
    const okDesktopDispatch = windowsTurn.run(validDesktopOrigin, () =>
      broker.dispatchWindowsControlV2(
        bound.value,
        { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
        new AbortController().signal,
      ),
    );
    expect(sent).toHaveLength(1);
    broker.acknowledge(owner, conn.sessionId, sent[0]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    await expect(okDesktopDispatch).resolves.toMatchObject({ applied: true, action: 'activate' });
    sent.length = 0;
    // Dropping out of windowsTurn across an async boundary before dispatch also fails closed.
    const asyncBound = await windowsTurn.run(origin, async () => {
      await Promise.resolve();
      return bound.value;
    });
    await expect(broker.dispatchWindowsShowDataV2(
      asyncBound,
      { topic: 'steps', period: 'today' },
      new AbortController().signal,
    )).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'missing_origin' });
    expect(sent).toHaveLength(0);

    // Same revision, but live selection changed -> fails closed with stale_selection before dispatch.
    expect(broker.updateSnapshot(owner, conn.sessionId, withSelection('different phrase'), clientId)).toBe(true);
    await expect(windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      {
        revision: 'rev-1',
        ref: 'draft-1',
        action: 'replace',
        match: 'old phrase',
        text: 'new phrase',
        expectedSelection: 'old phrase',
        expectedSelectionViewId: 'draft-win',
      },
      new AbortController().signal,
    ))).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'stale_selection' });
    expect(sent).toHaveLength(0);

    // Same revision and text, but selection moved to a different window -> fails closed with stale_selection.
    expect(broker.updateSnapshot(owner, conn.sessionId, withSelection('old phrase', 'other-win'), clientId)).toBe(true);
    await expect(windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      {
        revision: 'rev-1',
        ref: 'draft-1',
        action: 'replace',
        match: 'old phrase',
        text: 'new phrase',
        expectedSelection: 'old phrase',
        expectedSelectionViewId: 'draft-win',
      },
      new AbortController().signal,
    ))).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'stale_selection' });
    expect(sent).toHaveLength(0);

    // Matching live selection and window -> dispatches cleanly and never sends server-only guard fields on the wire.
    expect(broker.updateSnapshot(owner, conn.sessionId, withSelection('old phrase', 'draft-win'), clientId)).toBe(true);
    const okReplace = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      {
        revision: 'rev-1',
        ref: 'draft-1',
        action: 'replace',
        match: 'old phrase',
        text: 'new phrase',
        expectedSelection: 'old phrase',
        expectedSelectionViewId: 'draft-win',
      },
      new AbortController().signal,
    ));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.command).toMatchObject({
      operation: 'control',
      action: 'replace',
      ref: 'draft-1',
      match: 'old phrase',
      text: 'new phrase',
    });
    expect(Object.hasOwn(sent[0]!.command as Record<string, unknown>, 'expectedSelection')).toBe(false);
    expect(Object.hasOwn(sent[0]!.command as Record<string, unknown>, 'expectedSelectionViewId')).toBe(false);
    broker.acknowledge(owner, conn.sessionId, sent[0]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    await expect(okReplace).resolves.toMatchObject({ applied: true, action: 'replace' });
  });

  it('validates show-data capabilities before and after async lookups and rejects untrusted note paths or availability', async () => {
    const { broker, clientId, origin, conn, sent } = createHarness();
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    windowsTurn.run(origin, () => {
    // Precheck rejects unadvertised periods/filters, out-of-topic periods, and tasks period+overdue before async lookup runs.
    expect(broker.precheckWindowsShowDataV2(bound.value, { topic: 'steps', period: 'month' }))
      .toMatchObject({ ok: false, code: 'capability_unavailable' });
    expect(broker.precheckWindowsShowDataV2(bound.value, { topic: 'tasks', scope: 'work' }))
      .toMatchObject({ ok: false, code: 'capability_unavailable' });
    expect(broker.precheckWindowsShowDataV2(bound.value, { topic: 'usage', period: 'today' } as never))
      .toMatchObject({ ok: false, code: 'invalid_command' });
    expect(broker.precheckWindowsShowDataV2(bound.value, { topic: 'tasks', period: 'today', filter: 'overdue' } as never))
      .toMatchObject({ ok: false, code: 'invalid_command' });
    expect(broker.precheckWindowsShowDataV2(bound.value, { topic: 'tasks', filter: 'overdue', scope: 'personal' }))
      .toEqual({ ok: true, value: undefined });
    expect(broker.precheckWindowsShowDataV2(bound.value, { topic: 'note' }))
      .toEqual({ ok: true, value: undefined });

    // Forged plain objects / raw strings cannot pass the runtime brand for notePath or availability.
    const forgedNote = { notePath: 'Personal/secret-plan.md' };
    expect(isTrustedWindowsNotePath(forgedNote)).toBe(false);
    expect(broker.validateWindowsShowDataV2(bound.value, {
      topic: 'note',
      notePath: forgedNote as never,
    })).toMatchObject({ ok: false, code: 'untrusted_note_path' });
    });

    expect(() => createTrustedWindowsNotePath('../escape.md')).toThrow(TypeError);
    expect(() => createTrustedWindowsNotePath('Personal/   /note.md')).toThrow(TypeError);
    expect(() => createTrustedWindowsNotePath('Personal/ .md')).toThrow(TypeError);
    const trustedPath = createTrustedWindowsNotePath('Personal/morning-plan.md');
    expect(isTrustedWindowsNotePath(trustedPath)).toBe(true);

    // If the screen changes during the async vault lookup, post-lookup dispatch refuses with stale_revision.
    broker.updateSnapshot(owner, conn.sessionId, v2Snapshot({ revision: 'rev-2' }), clientId);
    await expect(windowsTurn.run(origin, () => broker.dispatchWindowsShowDataV2(
      bound.value,
      { topic: 'note', notePath: trustedPath },
      new AbortController().signal,
    ))).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'stale_revision' });
    expect(sent).toHaveLength(0);

    // Re-bind on rev-2 and dispatch note successfully.
    const rebound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(rebound.ok).toBe(true);
    if (!rebound.ok) return;
    const noteDispatch = windowsTurn.run(origin, () => broker.dispatchWindowsShowDataV2(
      rebound.value,
      { topic: 'note', notePath: trustedPath },
      new AbortController().signal,
    ));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.command).toMatchObject({ operation: 'show-data', topic: 'note', notePath: 'Personal/morning-plan.md' });
    broker.acknowledge(owner, conn.sessionId, sent[0]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    await expect(noteDispatch).resolves.toMatchObject({ applied: true, topic: 'note' });
  });

  it('enforces DST-aware owner-local day matching for calendar free availability and never degrades to an ordinary grid', async () => {
    // Normal CEST day (2026-04-19 Europe/Copenhagen, UTC+2) with verified empty slots [].
    const normalNow = Date.parse('2026-04-19T21:30:00.000Z'); // 23:30 local on 2026-04-19
    const todayRange = copenhagenDay('2026-04-18T22:00:00.000Z', '2026-04-19T22:00:00.000Z', []);
    const tomorrowRange = copenhagenDay('2026-04-19T22:00:00.000Z', '2026-04-20T22:00:00.000Z', [
      { start: '2026-04-20T08:00:00.000Z', end: '2026-04-20T09:30:00.000Z' },
    ]);

    expect(verifyCalendarAvailabilityForPeriod(todayRange, 'today', normalNow, 'Europe/Copenhagen').ok).toBe(true);
    expect(verifyCalendarAvailabilityForPeriod(tomorrowRange, 'tomorrow', normalNow, 'Europe/Copenhagen').ok).toBe(true);
    expect(verifyCalendarAvailabilityForPeriod(tomorrowRange, 'today', normalNow, 'Europe/Copenhagen'))
      .toMatchObject({ ok: false, code: 'availability_day_mismatch' });
    expect(verifyCalendarAvailabilityForPeriod(todayRange, 'today', normalNow, 'UTC'))
      .toMatchObject({ ok: false, code: 'availability_timezone_mismatch' });
    // Omitted or invalid owner time zone is rejected fail-closed at both trust creation and verification.
    expect(verifyCalendarAvailabilityForPeriod(todayRange, 'today', normalNow, undefined))
      .toMatchObject({ ok: false, code: 'availability_timezone_mismatch' });
    expect(verifyCalendarAvailabilityForPeriod(todayRange, 'today', normalNow, 'Not/A_Zone'))
      .toMatchObject({ ok: false, code: 'availability_timezone_mismatch' });
    expect(() => createTrustedCalendarAvailability(todayRange, {
      period: 'today',
      expectedTimeZone: undefined as unknown as string,
      nowMs: normalNow,
    })).toThrow(TypeError);
    expect(() => createTrustedCalendarAvailability(todayRange, {
      period: 'today',
      expectedTimeZone: 'UTC',
      nowMs: normalNow,
    })).toThrow(TypeError);

    // Spring-forward 23h DST day in Europe/Copenhagen: 2026-03-29 (CET UTC+1 -> CEST UTC+2).
    const springNow = Date.parse('2026-03-29T10:00:00.000Z');
    const springDay = copenhagenDay('2026-03-28T23:00:00.000Z', '2026-03-29T22:00:00.000Z', [
      { start: '2026-03-29T12:00:00.000Z', end: '2026-03-29T13:00:00.000Z' },
    ]);
    expect(verifyCalendarAvailabilityForPeriod(springDay, 'today', springNow, 'Europe/Copenhagen').ok).toBe(true);

    // Autumn fall-back 25h DST day in Europe/Copenhagen: 2026-10-25 (CEST UTC+2 -> CET UTC+1).
    const autumnNow = Date.parse('2026-10-25T10:00:00.000Z');
    const autumnDay = copenhagenDay('2026-10-24T22:00:00.000Z', '2026-10-25T23:00:00.000Z', []);
    expect(verifyCalendarAvailabilityForPeriod(autumnDay, 'today', autumnNow, 'Europe/Copenhagen').ok).toBe(true);

    // Local midnight rollover between availability creation and dispatch (within binding lifetime, while UTC is still Apr 19) is caught!
    const preMidnightNow = Date.parse('2026-04-19T21:59:30.000Z'); // 23:59:30 local on 2026-04-19
    const { broker, origin, setClock } = createHarness(preMidnightNow);
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    const trustedToday = createTrustedCalendarAvailability(todayRange, {
      period: 'today',
      expectedTimeZone: 'Europe/Copenhagen',
      nowMs: preMidnightNow,
    });
    expect(isTrustedCalendarAvailability(trustedToday)).toBe(true);

    // Omitted or mismatched expectedTimeZone at validation/dispatch fails closed even before midnight.
    expect(windowsTurn.run(origin, () => broker.validateWindowsShowDataV2(
      bound.value,
      { topic: 'calendar', period: 'today', filter: 'free', availability: trustedToday },
    ))).toMatchObject({ ok: false, code: 'availability_timezone_mismatch' });
    expect(windowsTurn.run(origin, () => broker.validateWindowsShowDataV2(
      bound.value,
      { topic: 'calendar', period: 'today', filter: 'free', availability: trustedToday },
      { expectedTimeZone: 'America/New_York' },
    ))).toMatchObject({ ok: false, code: 'availability_timezone_mismatch' });

    // Advance 45s across Copenhagen midnight (22:00:15Z = 00:00:15 local 2026-04-20, UTC still 2026-04-19).
    setClock(Date.parse('2026-04-19T22:00:15.000Z'));
    expect(windowsTurn.run(origin, () => broker.validateWindowsShowDataV2(
      bound.value,
      { topic: 'calendar', period: 'today', filter: 'free', availability: trustedToday },
      { expectedTimeZone: 'Europe/Copenhagen' },
    ))).toMatchObject({ ok: false, code: 'availability_day_mismatch' });

    // Reset clock and verify untrusted availability, missing availability, availability on ordinary calendar, and unadvertised free filter all fail.
    setClock(preMidnightNow);
    expect(windowsTurn.run(origin, () => broker.validateWindowsShowDataV2(bound.value, {
      topic: 'calendar',
      period: 'today',
      filter: 'free',
      availability: todayRange as never,
    }))).toMatchObject({ ok: false, code: 'untrusted_availability' });

    expect(windowsTurn.run(origin, () => broker.validateWindowsShowDataV2(bound.value, {
      topic: 'calendar',
      period: 'today',
      availability: trustedToday,
    } as unknown as WindowsShowDataV2Request))).toMatchObject({ ok: false, code: 'invalid_command' });

    // If client stops advertising filters:['free'], free query fails rather than degrading to ordinary calendar.
    const { broker: noFreeBroker, origin: noFreeOrigin, conn: noFreeConn, clientId: noFreeClientId } = createHarness(normalNow);
    noFreeBroker.updateSnapshot(owner, noFreeConn.sessionId, v2Snapshot({
      showData: [{ topic: 'calendar', periods: ['today', 'tomorrow'] }],
    }), noFreeClientId);
    const noFreeBound = windowsTurn.run(noFreeOrigin, () => noFreeBroker.bindWindowsControlV2(noFreeOrigin));
    expect(noFreeBound.ok).toBe(true);
    if (!noFreeBound.ok) return;
    expect(windowsTurn.run(noFreeOrigin, () => noFreeBroker.precheckWindowsShowDataV2(noFreeBound.value, {
      topic: 'calendar',
      period: 'today',
      filter: 'free',
    }))).toMatchObject({ ok: false, code: 'capability_unavailable' });
  });

  it('forbids replay, reports refusal vs error vs unknown outcome accurately, and rejects late acks as stale', async () => {
    vi.useFakeTimers();
    const { broker, clientId, origin, conn, sent } = createHarness();
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    const fixedId = 'cmd-no-replay-1';
    const first = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { commandId: fixedId, revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      new AbortController().signal,
    ));
    // Contradictory applied:true + outcome/reason receipts must be rejected without mutating or settling the pending record.
    expect(broker.acknowledge(owner, conn.sessionId, fixedId, true, undefined, 'refused', undefined, undefined, clientId)).toEqual({ status: 'unknown' });
    expect(broker.acknowledge(owner, conn.sessionId, fixedId, true, undefined, 'error', undefined, undefined, clientId)).toEqual({ status: 'unknown' });
    expect(broker.acknowledge(owner, conn.sessionId, fixedId, true, 'Contradictory refusal reason.', undefined, undefined, undefined, clientId)).toEqual({ status: 'unknown' });
    // A valid subsequent receipt from the bound session still settles the command cleanly.
    expect(broker.acknowledge(owner, conn.sessionId, fixedId, true, undefined, undefined, undefined, undefined, clientId)).toEqual({ status: 'accepted' });
    await expect(first).resolves.toMatchObject({ applied: true, commandId: fixedId, clientId });

    // Reusing the same commandId is refused (no replay).
    await expect(windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { commandId: fixedId, revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      new AbortController().signal,
    ))).rejects.toBeInstanceOf(WindowsV2Refusal);

    // Client refusal -> ToolRefusal.
    const refused = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      new AbortController().signal,
    ));
    broker.acknowledge(owner, conn.sessionId, sent[1]!.commandId!, false, 'Control was busy.', 'refused', undefined, undefined, clientId);
    await expect(refused).rejects.toSatisfy((error: unknown) =>
      error instanceof ToolRefusal && !error.message.includes('Control was busy'),
    );

    // Client error -> ToolFailure with outcomeUnknown: false, never exposing raw client error text.
    const errored = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      new AbortController().signal,
    ));
    broker.acknowledge(owner, conn.sessionId, sent[2]!.commandId!, false, 'Control action failed.', 'error', undefined, undefined, clientId);
    await expect(errored).rejects.toSatisfy((error: unknown) =>
      error instanceof ToolFailure &&
      error.outcomeUnknown === false &&
      !error.message.includes('Control action failed'),
    );

    // Timeout -> ToolFailure with outcomeUnknown: true, and late ack is rejected as stale.
    const timedOut = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      new AbortController().signal,
    ));
    const timedOutError = timedOut.then(() => undefined, (error: unknown) => error);
    const timedOutId = sent[3]!.commandId!;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await timedOutError).toBeInstanceOf(ToolFailure);
    expect(await timedOutError).toMatchObject({ outcomeUnknown: true });
    expect(broker.acknowledge(owner, conn.sessionId, timedOutId, true, undefined, undefined, undefined, undefined, clientId)).toEqual({ status: 'stale' });

    // Disconnect while pending -> ToolFailure with outcomeUnknown: true.
    const disconnected = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      new AbortController().signal,
    ));
    conn.close();
    await expect(disconnected).rejects.toMatchObject({ name: 'ToolFailure', outcomeUnknown: true });
  });

  it('blocks every alternate PI or generic workspace_command route to v2 control or show-data without leaking v2 syntax', async () => {
    const { broker, origin, conn, sent } = createHarness();
    const ownerRequest = {
      headers: {},
      principal: { objectId: owner, tenantId: 'tenant-1', scopes: [], roles: [], appId: 'app-1' },
      server: {
        ownerObjectId: owner,
        workspaceCommands: broker,
        jarvisTools: { list: () => [] },
      },
    } as never;
    const piRequest = {
      headers: {},
      agentPrincipal: { id: 'pi-agent' },
      server: {
        ownerObjectId: owner,
        workspaceCommands: broker,
        jarvisTools: { list: () => [] },
      },
    } as never;

    const fabricatedAvailability = copenhagenDay('2026-04-18T22:00:00.000Z', '2026-04-19T22:00:00.000Z', [
      { start: '2026-04-19T10:00:00.000Z', end: '2026-04-19T11:00:00.000Z' },
    ]);
    const forbiddenLeaks = [
      'show-data',
      'Version 2',
      'activate',
      'enable',
      'disable',
      'append',
      'replace',
      'save',
      'grow',
      'shrink',
      'move-before',
      'move-after',
      'availability',
      'interval',
      'notePath',
      'relativeRef',
      'match',
      'text',
    ];
    const assertNoLeak = (text: string, label: string) => {
      for (const token of forbiddenLeaks) {
        const pattern = new RegExp(`(?<![a-z-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z-])`, 'i');
        expect(text, `${label} leaked ${token}`).not.toMatch(pattern);
      }
    };

    await expect(broker.execute(owner, {
      commandId: randomUUID(),
      operation: 'show-data',
      topic: 'steps',
      period: 'today',
    }, new AbortController().signal)).rejects.toBeInstanceOf(ToolRefusal);

    await expect(broker.execute(owner, {
      commandId: randomUUID(),
      operation: 'control',
      revision: 'rev-1',
      ref: 'btn-sync',
      action: 'activate',
    }, new AbortController().signal)).rejects.toBeInstanceOf(ToolRefusal);

    const forgedV2Payloads: Array<Record<string, unknown>> = [
      { operation: 'show-data', topic: 'steps', period: 'today' },
      { operation: 'show-data', topic: 'note', notePath: 'Personal/secret.md' },
      { operation: 'show-data', topic: 'calendar', period: 'today', filter: 'free' },
      { operation: 'show-data', topic: 'calendar', period: 'today', filter: 'free', availability: fabricatedAvailability },
      { operation: 'control', revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      { operation: 'control', revision: 'rev-1', ref: 'tg-focus', action: 'enable' },
      { operation: 'control', revision: 'rev-1', ref: 'draft-1', action: 'append', text: 'injected' },
      { operation: 'control', revision: 'rev-1', ref: 'draft-1', action: 'replace', match: 'a', text: 'b' },
      { operation: 'control', revision: 'rev-1', ref: 'tile-1', action: 'move-before', relativeRef: 'tile-2' },
      { operation: 'control', revision: 'rev-1', ref: 'rail-tasks', action: 'select', availability: fabricatedAvailability },
    ];

    for (const payload of forgedV2Payloads) {
      const fastPathError = await windowsTurn.run(origin, () => runFastPathToolCall(ownerRequest, () => workspaceCommandTool.execute(
        { commandId: randomUUID(), ...payload }, ownerRequest, new AbortController().signal,
      ))).then(() => undefined, (error: unknown) => error);
      expect(fastPathError).toBeInstanceOf(ToolRefusal);
      assertNoLeak((fastPathError as Error).message, `fastPath ${JSON.stringify(payload)}`);

      const piError = await windowsTurn.run(origin, () => workspaceCommandTool.execute(
        { commandId: randomUUID(), ...payload }, piRequest, new AbortController().signal,
      )).then(() => undefined, (error: unknown) => error);
      expect(piError).toBeInstanceOf(ToolRefusal);
      assertNoLeak((piError as Error).message, `piDirect ${JSON.stringify(payload)}`);
    }

    // Valid #2553 v1 actions still work: PI blocks recent/resume (visibleControlsOnly) while allowing visible open and select.
    const piResumeError = await windowsTurn.run(origin, () => workspaceCommandTool.execute({
      commandId: randomUUID(), operation: 'control', revision: 'rev-1', ref: 'recent-1', action: 'resume',
    }, piRequest, new AbortController().signal)).then(() => undefined, (error: unknown) => error);
    expect(piResumeError).toBeInstanceOf(ToolRefusal);
    expect((piResumeError as Error).message).toContain('Only a visible select or open control');

    const piRecentOpenError = await windowsTurn.run(origin, () => workspaceCommandTool.execute({
      commandId: randomUUID(), operation: 'control', revision: 'rev-1', ref: 'recent-1', action: 'open',
    }, piRequest, new AbortController().signal)).then(() => undefined, (error: unknown) => error);
    expect(piRecentOpenError).toBeInstanceOf(ToolRefusal);
    expect(sent).toHaveLength(0);

    const piOpen = windowsTurn.run(origin, () => workspaceCommandTool.execute({
      commandId: randomUUID(), operation: 'control', revision: 'rev-1', ref: 'nav-cal', action: 'open',
    }, piRequest, new AbortController().signal));
    expect(sent).toHaveLength(1);
    broker.acknowledge(owner, conn.sessionId, sent[0]!.commandId!, true);
    await expect(piOpen).resolves.toMatchObject({ applied: true, operation: 'control', ref: 'nav-cal', action: 'open' });

    const piSelect = windowsTurn.run(origin, () => workspaceCommandTool.execute({
      commandId: randomUUID(), operation: 'control', revision: 'rev-1', ref: 'nav-cal', action: 'select',
    }, piRequest, new AbortController().signal));
    expect(sent).toHaveLength(2);
    broker.acknowledge(owner, conn.sessionId, sent[1]!.commandId!, true);
    await expect(piSelect).resolves.toMatchObject({ applied: true, operation: 'control', ref: 'nav-cal', action: 'select' });
  });

  it('rejects ambiguous multi-front windows, disappearance, change, or window switch pre-dispatch on selection replace without leaking selection text', async () => {
    const secretSelection = 'PRIVATE_SELECTED_PHRASE_404';
    const baseWindows: WorkspaceSnapshot['windows'] = [
      { viewId: 'draft-win', title: 'Draft A', state: 'open', front: true, selection: secretSelection },
      { viewId: 'other-win', title: 'Draft B', state: 'open', front: false },
    ];
    const { broker, origin, conn, clientId, sent } = createHarness();
    broker.updateSnapshot(owner, conn.sessionId, { ...v2Snapshot(), windows: baseWindows }, clientId);
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    expect(bound.value.snapshotSelection).toEqual({ text: secretSelection, viewId: 'draft-win' });

    const invalidCases: Array<{ readonly label: string; readonly windows: WorkspaceSnapshot['windows'] }> = [
      {
        label: 'multiple front windows on same revision',
        windows: [
          { viewId: 'draft-win', title: 'Draft A', state: 'open', front: true, selection: secretSelection },
          { viewId: 'other-win', title: 'Draft B', state: 'open', front: true, selection: 'other text' },
        ],
      },
      {
        label: 'selection disappeared on same revision',
        windows: [
          { viewId: 'draft-win', title: 'Draft A', state: 'open', front: true },
          { viewId: 'other-win', title: 'Draft B', state: 'open', front: false },
        ],
      },
      {
        label: 'selection text changed on same revision',
        windows: [
          { viewId: 'draft-win', title: 'Draft A', state: 'open', front: true, selection: 'edited selection' },
          { viewId: 'other-win', title: 'Draft B', state: 'open', front: false },
        ],
      },
      {
        label: 'selection moved to different window on same revision',
        windows: [
          { viewId: 'draft-win', title: 'Draft A', state: 'open', front: false },
          { viewId: 'other-win', title: 'Draft B', state: 'open', front: true, selection: secretSelection },
        ],
      },
    ];

    for (const tc of invalidCases) {
      broker.updateSnapshot(owner, conn.sessionId, { ...v2Snapshot(), windows: tc.windows }, clientId);
      const err = await windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
        bound.value,
        {
          revision: 'rev-1',
          ref: 'draft-1',
          action: 'replace',
          match: secretSelection,
          text: 'updated phrase',
          expectedSelection: secretSelection,
          expectedSelectionViewId: 'draft-win',
        },
        new AbortController().signal,
      )).then(() => undefined, (e: unknown) => e);
      expect(err, tc.label).toBeInstanceOf(WindowsV2Refusal);
      expect((err as WindowsV2Refusal).v2Code, tc.label).toBe('stale_selection');
      expect((err as Error).message, tc.label).not.toContain(secretSelection);
    }
    expect(sent).toHaveLength(0);

    // Multi-front at bind time yields no snapshotSelection and fails closed pre-dispatch even if expectedSelectionViewId is omitted.
    broker.updateSnapshot(owner, conn.sessionId, {
      ...v2Snapshot(),
      windows: [
        { viewId: 'draft-win', title: 'Draft A', state: 'open', front: true, selection: secretSelection },
        { viewId: 'other-win', title: 'Draft B', state: 'open', front: true, selection: secretSelection },
      ],
    }, clientId);
    const ambiguousBound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(ambiguousBound.ok).toBe(true);
    if (!ambiguousBound.ok) return;
    expect(ambiguousBound.value.snapshotSelection).toBeUndefined();
    const ambigCheck = windowsTurn.run(origin, () => broker.validateWindowsControlV2(ambiguousBound.value, {
      revision: 'rev-1',
      ref: 'draft-1',
      action: 'replace',
      match: secretSelection,
      text: 'updated phrase',
      expectedSelection: secretSelection,
    }));
    expect(ambigCheck).toMatchObject({ ok: false, code: 'stale_selection' });
    if (!ambigCheck.ok) expect(ambigCheck.reason).not.toContain(secretSelection);
  });

  it('requires exactly one visible front:true window with a real nonblank viewId for snapshot selection (no background fallback, rejects focus loss with unchanged revision/text/ID, minimised, invalid viewId, and multi-front without leaking selection, while leaving unrelated actions unaffected)', async () => {
    const secretSelection = 'PRIVATE_BG_SELECTION_TOKEN_8899';

    // 1. One background window (`front: false`) with selection -> NO fallback at bind, revalidation, or pre-send,
    //    zero command for selection replace, no raw leak; unrelated non-selection control action stays unaffected.
    const bg = createHarness();
    bg.broker.updateSnapshot(
      owner,
      bg.conn.sessionId,
      {
        ...v2Snapshot(),
        windows: [{ viewId: 'draft-win', title: 'Draft A', state: 'open', front: false, selection: secretSelection }],
      },
      bg.clientId,
    );
    const bgBound = windowsTurn.run(bg.origin, () => bg.broker.bindWindowsControlV2(bg.origin));
    expect(bgBound.ok).toBe(true);
    if (!bgBound.ok) return;
    expect(bgBound.value.snapshotSelection).toBeUndefined();

    const bgRead = windowsTurn.run(bg.origin, () =>
      bg.broker.readBoundWindowsControlV2Snapshot(bgBound.value, {
        selectionGuard: { expectedSelection: secretSelection, expectedSelectionViewId: 'draft-win' },
      }),
    );
    expect(bgRead).toMatchObject({ ok: false, code: 'stale_selection' });
    if (!bgRead.ok) expect(bgRead.reason).not.toContain(secretSelection);

    const bgReplaceErr = await windowsTurn.run(bg.origin, () =>
      bg.broker.dispatchWindowsControlV2(
        bgBound.value,
        {
          revision: 'rev-1',
          ref: 'draft-1',
          action: 'replace',
          match: secretSelection,
          text: 'updated',
          expectedSelection: secretSelection,
          expectedSelectionViewId: 'draft-win',
        },
        new AbortController().signal,
      ),
    ).then(() => undefined, (e: unknown) => e);
    expect(bgReplaceErr).toBeInstanceOf(WindowsV2Refusal);
    expect((bgReplaceErr as WindowsV2Refusal).v2Code).toBe('stale_selection');
    expect((bgReplaceErr as Error).message).not.toContain(secretSelection);
    expect(bg.sent).toHaveLength(0);

    // Unrelated non-selection action (toggle enable) still succeeds on the same zero-front binding.
    const unrelatedPromise = windowsTurn.run(bg.origin, () =>
      bg.broker.dispatchWindowsControlV2(
        bgBound.value,
        { revision: 'rev-1', ref: 'tg-focus', action: 'enable' },
        new AbortController().signal,
      ),
    );
    expect(bg.sent).toHaveLength(1);
    bg.broker.acknowledge(owner, bg.conn.sessionId, bg.sent[0]!.commandId!, true);
    await expect(unrelatedPromise).resolves.toMatchObject({ applied: true, ref: 'tg-focus', action: 'enable' });

    // 2. Focus loss (`front: true` -> `front: false`) with UNCHANGED revision, text, and viewId ->
    //    rejected at revalidation AND immediate pre-send with zero command and zero raw leak.
    const focusLoss = createHarness();
    focusLoss.broker.updateSnapshot(
      owner,
      focusLoss.conn.sessionId,
      {
        ...v2Snapshot(),
        windows: [{ viewId: 'draft-win', title: 'Draft A', state: 'open', front: true, selection: secretSelection }],
      },
      focusLoss.clientId,
    );
    const flBound = windowsTurn.run(focusLoss.origin, () => focusLoss.broker.bindWindowsControlV2(focusLoss.origin));
    expect(flBound.ok).toBe(true);
    if (!flBound.ok) return;
    expect(flBound.value.snapshotSelection).toEqual({ text: secretSelection, viewId: 'draft-win' });

    // Same revision, same viewId, same selection text — ONLY front flips to false.
    focusLoss.broker.updateSnapshot(
      owner,
      focusLoss.conn.sessionId,
      {
        ...v2Snapshot(),
        windows: [{ viewId: 'draft-win', title: 'Draft A', state: 'open', front: false, selection: secretSelection }],
      },
      focusLoss.clientId,
    );
    const flReval = windowsTurn.run(focusLoss.origin, () =>
      focusLoss.broker.readBoundWindowsControlV2Snapshot(flBound.value, {
        selectionGuard: { expectedSelection: secretSelection, expectedSelectionViewId: 'draft-win' },
      }),
    );
    expect(flReval).toMatchObject({ ok: false, code: 'stale_selection' });
    if (!flReval.ok) expect(flReval.reason).not.toContain(secretSelection);

    const flValidate = windowsTurn.run(focusLoss.origin, () =>
      focusLoss.broker.validateWindowsControlV2(flBound.value, {
        revision: 'rev-1',
        ref: 'draft-1',
        action: 'replace',
        match: secretSelection,
        text: 'updated',
        expectedSelection: secretSelection,
        expectedSelectionViewId: 'draft-win',
      }),
    );
    expect(flValidate).toMatchObject({ ok: false, code: 'stale_selection' });
    if (!flValidate.ok) expect(flValidate.reason).not.toContain(secretSelection);

    const flDispatchErr = await windowsTurn.run(focusLoss.origin, () =>
      focusLoss.broker.dispatchWindowsControlV2(
        flBound.value,
        {
          revision: 'rev-1',
          ref: 'draft-1',
          action: 'replace',
          match: secretSelection,
          text: 'updated',
          expectedSelection: secretSelection,
          expectedSelectionViewId: 'draft-win',
        },
        new AbortController().signal,
      ),
    ).then(() => undefined, (e: unknown) => e);
    expect(flDispatchErr).toBeInstanceOf(WindowsV2Refusal);
    expect((flDispatchErr as WindowsV2Refusal).v2Code).toBe('stale_selection');
    expect((flDispatchErr as Error).message).not.toContain(secretSelection);
    expect(focusLoss.sent).toHaveLength(0);

    // 3. Minimised front window, blank/invalid viewId, and multiple front windows never produce snapshotSelection
    //    at binding or revalidation and reject selection-backed replace with zero command and zero raw leak.
    const invalidBindCases: ReadonlyArray<{ readonly label: string; readonly windows: WorkspaceSnapshot['windows'] }> = [
      {
        label: 'minimised front window with selection',
        windows: [{ viewId: 'draft-win', title: 'Draft A', state: 'minimised', front: true, selection: secretSelection }],
      },
      {
        label: 'empty viewId on front window',
        windows: [{ viewId: '', title: 'Draft A', state: 'open', front: true, selection: secretSelection }],
      },
      {
        label: 'whitespace-only viewId on front window',
        windows: [{ viewId: '   ', title: 'Draft A', state: 'open', front: true, selection: secretSelection }],
      },
      {
        label: 'invalid characters in viewId on front window',
        windows: [{ viewId: 'bad view/id', title: 'Draft A', state: 'open', front: true, selection: secretSelection }],
      },
      {
        label: 'multiple visible front windows with selection',
        windows: [
          { viewId: 'draft-win', title: 'Draft A', state: 'open', front: true, selection: secretSelection },
          { viewId: 'other-win', title: 'Draft B', state: 'open', front: true, selection: 'other' },
        ],
      },
    ];
    for (const tc of invalidBindCases) {
      const h = createHarness();
      h.broker.updateSnapshot(owner, h.conn.sessionId, { ...v2Snapshot(), windows: tc.windows }, h.clientId);
      const b = windowsTurn.run(h.origin, () => h.broker.bindWindowsControlV2(h.origin));
      expect(b.ok, tc.label).toBe(true);
      if (!b.ok) return;
      expect(b.value.snapshotSelection, tc.label).toBeUndefined();
      const err = await windowsTurn.run(h.origin, () =>
        h.broker.dispatchWindowsControlV2(
          b.value,
          {
            revision: 'rev-1',
            ref: 'draft-1',
            action: 'replace',
            match: secretSelection,
            text: 'updated',
            expectedSelection: secretSelection,
          },
          new AbortController().signal,
        ),
      ).then(() => undefined, (e: unknown) => e);
      expect(err, tc.label).toBeInstanceOf(WindowsV2Refusal);
      expect((err as WindowsV2Refusal).v2Code, tc.label).toBe('stale_selection');
      expect((err as Error).message, tc.label).not.toContain(secretSelection);
      expect(h.sent, tc.label).toHaveLength(0);
    }

    // Blank/invalid expectedSelectionViewId on an otherwise valid binding is rejected as invalid_command.
    const invalidGuard = createHarness();
    invalidGuard.broker.updateSnapshot(
      owner,
      invalidGuard.conn.sessionId,
      {
        ...v2Snapshot(),
        windows: [{ viewId: 'draft-win', title: 'Draft A', state: 'open', front: true, selection: secretSelection }],
      },
      invalidGuard.clientId,
    );
    const igBound = windowsTurn.run(invalidGuard.origin, () => invalidGuard.broker.bindWindowsControlV2(invalidGuard.origin));
    expect(igBound.ok).toBe(true);
    if (!igBound.ok) return;
    for (const badViewId of ['', '   ', 'bad view/id']) {
      const badCheck = windowsTurn.run(invalidGuard.origin, () =>
        invalidGuard.broker.validateWindowsControlV2(igBound.value, {
          revision: 'rev-1',
          ref: 'draft-1',
          action: 'replace',
          match: secretSelection,
          text: 'updated',
          expectedSelection: secretSelection,
          expectedSelectionViewId: badViewId,
        }),
      );
      expect(badCheck, badViewId).toMatchObject({ ok: false, code: 'invalid_command' });
      if (!badCheck.ok) expect(badCheck.reason, badViewId).not.toContain(secretSelection);
    }
    expect(invalidGuard.sent).toHaveLength(0);
  });

  it('rejects URI schemes and untrimmed whitespace before issuing trusted Windows note paths while preserving legitimate paths', () => {
    const rejectedPaths = [
      'http:foo.md',
      'https://evil.example/a.md',
      'file:a.md',
      'file:///Personal/Secret.md',
      ' Work/Sample.md',
      'Work/Sample.md ',
      '\tWork/Sample.md',
    ];
    for (const rawPath of rejectedPaths) {
      let caught: unknown;
      try {
        createTrustedWindowsNotePath(rawPath);
      } catch (error) {
        caught = error;
      }
      expect(caught, rawPath).toBeInstanceOf(TypeError);
      expect((caught as Error).message, rawPath).not.toContain(rawPath.trim());
    }
    for (const validPath of ['Work/Sample.md', 'Work/Meeting: Q2.md', 'Personal/\u00c6r\u00f8 plan.md', 'Top.md']) {
      const trusted = createTrustedWindowsNotePath(validPath);
      expect(isTrustedWindowsNotePath(trusted), validPath).toBe(true);
      expect(trusted.notePath, validPath).toBe(validPath);
    }
  });

  it('rejects forged v2 calls on POST /tools/workspace_command before execution with zero v2 leaks while preserving #2553 select', async () => {
    const [{ buildApp }, { loadConfig }, { coreModule }, { createPiAuth }] = await Promise.all([
      import('../app.js'),
      import('../config.js'),
      import('./index.js'),
      import('../auth/pi-credential.js'),
    ]);
    const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
    const ownerId = config.auth.ownerObjectId;
    const piAuth = createPiAuth(config.auth.tenantId, 'A'.repeat(43));
    const app = buildApp(config, undefined, {
      modules: [coreModule],
      auth: async () => ({ objectId: ownerId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
      piAuth,
      toolCallStore: { record: async () => {} } as never,
    });
    const broker = app.workspaceCommands;
    const clientId = randomUUID();
    const dispatched: Array<Record<string, unknown>> = [];
    const connection = broker.connect(ownerId, (event, data) => {
      if (event === 'workspace-command' && 'command' in data) {
        const command = data.command as unknown as Record<string, unknown>;
        dispatched.push(command);
        setImmediate(() => broker.acknowledge(ownerId, connection.sessionId, String(command.commandId), true));
      }
      return true;
    }, false, clientId);
    broker.updateSnapshot(ownerId, connection.sessionId, v2Snapshot({
      targets: [
        { ref: 'rail-tasks', label: 'Tasks', actions: ['select'] },
        { ref: 'btn-sync', label: 'Sync now', actions: ['activate'] },
        { ref: 'draft-1', label: 'Draft', actions: ['append', 'replace'] },
      ],
    }), clientId);

    const headers = {
      authorization: `Bearer ${piAuth.dispatch.token}`,
      'x-jarvis-message-id': '101',
      'x-jarvis-pi': 'turn',
      'content-type': 'application/json',
    };
    const fabricatedAvailability = copenhagenDay('2026-04-18T22:00:00.000Z', '2026-04-19T22:00:00.000Z', [
      { start: '2026-04-19T10:00:00.000Z', end: '2026-04-19T11:00:00.000Z' },
    ]);
    const forbiddenLeaks = [
      'show-data',
      'Version 2',
      'activate',
      'enable',
      'disable',
      'append',
      'replace',
      'save',
      'grow',
      'shrink',
      'move-before',
      'move-after',
      'availability',
      'interval',
      'notePath',
      'relativeRef',
      'match',
      'text',
    ];

    const routeOrigin: WindowsTurnOrigin = { ownerId, clientId, surface: 'desktop' };
    bindWindowsTurn('101', routeOrigin);
    try {
      const forgedCases: Array<Record<string, unknown>> = [
        { operation: 'bogus' },
        { operation: 'show-data', topic: 'steps', period: 'today' },
        { operation: 'show-data', topic: 'note', notePath: 'Personal/secret.md' },
        { operation: 'show-data', topic: 'calendar', period: 'today', filter: 'free' },
        { operation: 'show-data', topic: 'calendar', period: 'today', filter: 'free', availability: fabricatedAvailability },
        { operation: 'control', revision: 'rev-1', ref: 'btn-sync', action: 'bogus' },
        { operation: 'control', revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
        { operation: 'control', revision: 'rev-1', ref: 'draft-1', action: 'append', text: 'injected' },
        { operation: 'control', revision: 'rev-1', ref: 'rail-tasks', action: 'select', availability: fabricatedAvailability },
      ];
      for (const payload of forgedCases) {
        const response = await app.inject({
          method: 'POST',
          url: '/tools/workspace_command',
          headers,
          payload: { commandId: randomUUID(), ...payload },
        });
        expect(response.statusCode).toBe(200);
        const body = response.json() as { outcome: string; result?: { refused?: string } };
        expect(body.outcome).toBe('refused');
        // Fastify's generic root additionalProperties refusal names only the caller's own rejected key as
        // `unexpected property '<key>'`; strip that exact rejection phrase so any leak into diagnostics or Allowed fails.
        const serialized = JSON.stringify(body).replace(/unexpected property '[^']+'/g, 'unexpected property');
        for (const token of forbiddenLeaks) {
          const pattern = new RegExp(`(?<![a-z-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z-])`, 'i');
          expect(serialized, `route response leaked ${token} for ${JSON.stringify(payload)}`).not.toMatch(pattern);
        }
      }
      expect(dispatched).toHaveLength(0);

      // Legitimate #2553 select still executes end-to-end on the same route.
      const okResponse = await app.inject({
        method: 'POST',
        url: '/tools/workspace_command',
        headers,
        payload: { commandId: randomUUID(), operation: 'control', revision: 'rev-1', ref: 'rail-tasks', action: 'select' },
      });
      expect(okResponse.statusCode).toBe(200);
      expect(okResponse.json()).toMatchObject({
        outcome: 'ok',
        result: { applied: true, operation: 'control', action: 'select' },
      });
      expect(dispatched).toHaveLength(1);
    } finally {
      releaseWindowsTurn('101');
      await app.close();
    }
  });

  it('keeps private draft text, match strings, note paths, labels, muscles, and availability out of signatures, receipts, and errors', async () => {
    const { broker, clientId, origin, conn, sent } = createHarness();
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    const secretText = 'CONFIDENTIAL_DRAFT_TEXT_9981';
    const secretMatch = 'CONFIDENTIAL_MATCH_7741';
    const secretPath = 'Personal/CONFIDENTIAL_NOTE_5512.md';
    const secretMuscle = 'CONFIDENTIAL_MUSCLE_3319';
    const secretSlotStart = '2026-04-19T14:00:00.000Z';

    // Signatures must be identical when only private payload fields differ.
    const sig1 = v2RecordSignature({
      commandId: 'cmd-1',
      operation: 'control',
      revision: 'rev-1',
      ref: 'draft-1',
      action: 'replace',
      match: secretMatch,
      text: secretText,
    }, conn.sessionId);
    const sig2 = v2RecordSignature({
      commandId: 'cmd-1',
      operation: 'control',
      revision: 'rev-1',
      ref: 'draft-1',
      action: 'replace',
      match: 'different',
      text: 'other',
    }, conn.sessionId);
    expect(sig1).toBe(sig2);

    const noteSig1 = v2RecordSignature({
      commandId: 'cmd-2',
      operation: 'show-data',
      topic: 'note',
      notePath: secretPath,
    }, conn.sessionId);
    const noteSig2 = v2RecordSignature({
      commandId: 'cmd-2',
      operation: 'show-data',
      topic: 'note',
      notePath: 'Personal/other.md',
    }, conn.sessionId);
    expect(noteSig1).toBe(noteSig2);

    const calSig1 = v2RecordSignature({
      commandId: 'cmd-3',
      operation: 'show-data',
      topic: 'calendar',
      period: 'today',
      filter: 'free',
      availability: copenhagenDay('2026-04-18T22:00:00.000Z', '2026-04-19T22:00:00.000Z', [
        { start: secretSlotStart, end: '2026-04-19T15:00:00.000Z' },
      ]),
    }, conn.sessionId);
    const calSig2 = v2RecordSignature({
      commandId: 'cmd-3',
      operation: 'show-data',
      topic: 'calendar',
      period: 'today',
      filter: 'free',
      availability: copenhagenDay('2026-04-18T22:00:00.000Z', '2026-04-19T22:00:00.000Z', []),
    }, conn.sessionId);
    expect(calSig1).toBe(calSig2);

    // Receipts and validation errors must never echo private inputs.
    const badNote = windowsTurn.run(origin, () => broker.validateWindowsShowDataV2(bound.value, {
      topic: 'note',
      notePath: { notePath: secretPath } as never,
    }));
    expect(badNote.ok).toBe(false);
    if (!badNote.ok) expect(badNote.reason).not.toContain(secretPath);

    const badMuscle = windowsTurn.run(origin, () => broker.validateWindowsShowDataV2(bound.value, {
      topic: 'steps',
      muscle: secretMuscle,
    } as unknown as WindowsShowDataV2Request));
    expect(badMuscle.ok).toBe(false);
    if (!badMuscle.ok) expect(badMuscle.reason).not.toContain(secretMuscle);

    const trustedNote = createTrustedWindowsNotePath(secretPath);
    const pendingNote = windowsTurn.run(origin, () => broker.dispatchWindowsShowDataV2(
      bound.value,
      { topic: 'note', notePath: trustedNote },
      new AbortController().signal,
    ));
    broker.acknowledge(owner, conn.sessionId, sent[0]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    const noteReceipt = await pendingNote;
    expect(JSON.stringify(noteReceipt)).not.toContain(secretPath);

    const pendingReplace = windowsTurn.run(origin, () => broker.dispatchWindowsControlV2(
      bound.value,
      { revision: 'rev-1', ref: 'draft-1', action: 'replace', match: secretMatch, text: secretText },
      new AbortController().signal,
    ));
    broker.acknowledge(owner, conn.sessionId, sent[1]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    const replaceReceipt = await pendingReplace;
    expect(JSON.stringify(replaceReceipt)).not.toContain(secretText);
    expect(JSON.stringify(replaceReceipt)).not.toContain(secretMatch);
  });

  it('preserves generic omitted-period show-data views when supported while refusing unadvertised explicit periods', async () => {
    const { broker, clientId, origin, conn, sent } = createHarness();
    expect(broker.updateSnapshot(owner, conn.sessionId, v2Snapshot({
      showData: [
        { topic: 'steps', periods: ['month'] },
        { topic: 'sleep' },
        { topic: 'training', periods: ['last_month'], muscle: true },
        { topic: 'calendar', periods: ['week'] },
        { topic: 'usage' },
      ],
    }), clientId)).toBe(true);
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    // Generic omitted-period views succeed and emit no period on the wire.
    for (const req of [
      { topic: 'steps' as const },
      { topic: 'sleep' as const },
      { topic: 'training' as const, muscle: 'Chest' },
      { topic: 'calendar' as const },
      { topic: 'usage' as const },
    ]) {
      const precheck = windowsTurn.run(origin, () => broker.precheckWindowsShowDataV2(bound.value, req));
      expect(precheck.ok).toBe(true);
      const pending = windowsTurn.run(origin, () =>
        broker.dispatchWindowsShowDataV2(bound.value, req, new AbortController().signal),
      );
      const dispatched = sent[sent.length - 1]!;
      expect(Object.hasOwn((dispatched.command ?? {}) as Record<string, unknown>, 'period')).toBe(false);
      expect(broker.acknowledge(owner, conn.sessionId, dispatched.commandId!, true, undefined, undefined, undefined, undefined, clientId)).toEqual({ status: 'accepted' });
      await expect(pending).resolves.toMatchObject({ applied: true, topic: req.topic, clientId });
    }

    // Explicit unadvertised default period ('today' for steps when only 'month' advertised; 'month' for sleep when no periods advertised) is refused.
    const sentBefore = sent.length;
    for (const req of [
      { topic: 'steps' as const, period: 'today' as const },
      { topic: 'sleep' as const, period: 'month' as const },
      { topic: 'sleep' as const, period: 'week' as const },
    ]) {
      const precheck = windowsTurn.run(origin, () => broker.precheckWindowsShowDataV2(bound.value, req));
      expect(precheck.ok).toBe(false);
      if (!precheck.ok) expect(precheck.code).toBe('capability_unavailable');
      await expect(windowsTurn.run(origin, () =>
        broker.dispatchWindowsShowDataV2(bound.value, req, new AbortController().signal),
      )).rejects.toMatchObject({ v2Code: 'capability_unavailable' });
    }
    expect(sent).toHaveLength(sentBefore);
  });

  it('distinguishes structured dispatch states: not_sent, sent_refused, and uncertain (timeout/abort/disconnect), and enforces active turn matching', async () => {
    const { broker, clientId, origin, conn, sent } = createHarness();
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    // 1. Pre-send abort -> not_sent, zero wire frames.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(windowsTurn.run(origin, () =>
      broker.dispatchWindowsControlV2(
        bound.value,
        { revision: 'rev-1', ref: 'tg-focus', action: 'enable' },
        preAborted.signal,
      ),
    )).rejects.toSatisfy((error: unknown) =>
      error instanceof WindowsV2DispatchError &&
      error.dispatchState === 'not_sent' &&
      error.dispatchReason === 'cancelled_before_send',
    );
    expect(sent).toHaveLength(0);

    // 2. Missing active Windows turn (no windowsTurn.run) -> refused before send.
    await expect(
      broker.dispatchWindowsControlV2(
        bound.value,
        { revision: 'rev-1', ref: 'tg-focus', action: 'enable' },
        new AbortController().signal,
      ),
    ).rejects.toSatisfy((error: unknown) =>
      error instanceof WindowsV2Refusal &&
      error.v2Code === 'missing_origin' &&
      error.dispatchState === 'not_sent',
    );
    expect(sent).toHaveLength(0);

    // 3. Mismatched active Windows turn clientId -> refused before send.
    const otherOrigin: WindowsTurnOrigin = { ownerId: owner, clientId: randomUUID(), surface: 'desktop' };
    await expect(windowsTurn.run(otherOrigin, () =>
      broker.dispatchWindowsControlV2(
        bound.value,
        { revision: 'rev-1', ref: 'tg-focus', action: 'enable' },
        new AbortController().signal,
      ),
    )).rejects.toSatisfy((error: unknown) =>
      error instanceof WindowsV2Refusal &&
      error.v2Code === 'origin_disconnected' &&
      error.dispatchState === 'not_sent',
    );
    expect(sent).toHaveLength(0);

    // 4. Client rejects applied:false after delivery -> WindowsV2ClientRefusal with dispatchState='sent_refused'.
    const refusePending = windowsTurn.run(origin, () =>
      broker.dispatchWindowsControlV2(
        bound.value,
        { revision: 'rev-1', ref: 'tg-focus', action: 'enable' },
        new AbortController().signal,
      ),
    );
    expect(sent).toHaveLength(1);
    broker.acknowledge(owner, conn.sessionId, sent[0]!.commandId!, false, 'control locked', undefined, undefined, undefined, clientId);
    await expect(refusePending).rejects.toSatisfy((error: unknown) =>
      error instanceof WindowsV2ClientRefusal &&
      error.dispatchState === 'sent_refused',
    );

    // 5. Post-send abort before ack -> WindowsV2DispatchError with dispatchState='uncertain'.
    const postAbort = new AbortController();
    const uncertainAbortPending = windowsTurn.run(origin, () =>
      broker.dispatchWindowsControlV2(
        bound.value,
        { revision: 'rev-1', ref: 'tg-focus', action: 'enable' },
        postAbort.signal,
      ),
    );
    expect(sent).toHaveLength(2);
    postAbort.abort();
    await expect(uncertainAbortPending).rejects.toSatisfy((error: unknown) =>
      error instanceof WindowsV2DispatchError &&
      error.dispatchState === 'uncertain' &&
      error.dispatchReason === 'cancelled_after_send',
    );

    // 6. Delayed/no ack until timeout -> WindowsV2DispatchError with dispatchState='uncertain'.
    vi.useFakeTimers();
    try {
      const timeoutBroker = new WorkspaceCommandBroker();
      const timeoutSent: Array<{ commandId?: string }> = [];
      const timeoutConn = timeoutBroker.connect(owner, (event, data) => {
        if (event === 'workspace-command' && 'command' in data) {
          const cmdId = (data.command as { commandId?: string }).commandId;
          timeoutSent.push(cmdId !== undefined ? { commandId: cmdId } : {});
        }
        return true;
      }, false, clientId);
      timeoutBroker.updateSnapshot(owner, timeoutConn.sessionId, v2Snapshot(), clientId);
      const timeoutBound = windowsTurn.run(origin, () => timeoutBroker.bindWindowsControlV2(origin));
      expect(timeoutBound.ok).toBe(true);
      if (!timeoutBound.ok) return;

      const timeoutPending = windowsTurn.run(origin, () =>
        timeoutBroker.dispatchWindowsControlV2(
          timeoutBound.value,
          { revision: 'rev-1', ref: 'tg-focus', action: 'enable' },
          new AbortController().signal,
        ),
      );
      expect(timeoutSent).toHaveLength(1);
      const assertion = expect(timeoutPending).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsV2DispatchError &&
        error.dispatchState === 'uncertain' &&
        error.dispatchReason === 'ack_timeout',
      );
      await vi.advanceTimersByTimeAsync(15_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }

    // 7. Rejected frame from send callback returning false -> not_sent.
    const dropBroker = new WorkspaceCommandBroker();
    const dropConn = dropBroker.connect(owner, () => false, false, clientId);
    dropBroker.updateSnapshot(owner, dropConn.sessionId, v2Snapshot(), clientId);
    const dropBound = windowsTurn.run(origin, () => dropBroker.bindWindowsControlV2(origin));
    expect(dropBound.ok).toBe(true);
    if (!dropBound.ok) return;
    await expect(windowsTurn.run(origin, () =>
      dropBroker.dispatchWindowsControlV2(
        dropBound.value,
        { revision: 'rev-1', ref: 'tg-focus', action: 'enable' },
        new AbortController().signal,
      ),
    )).rejects.toSatisfy((error: unknown) =>
      error instanceof WindowsV2DispatchError &&
      error.dispatchState === 'not_sent' &&
      error.dispatchReason === 'frame_rejected',
    );

    // 8. Receipts include verified ownerId alongside commandId and sessionId.
    const okPending = windowsTurn.run(origin, () =>
      broker.dispatchWindowsControlV2(
        bound.value,
        { revision: 'rev-1', ref: 'tg-focus', action: 'enable' },
        new AbortController().signal,
      ),
    );
    const lastId = sent[sent.length - 1]!.commandId!;
    broker.acknowledge(owner, conn.sessionId, lastId, true, undefined, undefined, undefined, undefined, clientId);
    await expect(okPending).resolves.toMatchObject({
      applied: true,
      commandId: lastId,
      ownerId: owner,
      sessionId: conn.sessionId,
    });
  });

  it('negotiates v2 snapshots per df73dd0ae workspace-feed while preserving legacy v1 projection, refusal mapping, and isWorkspaceModelCommand visible select/open compatibility', async () => {
    // Mirror df73dd0ae workspace-feed.mjs prepareSnapshot(snapshot, useV2) projection.
    const legacyActions = new Set(['open', 'select', 'resume']);
    const projectLegacyV1 = (ctx: WorkspaceControlContext): WorkspaceSnapshot => ({
      windows: [],
      contextPanelOpen: false,
      device: { kind: 'desktop' },
      controlContext: {
        revision: ctx.revision,
        surface: ctx.surface,
        targets: ctx.targets.flatMap((entry) => {
          const actions = entry.actions.filter((a) => legacyActions.has(a));
          return actions.length > 0 ? [{ ref: entry.ref, label: entry.label, actions }] : [];
        }),
        recent: ctx.recent.flatMap((entry) => {
          const actions = entry.actions.filter((a) => legacyActions.has(a));
          return actions.length > 0 ? [{ ref: entry.ref, label: entry.label, actions }] : [];
        }),
      },
    });

    const sampleV2: WorkspaceControlContext = {
      version: 2,
      revision: 'rev-df73',
      surface: 'notes',
      showData: [
        { topic: 'steps', periods: ['today', 'week'] },
        { topic: 'calendar', periods: ['today'], filters: ['free'] },
      ],
      targets: [
        { ref: 'rail-notes', label: 'Go to Notes page', actions: ['select'] },
        { ref: 'n1', label: 'Daily note (selected)', actions: ['open', 'append', 'replace', 'save'] },
        { ref: 't1', label: 'Quiet hours', actions: ['enable', 'disable'], checked: false },
      ],
      recent: [
        { ref: 'r1', label: 'Trip plan', actions: ['resume', 'open', 'grow'] },
      ],
    };

    // 1. Legacy v1 projected snapshot (unnegotiated): rejected by v2 binding as v1_client, while legacy v1 open/select/resume still executes.
    const { broker: v1Broker, clientId: v1ClientId, origin: v1Origin, conn: v1Conn, sent: v1Sent } = createHarness();
    const projectedV1 = projectLegacyV1(sampleV2);
    expect(isWorkspaceSnapshot(projectedV1)).toBe(true);
    expect(v1Broker.updateSnapshot(owner, v1Conn.sessionId, projectedV1, v1ClientId)).toBe(true);
    expect(windowsTurn.run(v1Origin, () => v1Broker.bindWindowsControlV2(v1Origin))).toMatchObject({ ok: false, code: 'v1_client' });

    for (const [ref, action] of [['rail-notes', 'select'], ['n1', 'open'], ['r1', 'resume']] as const) {
      const cmdId = randomUUID();
      const pending = windowsTurn.run(v1Origin, () =>
        v1Broker.execute(owner, { commandId: cmdId, operation: 'control', revision: 'rev-df73', ref, action }, new AbortController().signal),
      );
      expect(v1Sent[v1Sent.length - 1]?.command).toMatchObject({ operation: 'control', ref, action });
      v1Broker.acknowledge(owner, v1Conn.sessionId, cmdId, true);
      await expect(pending).resolves.toBeUndefined();
    }

    // 2. Negotiated v2 snapshot (including empty targets: [] and verified DST-aware free-slot show-data) binds and dispatches cleanly.
    const springNow = Date.parse('2026-03-29T10:00:00.000Z');
    const { broker: v2Broker, clientId: v2ClientId, origin: v2Origin, conn: v2Conn, sent: v2Sent } = createHarness(springNow);
    expect(v2Broker.updateSnapshot(owner, v2Conn.sessionId, {
      windows: [],
      contextPanelOpen: false,
      device: { kind: 'desktop' },
      controlContext: {
        version: 2,
        revision: 'empty-1',
        surface: 'home',
        targets: [],
        recent: [],
        ...(sampleV2.showData ? { showData: sampleV2.showData } : {}),
      },
    }, v2ClientId)).toBe(true);
    const emptyBound = windowsTurn.run(v2Origin, () => v2Broker.bindWindowsControlV2(v2Origin));
    expect(emptyBound.ok).toBe(true);
    if (!emptyBound.ok) return;

    const springAvailability = createTrustedCalendarAvailability(
      copenhagenDay('2026-03-28T23:00:00.000Z', '2026-03-29T22:00:00.000Z', [
        { start: '2026-03-29T12:00:00.000Z', end: '2026-03-29T13:00:00.000Z' },
      ]),
      { period: 'today', expectedTimeZone: 'Europe/Copenhagen', nowMs: springNow },
    );
    const showPending = windowsTurn.run(v2Origin, () =>
      v2Broker.dispatchWindowsShowDataV2(
        emptyBound.value,
        { topic: 'calendar', period: 'today', filter: 'free', availability: springAvailability },
        new AbortController().signal,
        { expectedTimeZone: 'Europe/Copenhagen' },
      ),
    );
    const showCmdId = v2Sent[0]!.commandId!;
    v2Broker.acknowledge(owner, v2Conn.sessionId, showCmdId, true, undefined, undefined, undefined, undefined, v2ClientId);
    await expect(showPending).resolves.toMatchObject({ applied: true, commandId: showCmdId, ownerId: owner, sessionId: v2Conn.sessionId, clientId: v2ClientId });

    // 3. A df73dd0ae headerless client refusal ack (no x-jarvis-windows-client header, matching installed workspace-feed.mjs)
    //    maps cleanly to WindowsV2ClientRefusal (sent_refused) without exposing raw client text, while a supplied mismatched header is refused.
    expect(v2Broker.updateSnapshot(owner, v2Conn.sessionId, {
      windows: [],
      contextPanelOpen: false,
      device: { kind: 'desktop' },
      controlContext: sampleV2,
    }, v2ClientId)).toBe(true);
    const fullBound = windowsTurn.run(v2Origin, () => v2Broker.bindWindowsControlV2(v2Origin));
    expect(fullBound.ok).toBe(true);
    if (!fullBound.ok) return;

    const refusedPending = windowsTurn.run(v2Origin, () =>
      v2Broker.dispatchWindowsControlV2(
        fullBound.value,
        { revision: 'rev-df73', ref: 't1', action: 'enable' },
        new AbortController().signal,
      ),
    );
    expect(v2Broker.acknowledge(
      owner,
      v2Conn.sessionId,
      v2Sent[1]!.commandId!,
      false,
      'Synthetic raw refusal detail: wrong client',
      'refused',
      undefined,
      undefined,
      randomUUID(),
    )).toEqual({ status: 'stale' });
    expect(v2Broker.acknowledge(
      owner,
      v2Conn.sessionId,
      v2Sent[1]!.commandId!,
      false,
      'Synthetic raw refusal detail: toggle-t1 locked',
      'refused',
    )).toEqual({ status: 'accepted' });
    await expect(refusedPending).rejects.toSatisfy((error: unknown) =>
      error instanceof WindowsV2ClientRefusal &&
      error.dispatchState === 'sent_refused' &&
      !error.message.includes('toggle-t1') &&
      !error.message.includes('Synthetic raw refusal detail'),
    );

    // 4. PI screen prompt and model call path on sampleV2 (#2553 visibleControlsOnly, introduced at 355cab33b, current 9f638c3e5):
    //    Inspect actual windowsScreen(v2Origin) and real workspaceCommandTool execution (not just literal validators).
    const piScreen = v2Broker.windowsScreen(v2Origin);
    expect(piScreen).toBeDefined();
    expect(piScreen).toContain('shows its notes screen now');
    expect(piScreen).toContain('screen revision rev-df73');
    const listedControlsSuffix = piScreen?.split('a refusal means nothing changed: ')[1];
    expect(listedControlsSuffix).toBe('1. "Go to Notes page" ref=rail-notes actions=select; 2. "Daily note (selected)" ref=n1 actions=open (open 1/1).]');
    const piScreenWithoutStaticExamples = piScreen?.replace('Steps picker', '') ?? '';
    for (const forbidden of [
      't1',
      'Quiet hours',
      'enable',
      'disable',
      'append',
      'replace',
      'save',
      'grow',
      'r1',
      'Trip plan',
      'resume',
      'showData',
      'steps',
      'calendar',
      'free',
    ]) {
      const tokenPattern = new RegExp(`(?<![a-z-])${forbidden}(?![a-z-])`, 'i');
      expect(piScreenWithoutStaticExamples, `PI screen leaked ${forbidden}`).not.toMatch(tokenPattern);
    }

    const piRequest = {
      headers: {},
      agentPrincipal: { id: 'pi-agent' },
      server: {
        ownerObjectId: owner,
        workspaceCommands: v2Broker,
        jarvisTools: { list: () => [] },
      },
    } as never;

    // Visible select and open succeed through the actual PI model tool path (visibleControlsOnly) with headerless ack.
    for (const [ref, action] of [['rail-notes', 'select'], ['n1', 'open']] as const) {
      const cmdId = randomUUID();
      const sentBefore = v2Sent.length;
      const pending = windowsTurn.run(v2Origin, () =>
        workspaceCommandTool.execute(
          { commandId: cmdId, operation: 'control', revision: 'rev-df73', ref, action },
          piRequest,
          new AbortController().signal,
        ),
      );
      expect(v2Sent).toHaveLength(sentBefore + 1);
      expect(v2Sent[v2Sent.length - 1]?.command).toMatchObject({ commandId: cmdId, operation: 'control', ref, action });
      expect(v2Broker.acknowledge(owner, v2Conn.sessionId, cmdId, true)).toEqual({ status: 'accepted' });
      await expect(pending).resolves.toMatchObject({ applied: true, commandId: cmdId, operation: 'control', ref, action });
    }

    // Extended actions, v2-only rows, recent/resume, recent/open, and show-data are all refused through the actual PI model call path with zero dispatch.
    const sentBeforeBlocked = v2Sent.length;
    const blockedPiPayloads: Array<Record<string, unknown>> = [
      { operation: 'control', revision: 'rev-df73', ref: 't1', action: 'enable' },
      { operation: 'control', revision: 'rev-df73', ref: 't1', action: 'disable' },
      { operation: 'control', revision: 'rev-df73', ref: 'n1', action: 'append', text: 'x' },
      { operation: 'control', revision: 'rev-df73', ref: 'n1', action: 'save' },
      { operation: 'control', revision: 'rev-df73', ref: 'r1', action: 'resume' },
      { operation: 'control', revision: 'rev-df73', ref: 'r1', action: 'open' },
      { operation: 'control', revision: 'rev-df73', ref: 'r1', action: 'grow' },
      { operation: 'show-data', topic: 'steps', period: 'today' },
      { operation: 'show-data', topic: 'calendar', period: 'today', filter: 'free' },
    ];
    for (const payload of blockedPiPayloads) {
      await expect(
        windowsTurn.run(v2Origin, () =>
          workspaceCommandTool.execute(
            { commandId: randomUUID(), ...payload },
            piRequest,
            new AbortController().signal,
          ),
        ),
      ).rejects.toBeInstanceOf(ToolRefusal);
    }
    expect(v2Sent).toHaveLength(sentBeforeBlocked);

    // Literal shared wire model-command validator agrees with the runtime boundary.
    expect(isWorkspaceModelCommand({ commandId: 'm-sel', operation: 'control', revision: 'rev-df73', ref: 'rail-notes', action: 'select' })).toBe(true);
    expect(isWorkspaceModelCommand({ commandId: 'm-open', operation: 'control', revision: 'rev-df73', ref: 'n1', action: 'open' })).toBe(true);
    expect(isWorkspaceModelCommand({ commandId: 'm-v2-act', operation: 'control', revision: 'rev-df73', ref: 't1', action: 'enable' })).toBe(false);
    expect(isWorkspaceModelCommand({ commandId: 'm-v2-app', operation: 'control', revision: 'rev-df73', ref: 'n1', action: 'append', text: 'x' })).toBe(false);
    expect(isWorkspaceModelCommand({ commandId: 'm-v2-sd', operation: 'show-data', topic: 'steps', period: 'today' })).toBe(false);
  });

  it('allows unrelated same-revision background browser title and selection refreshes during async lookup to dispatch once while relevant drift dispatches zero', async () => {
    const { broker, clientId, origin, conn, sent } = createHarness();
    const baseSnapshot = (overrides?: Partial<WorkspaceSnapshot>, ctxOverrides?: Partial<WorkspaceControlContextV2>): WorkspaceSnapshot => ({
      windows: [
        { viewId: 'draft-win', title: 'Morning Draft', front: true, selection: 'initial phrase' },
        { viewId: 'web-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', title: 'Live Ticker 100', front: false },
      ],
      contextPanelOpen: false,
      view: { page: 'home', focusedViewId: 'draft-win' },
      device: { kind: 'desktop' },
      controlContext: v2ControlContext(ctxOverrides),
      ...overrides,
    });

    broker.updateSnapshot(owner, conn.sessionId, baseSnapshot(), clientId);

    // 1. Async show-data lookup: background browser tab title + unrelated selection refresh mid-lookup -> dispatches ONCE.
    const showDataBound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(showDataBound.ok).toBe(true);
    if (!showDataBound.ok) return;

    const showDataPromise = windowsTurn.run(origin, async () => {
      expect(broker.precheckWindowsShowDataV2(showDataBound.value, { topic: 'steps', period: 'today' }).ok).toBe(true);
      await Promise.resolve();
      broker.updateSnapshot(owner, conn.sessionId, baseSnapshot({
        windows: [
          { viewId: 'draft-win', title: 'Morning Draft', front: true, selection: 'unrelated selection' },
          { viewId: 'web-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', title: 'Live Ticker 101', front: false },
        ],
      }), clientId);
      return broker.dispatchWindowsShowDataV2(showDataBound.value, { topic: 'steps', period: 'today' }, new AbortController().signal);
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    broker.acknowledge(owner, conn.sessionId, sent[0]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    await expect(showDataPromise).resolves.toMatchObject({ applied: true, operation: 'show-data', topic: 'steps' });

    // 2. Async activate/append/save with background browser title + unrelated selection refresh -> each dispatches ONCE.
    sent.length = 0;
    const nonSelectionActions: WindowsControlV2Request[] = [
      { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      { revision: 'rev-1', ref: 'draft-1', action: 'append', text: 'Appended line' },
      { revision: 'rev-1', ref: 'draft-1', action: 'save' },
    ];
    for (const [idx, req] of nonSelectionActions.entries()) {
      broker.updateSnapshot(owner, conn.sessionId, baseSnapshot(), clientId);
      const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
      expect(bound.ok).toBe(true);
      if (!bound.ok) return;

      const dispatched = windowsTurn.run(origin, async () => {
        await Promise.resolve();
        broker.updateSnapshot(owner, conn.sessionId, baseSnapshot({
          windows: [
            { viewId: 'draft-win', title: 'Morning Draft', front: true, selection: `changed-${idx}` },
            { viewId: 'web-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', title: `Live Ticker ${200 + idx}`, front: false },
          ],
        }), clientId);
        return broker.dispatchWindowsControlV2(bound.value, req, new AbortController().signal);
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(sent).toHaveLength(idx + 1);
      broker.acknowledge(owner, conn.sessionId, sent[idx]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
      await expect(dispatched).resolves.toMatchObject({ applied: true, action: req.action });
    }

    // 3. Relevant drift during async lookup -> dispatches ZERO.
    sent.length = 0;
    const relevantDrifts: Array<{
      readonly name: string;
      readonly next: WorkspaceSnapshot;
      readonly req: WindowsControlV2Request;
      readonly expectedCode: string;
    }> = [
      {
        name: 'front focus switched to background browser tab',
        next: baseSnapshot({
          windows: [
            { viewId: 'draft-win', title: 'Morning Draft', front: false, selection: 'initial phrase' },
            { viewId: 'web-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', title: 'Live Ticker 100', front: true },
          ],
        }),
        req: { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
        expectedCode: 'stale_revision',
      },
      {
        name: 'view page changed',
        next: baseSnapshot({ view: { page: 'notes', focusedViewId: 'draft-win' } }),
        req: { revision: 'rev-1', ref: 'draft-1', action: 'save' },
        expectedCode: 'stale_revision',
      },
      {
        name: 'target capability changed',
        next: baseSnapshot(undefined, {
          targets: v2ControlContext().targets.map((t) => (t.ref === 'draft-1' ? { ...t, actions: ['open'] } : t)),
        }),
        req: { revision: 'rev-1', ref: 'draft-1', action: 'append', text: 'Blocked' },
        expectedCode: 'stale_revision',
      },
      {
        name: 'selection changed during selection-backed replace',
        next: baseSnapshot({
          windows: [
            { viewId: 'draft-win', title: 'Morning Draft', front: true, selection: 'drifted phrase' },
            { viewId: 'web-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', title: 'Live Ticker 100', front: false },
          ],
        }),
        req: {
          revision: 'rev-1',
          ref: 'draft-1',
          action: 'replace',
          match: 'initial phrase',
          text: 'updated phrase',
          expectedSelection: 'initial phrase',
          expectedSelectionViewId: 'draft-win',
        },
        expectedCode: 'stale_selection',
      },
    ];

    for (const drift of relevantDrifts) {
      broker.updateSnapshot(owner, conn.sessionId, baseSnapshot(), clientId);
      const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
      expect(bound.ok).toBe(true);
      if (!bound.ok) return;

      await expect(windowsTurn.run(origin, async () => {
        await Promise.resolve();
        broker.updateSnapshot(owner, conn.sessionId, drift.next, clientId);
        return broker.dispatchWindowsControlV2(bound.value, drift.req, new AbortController().signal);
      }), drift.name).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: drift.expectedCode });
    }
    expect(sent).toHaveLength(0);
  });

  it('persists stricter bind-time maxBindingAgeMs and maxSnapshotAgeMs through validation and dispatch even with omitted or looser later options', async () => {
    const { broker, clientId, origin, conn, sent, advanceClock } = createHarness(defaultNowMs);
    broker.updateSnapshot(owner, conn.sessionId, v2Snapshot(), clientId);

    // 1. Bind with stricter 10s maxBindingAgeMs, advance 20s (snapshot itself is still fresh under 30m default).
    const shortBound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin, { maxBindingAgeMs: 10_000 }));
    expect(shortBound.ok).toBe(true);
    if (!shortBound.ok) return;
    expect(shortBound.value.maxBindingAgeMs).toBe(10_000);

    advanceClock(20_000);
    // Omitted options and looser later options (60s) must BOTH fail closed with stale_snapshot, zero dispatch.
    for (const opts of [undefined, { maxBindingAgeMs: 60_000 }]) {
      expect(windowsTurn.run(origin, () => broker.readBoundWindowsControlV2Context(shortBound.value, opts))).toMatchObject({ ok: false, code: 'stale_snapshot' });
      expect(windowsTurn.run(origin, () => broker.readBoundWindowsControlV2Snapshot(shortBound.value, opts))).toMatchObject({ ok: false, code: 'stale_snapshot' });
      expect(windowsTurn.run(origin, () => broker.validateWindowsControlV2(shortBound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }, opts)))
        .toMatchObject({ ok: false, code: 'stale_snapshot' });
      expect(windowsTurn.run(origin, () => broker.validateWindowsShowDataV2(shortBound.value, { topic: 'steps', period: 'today' }, opts)))
        .toMatchObject({ ok: false, code: 'stale_snapshot' });
      await expect(windowsTurn.run(origin, () =>
        broker.dispatchWindowsControlV2(shortBound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }, new AbortController().signal, opts),
      )).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'stale_snapshot' });
      await expect(windowsTurn.run(origin, () =>
        broker.dispatchWindowsShowDataV2(shortBound.value, { topic: 'steps', period: 'today' }, new AbortController().signal, opts),
      )).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'stale_snapshot' });
    }
    expect(sent).toHaveLength(0);

    // Fresh rebind at t+20s starts a fresh 10s binding lifetime and dispatches cleanly at t+25s.
    const rebound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin, { maxBindingAgeMs: 10_000 }));
    expect(rebound.ok).toBe(true);
    if (!rebound.ok) return;
    advanceClock(5_000);
    const reboundDispatch = windowsTurn.run(origin, () =>
      broker.dispatchWindowsControlV2(rebound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }, new AbortController().signal),
    );
    expect(sent).toHaveLength(1);
    broker.acknowledge(owner, conn.sessionId, sent[0]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    await expect(reboundDispatch).resolves.toMatchObject({ applied: true, action: 'activate' });

    // Rebound expires once 10s have elapsed since rebind (t+31s).
    advanceClock(6_000);
    expect(windowsTurn.run(origin, () => broker.validateWindowsControlV2(rebound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }, { maxBindingAgeMs: 60_000 })))
      .toMatchObject({ ok: false, code: 'stale_snapshot' });

    // 2. Analogous bind-time maxSnapshotAgeMs override (10s): expires at +15s even inside 60s binding lifetime
    //    and even when later options omit maxSnapshotAgeMs or pass 30m.
    sent.length = 0;
    broker.updateSnapshot(owner, conn.sessionId, v2Snapshot(), clientId);
    const shortSnapBound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin, { maxSnapshotAgeMs: 10_000 }));
    expect(shortSnapBound.ok).toBe(true);
    if (!shortSnapBound.ok) return;
    expect(shortSnapBound.value.maxSnapshotAgeMs).toBe(10_000);

    advanceClock(15_000);
    for (const opts of [undefined, { maxSnapshotAgeMs: 30 * 60_000 }]) {
      expect(windowsTurn.run(origin, () => broker.readBoundWindowsControlV2Context(shortSnapBound.value, opts))).toMatchObject({ ok: false, code: 'stale_snapshot' });
      expect(windowsTurn.run(origin, () => broker.validateWindowsControlV2(shortSnapBound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }, opts)))
        .toMatchObject({ ok: false, code: 'stale_snapshot' });
      await expect(windowsTurn.run(origin, () =>
        broker.dispatchWindowsControlV2(shortSnapBound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }, new AbortController().signal, opts),
      )).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'stale_snapshot' });
    }
    expect(sent).toHaveLength(0);

    // Fresh snapshot + fresh rebind succeeds.
    broker.updateSnapshot(owner, conn.sessionId, v2Snapshot(), clientId);
    const freshSnapRebound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin, { maxSnapshotAgeMs: 10_000 }));
    expect(freshSnapRebound.ok).toBe(true);
    if (!freshSnapRebound.ok) return;
    const freshSnapDispatch = windowsTurn.run(origin, () =>
      broker.dispatchWindowsControlV2(freshSnapRebound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }, new AbortController().signal),
    );
    expect(sent).toHaveLength(1);
    broker.acknowledge(owner, conn.sessionId, sent[0]!.commandId!, true, undefined, undefined, undefined, undefined, clientId);
    await expect(freshSnapDispatch).resolves.toMatchObject({ applied: true, action: 'activate' });
  });

  it('bounds server-side stale-snapshot reconnect recovery for idle Windows sessions without disrupting busy or unrelated clients', async () => {
    vi.useFakeTimers();
    try {
      let nowMs = defaultNowMs;
      vi.setSystemTime(nowMs);
      const broker = new WorkspaceCommandBroker(() => nowMs);
      const clientA = randomUUID();
      const clientB = randomUUID();
      const originA: WindowsTurnOrigin = { ownerId: owner, clientId: clientA, surface: 'desktop' };
      const reconnectCalls: string[] = [];

      let connA = broker.connect(owner, () => true, false, clientA, () => {
        reconnectCalls.push(connA.sessionId);
        connA.close();
      });
      const connB = broker.connect(owner, () => true, false, clientB, () => {
        reconnectCalls.push(connB.sessionId);
        connB.close();
      });
      const browserConn = broker.connect(owner, () => true, true, undefined, () => {
        reconnectCalls.push('browser');
      });

      broker.updateSnapshot(owner, connA.sessionId, v2Snapshot(), clientA);
      broker.updateSnapshot(owner, connB.sessionId, v2Snapshot(), clientB);

      // 1. Busy session (pending v2 command) is NEVER closed while in flight even if snapshot crosses proactive refresh threshold.
      const boundBusy = windowsTurn.run(originA, () => broker.bindWindowsControlV2(originA));
      expect(boundBusy.ok).toBe(true);
      if (!boundBusy.ok) return;
      const sentIds: string[] = [];
      connA.close();
      connA = broker.connect(owner, (event, data) => {
        if (event === 'workspace-command' && typeof data === 'object' && data && 'command' in data) {
          sentIds.push(String((data.command as { commandId?: string }).commandId));
        }
        return true;
      }, false, clientA, () => {
        reconnectCalls.push(connA.sessionId);
        connA.close();
      });
      broker.updateSnapshot(owner, connA.sessionId, v2Snapshot(), clientA);
      const busyBound = windowsTurn.run(originA, () => broker.bindWindowsControlV2(originA));
      expect(busyBound.ok).toBe(true);
      if (!busyBound.ok) return;

      const inFlight = windowsTurn.run(originA, () =>
        broker.dispatchWindowsControlV2(busyBound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }, new AbortController().signal),
      );
      expect(sentIds).toHaveLength(1);
      nowMs += WINDOWS_V2_PROACTIVE_SNAPSHOT_REFRESH_MS + 1_000;
      vi.setSystemTime(nowMs);
      expect(broker.tryRecoverStaleWindowsSession(owner, connA.sessionId)).toBe(false);
      expect(reconnectCalls).toHaveLength(0);

      // Once acknowledged, session is idle and proactive recovery closes ONLY stale clientA.
      broker.acknowledge(owner, connA.sessionId, sentIds[0]!, true, undefined, undefined, undefined, undefined, clientA);
      await expect(inFlight).resolves.toMatchObject({ applied: true });
      broker.updateSnapshot(owner, connB.sessionId, v2Snapshot(), clientB); // clientB stays fresh
      expect(broker.tryRecoverStaleWindowsSession(owner, browserConn.sessionId)).toBe(false);
      expect(broker.tryRecoverStaleWindowsSession(owner, connB.sessionId)).toBe(false);
      expect(broker.tryRecoverStaleWindowsSession(owner, connA.sessionId)).toBe(true);
      expect(reconnectCalls).toEqual([connA.sessionId]);

      // 2. Client reconnects with a new sessionId and publishes a fresh snapshot (zero UI mutation).
      //    Old binding fails with session_changed (no silent substitution), new bind succeeds.
      const prevSessionId = connA.sessionId;
      const reconnectedA = broker.connect(owner, () => true, false, clientA, () => {
        reconnectCalls.push(reconnectedA.sessionId);
        reconnectedA.close();
      });
      expect(reconnectedA.sessionId).not.toBe(prevSessionId);
      broker.updateSnapshot(owner, reconnectedA.sessionId, v2Snapshot(), clientA);
      expect(windowsTurn.run(originA, () => broker.validateWindowsControlV2(busyBound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' })))
        .toMatchObject({ ok: false, code: 'session_changed' });
      expect(windowsTurn.run(originA, () => broker.bindWindowsControlV2(originA)).ok).toBe(true);

      // 3. Cooldown prevents rapid reconnect loops under repeated shorter-expiry stale_snapshot checks.
      nowMs += 15_000; // still inside WINDOWS_V2_STALE_RECONNECT_COOLDOWN_MS (60s)
      vi.setSystemTime(nowMs);
      expect(windowsTurn.run(originA, () => broker.bindWindowsControlV2(originA, { maxSnapshotAgeMs: 10_000 }))).toMatchObject({ ok: false, code: 'stale_snapshot' });
      expect(reconnectCalls).toHaveLength(1); // rate-limited during cooldown

      // After cooldown expires, shorter-expiry stale_snapshot still fails closed AND triggers bounded recovery once.
      nowMs += WINDOWS_V2_STALE_RECONNECT_COOLDOWN_MS;
      vi.setSystemTime(nowMs);
      expect(windowsTurn.run(originA, () => broker.bindWindowsControlV2(originA, { maxSnapshotAgeMs: 10_000 }))).toMatchObject({ ok: false, code: 'stale_snapshot' });
      expect(reconnectCalls).toEqual([prevSessionId, reconnectedA.sessionId]);
      // Unrelated clientB and browser were never touched.
      expect(reconnectCalls).not.toContain(connB.sessionId);
      expect(reconnectCalls).not.toContain('browser');
      connB.close();
      browserConn.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces full 5-field origin binding (including tabId and grant), default active-turn checks, v2 ack clientId matching, and receipt integrity without private leaks', async () => {
    const { broker, clientId, conn, sent } = createHarness();
    const tabId = `web-${randomUUID()}`;
    const grant = randomUUID();
    const browserOrigin: WindowsTurnOrigin = {
      ownerId: owner,
      clientId,
      surface: 'browser',
      tabId,
      grant,
    };

    // 1. Default requireActiveTurn=true rejects bind outside windowsTurn.run.
    expect(broker.bindWindowsControlV2(browserOrigin)).toMatchObject({ ok: false, code: 'missing_origin' });

    const bound = windowsTurn.run(browserOrigin, () => broker.bindWindowsControlV2(browserOrigin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    expect(bound.value.originTabId).toBe(tabId);
    expect(bound.value.originGrant).toBe(grant);

    // 2. Default requireActiveTurn=true rejects reads, precheck, and validation outside windowsTurn.run.
    expect(broker.readBoundWindowsControlV2Context(bound.value)).toMatchObject({ ok: false, code: 'missing_origin' });
    expect(broker.readBoundWindowsControlV2Snapshot(bound.value)).toMatchObject({ ok: false, code: 'missing_origin' });
    expect(broker.validateWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }))
      .toMatchObject({ ok: false, code: 'missing_origin' });
    expect(broker.precheckWindowsShowDataV2(bound.value, { topic: 'steps', period: 'today' }))
      .toMatchObject({ ok: false, code: 'missing_origin' });
    expect(broker.validateWindowsShowDataV2(bound.value, { topic: 'steps', period: 'today' }))
      .toMatchObject({ ok: false, code: 'missing_origin' });

    // 3. Changing tabId or grant in active turn fails closed on reads, validation, precheck, and dispatch.
    const wrongTabOrigin: WindowsTurnOrigin = { ...browserOrigin, tabId: `web-${randomUUID()}` };
    const wrongGrantOrigin: WindowsTurnOrigin = { ...browserOrigin, grant: randomUUID() };
    for (const badOrigin of [wrongTabOrigin, wrongGrantOrigin]) {
      expect(windowsTurn.run(badOrigin, () => broker.readBoundWindowsControlV2Context(bound.value)))
        .toMatchObject({ ok: false, code: 'origin_disconnected' });
      expect(windowsTurn.run(badOrigin, () => broker.readBoundWindowsControlV2Snapshot(bound.value)))
        .toMatchObject({ ok: false, code: 'origin_disconnected' });
      expect(windowsTurn.run(badOrigin, () => broker.validateWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' })))
        .toMatchObject({ ok: false, code: 'origin_disconnected' });
      expect(windowsTurn.run(badOrigin, () => broker.precheckWindowsShowDataV2(bound.value, { topic: 'steps', period: 'today' })))
        .toMatchObject({ ok: false, code: 'origin_disconnected' });
      expect(windowsTurn.run(badOrigin, () => broker.validateWindowsShowDataV2(bound.value, { topic: 'steps', period: 'today' })))
        .toMatchObject({ ok: false, code: 'origin_disconnected' });
      await expect(windowsTurn.run(badOrigin, () =>
        broker.dispatchWindowsControlV2(bound.value, { revision: 'rev-1', ref: 'btn-sync', action: 'activate' }, new AbortController().signal),
      )).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'origin_disconnected' });
      await expect(windowsTurn.run(badOrigin, () =>
        broker.dispatchWindowsShowDataV2(bound.value, { topic: 'steps', period: 'today' }, new AbortController().signal),
      )).rejects.toMatchObject({ name: 'WindowsV2Refusal', v2Code: 'origin_disconnected' });
    }
    expect(sent).toHaveLength(0);

    // 4. Matching 5-field origin dispatches training show-data, refuses supplied mismatched clientId on v2 ack,
    //    accepts legitimate headerless v2 ack (matching installed workspace-feed.mjs sendReceipt),
    //    and returns receipt with verified clientId, muscle, and exact wire commandDigest.
    const trainingPending = windowsTurn.run(browserOrigin, () =>
      broker.dispatchWindowsShowDataV2(
        bound.value,
        { topic: 'training', period: 'week', muscle: 'Back' },
        new AbortController().signal,
      ),
    );
    expect(sent).toHaveLength(1);
    const trainingWire = sent[0]!.command!;
    // Supplied but mismatched clientId on v2 ack is rejected without settling pending command.
    expect(broker.acknowledge(owner, conn.sessionId, trainingWire.commandId, true, undefined, undefined, undefined, undefined, randomUUID())).toEqual({ status: 'stale' });
    // Legitimate headerless receipt from verified owner + live session + matching dispatched command is accepted.
    expect(broker.acknowledge(owner, conn.sessionId, trainingWire.commandId, true)).toEqual({ status: 'accepted' });
    const trainingReceipt = await trainingPending;
    expect(trainingReceipt).toEqual({
      applied: true,
      commandId: trainingWire.commandId,
      operation: 'show-data',
      topic: 'training',
      period: 'week',
      muscle: 'Back',
      ownerId: owner,
      sessionId: conn.sessionId,
      clientId,
      commandDigest: computeWindowsV2CommandDigest(trainingWire as never),
    });

    // 5. Note and calendar free receipts include exact commandDigest without leaking notePath or availability slots.
    const privatePath = 'Personal/SECRET_JOURNAL_8821.md';
    const notePending = windowsTurn.run(browserOrigin, () =>
      broker.dispatchWindowsShowDataV2(
        bound.value,
        { topic: 'note', notePath: createTrustedWindowsNotePath(privatePath) },
        new AbortController().signal,
      ),
    );
    const noteWire = sent[1]!.command!;
    expect(broker.acknowledge(owner, conn.sessionId, noteWire.commandId, true, undefined, undefined, undefined, undefined, clientId)).toEqual({ status: 'accepted' });
    const noteReceipt = await notePending;
    expect(noteReceipt.commandDigest).toBe(computeWindowsV2CommandDigest(noteWire as never));
    expect(noteReceipt.clientId).toBe(clientId);
    expect(JSON.stringify(noteReceipt)).not.toContain(privatePath);

    const calPending = windowsTurn.run(browserOrigin, () =>
      broker.dispatchWindowsShowDataV2(
        bound.value,
        {
          topic: 'calendar',
          period: 'today',
          filter: 'free',
          availability: createTrustedCalendarAvailability(
            copenhagenDay('2026-04-18T22:00:00.000Z', '2026-04-19T22:00:00.000Z', [
              { start: '2026-04-19T13:15:00.000Z', end: '2026-04-19T14:45:00.000Z' },
            ]),
            { period: 'today', expectedTimeZone: 'Europe/Copenhagen', nowMs: defaultNowMs },
          ),
        },
        new AbortController().signal,
        { expectedTimeZone: 'Europe/Copenhagen' },
      ),
    );
    const calWire = sent[2]!.command!;
    expect(broker.acknowledge(owner, conn.sessionId, calWire.commandId, true, undefined, undefined, undefined, undefined, clientId)).toEqual({ status: 'accepted' });
    const calReceipt = await calPending;
    expect(calReceipt.commandDigest).toBe(computeWindowsV2CommandDigest(calWire as never));
    expect(JSON.stringify(calReceipt)).not.toContain('13:15');
    expect(JSON.stringify(calReceipt)).not.toContain('availability');
  });
});
