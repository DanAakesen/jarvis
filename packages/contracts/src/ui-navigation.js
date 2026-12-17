function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlChars(value, allowNewlines = false) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (allowNewlines && (code === 9 || code === 10 || code === 13)) continue;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function validIsoDateTime(value) {
  if (typeof value !== 'string' || value.length < 20 || value.length > 40) return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

export const uiNavigationProtocolVersion = 1;

export const uiNavigationHeaders = Object.freeze({
  session: 'x-jarvis-ui-session',
  device: 'x-jarvis-ui-device',
  binding: 'x-jarvis-ui-binding',
  draftRevision: 'x-jarvis-ui-draft-revision',
  targetRef: 'x-jarvis-ui-target-ref',
});

const bindingTokenPattern = /^uibind_[A-Za-z0-9_-]{24,96}$/u;

export function isUiNavigationBindingToken(value) {
  return typeof value === 'string' && bindingTokenPattern.test(value);
}

export const uiNavigationPlatforms = Object.freeze(['ios', 'windows']);

export const uiNavigationRoutes = Object.freeze([
  'home',
  'chat',
  'voice',
  'agenda',
  'calendar',
  'notes',
  'tasks',
  'health',
  'inbox',
  'factory',
  'status',
  'settings',
  'settings/voice',
  'settings/calendar',
  'settings/proactive',
  'settings/priority',
  'settings/pi-budget',
  'settings/briefings',
  'settings/x-allowance',
  'settings/factory',
  'pi/watches',
  'pi/spending',
  'pi/quiet',
  'memory/summary',
  'reminders',
  'usage/azure',
  'usage/github',
  'outreach',
]);

export const uiNavigationCommands = Object.freeze([
  'navigate',
  'back',
  'select_item',
  'open_item',
  'filter',
  'set_range',
  'sort',
  'set_view',
  'fill_draft',
  'undo_draft',
]);

export const uiNavigationEditableFields = Object.freeze([
  'priority_text',
  'note_title',
  'note_body',
  'task_title',
  'task_notes',
  'calendar_title',
  'calendar_location',
  'calendar_notes',
  'reminder_title',
  'reminder_notes',
  'outreach_feedback_note',
  'factory_merge_rules',
  'reply_draft',
]);

export const uiNavigationDraftStatuses = Object.freeze([
  'draft_filled',
  'draft_undone',
  'unchanged',
]);

export const uiNavigationDraftSaveOutcomes = Object.freeze([
  'ready_for_pi',
  'stale_revision',
  'target_mismatch',
  'duplicate_write_blocked',
  'no_staged_draft',
]);

export const uiNavigationReceiptOutcomes = Object.freeze([
  'applied',
  'stale',
  'ambiguous',
  'unsupported',
  'cancelled',
  'unverified',
]);

export const uiNavigationCancelReasons = Object.freeze([
  'barge_in',
  'manual_navigation',
  'superseded',
  'expired',
  'disconnected',
]);

export const uiNavigationLimits = Object.freeze({
  maxRowRefs: 40,
  maxHintChars: 120,
  maxDraftChars: 4000,
  maxTokenChars: 64,
  maxFilterChars: 120,
  maxDraftFields: 10,
  maxCommandTtlMs: 30_000,
});

const tokenPattern = /^[A-Za-z0-9._:-]{1,64}$/u;
const uuidOrTokenPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const revisionPattern = /^[A-Za-z0-9_-]{8,128}$/u;

function isToken(value) {
  return typeof value === 'string' && tokenPattern.test(value);
}

export function isUiNavigationEditableField(value) {
  return typeof value === 'string' && uiNavigationEditableFields.includes(value);
}

function isUniqueSubset(value, allowed, minLength = 1) {
  if (!Array.isArray(value) || value.length < minLength || value.length > allowed.length) return false;
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !allowed.includes(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

export function isUiNavigationCapability(value) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => ![
    'version', 'platform', 'deviceInstanceId', 'supportedRoutes', 'supportedCommands', 'supportedEditableFields',
  ].includes(key))) {
    return false;
  }
  if (
    value.version !== uiNavigationProtocolVersion ||
    typeof value.platform !== 'string' || !uiNavigationPlatforms.includes(value.platform) ||
    !isToken(value.deviceInstanceId) ||
    !isUniqueSubset(value.supportedRoutes, uiNavigationRoutes, 1) ||
    !isUniqueSubset(value.supportedCommands, uiNavigationCommands, 1)
  ) {
    return false;
  }
  const supportsFillDraft = value.supportedCommands.includes('fill_draft');
  const supportsUndoDraft = value.supportedCommands.includes('undo_draft');
  if (supportsUndoDraft && !supportsFillDraft) return false;
  if (supportsFillDraft) {
    if (!Object.hasOwn(value, 'supportedEditableFields')) return false;
    if (!isUniqueSubset(value.supportedEditableFields, uiNavigationEditableFields, 1)) return false;
  } else if (Object.hasOwn(value, 'supportedEditableFields')) {
    return false;
  }
  return true;
}

