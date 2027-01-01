import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  isChatBlock,
  isNowSseEvent,
  isWorkspaceCalendarAvailability,
  isWorkspaceCommand,
  isWorkspaceControlContext,
  isWorkspaceControlText,
  isWorkspaceModelCommand,
  isWorkspaceNotePath,
  isWorkspaceSnapshot,
  nowSseEventNames,
  workspaceCommandProblems,
  workspaceCommandSchema,
  workspaceControlContextSchema,
  workspaceWireCommandProblems,
} from './index.js';

test('a Messages draft is a phone wire command, never a generic model or broadcast action', () => {
  const command = { commandId: 'draft-1', operation: 'message-draft', target: 'phone', recipient: 'Alex',
    body: 'I’ll be ten minutes late.', messageId: '4', sessionId: '7' };
  assert.ok(isWorkspaceCommand(command));
  assert.ok(isWorkspaceCommand({ ...command, grantId: 'call-1' }));
  assert.equal(isWorkspaceModelCommand(command), false);
  const { recipient, body, ...base } = command;
  const approval = { ...base, revision: '8772eb99-537e-4311-bf21-78c18a93556a', action: 'approve' };
  assert.ok(isWorkspaceCommand(approval));
  assert.ok(isWorkspaceCommand({ ...approval, action: 'cancel' }));
  assert.ok(isWorkspaceCommand({ ...approval, action: 'revise', body }));
  assert.ok(isWorkspaceCommand({ ...approval, action: 'revise', recipient }));
  for (const change of [{ revision: 'current' }, { action: 'send' }, { action: 'revise' }, { recipient }, { body }]) {
    assert.equal(isWorkspaceCommand({ ...approval, ...change }), false);
  }
  for (const change of [{ target: 'all' }, { target: 'desktop' }, { body: ' ' }, { grantId: '' }, { send: true }]) {
    assert.equal(isWorkspaceCommand({ ...command, ...change }), false);
  }
  for (const kind of ['phone', 'desktop', 'tablet']) {
    assert.equal(isWorkspaceSnapshot({ windows: [], contextPanelOpen: false, device: { kind, messageDraft: true } }), kind === 'phone');
  }
});

test('nullable chart readings and forecast references stop at the model input boundary', () => {
  const command = data => ({ commandId: 'live', operation: 'create', viewId: 'plot', view: {
    version: 1, title: 'Temperatur', renderer: 'chart', source: { id: 'now', status: 'partial' }, data,
  } });
  const chart = y => ({ kind: 'line', series: [{ name: '°C', points: [{ x: '04:00', y }] }] });
  for (const data of [chart(null), { forecastId: '12345678-1234-4567-8123-456789012345' }]) {
    assert.ok(isWorkspaceModelCommand(command(data)));
    assert.deepEqual(workspaceCommandProblems(command(data)), []);
    assert.equal(isWorkspaceCommand(command(data)), false);
    assert.ok(workspaceWireCommandProblems(command(data)).length);
  }
  for (const data of [chart(undefined), chart(false), chart('0'), chart(Infinity), { forecastId: 'old' }]) {
    assert.equal(isWorkspaceModelCommand(command(data)), false);
  }
  assert.ok(isWorkspaceCommand(command(chart(0))));
});

test('only a phone can advertise and receive a direct current-location lookup', () => {
  const command = { commandId: 'live-fix', operation: 'current-location', target: 'phone' };
  assert.ok(isWorkspaceCommand(command));
  assert.equal(isWorkspaceCommand({ ...command, target: 'all' }), false);
  assert.equal(isWorkspaceCommand({ ...command, latitude: 56 }), false);
  assert.equal(workspaceCommandSchema.properties.operation.enum.includes('current-location'), false);
  for (const kind of ['phone', 'desktop', 'tablet']) {
    const snapshot = { windows: [], contextPanelOpen: false, device: { kind, preciseLocation: true } };
    assert.equal(isWorkspaceSnapshot(snapshot), kind === 'phone');
  }
});

test('the schema the model reads offers only actions and values that some command accepts', () => {
  const { action, value } = workspaceCommandSchema.properties;
  const accepted = (command) => isWorkspaceCommand({ commandId: 'offered', ...command });
  for (const name of action.enum) {
    const commands = [
      { operation: 'conversation', action: name },
      { operation: 'voice-window', action: name },
      { operation: 'context-panel', action: name },
      { operation: 'control', revision: 'r1', ref: 'a', action: name },
      ...value.enum.map((given) => ({ operation: 'session', action: name, value: given })),
    ];
    assert.ok(commands.some(accepted), `the schema offers action ${name}, but no command accepts it`);
  }
  for (const name of value.enum) {
    assert.ok(['voice', 'camera'].some((action) => accepted({ operation: 'session', action, value: name })),
      `the schema offers value ${name}, but no session command accepts it`);
  }
});

test('relative Voice window commands accept only a phone and a supported action', () => {
  const base = { commandId: 'step', operation: 'voice-window' };
  for (const action of ['previous', 'next', 'close']) {
    assert.ok(isWorkspaceCommand({ ...base, action }));
    assert.ok(isWorkspaceCommand({ ...base, action, target: 'phone' }));
    assert.deepEqual(workspaceCommandProblems({ ...base, action }), []);
  }
  assert.equal(isWorkspaceCommand({ ...base, action: 'next', target: 'all' }), false);
  assert.equal(isWorkspaceCommand({ ...base, action: 'end' }), false);
  assert.equal(isWorkspaceCommand({ ...base, action: 'next', viewId: 'other' }), false);
});

test('a session command other than ending the voice session or setting the camera is refused and names the supported actions', () => {
  const command = { commandId: 'session-language', operation: 'session', action: 'language', value: 'en' };
  assert.equal(isWorkspaceCommand(command), false);
  assert.deepEqual(workspaceCommandProblems(command), [{ path: 'action', problem: 'must be voice or camera' }]);
});

test('the supported session commands have no problems', () => {
  for (const command of [
    { commandId: 'session-voice', operation: 'session', action: 'voice', value: 'end' },
    { commandId: 'session-camera', operation: 'session', action: 'camera', value: 'off' },
  ]) {
    assert.equal(isWorkspaceCommand(command), true);
    assert.deepEqual(workspaceCommandProblems(command), []);
  }
});

