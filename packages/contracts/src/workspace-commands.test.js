import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isNowSseEvent,
  isWorkspaceCommand,
  isWorkspaceSnapshot,
  nowSseEventNames,
  workspaceCommandProblems,
  workspaceCommandSchema,
} from './index.js';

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