function isUiNavigationRowRef(value) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !['ref', 'ordinal', 'hint', 'kind'].includes(key))) return false;
  if (!isToken(value.ref)) return false;
  if (!Number.isInteger(value.ordinal) || value.ordinal < 1 || value.ordinal > uiNavigationLimits.maxRowRefs) return false;
  if (typeof value.hint !== 'string' || value.hint.length < 1 || value.hint.length > uiNavigationLimits.maxHintChars ||
      hasControlChars(value.hint) || !value.hint.trim()) return false;
  if (Object.hasOwn(value, 'kind') && (!isToken(value.kind))) return false;
  return true;
}

function isUiNavigationDraftState(value) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !['field', 'targetRef', 'revision', 'hasUnsavedEdits', 'canUndo', 'charCount'].includes(key))) {
    return false;
  }
  if (!isUiNavigationEditableField(value.field)) return false;
  if (Object.hasOwn(value, 'targetRef') && !isToken(value.targetRef)) return false;
  if (Object.hasOwn(value, 'canUndo') && typeof value.canUndo !== 'boolean') return false;
  return typeof value.revision === 'string' && revisionPattern.test(value.revision) &&
    typeof value.hasUnsavedEdits === 'boolean' &&
    Number.isInteger(value.charCount) && value.charCount >= 0 && value.charCount <= uiNavigationLimits.maxDraftChars;
}

export function isUiNavigationContextSnapshot(value) {
  if (!isObject(value)) return false;
  const allowedKeys = [
    'version', 'sessionId', 'deviceInstanceId', 'sequence', 'activeRoute', 'allowedCommands',
    'rowRefs', 'activeSelection', 'editableFields', 'draftState', 'activeFilters',
    'activeRange', 'activeSort', 'activeView', 'foreground', 'capturedAt',
  ];
  if (Object.keys(value).some((key) => !allowedKeys.includes(key))) return false;
  if (Object.hasOwn(value, 'foreground') && typeof value.foreground !== 'boolean') return false;
  if (value.version !== uiNavigationProtocolVersion) return false;
  if (typeof value.sessionId !== 'string' || !uuidOrTokenPattern.test(value.sessionId)) return false;
  if (!isToken(value.deviceInstanceId)) return false;
  if (!Number.isSafeInteger(value.sequence) || value.sequence < 0) return false;
  if (typeof value.activeRoute !== 'string' || !uiNavigationRoutes.includes(value.activeRoute)) return false;
  if (!isUniqueSubset(value.allowedCommands, uiNavigationCommands, 0)) return false;
  if (!Array.isArray(value.rowRefs) || value.rowRefs.length > uiNavigationLimits.maxRowRefs) return false;
  const refs = new Set();
  const ordinals = new Set();
  for (const row of value.rowRefs) {
    if (!isUiNavigationRowRef(row) || refs.has(row.ref) || ordinals.has(row.ordinal)) return false;
    refs.add(row.ref);
    ordinals.add(row.ordinal);
  }
  if (Object.hasOwn(value, 'activeSelection') && value.activeSelection !== null) {
    if (!isObject(value.activeSelection)) return false;
    const selKeys = Object.keys(value.activeSelection);
    if (selKeys.some((key) => key !== 'ref' && key !== 'hint')) return false;
    if (!isToken(value.activeSelection.ref)) return false;
    if (Object.hasOwn(value, 'activeSelection') && Object.hasOwn(value.activeSelection, 'hint') &&
        (typeof value.activeSelection.hint !== 'string' ||
         value.activeSelection.hint.length < 1 ||
         value.activeSelection.hint.length > uiNavigationLimits.maxHintChars ||
         hasControlChars(value.activeSelection.hint))) return false;
  }
  if (Object.hasOwn(value, 'editableFields')) {
    if (!Array.isArray(value.editableFields) || value.editableFields.length > uiNavigationLimits.maxDraftFields) return false;
    const fields = new Set();
    for (const field of value.editableFields) {
      if (!isUiNavigationEditableField(field) || fields.has(field)) return false;
      fields.add(field);
    }
  }
  if (Object.hasOwn(value, 'draftState') && value.draftState !== null && !isUiNavigationDraftState(value.draftState)) {
    return false;
  }
  if (Object.hasOwn(value, 'activeFilters')) {
    if (!Array.isArray(value.activeFilters) || value.activeFilters.length > 10) return false;
    if (!value.activeFilters.every((entry) => typeof entry === 'string' && entry.length >= 1 &&
        entry.length <= uiNavigationLimits.maxFilterChars && !hasControlChars(entry))) return false;
  }
  for (const optionalToken of ['activeRange', 'activeSort', 'activeView']) {
    if (Object.hasOwn(value, optionalToken) && value[optionalToken] !== null && !isToken(value[optionalToken])) {
      return false;
    }
  }
  return validIsoDateTime(value.capturedAt);
}