test('a control context is optional, bounded and lists only open, select or resume per advertised ref', () => {
  const base = { windows: [], contextPanelOpen: false, device: { kind: 'desktop' } };
  const context = {
    revision: 'r-7', surface: 'tasks',
    targets: [{ ref: 't1', label: 'Pay rent', actions: ['open', 'select'] }, { ref: 't2', label: 'Work', actions: ['select'] }],
    recent: [{ ref: 'n1', label: 'Edited note: Trip plan', actions: ['resume'] }],
  };
  assert.ok(isWorkspaceSnapshot(base));
  assert.ok(isWorkspaceSnapshot({ ...base, controlContext: context }));
  assert.ok(isWorkspaceSnapshot({ ...base, controlContext: { ...context, targets: [], recent: [] } }));
  const invalid = [
    { ...context, revision: 'r 7' },
    { ...context, surface: 'Tasks' },
    { ...context, recent: undefined },
    { ...context, extra: true },
    { ...context, targets: [{ ref: 't1', label: 'Pay rent', actions: ['delete'] }] },
    { ...context, targets: [{ ref: 't1', label: 'Pay rent', actions: [] }] },
    { ...context, targets: [{ ref: 't1', label: 'Pay rent', actions: ['open', 'open'] }] },
    { ...context, targets: [{ ref: 't1', label: ' ', actions: ['open'] }] },
    { ...context, targets: [{ ref: 't1', label: 'a\u0007b', actions: ['open'] }] },
    { ...context, targets: [{ ref: 't1', label: 'A', actions: ['open'], body: 'x' }] },
    { ...context, targets: [{ ref: 't1', label: 'A', actions: ['open'] }, { ref: 't1', label: 'B', actions: ['open'] }] },
    { ...context, targets: Array.from({ length: 41 }, (_, index) => ({ ref: `t${index}`, label: 'A', actions: ['open'] })) },
    { ...context, recent: Array.from({ length: 11 }, (_, index) => ({ ref: `n${index}`, label: 'A', actions: ['resume'] })) },
  ];
  for (const controlContext of invalid) assert.equal(isWorkspaceSnapshot({ ...base, controlContext }), false);
});

test('a control command carries exactly a revision, a ref and a supported action', () => {
  const command = { commandId: 'c1', operation: 'control', revision: 'r-7', ref: 't1', action: 'open' };
  for (const action of ['open', 'select', 'resume']) {
    assert.ok(isWorkspaceCommand({ ...command, action }));
    assert.deepEqual(workspaceCommandProblems({ ...command, action }), []);
  }
  assert.ok(isWorkspaceCommand({ ...command, target: 'desktop' }));
  assert.equal(isWorkspaceCommand({ ...command, action: 'close' }), false);
  assert.equal(isWorkspaceCommand({ ...command, ref: undefined }), false);
  assert.equal(isWorkspaceCommand({ ...command, viewId: 'v1' }), false);
  assert.match(workspaceCommandProblems({ ...command, revision: 'bad revision' })[0].problem, /current controlContext/);
});

test('settings_changed is a valid /now/events SSE event with empty data only', () => {
  assert.ok(nowSseEventNames.includes('settings_changed'));
  assert.equal(isNowSseEvent({ event: 'settings_changed', data: {} }), true);
  assert.equal(isNowSseEvent({ event: 'settings_changed', data: { scope: 'models' } }), false);
  assert.equal(isNowSseEvent({ event: 'settings_changed', data: { deployment: 'gpt-6-luna' } }), false);
  assert.equal(isNowSseEvent({ event: 'settings_changed', data: null }), false);
  assert.equal(isNowSseEvent({ event: 'settings_changed', data: [] }), false);
});

test('workspace-ready validates real Windows, v1, non-Windows envelopes and rejects invalid or unknown fields', () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const trustedBlobHost = 'jarvisblobs.blob.core.windows.net';

  const valid = [
    // Non-Windows (browser / iPhone)
    { sessionId },
    { sessionId, trustedBlobHost },
    // Real v2 Windows envelopes from core/now.ts (with/without pcHost, voice tab true/false, blob host)
    { sessionId, windowsControlVersion: 2, windowsTurnOrigin: true, windowsVoiceTab: false },
    { sessionId, windowsControlVersion: 2, windowsTurnOrigin: true, windowsVoiceTab: true },
    { sessionId, windowsControlVersion: 2, windowsTurnOrigin: true, windowsVoiceTab: false, pcHost: true },
    { sessionId, windowsControlVersion: 2, windowsTurnOrigin: true, windowsVoiceTab: true, pcHost: true, trustedBlobHost },
    // v1 Windows envelopes (no windowsControlVersion)
    { sessionId, windowsTurnOrigin: true, windowsVoiceTab: false },
    { sessionId, windowsTurnOrigin: true, windowsVoiceTab: true, pcHost: true },
    { sessionId, windowsControlVersion: 2 },
    // A client that asked for the saved-history identity of html-app windows
    { sessionId, htmlDelivery: true },
    { sessionId, windowsControlVersion: 2, windowsTurnOrigin: true, windowsVoiceTab: true, pcHost: true, trustedBlobHost, htmlDelivery: true },
  ];
  for (const data of valid) {
    assert.equal(isNowSseEvent({ event: 'workspace-ready', data }), true, `expected valid workspace-ready: ${JSON.stringify(data)}`);
  }

  const invalid = [
    {},
    { sessionId: '' },
    { sessionId: 42 },
    { sessionId, windowsControlVersion: 1 },
    { sessionId, windowsControlVersion: 3 },
    { sessionId, windowsControlVersion: '2' },
    { sessionId, windowsControlVersion: true },
    { sessionId, windowsControlVersion: null },
    { sessionId, windowsTurnOrigin: false },
    { sessionId, windowsTurnOrigin: 'true' },
    { sessionId, windowsTurnOrigin: 1 },
    { sessionId, windowsTurnOrigin: null },
    { sessionId, windowsVoiceTab: 'true' },
    { sessionId, windowsVoiceTab: 1 },
    { sessionId, windowsVoiceTab: null },
    { sessionId, pcHost: false },
    { sessionId, pcHost: 'true' },
    { sessionId, pcHost: 1 },
    { sessionId, pcHost: null },
    { sessionId, htmlDelivery: false },
    { sessionId, htmlDelivery: 'true' },
    { sessionId, htmlDelivery: 1 },
    { sessionId, trustedBlobHost: '' },
    { sessionId, trustedBlobHost: 123 },
    { sessionId, trustedBlobHost: null },
    { sessionId, extra: true },
    { sessionId, windowsControlVersion: 2, windowsTurnOrigin: true, windowsVoiceTab: false, desktopHost: true },
  ];
  for (const data of invalid) {
    assert.equal(isNowSseEvent({ event: 'workspace-ready', data }), false, `expected invalid workspace-ready: ${JSON.stringify(data)}`);
  }
});

