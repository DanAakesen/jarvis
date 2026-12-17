import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isNowSseEvent,
  isUiNavigationBindingToken,
  isUiNavigationCancelFrame,
  isUiNavigationCapability,
  isUiNavigationCommand,
  isUiNavigationContextSnapshot,
  isUiNavigationEditableField,
  isUiNavigationReceipt,
  isUiNavigationReviewedDraftRef,
  nowSseEventNames,
  uiNavigationFixtures,
  uiNavigationHeaders,
} from './index.js';

test('contextual UI navigation fixtures validate against every runtime contract validator', () => {
  assert.equal(isUiNavigationCapability(uiNavigationFixtures.capability), true);
  assert.equal(isUiNavigationContextSnapshot(uiNavigationFixtures.contextSnapshot), true);
  assert.equal(isUiNavigationCommand(uiNavigationFixtures.navigateCommand), true);
  assert.equal(isUiNavigationCommand(uiNavigationFixtures.ordinalOpenCommand), true);
  assert.equal(isUiNavigationCommand(uiNavigationFixtures.filterCommand), true);
  assert.equal(isUiNavigationCommand(uiNavigationFixtures.fillDraftCommand), true);
  assert.equal(isUiNavigationCommand(uiNavigationFixtures.undoDraftCommand), true);
  assert.equal(isUiNavigationReviewedDraftRef(uiNavigationFixtures.reviewedDraftSaveRef), true);
  assert.equal(isUiNavigationCancelFrame(uiNavigationFixtures.cancelFrame), true);
  for (const receipt of Object.values(uiNavigationFixtures.receipts)) {
    assert.equal(isUiNavigationReceipt(receipt), true);
  }
});

test('contextual UI navigation enforces editable-field allowlist, undoable stage-only drafts, and strict boundaries', () => {
  assert.equal(isUiNavigationEditableField('priority_text'), true);
  assert.equal(isUiNavigationEditableField('secret_api_key'), false);

  // fill_draft advertised without supportedEditableFields must fail.
  assert.equal(isUiNavigationCapability({
    version: 1,
    platform: 'ios',
    deviceInstanceId: 'ios-device-01',
    supportedRoutes: ['home'],
    supportedCommands: ['navigate', 'fill_draft'],
  }), false);

  // undo_draft advertised without fill_draft must fail.
  assert.equal(isUiNavigationCapability({
    version: 1,
    platform: 'ios',
    deviceInstanceId: 'ios-device-01',
    supportedRoutes: ['home'],
    supportedCommands: ['navigate', 'undo_draft'],
  }), false);

  // supportedEditableFields advertised without fill_draft must fail.
  assert.equal(isUiNavigationCapability({
    version: 1,
    platform: 'ios',
    deviceInstanceId: 'ios-device-01',
    supportedRoutes: ['home'],
    supportedCommands: ['navigate'],
    supportedEditableFields: ['priority_text'],
  }), false);

  // Non-allowlisted editable field rejected in capability, snapshot, fill_draft, undo_draft, and save ref.
  assert.equal(isUiNavigationCapability({
    ...uiNavigationFixtures.capability,
    supportedEditableFields: ['priority_text', 'arbitrary_field'],
  }), false);
  assert.equal(isUiNavigationContextSnapshot({
    ...uiNavigationFixtures.contextSnapshot,
    editableFields: ['arbitrary_field'],
  }), false);
  assert.equal(isUiNavigationCommand({
    ...uiNavigationFixtures.fillDraftCommand,
    draft: { ...uiNavigationFixtures.fillDraftCommand.draft, field: 'arbitrary_field' },
  }), false);
  assert.equal(isUiNavigationReviewedDraftRef({
    ...uiNavigationFixtures.reviewedDraftSaveRef,
    field: 'arbitrary_field',
  }), false);

  // Raw draft text is forbidden inside context snapshots.
  assert.equal(isUiNavigationContextSnapshot({
    ...uiNavigationFixtures.contextSnapshot,
    draftState: { ...uiNavigationFixtures.contextSnapshot.draftState, text: 'secret draft body' },
  }), false);

  // Auto-save/submit/overwrite/non-undoable drafts are forbidden.
  assert.equal(isUiNavigationCommand({
    ...uiNavigationFixtures.navigateCommand,
    route: 'settings.secret',
  }), false);
  assert.equal(isUiNavigationCommand({
    ...uiNavigationFixtures.fillDraftCommand,
    draft: { ...uiNavigationFixtures.fillDraftCommand.draft, mode: 'submit' },
  }), false);
  assert.equal(isUiNavigationCommand({
    ...uiNavigationFixtures.fillDraftCommand,
    draft: { ...uiNavigationFixtures.fillDraftCommand.draft, preserveUnsavedEdits: false },
  }), false);
  assert.equal(isUiNavigationCommand({
    ...uiNavigationFixtures.fillDraftCommand,
    draft: { ...uiNavigationFixtures.fillDraftCommand.draft, undoable: false },
  }), false);
  assert.equal(isUiNavigationCommand({
    ...uiNavigationFixtures.fillDraftCommand,
    draft: { ...uiNavigationFixtures.fillDraftCommand.draft, autoSave: true },
  }), false);

  // Receipt must never claim saved: true.
  assert.equal(isUiNavigationReceipt({
    ...uiNavigationFixtures.receipts.draftFilled,
    saved: true,
  }), false);

  assert.equal(isUiNavigationContextSnapshot({
    ...uiNavigationFixtures.contextSnapshot,
    rowRefs: [
      { ref: 'dup', ordinal: 1, hint: 'First' },
      { ref: 'dup', ordinal: 2, hint: 'Second' },
    ],
  }), false);
  assert.equal(isUiNavigationCapability({
    ...uiNavigationFixtures.capability,
    version: 2,
  }), false);
});

test('ui-navigation SSE frames are recognized by isNowSseEvent without changing legacy events', () => {
  assert.ok(nowSseEventNames.includes('ui-navigation-command'));
  assert.ok(nowSseEventNames.includes('ui-navigation-cancel'));
  assert.equal(isNowSseEvent({ event: 'ui-navigation-command', data: uiNavigationFixtures.navigateCommand }), true);
  assert.equal(isNowSseEvent({ event: 'ui-navigation-cancel', data: uiNavigationFixtures.cancelFrame }), true);
  assert.equal(isNowSseEvent({ event: 'ui-navigation-command', data: { bad: true } }), false);
});

test('ui-navigation binding tokens, headers, and foreground context validate strictly', () => {
  assert.equal(uiNavigationHeaders.binding, 'x-jarvis-ui-binding');
  assert.equal(uiNavigationHeaders.device, 'x-jarvis-ui-device');
  assert.equal(uiNavigationHeaders.session, 'x-jarvis-ui-session');
  assert.equal(isUiNavigationBindingToken('uibind_abcdefghijklmnopqrstuvwxyz012345'), true);
  assert.equal(isUiNavigationBindingToken('uibind_short'), false);
  assert.equal(isUiNavigationBindingToken('not_a_binding_token_12345678901234567890'), false);
  assert.equal(isUiNavigationContextSnapshot({ ...uiNavigationFixtures.contextSnapshot, foreground: true }), true);
  assert.equal(isUiNavigationContextSnapshot({ ...uiNavigationFixtures.contextSnapshot, foreground: false }), true);
  assert.equal(isUiNavigationContextSnapshot({ ...uiNavigationFixtures.contextSnapshot, foreground: 'yes' }), false);
});