export function isUiNavigationCommand(value) {
  if (!isObject(value)) return false;
  const baseKeys = ['version', 'commandId', 'turnId', 'sessionId', 'deviceInstanceId', 'revision', 'action', 'expiresAt'];
  if (value.version !== uiNavigationProtocolVersion) return false;
  if (typeof value.commandId !== 'string' || !uuidOrTokenPattern.test(value.commandId)) return false;
  if (typeof value.turnId !== 'string' || !uuidOrTokenPattern.test(value.turnId)) return false;
  if (typeof value.sessionId !== 'string' || !uuidOrTokenPattern.test(value.sessionId)) return false;
  if (!isToken(value.deviceInstanceId)) return false;
  if (typeof value.revision !== 'string' || !revisionPattern.test(value.revision)) return false;
  if (typeof value.action !== 'string' || !uiNavigationCommands.includes(value.action)) return false;
  if (!Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0) return false;

  const extraKeys = Object.keys(value).filter((key) => !baseKeys.includes(key));
  switch (value.action) {
    case 'navigate':
      return extraKeys.length === 1 && extraKeys[0] === 'route' &&
        typeof value.route === 'string' && uiNavigationRoutes.includes(value.route);
    case 'back':
      return extraKeys.length === 0;
    case 'select_item':
    case 'open_item':
      return extraKeys.length >= 1 && extraKeys.every((key) => key === 'targetRef' || key === 'ordinal') &&
        isToken(value.targetRef) &&
        (!Object.hasOwn(value, 'ordinal') || (Number.isInteger(value.ordinal) && value.ordinal >= 1 && value.ordinal <= uiNavigationLimits.maxRowRefs));
    case 'filter':
      return extraKeys.length === 1 && extraKeys[0] === 'filter' &&
        typeof value.filter === 'string' && value.filter.length >= 1 &&
        value.filter.length <= uiNavigationLimits.maxFilterChars && !hasControlChars(value.filter);
    case 'set_range':
      return extraKeys.length === 1 && extraKeys[0] === 'range' && isToken(value.range);
    case 'sort':
      return extraKeys.length === 1 && extraKeys[0] === 'sort' && isToken(value.sort);
    case 'set_view':
      return extraKeys.length === 1 && extraKeys[0] === 'view' && isToken(value.view);
    case 'fill_draft': {
      if (extraKeys.length !== 1 || extraKeys[0] !== 'draft' || !isObject(value.draft)) return false;
      const draft = value.draft;
      const draftKeys = Object.keys(draft);
      if (draftKeys.some((key) => ![
        'field', 'targetRef', 'text', 'mode', 'preserveUnsavedEdits', 'undoable', 'expectedDraftRevision',
      ].includes(key))) {
        return false;
      }
      if (!isUiNavigationEditableField(draft.field)) return false;
      if (Object.hasOwn(draft, 'targetRef') && !isToken(draft.targetRef)) return false;
      return typeof draft.text === 'string' && draft.text.length >= 1 &&
        draft.text.length <= uiNavigationLimits.maxDraftChars && !hasControlChars(draft.text, true) &&
        draft.mode === 'stage_only' &&
        draft.preserveUnsavedEdits === true &&
        draft.undoable === true &&
        (!Object.hasOwn(draft, 'expectedDraftRevision') ||
          (typeof draft.expectedDraftRevision === 'string' && revisionPattern.test(draft.expectedDraftRevision)));
    }
    case 'undo_draft': {
      if (extraKeys.length !== 1 || extraKeys[0] !== 'draftUndo' || !isObject(value.draftUndo)) return false;
      const draftUndo = value.draftUndo;
      const undoKeys = Object.keys(draftUndo);
      if (undoKeys.some((key) => !['field', 'targetRef', 'expectedDraftRevision'].includes(key))) {
        return false;
      }
      if (!isUiNavigationEditableField(draftUndo.field)) return false;
      if (Object.hasOwn(draftUndo, 'targetRef') && !isToken(draftUndo.targetRef)) return false;
      return typeof draftUndo.expectedDraftRevision === 'string' && revisionPattern.test(draftUndo.expectedDraftRevision);
    }
    default:
      return false;
  }
}