test('a live html-app window frame carries a delivery identity only for create or update of an html-app', () => {
  const artifactId = '3b6f0a52-8c1d-4e5a-9f0b-2a6d9e4b1c07';
  const view = {
    version: 1, title: 'Report', renderer: 'html-app',
    source: { id: 'html_generation', status: 'complete', updatedAt: '2026-11-18T09:30:00.000Z' },
    data: { artifactId }, actions: [],
  };
  const command = { commandId: 'b8f3a1d2-6c4e-4f70-9a15-3d2e8c7b0f64', operation: 'create', viewId: `html-${artifactId.replaceAll('-', '')}`, view };
  const delivery = { id: '4f6a2b1c-9d3e-4a58-8b07-1c5e7d9a3f20', artifactVersion: 2 };
  const frame = (data) => ({ event: 'workspace-command', data });
  const expiresAt = 1_800_000_000_000;

  // The legacy frame is exactly the command and its expiry, and still validates.
  assert.equal(isNowSseEvent(frame({ command, expiresAt })), true);
  assert.equal(isNowSseEvent(frame({ command, expiresAt, delivery })), true);
  assert.equal(isNowSseEvent(frame({ command: { ...command, operation: 'update' }, expiresAt, delivery })), true);

  const invalid = [
    { command, expiresAt, delivery: { ...delivery, extra: 1 } },
    { command, expiresAt, delivery: { id: delivery.id } },
    { command, expiresAt, delivery: { artifactVersion: 2 } },
    { command, expiresAt, delivery: { ...delivery, id: 'html-3b6f0a528c1d4e5a9f0b2a6d9e4b1c07' } },
    { command, expiresAt, delivery: { ...delivery, id: '4f6a2b1c-9d3e-1a58-8b07-1c5e7d9a3f20' } },
    { command, expiresAt, delivery: { ...delivery, artifactVersion: 0 } },
    { command, expiresAt, delivery: { ...delivery, artifactVersion: 1.5 } },
    { command, expiresAt, delivery: { ...delivery, artifactVersion: 2147483648 } },
    { command, expiresAt, delivery: { ...delivery, artifactVersion: '2' } },
    { command, expiresAt, delivery: null },
    { command, expiresAt, delivery, other: true },
    { command, delivery },
    { expiresAt, delivery },
    // Nothing but an html-app create or update has an identity.
    { command: { ...command, view: { ...view, renderer: 'status', data: {} } }, expiresAt, delivery },
    { command: { commandId: 'step', operation: 'voice-window', action: 'next' }, expiresAt, delivery },
  ];
  for (const data of invalid) assert.equal(isNowSseEvent(frame(data)), false, `expected invalid frame: ${JSON.stringify(data)}`);
});

test('the shared html delivery fixture is accepted by the contract and joins each live frame to its saved block', () => {
  const fixture = JSON.parse(readFileSync(new URL('./html-delivery.fixtures.json', import.meta.url), 'utf8'));
  assert.equal(isNowSseEvent({ event: 'workspace-ready', data: fixture.ready.legacy }), true);
  assert.equal(isNowSseEvent({ event: 'workspace-ready', data: fixture.ready.negotiated }), true);
  const ids = new Set();
  const rows = new Set();
  for (const { name, deliveryId, rowKey, artifactVersion, negotiatedFrame, legacyFrame, historyBlock } of fixture.deliveries) {
    assert.equal(isNowSseEvent({ event: 'workspace-command', data: negotiatedFrame }), true, name);
    assert.equal(isNowSseEvent({ event: 'workspace-command', data: legacyFrame }), true, name);
    assert.deepEqual(Object.keys(legacyFrame).sort(), ['command', 'expiresAt'], name);
    assert.deepEqual(negotiatedFrame.command, legacyFrame.command, name);
    assert.deepEqual(negotiatedFrame.delivery, { id: deliveryId, artifactVersion }, name);
    assert.equal(isChatBlock(historyBlock), true, name);
    assert.equal(historyBlock.id, negotiatedFrame.delivery.id, name);
    assert.equal(historyBlock.artifactVersion, artifactVersion, name);
    assert.equal(historyBlock.data.view.data.artifactId, negotiatedFrame.command.view.data.artifactId, name);
    ids.add(deliveryId);
    rows.add(rowKey);
  }
  // Four deliveries, four identities and four rows, including a later turn at the same version and a reused window.
  assert.equal(ids.size, fixture.deliveries.length);
  assert.equal(rows.size, fixture.deliveries.length);
  // An older saved row has no version and no identity of its own: it stays a valid block that a client opens as it always did.
  assert.equal(isChatBlock(fixture.legacyHistoryBlock), true);
  assert.equal('artifactVersion' in fixture.legacyHistoryBlock, false);
});

test('v1 controlContext rejects version, extended actions, checked and showData', () => {
  const v1 = {
    revision: 'r-1', surface: 'tasks',
    targets: [{ ref: 't1', label: 'Pay rent', actions: ['open', 'select', 'resume'] }],
    recent: [],
  };
  assert.ok(isWorkspaceControlContext(v1));
  const invalid = [
    { ...v1, version: 1 },
    { ...v1, version: '2' },
    { ...v1, version: undefined },
    { ...v1, showData: [{ topic: 'steps' }] },
    { ...v1, showData: [] },
    { ...v1, targets: [{ ref: 't1', label: 'A', actions: ['activate'] }] },
    { ...v1, targets: [{ ref: 't1', label: 'A', actions: ['open'], checked: false }] },
    { ...v1, targets: [{ ref: 't1', label: 'A', actions: ['enable', 'disable'], checked: true }] },
  ];
  for (const context of invalid) assert.equal(isWorkspaceControlContext(context), false);
});

