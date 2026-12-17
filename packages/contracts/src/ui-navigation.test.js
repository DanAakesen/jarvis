import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isNowSseEvent,
  isUiNavigationCancelFrame,
  isUiNavigationCapability,
  isUiNavigationCommand,
  isUiNavigationContextSnapshot,
  isUiNavigationReceipt,
  nowSseEventNames,
  uiNavigationFixtures,
} from './index.js';

test('contextual UI navigation fixtures validate against every runtime contract validator', () => {
  assert.equal(isUiNavigationCapability(uiNavigationFixtures.capability), true);
  assert.equal(isUiNavigationContextSnapshot(uiNavigationFixtures.contextSnapshot), true);
  assert.equal(isUiNavigationCommand(uiNavigationFixtures.navigateCommand), true);
  assert.equal(isUiNavigationCommand(uiNavigationFixtures.ordinalOpenCommand), true);
  assert.equal(isUiNavigationCommand(uiNavigationFixtures.filterCommand), true);
  assert.equal(isUiNavigationCommand(uiNavigationFixtures.fillDraftCommand), true);
  assert.equal(isUiNavigationCancelFrame(uiNavigationFixtures.cancelFrame), true);
  for (const receipt of Object.values(uiNavigationFixtures.receipts)) {
    assert.equal(isUiNavigationReceipt(receipt), true);
  }
});

test('contextual UI navigation rejects auto-submitting drafts, duplicate row refs, and unknown routes', () => {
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