export function isUiNavigationCancelFrame(value) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 5 || keys.some((key) => !['version', 'commandId', 'sessionId', 'deviceInstanceId', 'reason'].includes(key))) {
    return false;
  }
  return value.version === uiNavigationProtocolVersion &&
    typeof value.commandId === 'string' && uuidOrTokenPattern.test(value.commandId) &&
    typeof value.sessionId === 'string' && uuidOrTokenPattern.test(value.sessionId) &&
    isToken(value.deviceInstanceId) &&
    typeof value.reason === 'string' && uiNavigationCancelReasons.includes(value.reason);
}

export function isUiNavigationReceipt(value) {
  if (!isObject(value)) return false;
  const allowedKeys = [
    'version', 'commandId', 'sessionId', 'deviceInstanceId', 'outcome',
    'nextRevision', 'appliedRoute', 'draftStatus', 'draftRevision', 'canUndo', 'reason', 'receivedAt',
  ];
  if (Object.keys(value).some((key) => !allowedKeys.includes(key))) return false;
  if (value.version !== uiNavigationProtocolVersion) return false;
  if (typeof value.commandId !== 'string' || !uuidOrTokenPattern.test(value.commandId)) return false;
  if (typeof value.sessionId !== 'string' || !uuidOrTokenPattern.test(value.sessionId)) return false;
  if (!isToken(value.deviceInstanceId)) return false;
  if (typeof value.outcome !== 'string' || !uiNavigationReceiptOutcomes.includes(value.outcome)) return false;
  if (Object.hasOwn(value, 'nextRevision') && (typeof value.nextRevision !== 'string' || !revisionPattern.test(value.nextRevision))) {
    return false;
  }
  if (Object.hasOwn(value, 'appliedRoute') && (typeof value.appliedRoute !== 'string' || !uiNavigationRoutes.includes(value.appliedRoute))) {
    return false;
  }
  if (Object.hasOwn(value, 'draftStatus') &&
      (typeof value.draftStatus !== 'string' || !uiNavigationDraftStatuses.includes(value.draftStatus))) {
    return false;
  }
  if (Object.hasOwn(value, 'draftRevision') && (typeof value.draftRevision !== 'string' || !revisionPattern.test(value.draftRevision))) {
    return false;
  }
  if (Object.hasOwn(value, 'canUndo') && typeof value.canUndo !== 'boolean') {
    return false;
  }
  if (Object.hasOwn(value, 'reason') && (typeof value.reason !== 'string' || value.reason.length > 200 || hasControlChars(value.reason))) {
    return false;
  }
  return validIsoDateTime(value.receivedAt);
}