test('v2 controlContext validates toggles, action bounds, empty targets and bounded showData capabilities', () => {
  const base = { windows: [], contextPanelOpen: false, device: { kind: 'desktop' } };
  const validV2 = {
    version: 2,
    revision: 'r-20',
    surface: 'notes',
    targets: [
      { ref: 'tg1', label: 'Dark mode', actions: ['enable', 'disable'], checked: true },
      { ref: 'tg2', label: 'Compact', actions: ['disable', 'enable'], checked: false },
      {
        ref: 'draft', label: 'Trip plan',
        actions: ['open', 'select', 'resume', 'activate', 'append', 'replace', 'save', 'grow'],
      },
    ],
    recent: [{ ref: 'w1', label: 'Steps widget', actions: ['shrink', 'move-before', 'move-after', 'save'] }],
    showData: [
      { topic: 'steps', periods: ['today', 'week', 'month'] },
      { topic: 'sleep', periods: ['week', 'month', 'last_month'] },
      { topic: 'training', periods: ['week', 'month', 'last_month'], muscle: true },
      { topic: 'tasks', periods: ['today', 'tomorrow'], scopes: ['work', 'personal', 'all'], filters: ['overdue'] },
      { topic: 'calendar', periods: ['today', 'tomorrow', 'week', 'month', 'last_month'], filters: ['free'] },
      { topic: 'usage', periods: ['week', 'month', 'last_month'] },
      { topic: 'note' },
    ],
  };
  assert.ok(isWorkspaceSnapshot({ ...base, controlContext: validV2 }));
  assert.ok(isWorkspaceSnapshot({ ...base, controlContext: { version: 2, revision: 'r-21', surface: 'home', targets: [], recent: [] } }));
  assert.ok(isWorkspaceSnapshot({ ...base, controlContext: { version: 2, revision: 'r-22', surface: 'home', targets: [], recent: [], showData: [] } }));
  assert.equal(workspaceControlContextSchema.properties.version.const, 2);

  const invalid = [
    // Mismatched toggles and checked rules
    { ...validV2, targets: [{ ref: 'tg1', label: 'A', actions: ['enable'] }] },
    { ...validV2, targets: [{ ref: 'tg1', label: 'A', actions: ['enable'], checked: true }] },
    { ...validV2, targets: [{ ref: 'tg1', label: 'A', actions: ['disable'], checked: false }] },
    { ...validV2, targets: [{ ref: 'tg1', label: 'A', actions: ['enable', 'disable'] }] },
    { ...validV2, targets: [{ ref: 'tg1', label: 'A', actions: ['enable', 'disable'], checked: 'true' }] },
    { ...validV2, targets: [{ ref: 'a1', label: 'A', actions: ['activate'], checked: false }] },
    { ...validV2, recent: [{ ref: 'a1', label: 'A', actions: ['resume'], checked: true }] },
    // More than 8 actions or duplicate actions
    {
      ...validV2,
      targets: [{
        ref: 'x1', label: 'Too many',
        actions: ['open', 'select', 'resume', 'activate', 'append', 'replace', 'save', 'grow', 'shrink'],
      }],
    },
    { ...validV2, targets: [{ ref: 'x1', label: 'Dup', actions: ['save', 'save'] }] },
    // Malformed, out-of-topic-period, or duplicate showData capabilities
    { ...validV2, showData: [{ topic: 'steps' }, { topic: 'steps' }] },
    { ...validV2, showData: [{ topic: 'steps', periods: [] }] },
    { ...validV2, showData: [{ topic: 'steps', periods: ['today', 'today'] }] },
    { ...validV2, showData: [{ topic: 'steps', periods: ['year'] }] },
    { ...validV2, showData: [{ topic: 'steps', periods: ['tomorrow'] }] },
    { ...validV2, showData: [{ topic: 'steps', periods: ['last_month'] }] },
    { ...validV2, showData: [{ topic: 'sleep', periods: ['today'] }] },
    { ...validV2, showData: [{ topic: 'sleep', periods: ['tomorrow'] }] },
    { ...validV2, showData: [{ topic: 'training', periods: ['today'] }] },
    { ...validV2, showData: [{ topic: 'training', periods: ['tomorrow'] }] },
    { ...validV2, showData: [{ topic: 'usage', periods: ['today'] }] },
    { ...validV2, showData: [{ topic: 'usage', periods: ['tomorrow'] }] },
    { ...validV2, showData: [{ topic: 'tasks', periods: ['week'] }] },
    { ...validV2, showData: [{ topic: 'tasks', periods: ['month'] }] },
    { ...validV2, showData: [{ topic: 'tasks', periods: ['last_month'] }] },
    { ...validV2, showData: [{ topic: 'steps', muscle: true }] },
    { ...validV2, showData: [{ topic: 'steps', scopes: ['work'] }] },
    { ...validV2, showData: [{ topic: 'steps', filters: ['overdue'] }] },
    { ...validV2, showData: [{ topic: 'training', muscle: false }] },
    { ...validV2, showData: [{ topic: 'training', muscle: 'chest' }] },
    { ...validV2, showData: [{ topic: 'tasks', scopes: [] }] },
    { ...validV2, showData: [{ topic: 'tasks', scopes: ['work', 'work'] }] },
    { ...validV2, showData: [{ topic: 'tasks', filters: ['free'] }] },
    { ...validV2, showData: [{ topic: 'calendar', filters: ['overdue'] }] },
    { ...validV2, showData: [{ topic: 'calendar', scopes: ['all'] }] },
    { ...validV2, showData: [{ topic: 'note', periods: ['today'] }] },
    { ...validV2, showData: [{ topic: 'note', muscle: true }] },
    { ...validV2, showData: [{ topic: 'note', notePath: 'Personal/A.md' }] },
    { ...validV2, showData: [{ topic: 'unknown' }] },
    { ...validV2, showData: 'steps' },
    { ...validV2, extra: true },
  ];
  for (const controlContext of invalid) assert.equal(isWorkspaceSnapshot({ ...base, controlContext }), false);
});

test('v2 control commands enforce action params, exact text/match bounds, distinct relativeRef and desktop-only target', () => {
  const base = { commandId: 'c2', operation: 'control', revision: 'r-20', ref: 'item-1' };
  const valid = [
    { ...base, action: 'activate' },
    { ...base, action: 'enable', target: 'desktop' },
    { ...base, action: 'disable' },
    { ...base, action: 'save' },
    { ...base, action: 'grow' },
    { ...base, action: 'shrink' },
    { ...base, action: 'append', text: '  line 1\r\n\tline 2\n' },
    { ...base, action: 'append', text: 'a'.repeat(4000) },
    { ...base, action: 'replace', match: 'old\ttext', text: 'new\ntext', target: 'desktop' },
    { ...base, action: 'move-before', relativeRef: 'item-2' },
    { ...base, action: 'move-after', relativeRef: 'item-2', target: 'desktop' },
  ];
  for (const command of valid) {
    assert.ok(isWorkspaceCommand(command));
    assert.equal(isWorkspaceModelCommand(command), false);
    assert.deepEqual(workspaceWireCommandProblems(command), []);
  }

  const invalid = [
    // Target restrictions for extended control actions
    { ...base, action: 'activate', target: 'active' },
    { ...base, action: 'enable', target: 'phone' },
    { ...base, action: 'append', text: 'hi', target: 'all' },
    // Missing or mismatched params
    { ...base, action: 'append' },
    { ...base, action: 'append', text: 'hi', match: 'x' },
    { ...base, action: 'replace', text: 'hi' },
    { ...base, action: 'replace', match: 'old' },
    { ...base, action: 'replace', match: 'old', text: 'new', relativeRef: 'item-2' },
    { ...base, action: 'activate', text: 'hi' },
    { ...base, action: 'open', text: 'hi' },
    { ...base, action: 'move-before' },
    { ...base, action: 'move-before', relativeRef: 'item-1' },
    { ...base, action: 'move-after', relativeRef: 'bad ref' },
    { ...base, action: 'grow', relativeRef: 'item-2' },
    // Text/match bounds and control characters
    { ...base, action: 'append', text: '' },
    { ...base, action: 'append', text: '  \t\r\n ' },
    { ...base, action: 'append', text: 'a'.repeat(4001) },
    { ...base, action: 'append', text: '😀'.repeat(2001) },
    { ...base, action: 'append', text: 'a\u0000b' },
    { ...base, action: 'append', text: 'a\u000bb' },
    { ...base, action: 'append', text: 'a\u007fb' },
    { ...base, action: 'replace', match: 'a\u001bb', text: 'ok' },
  ];
  for (const command of invalid) {
    assert.equal(isWorkspaceCommand(command), false);
    assert.equal(isWorkspaceModelCommand(command), false);
    const problems = workspaceWireCommandProblems(command);
    assert.ok(problems.length > 0, `expected diagnostic for invalid control command ${JSON.stringify(command)}`);
  }

  // Wire diagnostics never echo sensitive text, match or untrusted action values
  const secret = 'PRIVATE_DRAFT_SECRET_991';
  const badText = workspaceWireCommandProblems({ ...base, action: 'append', text: `${secret}\u0007` });
  assert.ok(badText.length > 0);
  assert.equal(JSON.stringify(badText).includes(secret), false);
  const badAction = workspaceWireCommandProblems({ ...base, action: secret, viewId: 'v1' });
  assert.equal(JSON.stringify(badAction).includes(secret), false);
  assert.ok(isWorkspaceControlText('😀'.repeat(2000)));
  assert.equal(isWorkspaceControlText('😀'.repeat(2001)), false);
});