export function isUiNavigationReviewedDraftRef(value) {
  if (!isObject(value)) return false;
  const allowedKeys = [
    'version', 'sessionId', 'deviceInstanceId', 'route', 'field', 'targetRef', 'viewRevision', 'draftRevision',
  ];
  if (Object.keys(value).some((key) => !allowedKeys.includes(key))) return false;
  if (value.version !== uiNavigationProtocolVersion) return false;
  if (typeof value.sessionId !== 'string' || !uuidOrTokenPattern.test(value.sessionId)) return false;
  if (!isToken(value.deviceInstanceId)) return false;
  if (typeof value.route !== 'string' || !uiNavigationRoutes.includes(value.route)) return false;
  if (!isUiNavigationEditableField(value.field)) return false;
  if (Object.hasOwn(value, 'targetRef') && !isToken(value.targetRef)) return false;
  if (typeof value.viewRevision !== 'string' || !revisionPattern.test(value.viewRevision)) return false;
  if (typeof value.draftRevision !== 'string' || !revisionPattern.test(value.draftRevision)) return false;
  return true;
}

/** Typed fixtures for later iPhone and Windows screen design and client integration tests. */
export const uiNavigationFixtures = Object.freeze({
  capability: Object.freeze({
    version: 1,
    platform: 'ios',
    deviceInstanceId: 'ios-device-01',
    supportedRoutes: Object.freeze([
      'home', 'agenda', 'reminders', 'notes', 'pi/watches', 'pi/spending', 'pi/quiet',
      'settings', 'settings/voice', 'settings/priority', 'settings/pi-budget', 'settings/briefings',
    ]),
    supportedCommands: Object.freeze([
      'navigate', 'back', 'select_item', 'open_item', 'filter', 'set_range', 'sort', 'set_view', 'fill_draft', 'undo_draft',
    ]),
    supportedEditableFields: Object.freeze(['priority_text', 'note_title', 'note_body', 'reminder_notes']),
  }),
  contextSnapshot: Object.freeze({
    version: 1,
    sessionId: 'session-nav-001',
    deviceInstanceId: 'ios-device-01',
    sequence: 4,
    activeRoute: 'reminders',
    allowedCommands: Object.freeze(['navigate', 'back', 'select_item', 'open_item', 'filter', 'fill_draft', 'undo_draft']),
    rowRefs: Object.freeze([
      Object.freeze({ ref: 'rem_101', ordinal: 1, hint: 'Morning review', kind: 'reminder' }),
      Object.freeze({ ref: 'rem_102', ordinal: 2, hint: 'Evening check-in', kind: 'reminder' }),
    ]),
    activeSelection: Object.freeze({ ref: 'rem_101', hint: 'Morning review' }),
    editableFields: Object.freeze(['priority_text']),
    draftState: Object.freeze({
      field: 'priority_text',
      targetRef: 'rem_101',
      revision: 'draft_rev_0001',
      hasUnsavedEdits: true,
      canUndo: true,
      charCount: 28,
    }),
    activeRange: '7d',
    capturedAt: '2026-12-15T08:00:00.000Z',
  }),
  navigateCommand: Object.freeze({
    version: 1,
    commandId: 'cmd_nav_001',
    turnId: 'turn_001',
    sessionId: 'session-nav-001',
    deviceInstanceId: 'ios-device-01',
    revision: 'nav_rev_0004',
    action: 'navigate',
    route: 'pi/spending',
    expiresAt: 1797321630000,
  }),
  ordinalOpenCommand: Object.freeze({
    version: 1,
    commandId: 'cmd_open_002',
    turnId: 'turn_002',
    sessionId: 'session-nav-001',
    deviceInstanceId: 'ios-device-01',
    revision: 'nav_rev_0004',
    action: 'open_item',
    targetRef: 'rem_102',
    ordinal: 2,
    expiresAt: 1797321630000,
  }),
  filterCommand: Object.freeze({
    version: 1,
    commandId: 'cmd_filter_003',
    turnId: 'turn_003',
    sessionId: 'session-nav-001',
    deviceInstanceId: 'ios-device-01',
    revision: 'nav_rev_0004',
    action: 'filter',
    filter: 'recurring',
    expiresAt: 1797321630000,
  }),
  fillDraftCommand: Object.freeze({
    version: 1,
    commandId: 'cmd_draft_004',
    turnId: 'turn_004',
    sessionId: 'session-nav-001',
    deviceInstanceId: 'ios-device-01',
    revision: 'nav_rev_0004',
    action: 'fill_draft',
    draft: Object.freeze({
      field: 'priority_text',
      targetRef: 'rem_101',
      text: 'Prioritise urgent travel changes over general newsletters.',
      mode: 'stage_only',
      preserveUnsavedEdits: true,
      undoable: true,
      expectedDraftRevision: 'draft_rev_0001',
    }),
    expiresAt: 1797321630000,
  }),
  undoDraftCommand: Object.freeze({
    version: 1,
    commandId: 'cmd_undo_005',
    turnId: 'turn_005',
    sessionId: 'session-nav-001',
    deviceInstanceId: 'ios-device-01',
    revision: 'nav_rev_0006',
    action: 'undo_draft',
    draftUndo: Object.freeze({
      field: 'priority_text',
      targetRef: 'rem_101',
      expectedDraftRevision: 'draft_rev_0002',
    }),
    expiresAt: 1797321630000,
  }),
  reviewedDraftSaveRef: Object.freeze({
    version: 1,
    sessionId: 'session-nav-001',
    deviceInstanceId: 'ios-device-01',
    route: 'reminders',
    field: 'priority_text',
    targetRef: 'rem_101',
    viewRevision: 'nav_rev_0006',
    draftRevision: 'draft_rev_0002',
  }),
  cancelFrame: Object.freeze({
    version: 1,
    commandId: 'cmd_nav_001',
    sessionId: 'session-nav-001',
    deviceInstanceId: 'ios-device-01',
    reason: 'barge_in',
  }),
  receipts: Object.freeze({
    applied: Object.freeze({
      version: 1,
      commandId: 'cmd_nav_001',
      sessionId: 'session-nav-001',
      deviceInstanceId: 'ios-device-01',
      outcome: 'applied',
      nextRevision: 'nav_rev_0005',
      appliedRoute: 'pi/spending',
      receivedAt: '2026-12-15T08:00:01.000Z',
    }),
    draftFilled: Object.freeze({
      version: 1,
      commandId: 'cmd_draft_004',
      sessionId: 'session-nav-001',
      deviceInstanceId: 'ios-device-01',
      outcome: 'applied',
      nextRevision: 'nav_rev_0006',
      draftStatus: 'draft_filled',
      draftRevision: 'draft_rev_0002',
      canUndo: true,
      receivedAt: '2026-12-15T08:00:02.000Z',
    }),
    draftUndone: Object.freeze({
      version: 1,
      commandId: 'cmd_undo_005',
      sessionId: 'session-nav-001',
      deviceInstanceId: 'ios-device-01',
      outcome: 'applied',
      nextRevision: 'nav_rev_0007',
      draftStatus: 'draft_undone',
      draftRevision: 'draft_rev_0001',
      canUndo: false,
      receivedAt: '2026-12-15T08:00:02.500Z',
    }),
    stale: Object.freeze({
      version: 1,
      commandId: 'cmd_open_002',
      sessionId: 'session-nav-001',
      deviceInstanceId: 'ios-device-01',
      outcome: 'stale',
      reason: 'Context revision changed before command arrived.',
      receivedAt: '2026-12-15T08:00:03.000Z',
    }),
    ambiguous: Object.freeze({
      version: 1,
      commandId: 'cmd_open_002',
      sessionId: 'session-nav-001',
      deviceInstanceId: 'ios-device-01',
      outcome: 'ambiguous',
      reason: 'Multiple visible candidates matched.',
      receivedAt: '2026-12-15T08:00:03.000Z',
    }),
    unsupported: Object.freeze({
      version: 1,
      commandId: 'cmd_filter_003',
      sessionId: 'session-nav-001',
      deviceInstanceId: 'ios-device-01',
      outcome: 'unsupported',
      reason: 'Active view does not support filter.',
      receivedAt: '2026-12-15T08:00:03.000Z',
    }),
    cancelled: Object.freeze({
      version: 1,
      commandId: 'cmd_nav_001',
      sessionId: 'session-nav-001',
      deviceInstanceId: 'ios-device-01',
      outcome: 'cancelled',
      reason: 'Cancelled due to voice barge-in.',
      receivedAt: '2026-12-15T08:00:03.000Z',
    }),
    unverified: Object.freeze({
      version: 1,
      commandId: 'cmd_nav_001',
      sessionId: 'session-nav-001',
      deviceInstanceId: 'ios-device-01',
      outcome: 'unverified',
      reason: 'Client could not confirm visual state.',
      receivedAt: '2026-12-15T08:00:03.000Z',
    }),
  }),
});