test('show-data validates topic-specific options, strict NFC notePath, desktop-only target and stays out of v1 tool schema', () => {
  // Keep show-data out of workspaceCommandSchema in Phase 1 so it cannot bypass origin on the existing backend.
  assert.equal(workspaceCommandSchema.properties.operation.enum.includes('show-data'), false);
  // Preserve legacy show(viewId).
  assert.ok(isWorkspaceCommand({ commandId: 'legacy-show', operation: 'show', viewId: 'mainView' }));
  assert.ok(isWorkspaceModelCommand({ commandId: 'legacy-show', operation: 'show', viewId: 'mainView' }));

  const base = { commandId: 'sd-1', operation: 'show-data' };
  const valid = [
    { ...base, topic: 'steps' },
    { ...base, topic: 'steps', period: 'today', target: 'desktop' },
    { ...base, topic: 'steps', period: 'week' },
    { ...base, topic: 'steps', period: 'month' },
    { ...base, topic: 'sleep', period: 'week' },
    { ...base, topic: 'sleep', period: 'month' },
    { ...base, topic: 'sleep', period: 'last_month' },
    { ...base, topic: 'usage', period: 'week' },
    { ...base, topic: 'usage', period: 'month' },
    { ...base, topic: 'usage', period: 'last_month' },
    { ...base, topic: 'training', period: 'week' },
    { ...base, topic: 'training', period: 'month', muscle: 'upper chest' },
    { ...base, topic: 'training', period: 'last_month' },
    { ...base, topic: 'tasks', period: 'today', scope: 'work' },
    { ...base, topic: 'tasks', period: 'tomorrow', scope: 'personal' },
    { ...base, topic: 'tasks', scope: 'work', filter: 'overdue' },
    { ...base, topic: 'tasks', filter: 'overdue' },
    { ...base, topic: 'calendar' },
    { ...base, topic: 'calendar', period: 'today' },
    { ...base, topic: 'calendar', period: 'tomorrow' },
    { ...base, topic: 'calendar', period: 'week' },
    { ...base, topic: 'calendar', period: 'month' },
    { ...base, topic: 'calendar', period: 'last_month' },
    { ...base, topic: 'note', notePath: 'Personal/Trip Plan.md' },
    { ...base, topic: 'note', notePath: 'Notes/caf\u00e9.MD', target: 'desktop' },
    { ...base, topic: 'note', notePath: 'Work/Meeting: Q2.md' },
    { ...base, topic: 'note', notePath: 'Personal/\u00c6r\u00f8 plan.md' },
    { ...base, topic: 'note', notePath: 'Top.md' },
    { ...base, topic: 'note', notePath: `${'a'.repeat(177)}.md` },
  ];
  for (const command of valid) {
    assert.ok(isWorkspaceCommand(command));
    assert.equal(isWorkspaceModelCommand(command), false);
    assert.deepEqual(workspaceWireCommandProblems(command), []);
  }

  const invalid = [
    { ...base },
    { ...base, topic: 'unknown' },
    { ...base, topic: 'steps', target: 'active' },
    { ...base, topic: 'steps', target: 'phone' },
    { ...base, topic: 'steps', target: 'all' },
    { ...base, topic: 'steps', period: 'year' },
    { ...base, topic: 'steps', period: 'tomorrow' },
    { ...base, topic: 'steps', period: 'last_month' },
    { ...base, topic: 'steps', muscle: 'quads' },
    { ...base, topic: 'steps', scope: 'work' },
    { ...base, topic: 'steps', filter: 'overdue' },
    { ...base, topic: 'steps', notePath: 'Personal/A.md' },
    { ...base, topic: 'sleep', period: 'today' },
    { ...base, topic: 'sleep', period: 'tomorrow' },
    { ...base, topic: 'usage', period: 'today' },
    { ...base, topic: 'usage', period: 'tomorrow' },
    { ...base, topic: 'training', period: 'today' },
    { ...base, topic: 'training', period: 'tomorrow' },
    { ...base, topic: 'training', muscle: '   ' },
    { ...base, topic: 'training', muscle: 'a'.repeat(65) },
    { ...base, topic: 'training', muscle: 'legs\narms' },
    { ...base, topic: 'tasks', period: 'week' },
    { ...base, topic: 'tasks', period: 'month' },
    { ...base, topic: 'tasks', period: 'last_month' },
    { ...base, topic: 'tasks', period: 'today', filter: 'overdue' },
    { ...base, topic: 'tasks', period: 'tomorrow', scope: 'work', filter: 'overdue' },
    { ...base, topic: 'tasks', filter: 'free' },
    { ...base, topic: 'tasks', scope: 'team' },
    { ...base, topic: 'calendar', filter: 'overdue' },
    { ...base, topic: 'calendar', scope: 'personal' },
    { ...base, topic: 'note' },
    { ...base, topic: 'note', notePath: 'Personal/A.md', period: 'today' },
    { ...base, topic: 'note', notePath: 'Personal/A.md', scope: 'all' },
    { ...base, topic: 'note', notePath: 'Personal/A.md', filter: 'overdue' },
    { ...base, topic: 'note', notePath: 'Personal/A.md', muscle: 'back' },
    { ...base, topic: 'note', notePath: 'Personal/A.md', extra: 1 },
  ];
  for (const command of invalid) {
    assert.equal(isWorkspaceCommand(command), false);
    assert.equal(isWorkspaceModelCommand(command), false);
    const problems = workspaceWireCommandProblems(command);
    assert.ok(problems.length > 0, `expected diagnostic for invalid show-data command ${JSON.stringify(command)}`);
  }

  const badPaths = [
    '',
    '.md',
    ' .md',
    '   .md',
    '\t.md',
    'Personal/ .md',
    'Personal/   .md',
    'Personal/   /note.md',
    '  /note.md',
    'Personal/note.txt',
    '/Personal/note.md',
    'Personal//note.md',
    'Personal/note.md/',
    'C:/Personal/note.md',
    'c:note.md',
    'http:foo.md',
    'https://example.com/a.md',
    'file:a.md',
    'file:///Personal/note.md',
    'mailto:user@example.com.md',
    'custom+scheme-1.0:note.md',
    ' Work/Sample.md',
    'Work/Sample.md ',
    '\tWork/Sample.md',
    'Personal\\note.md',
    './note.md',
    '../note.md',
    'Personal/../note.md',
    'Personal/./note.md',
    '.obsidian/note.md',
    'Personal/.hidden.md',
    'Notes/cafe\u0301.md', // NFD
    'Personal/note.md?raw=1',
    'Personal/note.md#heading',
    'Personal/note%201.md',
    'Personal/note\n1.md',
    'Personal/note\u007f.md',
    `${'a'.repeat(178)}.md`, // 181 chars
  ];
  for (const notePath of badPaths) {
    assert.equal(isWorkspaceNotePath(notePath), false, `expected invalid notePath: ${JSON.stringify(notePath)}`);
    assert.equal(isWorkspaceCommand({ ...base, topic: 'note', notePath }), false);
    const problems = workspaceWireCommandProblems({ ...base, topic: 'note', notePath });
    assert.ok(problems.length > 0);
    if (notePath.length > 4) {
      assert.equal(JSON.stringify(problems).includes(notePath), false);
    }
  }
});

test('show-data calendar filter:free requires today/tomorrow and strict DST-aware availability, rejecting old protocol and leaks', () => {
  // Server-only availability never appears in the model tool schema.
  assert.equal(Object.hasOwn(workspaceCommandSchema.properties, 'availability'), false);

  const normalAvailability = {
    timeZone: 'Europe/Copenhagen',
    start: '2026-12-14T23:00:00.000Z',
    end: '2026-12-15T23:00:00.000Z',
    minimumMinutes: 30,
    slots: [
      { start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T09:30:00.000Z' },
      { start: '2026-12-15T12:00:00.000Z', end: '2026-12-15T12:30:00.000Z' },
    ],
  };
  const springForward23h = {
    timeZone: 'Europe/Copenhagen',
    start: '2026-03-28T23:00:00.000Z',
    end: '2026-03-29T22:00:00.000Z',
    minimumMinutes: 15,
    slots: [],
  };
  const fallBackStartMs = Date.parse('2026-10-24T22:00:00.000Z');
  const maxSlots100 = Array.from({ length: 100 }, (_, index) => ({
    start: new Date(fallBackStartMs + index * 15 * 60_000).toISOString(),
    end: new Date(fallBackStartMs + (index + 1) * 15 * 60_000).toISOString(),
  }));
  const fallBack25h = {
    timeZone: 'Europe/Copenhagen',
    start: '2026-10-24T22:00:00.000Z',
    end: '2026-10-25T23:00:00.000Z',
    minimumMinutes: 15,
    slots: maxSlots100,
  };
  const maxMin480 = {
    timeZone: 'UTC',
    start: '2026-12-15T00:00:00.000Z',
    end: '2026-12-16T00:00:00.000Z',
    minimumMinutes: 480,
    slots: [{ start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T16:00:00.000Z' }],
  };

  const base = { commandId: 'cal-free-1', operation: 'show-data', topic: 'calendar' };
  for (const command of [
    { ...base, period: 'today', filter: 'free', availability: normalAvailability },
    { ...base, period: 'tomorrow', filter: 'free', target: 'desktop', availability: springForward23h },
    { ...base, period: 'today', filter: 'free', availability: fallBack25h },
    { ...base, period: 'tomorrow', filter: 'free', availability: maxMin480 },
  ]) {
    assert.ok(isWorkspaceCalendarAvailability(command.availability));
    assert.ok(isWorkspaceCommand(command));
    assert.equal(isWorkspaceModelCommand(command), false);
    assert.deepEqual(workspaceWireCommandProblems(command), []);
  }

  // Reject old protocol, invalid periods, non-desktop targets, and availability on any other command or snapshot.
  const invalidCommands = [
    { ...base, period: 'today', filter: 'free' }, // old protocol: missing availability
    { ...base, period: 'tomorrow', filter: 'free' },
    { ...base, filter: 'free', availability: normalAvailability }, // missing period
    { ...base, period: 'week', filter: 'free', availability: normalAvailability },
    { ...base, period: 'month', filter: 'free', availability: normalAvailability },
    { ...base, period: 'last_month', filter: 'free', availability: normalAvailability },
    { ...base, period: 'today', filter: 'free', target: 'phone', availability: normalAvailability },
    { ...base, period: 'today', filter: 'free', target: 'active', availability: normalAvailability },
    { ...base, period: 'today', availability: normalAvailability }, // ordinary calendar forbids availability
    { ...base, period: 'week', availability: normalAvailability },
    { ...base, availability: undefined },
    { commandId: 'sd-tasks', operation: 'show-data', topic: 'tasks', availability: normalAvailability },
    { commandId: 'sd-steps', operation: 'show-data', topic: 'steps', availability: normalAvailability },
    { commandId: 'ctrl-1', operation: 'control', revision: 'r1', ref: 't1', action: 'open', availability: normalAvailability },
    { commandId: 'show-1', operation: 'show', viewId: 'v1', availability: normalAvailability },
    { commandId: 'nav-1', operation: 'navigate', page: 'home', availability: normalAvailability },
    { ...base, period: 'today', filter: 'free', availability: normalAvailability, scope: 'personal' },
  ];
  for (const command of invalidCommands) {
    assert.equal(isWorkspaceCommand(command), false, `expected invalid command: ${JSON.stringify(command)}`);
    assert.equal(isWorkspaceModelCommand(command), false);
    assert.ok(workspaceWireCommandProblems(command).length > 0);
  }

  // Never accepted on controlContext or snapshot.
  assert.equal(isWorkspaceControlContext({
    version: 2, revision: 'r1', surface: 'daily', targets: [], recent: [], availability: normalAvailability,
  }), false);
  assert.equal(isWorkspaceControlContext({
    version: 2,
    revision: 'r1',
    surface: 'daily',
    targets: [],
    recent: [],
    showData: [{ topic: 'calendar', periods: ['today', 'tomorrow'], filters: ['free'], availability: normalAvailability }],
  }), false);
  assert.equal(isWorkspaceSnapshot({
    windows: [], contextPanelOpen: false, availability: normalAvailability,
  }), false);

  // Reject malformed availability variants and invented extra fields.
  const slots101 = Array.from({ length: 101 }, (_, index) => ({
    start: new Date(fallBackStartMs + index * 14 * 60_000).toISOString(),
    end: new Date(fallBackStartMs + (index + 1) * 14 * 60_000).toISOString(),
  }));
  const invalidAvailabilities = [
    null,
    {},
    { ...normalAvailability, extra: true },
    { ...normalAvailability, scope: 'personal' },
    { ...normalAvailability, timeZone: '' },
    { ...normalAvailability, timeZone: 'Invalid/Zone' },
    { ...normalAvailability, timeZone: '+01:00' },
    { ...normalAvailability, timeZone: '-05:00' },
    { ...normalAvailability, timeZone: 'UTC+1' },
    { ...normalAvailability, start: '2026-12-14T23:00:00Z' }, // missing ms
    { ...normalAvailability, start: '2026-12-15T00:00:00.000+01:00' }, // non-Z offset
    { ...normalAvailability, end: '2026-12-15T23:00:00.000z' }, // lowercase z
    { ...normalAvailability, start: '2026-02-30T00:00:00.000Z', end: '2026-03-01T00:00:00.000Z', timeZone: 'UTC' },
    { ...springForward23h, end: '2026-03-29T23:00:00.000Z' }, // naive 24h on 23h DST spring-forward day
    { ...fallBack25h, slots: [], end: '2026-10-25T22:00:00.000Z' }, // naive 24h on 25h DST fall-back day
    { ...normalAvailability, start: '2026-12-14T23:00:00.001Z' }, // off by 1ms from midnight
    { ...normalAvailability, end: '2026-12-15T22:59:59.999Z' }, // off by 1ms from next midnight
    { ...normalAvailability, end: '2026-12-16T23:00:00.000Z' }, // two days
    { ...normalAvailability, start: '2026-12-15T23:00:00.000Z', end: '2026-12-14T23:00:00.000Z' }, // reversed
    { ...normalAvailability, minimumMinutes: 14 },
    { ...normalAvailability, minimumMinutes: 481 },
    { ...normalAvailability, minimumMinutes: 30.5 },
    { ...normalAvailability, minimumMinutes: '30' },
    { ...normalAvailability, slots: 'none' },
    { ...fallBack25h, slots: slots101 },
    { ...normalAvailability, slots: [{ start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T09:00:00.000Z', title: 'Secret' }] },
    { ...normalAvailability, slots: [{ start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T09:00:00.000Z', startLocal: '09:00' }] },
    { ...normalAvailability, slots: [{ start: '2026-12-15T08:00:00Z', end: '2026-12-15T09:00:00.000Z' }] },
    { ...normalAvailability, slots: [{ start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T08:29:59.999Z' }] }, // < minimumMinutes
    { ...normalAvailability, slots: [{ start: '2026-12-14T22:59:59.999Z', end: '2026-12-15T00:00:00.000Z' }] }, // before start
    { ...normalAvailability, slots: [{ start: '2026-12-15T22:00:00.000Z', end: '2026-12-15T23:00:00.001Z' }] }, // after end
    {
      ...normalAvailability,
      slots: [
        { start: '2026-12-15T12:00:00.000Z', end: '2026-12-15T13:00:00.000Z' },
        { start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T09:00:00.000Z' },
      ], // unsorted
    },
    {
      ...normalAvailability,
      slots: [
        { start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T09:30:00.000Z' },
        { start: '2026-12-15T09:00:00.000Z', end: '2026-12-15T10:00:00.000Z' },
      ], // overlapping
    },
    {
      ...normalAvailability,
      slots: [
        { start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T09:00:00.000Z' },
        { start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T09:00:00.000Z' },
      ], // duplicate
    },
  ];
  for (const availability of invalidAvailabilities) {
    assert.equal(isWorkspaceCalendarAvailability(availability), false);
    const command = { ...base, period: 'today', filter: 'free', availability };
    assert.equal(isWorkspaceCommand(command), false);
    const problems = workspaceWireCommandProblems(command);
    assert.ok(problems.length > 0, `expected diagnostic for invalid availability: ${JSON.stringify(availability)}`);
  }

  // Wire diagnostics never leak event details, titles, IDs, unknown keys or timestamps.
  const leaked = workspaceWireCommandProblems({
    ...base,
    period: 'today',
    filter: 'free',
    availability: {
      timeZone: 'Secret/Zone_999',
      start: '2026-12-15T09:11:22.000+01:00',
      end: '2026-12-15T17:33:44.000+01:00',
      minimumMinutes: 30,
      secretEventId: 'EVT_PRIVATE_42',
      slots: [{ start: '2026-12-15T10:15:00Z', end: '2026-12-15T11:15:00Z', title: 'Private Doctor Visit' }],
    },
  });
  assert.ok(leaked.length > 0);
  const serialized = JSON.stringify(leaked);
  for (const forbidden of ['Secret/Zone_999', '09:11:22', '17:33:44', 'secretEventId', 'EVT_PRIVATE_42', 'Private Doctor Visit', '10:15:00']) {
    assert.equal(serialized.includes(forbidden), false, `diagnostic must not leak ${forbidden}`);
  }
});

test('model workspaceCommandProblems and isWorkspaceModelCommand mirror workspaceCommandSchema with zero v2 leaks', () => {
  const fabricatedAvailability = {
    timeZone: 'Europe/Copenhagen',
    start: '2026-12-14T23:00:00.000Z',
    end: '2026-12-15T23:00:00.000Z',
    minimumMinutes: 30,
    slots: [{ start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T09:30:00.000Z' }],
  };
  const forbiddenLeaks = [
    'show-data',
    'current-location',
    'apple-maps',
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
    'muscle',
    'text',
  ];

  // Exact review examples: invalid op, invalid control action, forged v2 control, and show-data with omitted/fabricated availability.
  const badOp = workspaceCommandProblems({ commandId: 'm1', operation: 'bogus' });
  assert.equal(badOp.length, 1);
  assert.equal(badOp[0].path, 'operation');

  const badControlAction = workspaceCommandProblems({
    commandId: 'm2', operation: 'control', revision: 'r1', ref: 't1', action: 'bogus',
  });
  assert.deepEqual(badControlAction, [{ path: 'action', problem: 'must be open, select or resume' }]);

  const v2Cases = [
    { commandId: 'm3', operation: 'show-data', topic: 'calendar', period: 'today', filter: 'free' },
    { commandId: 'm4', operation: 'show-data', topic: 'calendar', period: 'today', filter: 'free', availability: fabricatedAvailability },
    { commandId: 'm5', operation: 'show-data', topic: 'steps', period: 'today' },
    { commandId: 'm6', operation: 'show-data', topic: 'note', notePath: 'Personal/Plan.md' },
    { commandId: 'm7', operation: 'control', revision: 'r1', ref: 't1', action: 'activate' },
    { commandId: 'm8', operation: 'control', revision: 'r1', ref: 't1', action: 'enable', target: 'phone' },
    { commandId: 'm9', operation: 'control', revision: 'r1', ref: 't1', action: 'append', text: 'injected' },
    { commandId: 'm10', operation: 'control', revision: 'r1', ref: 't1', action: 'replace', match: 'a', text: 'b' },
    { commandId: 'm11', operation: 'control', revision: 'r1', ref: 't1', action: 'move-before', relativeRef: 't2' },
    { commandId: 'm12', operation: 'control', revision: 'r1', ref: 't1', action: 'select', text: 'extra' },
    { commandId: 'm13', operation: 'control', revision: 'r1', ref: 't1', action: 'select', availability: fabricatedAvailability },
    { commandId: 'm14', operation: 'navigate', page: 'home', availability: fabricatedAvailability },
    { commandId: 'm15', operation: 'current-location', target: 'phone' },
  ];

  for (const command of v2Cases) {
    assert.equal(isWorkspaceModelCommand(command), false, `model validator must reject ${JSON.stringify(command)}`);
    const problems = workspaceCommandProblems(command);
    assert.ok(problems.length > 0, `expected model diagnostic for ${JSON.stringify(command)}`);
    const serialized = JSON.stringify(problems);
    for (const token of forbiddenLeaks) {
      const pattern = new RegExp(`(?<![a-z-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z-])`, 'i');
      assert.equal(pattern.test(serialized), false, `model diagnostic leaked ${token} for ${JSON.stringify(command)}: ${serialized}`);
    }
  }

  for (const token of forbiddenLeaks) {
    const pattern = new RegExp(`(?<![a-z-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z-])`, 'i');
    assert.equal(pattern.test(JSON.stringify(badOp)), false, `badOp leaked ${token}`);
    assert.equal(pattern.test(JSON.stringify(badControlAction)), false, `badControlAction leaked ${token}`);
  }

  // Valid model v1 control and navigate commands remain accepted with empty diagnostics.
  for (const action of ['open', 'select', 'resume']) {
    const command = { commandId: 'ok-1', operation: 'control', revision: 'r1', ref: 't1', action };
    assert.equal(isWorkspaceModelCommand(command), true);
    assert.deepEqual(workspaceCommandProblems(command), []);
  }
  assert.equal(isWorkspaceModelCommand({ commandId: 'ok-2', operation: 'navigate', page: 'home' }), true);
  assert.deepEqual(workspaceCommandProblems({ commandId: 'ok-2', operation: 'navigate', page: 'home' }), []);

  // Internal wire diagnostics still report availability when validating show-data directly.
  const wireFreeMissing = workspaceWireCommandProblems({
    commandId: 'w1', operation: 'show-data', topic: 'calendar', period: 'today', filter: 'free',
  });
  assert.ok(wireFreeMissing.some((entry) => entry.path === 'availability'));
});
