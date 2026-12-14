import { describe, expect, it, vi } from 'vitest';
import {
  DECISION_CHOICE_MAX_OPTIONS,
  WINDOWS_APP_DECISION_STATE_KEY,
  WINDOWS_APP_OPAQUE_SELECTION_REF,
  WINDOWS_DRAFT_TEXT_MAX_LENGTH,
  WINDOWS_NOTE_TITLE_MAX_LENGTH,
  WINDOWS_SNAPSHOT_SELECTION_MAX_UTF8_BYTES,
  WINDOWS_STATE_PREVIEW_MAX_CHARS,
  augmentDecisionRequest,
  buildWindowsAppDecisionAugmentation,
  decodeWindowsAppDecision,
  extractOwnerTextSpans,
  isValidWindowsFreeDurationMinutes,
  isWindowsControlContextV2,
  normalizeWindowsNoteTitle,
  validateWindowsAppPlanAgainstSnapshot,
  validateWindowsControlCommandPlan,
  validateWindowsControlContextV2,
  type WindowsAppDecisionSnapshot,
  type WindowsControlContextV2,
} from './windows-app-decision.js';

function noul(value: number) {
  return { type: 'noul' as const, noul: value };
}

function choice(value: string, confidence = 0.98, probabilities?: Record<string, number>) {
  return {
    type: 'choice' as const,
    choice: value,
    confidence,
    ...(probabilities ? { probabilities } : {}),
  };
}

function baseAnswers(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    addressed: noul(0.99),
    needs_confirmation: noul(0.02),
    win_app_route: choice('noncommand'),
    win_app_single_action: noul(0.98),
    win_app_pi_analysis: noul(0.02),
    win_app_requires_confirmation: noul(0.02),
    win_app_data_topic: choice('none'),
    win_app_data_mode: choice('none'),
    win_app_data_period: choice('none'),
    win_app_data_scope: choice('none'),
    win_app_data_filter: choice('none'),
    win_app_data_unsupported_input: choice('none'),
    win_app_free_duration_state: choice('unspecified'),
    win_app_free_duration_hours: choice('none'),
    win_app_free_duration_min_tens: choice('none'),
    win_app_free_duration_min_ones: choice('none'),
    win_app_training_muscle: choice('none'),
    win_app_control_target: choice('none'),
    win_app_control_action: choice('none'),
    win_app_explicit_save: noul(0.01),
    ...overrides,
  };
}

function makeRichV2Context(overrides: Partial<WindowsControlContextV2> = {}): WindowsControlContextV2 {
  return {
    version: 2,
    revision: 'rev_001',
    surface: 'home',
    targets: [
      { ref: 'btn_back', label: 'Back', actions: ['activate'] },
      { ref: 'tog_sync', label: 'Auto-sync', actions: ['enable', 'disable'], checked: false },
      { ref: 'tog_focus', label: 'Focus mode', actions: ['enable', 'disable'], checked: true },
      { ref: 'picker_7d', label: '7-day range', actions: ['select'] },
      { ref: 'draft_1', label: 'Active workout note draft', actions: ['append', 'replace', 'save'] },
      { ref: 'widget_calendar', label: 'Calendar', actions: ['grow', 'shrink', 'move-before', 'move-after'] },
      { ref: 'widget_sleep', label: 'Sleep', actions: ['grow', 'shrink', 'move-before', 'move-after'] },
      { ref: 'layout_save', label: 'Save layout', actions: ['save'] },
    ],
    recent: [
      { ref: 'note_recent_1', label: 'Q4 Review', actions: ['open', 'resume'] },
    ],
    showData: [
      { topic: 'steps', periods: ['today', 'week', 'month'] },
      { topic: 'sleep', periods: ['week', 'month', 'last_month'] },
      { topic: 'training', periods: ['week', 'month', 'last_month'], muscle: true },
      { topic: 'tasks', periods: ['today', 'tomorrow'], scopes: ['work', 'personal', 'all'], filters: ['overdue'] },
      { topic: 'calendar', periods: ['today', 'tomorrow', 'week', 'month', 'last_month'], filters: ['free'] },
      { topic: 'usage', periods: ['week', 'month', 'last_month'] },
      { topic: 'note' },
    ],
    ...overrides,
  };
}

function makeSnapshot(
  controlContext: unknown = makeRichV2Context(),
  windows?: WindowsAppDecisionSnapshot['windows'],
): WindowsAppDecisionSnapshot {
  return {
    controlContext,
    contextPanelOpen: false,
    ...(windows ? { windows } : {}),
  };
}

describe('windows-app-decision v2 budget, opaque selection, gating, and base deduplication (Review #1 & #7)', () => {
  it('augments a single reflex Decision request with opaque selection ref, zero draft body leakage, and zero untrusted strings in criteria', () => {
    const secretDraftBody = 'PRIVATE_DRAFT_BODY_MUST_NEVER_BE_SENT_TO_DECISION';
    const highlightedText = 'CONFIDENTIAL_SELECTED_THREE_SETS';
    const snapshot = makeSnapshot(makeRichV2Context(), [
      {
        viewId: 'notes_editor',
        title: 'Workout Log',
        front: true,
        content: secretDraftBody,
        selection: highlightedText,
      },
    ]);

    const augmentation = buildWindowsAppDecisionAugmentation({
      text: 'Change that to four sets',
      snapshot,
      channel: 'voice',
      clientId: 'win-client-1',
    });
    expect(augmentation.eligible).toBe(true);
    if (!augmentation.eligible) return;

    const baseRequest = {
      model: 'jev-latest',
      state: {
        text: 'Change that to four sets',
        situation: 'Dan is speaking to Jarvis.',
        already_executed: [],
      },
      questions: {
        addressed: { type: 'noul', instructions: 'Is Dan addressing Jarvis?' },
        intent: { type: 'choice', instructions: 'Classify intent.', criteria: { action: 'a', question: 'q', other: 'o' } },
        target: {
          type: 'choice',
          instructions: 'Choose route.',
          criteria: {
            main_agent: 'main',
            browser_do: 'browser',
            workspace_0: 'Desktop navigate {"operation":"navigate","surface":"calendar"}',
            workspace_1: 'Desktop control {"operation":"control","revision":"rev_001","ref":"btn_back","action":"activate"}',
            workspace_2: 'Desktop context panel {"operation":"context-panel","action":"open"}',
          },
        },
        whole_request: { type: 'noul', instructions: 'Whole request?' },
        needs_confirmation: { type: 'noul', instructions: 'Needs confirmation?' },
        complete_command: { type: 'noul', instructions: 'Complete command?' },
      },
    };

    const merged = augmentDecisionRequest(baseRequest, augmentation);
    expect(merged).not.toBe(baseRequest);
    expect(Object.keys(baseRequest.questions)).not.toContain('win_app_route');
    expect(Object.keys(merged.state)).toContain(WINDOWS_APP_DECISION_STATE_KEY);

    // Base #2553 duplicate control target stripped while non-control routes preserved
    const mergedTargetCriteria = (merged.questions.target as { criteria: Record<string, string> }).criteria;
    expect(mergedTargetCriteria.workspace_1).toBeUndefined();
    expect(mergedTargetCriteria.workspace_0).toBeDefined();
    expect(mergedTargetCriteria.workspace_2).toBeDefined();
    expect(mergedTargetCriteria.main_agent).toBe('main');
    expect(mergedTargetCriteria.browser_do).toBe('browser');

    // Provider compatibility: only supported `noul` and `choice` questions, all <= 255 options
    for (const [key, q] of Object.entries(augmentation.questions)) {
      expect(key.startsWith('win_app_')).toBe(true);
      expect(q.type === 'noul' || q.type === 'choice').toBe(true);
      if (q.type === 'choice') {
        expect(Object.keys(q.criteria).length).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
        const criteriaSerialized = JSON.stringify(q.criteria);
        expect(criteriaSerialized).not.toContain('Active workout note draft');
        expect(criteriaSerialized).not.toContain(highlightedText);
        expect(criteriaSerialized).not.toContain('four sets');
      }
    }

    // Neither draft body NOR raw highlighted selection text is sent in Decision state/questions
    const serialized = JSON.stringify(merged);
    expect(serialized).not.toContain(secretDraftBody);
    expect(serialized).not.toContain(highlightedText);
    expect(serialized).toContain(WINDOWS_APP_OPAQUE_SELECTION_REF);
    expect(augmentation.snapshotSelection).toBe(highlightedText);
  });

  it('bounds worst-case 40 visible + 10 recent + 3500-char multiline 165-token request well under 256KiB with <=200 state previews', () => {
    const maxTargets = Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0
        ? {
            ref: `tref_${i}`,
            label: `Control_${i}_${'L'.repeat(120)}`.slice(0, 120),
            actions: ['open', 'select', 'activate', 'append', 'replace', 'save', 'grow', 'move-before'] as const,
          }
        : {
            ref: `tref_${i}`,
            label: `Control_${i}_${'L'.repeat(120)}`.slice(0, 120),
            actions: ['open', 'select', 'enable', 'disable', 'shrink', 'move-after', 'save', 'activate'] as const,
            checked: false,
          },
    );
    const maxRecent = Array.from({ length: 10 }, (_, i) => ({
      ref: `rref_${i}`,
      label: `Recent_${i}_${'R'.repeat(120)}`.slice(0, 120),
      actions: ['open', 'select', 'resume'] as const,
    }));
    const lineBody = Array.from({ length: 180 }, (_, i) => `tok${String(i).padStart(3, '0')}_chunk`).join(' ');
    const hugeMultiline = `Append:\n${lineBody}\n${'X'.repeat(2000)}`.slice(0, 3500);
    expect(hugeMultiline.length).toBe(3500);

    const baseTargetCriteria: Record<string, string> = {
      main_agent: 'Full assistant.',
      browser_do: 'Browser automation.',
      pc_media: 'Media playback.',
    };
    for (let i = 0; i < 50; i += 1) {
      baseTargetCriteria[`workspace_ctrl_${i}`] = `Control {"operation":"control","revision":"rev_001","ref":"tref_${i}","action":"open"}`;
    }
    for (let i = 0; i < 15; i += 1) {
      baseTargetCriteria[`workspace_nav_${i}`] = `Navigate {"operation":"navigate","surface":"s_${i}"}`;
    }

    const baseRequest: {
      model: string;
      state: Record<string, unknown>;
      questions: Record<string, unknown>;
    } = {
      model: 'jev-latest',
      state: { text: hugeMultiline, situation: 'Dan is typing.' },
      questions: {
        addressed: { type: 'noul', instructions: 'Addressed?' },
        intent: { type: 'choice', instructions: 'Intent?', criteria: { action: 'a', question: 'q', other: 'o' } },
        target: { type: 'choice', instructions: 'Target?', criteria: baseTargetCriteria },
        needs_confirmation: { type: 'noul', instructions: 'Confirm?' },
      },
    };

    const aug = buildWindowsAppDecisionAugmentation({
      text: hugeMultiline,
      snapshot: makeSnapshot(makeRichV2Context({ targets: maxTargets, recent: maxRecent }), [
        { viewId: 'editor', title: 'Notes', front: true, selection: 'S'.repeat(1500) },
      ]),
    });
    expect(aug.eligible).toBe(true);
    if (!aug.eligible) return;

    const merged = augmentDecisionRequest(baseRequest, aug);
    const reqBytes = Buffer.byteLength(JSON.stringify(merged), 'utf8');

    // State text preview strictly capped <= 200 while raw ownerText preserved verbatim server-side
    expect((merged.state.text as string).length).toBeLessThanOrEqual(WINDOWS_STATE_PREVIEW_MAX_CHARS);
    expect(aug.ownerText).toBe(hugeMultiline);

    // Every span preview in state <= 200 chars, zero raw selection text in serialized payload
    const winState = merged.state[WINDOWS_APP_DECISION_STATE_KEY] as {
      owner_spans: { spans: Array<{ preview: string }>; tokens: Array<{ text: string }> };
      targets: Array<{ label: string }>;
      recent: Array<{ label: string }>;
    };
    for (const s of winState.owner_spans.spans) expect(s.preview.length).toBeLessThanOrEqual(WINDOWS_STATE_PREVIEW_MAX_CHARS);
    for (const t of winState.owner_spans.tokens) expect(t.text.length).toBeLessThanOrEqual(WINDOWS_STATE_PREVIEW_MAX_CHARS);
    for (const t of winState.targets) expect(t.label.length).toBeLessThanOrEqual(WINDOWS_STATE_PREVIEW_MAX_CHARS);
    for (const r of winState.recent) expect(r.label.length).toBeLessThanOrEqual(WINDOWS_STATE_PREVIEW_MAX_CHARS);
    expect(JSON.stringify(merged)).not.toContain('S'.repeat(100));

    // Zero duplicate base control targets left
    const mergedTargetCriteria = (merged.questions.target as { criteria: Record<string, string> }).criteria;
    expect(Object.keys(mergedTargetCriteria).filter((k) => k.startsWith('workspace_ctrl_'))).toHaveLength(0);
    expect(Object.keys(mergedTargetCriteria).filter((k) => k.startsWith('workspace_nav_'))).toHaveLength(15);

    // Drastic reduction from 146 KiB / 1,282 options baseline (well under 256 KiB cap)
    expect(reqBytes).toBeLessThan(45_000);
    expect(aug.limits.largestChoiceQuestionOptions).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
    expect(aug.limits.totalChoiceOptions).toBeLessThan(400);
    expect(aug.limits.ownerTokensTruncated).toBe(true);
    expect(aug.limits.totalOwnerTokens).toBeGreaterThanOrEqual(160);
  });

  it('gates optional questions and omits snapshot selection extraction when no visible target advertises replace', () => {
    const stepsOnlySnapshot = makeSnapshot(
      makeRichV2Context({
        targets: [{ ref: 'btn_back', label: 'Back', actions: ['activate'] }],
        recent: [],
        showData: [{ topic: 'steps', periods: ['today', 'week', 'month'] }],
      }),
      [{ viewId: 'editor', title: 'Draft', front: true, selection: 'SHOULD_NOT_BE_EXTRACTED' }],
    );

    const aug = buildWindowsAppDecisionAugmentation({
      text: 'How many steps today?',
      snapshot: stepsOnlySnapshot,
    });
    expect(aug.eligible).toBe(true);
    if (!aug.eligible) return;

    // Selection not extracted and not exposed absent visible `replace`
    expect(aug.snapshotSelection).toBeUndefined();
    const winState = aug.statePatch[WINDOWS_APP_DECISION_STATE_KEY] as Record<string, unknown>;
    expect('snapshot_selection' in winState).toBe(false);
    expect('owner_spans' in winState).toBe(false);

    // Gated questions omitted cleanly
    expect(aug.questions.win_app_data_scope).toBeUndefined();
    expect(aug.questions.win_app_training_muscle).toBeUndefined();
    expect(aug.questions.win_app_free_duration_state).toBeUndefined();
    expect(aug.questions.win_app_free_duration_hours).toBeUndefined();
    expect(aug.questions.win_app_note_mode).toBeUndefined();
    expect(aug.questions.win_app_relative_target).toBeUndefined();
    expect(aug.questions.win_app_text_span).toBeUndefined();
    expect(aug.questions.win_app_match_source).toBeUndefined();
    expect(aug.questions.win_app_explicit_save).toBeUndefined();
  });

  it('enforces 2048 UTF-8 byte cap on multi-byte snapshot selections and emits zero console logs', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // 700 x '€' (3 UTF-8 bytes each) = 700 chars, 2100 UTF-8 bytes > 2048 -> rejected!
      const overByteSelection = '€'.repeat(700);
      expect(overByteSelection.length).toBeLessThan(WINDOWS_SNAPSHOT_SELECTION_MAX_UTF8_BYTES);
      expect(Buffer.byteLength(overByteSelection, 'utf8')).toBeGreaterThan(WINDOWS_SNAPSHOT_SELECTION_MAX_UTF8_BYTES);

      const overAug = buildWindowsAppDecisionAugmentation({
        text: 'Change that to ok',
        snapshot: makeSnapshot(makeRichV2Context(), [
          { viewId: 'notes', title: 'Draft', front: true, selection: overByteSelection },
        ]),
      });
      expect(overAug.eligible).toBe(true);
      if (overAug.eligible) {
        expect(overAug.snapshotSelection).toBeUndefined();
        expect(overAug.snapshotSelectionInvalidReason).toBe('too_long');
      }

      // 682 x '€' = 2046 UTF-8 bytes <= 2048 -> accepted!
      const validByteSelection = '€'.repeat(682);
      expect(Buffer.byteLength(validByteSelection, 'utf8')).toBeLessThanOrEqual(WINDOWS_SNAPSHOT_SELECTION_MAX_UTF8_BYTES);
      const okAug = buildWindowsAppDecisionAugmentation({
        text: 'Change that to ok',
        snapshot: makeSnapshot(makeRichV2Context(), [
          { viewId: 'notes', title: 'Draft', front: true, selection: validByteSelection },
        ]),
      });
      expect(okAug.eligible).toBe(true);
      if (okAug.eligible) {
        expect(okAug.snapshotSelection).toBe(validByteSelection);
      }

      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('accepts v2 context with empty targets and rejects malformed v2 contexts', () => {
    const emptyTargetsCtx = makeRichV2Context({ targets: [], recent: [] });
    expect(isWindowsControlContextV2(emptyTargetsCtx)).toBe(true);

    const missingChecked = makeRichV2Context({
      targets: [{ ref: 't1', label: 'Sync', actions: ['enable', 'disable'] }],
    });
    expect(validateWindowsControlContextV2(missingChecked).status).toBe('invalid_v2');

    const halfToggle = makeRichV2Context({
      targets: [{ ref: 't1', label: 'Sync', actions: ['enable'], checked: false }],
    });
    expect(validateWindowsControlContextV2(halfToggle).status).toBe('invalid_v2');

    const badNoteShowData = makeRichV2Context({
      showData: [{ topic: 'note', periods: ['today'] } as unknown as NonNullable<WindowsControlContextV2['showData']>[number]],
    });
    expect(validateWindowsControlContextV2(badNoteShowData).status).toBe('invalid_v2');

    // v1 unversioned context returns noncommand so #2553 handles it
    const v1Aug = buildWindowsAppDecisionAugmentation({
      text: 'Open Calendar',
      snapshot: makeSnapshot({ revision: 'r1', surface: 'home', targets: [], recent: [] }),
    });
    expect(v1Aug.eligible).toBe(false);
    expect(decodeWindowsAppDecision(v1Aug, {})).toEqual({ kind: 'noncommand', reason: 'v1_context' });

    // Invalid v2 context fails closed with terminal unavailable error
    const invalidAug = buildWindowsAppDecisionAugmentation({
      text: 'Enable sync',
      snapshot: makeSnapshot(missingChecked),
    });
    expect(invalidAug.eligible).toBe(false);
    expect(decodeWindowsAppDecision(invalidAug, {})).toMatchObject({
      kind: 'error',
      code: 'unavailable',
      terminal: true,
      fallbackToPi: false,
    });
  });
});

describe('windows-app-decision route certainty, confirmation, scoped certainty, and unified yesterday note (Review #2)', () => {
  it('enforces route certainty and margin BEFORE noncommand / analysis_only exits', () => {
    const snapshot = makeSnapshot();
    const aug = buildWindowsAppDecisionAugmentation({ text: 'Maybe sync it', snapshot });

    // 0.52 noncommand vs 0.48 control MUST NOT fall through to noncommand
    const uncertainNoncommand = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('noncommand', 0.52, { noncommand: 0.52, control: 0.48 }),
      }),
    );
    expect(uncertainNoncommand).toMatchObject({
      kind: 'error',
      code: 'ambiguous',
      reason: 'ambiguous_choice_margin',
      terminal: true,
      fallbackToPi: false,
    });

    // Low-confidence analysis_only MUST NOT fall through to pi_analysis
    const uncertainAnalysis = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('analysis_only', 0.55, { analysis_only: 0.55, show_data: 0.45 }),
        win_app_pi_analysis: noul(0.92),
      }),
    );
    expect(uncertainAnalysis).toMatchObject({
      kind: 'error',
      code: 'ambiguous',
      reason: 'ambiguous_choice_margin',
      terminal: true,
    });
  });

  it('honors base needs_confirmation by default when present', () => {
    const snapshot = makeSnapshot();
    const aug = buildWindowsAppDecisionAugmentation({ text: 'Save the draft', snapshot });

    const refused = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        needs_confirmation: noul(0.93),
        win_app_requires_confirmation: noul(0.05),
        win_app_route: choice('control'),
        win_app_control_target: choice('t_4'),
        win_app_control_action: choice('save'),
        win_app_explicit_save: noul(0.97),
      }),
    );
    expect(refused).toMatchObject({
      kind: 'error',
      code: 'refused',
      reason: 'confirmation_required',
      terminal: true,
    });
  });

  it('scopes strict certainty to relevant questions and actual modifiers (steps passes with muscle none=0.86)', () => {
    const snapshot = makeSnapshot();
    const stepsAug = buildWindowsAppDecisionAugmentation({ text: 'How many steps today?', snapshot });

    // Irrelevant muscle none=0.86 and scope none=0.84 MUST NOT fail a steps query!
    const stepsRes = decodeWindowsAppDecision(
      stepsAug,
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('steps'),
        win_app_data_mode: choice('data'),
        win_app_data_period: choice('today'),
        win_app_training_muscle: choice('none', 0.86, { none: 0.86, Chest: 0.14 }),
        win_app_data_scope: choice('none', 0.84, { none: 0.84, personal: 0.16 }),
        win_app_data_filter: choice('none', 0.85, { none: 0.85, overdue: 0.15 }),
        win_app_free_duration_state: choice('unspecified', 0.82, { unspecified: 0.82, unclear: 0.18 }),
      }),
    );
    expect(stepsRes.kind).toBe('show-data');
    if (stepsRes.kind === 'show-data') {
      expect(stepsRes.request).toEqual({ topic: 'steps', period: 'today', intent: 'data' });
    }

    // Relevant actual modifier with low confidence STILL fails ambiguous!
    const trainingAug = buildWindowsAppDecisionAugmentation({ text: 'Show chest training', snapshot });
    const uncertainMuscle = decodeWindowsAppDecision(
      trainingAug,
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('training'),
        win_app_data_mode: choice('view'),
        win_app_data_period: choice('month'),
        win_app_training_muscle: choice('Chest', 0.82, { Chest: 0.82, Back: 0.18 }),
      }),
    );
    expect(uncertainMuscle).toMatchObject({ kind: 'error', code: 'ambiguous', reason: 'low_choice_confidence' });

    // Tight margin race on relevant modifier (`none: 0.52` vs `free: 0.48` on calendar) STILL fails ambiguous!
    const calAug = buildWindowsAppDecisionAugmentation({ text: 'Calendar today?', snapshot });
    const tightFilter = decodeWindowsAppDecision(
      calAug,
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('calendar'),
        win_app_data_mode: choice('data'),
        win_app_data_period: choice('today'),
        win_app_data_filter: choice('none', 0.52, { none: 0.52, free: 0.48 }),
      }),
    );
    expect(tightFilter).toMatchObject({ kind: 'error', code: 'ambiguous', reason: 'ambiguous_choice_margin' });
  });

  it('unifies yesterday note lookup in win_app_note_mode (never duplicated in win_app_data_period)', () => {
    const snapshot = makeSnapshot();
    const aug = buildWindowsAppDecisionAugmentation({
      text: 'Open the note I edited yesterday',
      snapshot,
    });
    expect(aug.eligible).toBe(true);
    if (!aug.eligible) return;

    const periodQuestion = aug.questions.win_app_data_period;
    expect(periodQuestion?.type).toBe('choice');
    if (periodQuestion?.type === 'choice') {
      expect('yesterday' in periodQuestion.criteria).toBe(false);
    }

    const res = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('note'),
        win_app_data_mode: choice('view'),
        win_app_data_period: choice('none'),
        win_app_note_mode: choice('yesterday'),
        win_app_note_title_start: choice('none'),
        win_app_note_title_end: choice('none'),
      }),
      { currentSnapshot: snapshot },
    );
    expect(res.kind).toBe('show-data');
    if (res.kind === 'show-data') {
      expect(res.request).toEqual({ topic: 'note', period: 'yesterday', intent: 'view' });
      expect('notePath' in res.request).toBe(false);
      expect('operation' in res.request).toBe(false);
    }

    // Incompatible concrete period on yesterday note is rejected
    const conflict = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('note'),
        win_app_data_mode: choice('view'),
        win_app_data_period: choice('week'),
        win_app_note_mode: choice('yesterday'),
      }),
    );
    expect(conflict).toMatchObject({ kind: 'error', code: 'unsupported', reason: 'note_options_not_supported' });
  });
});

describe('windows-app-decision raw owner text fidelity & no silent clipping (Review #3)', () => {
  it('preserves raw leading/trailing spaces, tabs, CRLF/LF, escaped quotes, and European quote pairs („…”, »…«)', () => {
    const snapshot = makeSnapshot();

    // 1. Raw leading/trailing spaces + CRLF + tab preserved without trim mutation
    const rawMultiline = '  Append:\n\t- Warmup  \r\n\t- Bench press 4x8  ';
    const multiAug = buildWindowsAppDecisionAugmentation({ text: rawMultiline, snapshot });
    expect(multiAug.eligible).toBe(true);
    if (multiAug.eligible) {
      expect(multiAug.ownerText).toBe(rawMultiline);
    }
    const multiRes = decodeWindowsAppDecision(
      multiAug,
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_4'),
        win_app_control_action: choice('append'),
        win_app_text_span: choice('block_0'),
      }),
    );
    expect(multiRes.kind).toBe('control');
    if (multiRes.kind === 'control') {
      expect(multiRes.command.text).toBe('\t- Warmup  \r\n\t- Bench press 4x8  ');
    }

    // 2. Escaped straight quotes unescaped faithfully
    const escapedMsg = 'Append "Say \\"hello\\" \\\\ world"';
    const escapedAug = buildWindowsAppDecisionAugmentation({ text: escapedMsg, snapshot });
    const escapedRes = decodeWindowsAppDecision(
      escapedAug,
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_4'),
        win_app_control_action: choice('append'),
        win_app_text_span: choice('quote_0'),
      }),
    );
    expect(escapedRes.kind).toBe('control');
    if (escapedRes.kind === 'control') {
      expect(escapedRes.command.text).toBe('Say "hello" \\ world');
    }

    // 3. European quote pairs: „…” and »…« and «…»
    for (const [msg, expected] of [
      ['Tilføj „Fire sæt i morgen”', 'Fire sæt i morgen'],
      ['Tilføj „Første linje“', 'Første linje'],
      ['Tilføj »Møde kl. 10«', 'Møde kl. 10'],
      ['Tilføj «Fransk citat»', 'Fransk citat'],
    ] as const) {
      const qAug = buildWindowsAppDecisionAugmentation({ text: msg, snapshot });
      const qRes = decodeWindowsAppDecision(
        qAug,
        baseAnswers({
          win_app_route: choice('control'),
          win_app_control_target: choice('t_4'),
          win_app_control_action: choice('append'),
          win_app_text_span: choice('quote_0'),
        }),
      );
      expect(qRes.kind).toBe('control');
      if (qRes.kind === 'control') {
        expect(qRes.command.text).toBe(expected);
      }
    }

    // 4. Long 3500-char 165-token colon-delimited tail resolves verbatim without clipping!
    const longBody = Array.from({ length: 165 }, (_, i) => `item${i}`).join(' ');
    const longTailMsg = `Append to draft: ${longBody}`;
    const tailAug = buildWindowsAppDecisionAugmentation({ text: longTailMsg, snapshot });
    const tailRes = decodeWindowsAppDecision(
      tailAug,
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_4'),
        win_app_control_action: choice('append'),
        win_app_text_span: choice('tail_0'),
      }),
    );
    expect(tailRes.kind).toBe('control');
    if (tailRes.kind === 'control') {
      expect(tailRes.command.text).toBe(longBody);
    }
  });

  it('refuses long unquoted token spans explicitly (text_span_exceeds_bound) instead of silently clipping', () => {
    const snapshot = makeSnapshot();
    const unquotedLong = `Append ${Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')}`;
    const aug = buildWindowsAppDecisionAugmentation({ text: unquotedLong, snapshot });
    expect(aug.eligible).toBe(true);
    if (!aug.eligible) return;
    expect(aug.limits.ownerTokensTruncated).toBe(true);

    // Case A: model explicitly chooses `exceeds_token_bound`
    const explicitRefusal = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_4'),
        win_app_control_action: choice('append'),
        win_app_text_span: choice('exceeds_token_bound'),
      }),
    );
    expect(explicitRefusal).toMatchObject({
      kind: 'error',
      code: 'unsupported',
      reason: 'text_span_exceeds_bound',
      terminal: true,
    });

    // Case B: model attempts `token_range` ending at the last indexed token while truncated -> STILL refuses, never clips!
    const lastTokId = `tok_${(aug.ownerSpans?.tokens.length ?? 1) - 1}`;
    const clippedAttempt = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_4'),
        win_app_control_action: choice('append'),
        win_app_text_span: choice('token_range'),
        win_app_text_start: choice('tok_1'),
        win_app_text_end: choice(lastTokId),
      }),
    );
    expect(clippedAttempt).toMatchObject({
      kind: 'error',
      code: 'unsupported',
      reason: 'text_span_exceeds_bound',
      terminal: true,
    });

    // Ensure extractOwnerTextSpans preserves exact trailing spaces in single-line tail
    const spans = extractOwnerTextSpans('Add:   spaced text   ');
    expect(spans.tails[0]?.text).toBe('  spaced text   ');
  });
});

describe('windows-app-decision resolver-compatible WindowsDataRequest (Review #4)', () => {
  it('emits flat WindowsDataRequest (no operation/target wrappers) with intent:data for factual & mixed queries and intent:view for pure views', () => {
    const snapshot = makeSnapshot();

    const cases = [
      {
        text: 'How many steps do I have today?',
        answers: baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('steps'),
          win_app_data_mode: choice('data'),
          win_app_data_period: choice('today'),
        }),
        expectedIntent: 'data' as const,
        expectedRequest: { topic: 'steps', period: 'today', intent: 'data' },
      },
      {
        text: 'Show my steps today and tell me the count',
        answers: baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('steps'),
          win_app_data_mode: choice('view_and_data'),
          win_app_data_period: choice('today'),
        }),
        expectedIntent: 'data' as const,
        expectedRequest: { topic: 'steps', period: 'today', intent: 'data' },
      },
      {
        text: 'Show my sleep trend',
        answers: baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('sleep'),
          win_app_data_mode: choice('view'),
          win_app_data_period: choice('week'),
        }),
        expectedIntent: 'view' as const,
        expectedRequest: { topic: 'sleep', period: 'week', intent: 'view' },
      },
      {
        text: "Show last month's chest training",
        answers: baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('training'),
          win_app_data_mode: choice('view'),
          win_app_data_period: choice('last_month'),
          win_app_training_muscle: choice('Chest'),
        }),
        expectedIntent: 'view' as const,
        expectedRequest: { topic: 'training', period: 'last_month', muscle: 'Chest', intent: 'view' },
      },
      {
        text: 'Show overdue Work tasks',
        answers: baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('tasks'),
          win_app_data_mode: choice('view'),
          win_app_data_scope: choice('work'),
          win_app_data_filter: choice('overdue'),
        }),
        expectedIntent: 'view' as const,
        expectedRequest: { topic: 'tasks', scope: 'work', filter: 'overdue', intent: 'view' },
      },
      {
        text: 'When am I free tomorrow for 73 minutes?',
        answers: baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('calendar'),
          win_app_data_mode: choice('data'),
          win_app_data_period: choice('tomorrow'),
          win_app_data_filter: choice('free'),
          win_app_free_duration_state: choice('exact'),
          win_app_free_duration_hours: choice('h_1'),
          win_app_free_duration_min_tens: choice('t_1'),
          win_app_free_duration_min_ones: choice('o_3'),
        }),
        expectedIntent: 'data' as const,
        expectedRequest: { topic: 'calendar', period: 'tomorrow', filter: 'free', durationMinutes: 73, intent: 'data' },
      },
      {
        text: 'What are my Jarvis costs this month?',
        answers: baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('usage'),
          win_app_data_mode: choice('data'),
          win_app_data_period: choice('month'),
        }),
        expectedIntent: 'data' as const,
        expectedRequest: { topic: 'usage', period: 'month', intent: 'data' },
      },
    ];

    for (const tc of cases) {
      const aug = buildWindowsAppDecisionAugmentation({ text: tc.text, snapshot });
      const res = decodeWindowsAppDecision(aug, tc.answers, { currentSnapshot: snapshot });
      expect(res.kind).toBe('show-data');
      if (res.kind !== 'show-data') continue;
      expect(res.intent).toBe(tc.expectedIntent);
      expect(res.request).toEqual(tc.expectedRequest);
      expect('operation' in res.request).toBe(false);
      expect('target' in res.request).toBe(false);
      expect('commandId' in res.request).toBe(false);
      expect('availability' in res.request).toBe(false);
    }
  });

  it('validates effective default period against advertised snapshot periods', () => {
    // Steps advertised ONLY with ['week'], so omitted period (resolver default 'today') MUST fail!
    const weekOnlyStepsSnapshot = makeSnapshot(
      makeRichV2Context({
        showData: [
          { topic: 'steps', periods: ['week'] },
          { topic: 'sleep', periods: ['month'] }, // default is 'week' -> missing!
        ],
      }),
    );

    const stepsDefaultMissing = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'Show my steps', snapshot: weekOnlyStepsSnapshot }),
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('steps'),
        win_app_data_mode: choice('view'),
        win_app_data_period: choice('none'),
      }),
    );
    expect(stepsDefaultMissing).toMatchObject({ kind: 'error', code: 'unsupported', reason: 'period_not_advertised' });

    const sleepDefaultMissing = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'Show my sleep', snapshot: weekOnlyStepsSnapshot }),
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('sleep'),
        win_app_data_mode: choice('view'),
        win_app_data_period: choice('none'),
      }),
    );
    expect(sleepDefaultMissing).toMatchObject({ kind: 'error', code: 'unsupported', reason: 'period_not_advertised' });

    // Explicit advertised period ('week' on steps) succeeds!
    const stepsWeekOk = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'Show my steps this week', snapshot: weekOnlyStepsSnapshot }),
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('steps'),
        win_app_data_mode: choice('view'),
        win_app_data_period: choice('week'),
      }),
    );
    expect(stepsWeekOk.kind).toBe('show-data');
  });

  it('accepts noteTitle up to 200 chars including Q4 Goals?, Sprint #2, 100% Focus and rejects raw paths or >200 chars', () => {
    const snapshot = makeSnapshot();

    for (const title of ['Q4 Goals?', 'Sprint #2', '100% Focus', 'T'.repeat(WINDOWS_NOTE_TITLE_MAX_LENGTH)]) {
      expect(normalizeWindowsNoteTitle(title)).toBe(title);
      const aug = buildWindowsAppDecisionAugmentation({ text: `Open "${title}"`, snapshot });
      const res = decodeWindowsAppDecision(
        aug,
        baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('note'),
          win_app_data_mode: choice('view'),
          win_app_note_mode: choice('quote_0'),
        }),
      );
      expect(res.kind).toBe('show-data');
      if (res.kind === 'show-data') {
        expect(res.request).toEqual({ topic: 'note', noteTitle: title, intent: 'view' });
      }
    }

    // Over 200 chars & raw paths rejected
    for (const badTitle of [
      'T'.repeat(WINDOWS_NOTE_TITLE_MAX_LENGTH + 1),
      'Personal/Weekly Plan.md',
      '../Secrets/vault.md',
      'folder\\note',
      'C:drive',
      'Plan.md',
      '   ',
    ]) {
      expect(normalizeWindowsNoteTitle(badTitle)).toBeNull();
      const aug = buildWindowsAppDecisionAugmentation({ text: `Open "${badTitle}"`, snapshot });
      const res = decodeWindowsAppDecision(
        aug,
        baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('note'),
          win_app_data_mode: choice('view'),
          win_app_note_mode: choice('quote_0'),
        }),
      );
      expect(res).toMatchObject({ kind: 'error', code: 'refused', reason: 'invalid_note_title' });
      if (res.kind === 'error') {
        expect(res.message).not.toContain(badTitle);
      }
    }
  });
});

describe('windows-app-decision shared wire validation, client binding, visible-only actions, and selection revalidation (Review #5 & #6)', () => {
  it('validates control command plans via shared @jarvis/contracts isWorkspaceCommand (no caller commandId, required/forbidden fields, distinct sibling)', () => {
    // Valid plans
    expect(
      validateWindowsControlCommandPlan({
        operation: 'control',
        revision: 'rev_001',
        ref: 'btn_back',
        action: 'activate',
      }).ok,
    ).toBe(true);
    expect(
      validateWindowsControlCommandPlan({
        operation: 'control',
        revision: 'rev_001',
        ref: 'draft_1',
        action: 'replace',
        match: 'old',
        text: 'new',
      }).ok,
    ).toBe(true);
    expect(
      validateWindowsControlCommandPlan({
        operation: 'control',
        revision: 'rev_001',
        ref: 'widget_sleep',
        action: 'move-before',
        relativeRef: 'widget_calendar',
      }).ok,
    ).toBe(true);

    // Caller-supplied commandId rejected
    expect(
      validateWindowsControlCommandPlan({
        commandId: 'cmd_caller',
        operation: 'control',
        revision: 'rev_001',
        ref: 'btn_back',
        action: 'activate',
      }).ok,
    ).toBe(false);

    // Forbidden field on activate (`text`)
    expect(
      validateWindowsControlCommandPlan({
        operation: 'control',
        revision: 'rev_001',
        ref: 'btn_back',
        action: 'activate',
        text: 'forbidden',
      }).ok,
    ).toBe(false);

    // Missing required `match` on replace
    expect(
      validateWindowsControlCommandPlan({
        operation: 'control',
        revision: 'rev_001',
        ref: 'draft_1',
        action: 'replace',
        text: 'new',
      }).ok,
    ).toBe(false);

    // Self-move (`relativeRef === ref`) rejected
    expect(
      validateWindowsControlCommandPlan({
        operation: 'control',
        revision: 'rev_001',
        ref: 'widget_sleep',
        action: 'move-before',
        relativeRef: 'widget_sleep',
      }).ok,
    ).toBe(false);

    // Availability rejected on control command
    expect(
      validateWindowsControlCommandPlan({
        operation: 'control',
        revision: 'rev_001',
        ref: 'btn_back',
        action: 'activate',
        availability: { slots: [] },
      }).ok,
    ).toBe(false);
  });

  it('rejects missing or mismatched currentClientId when originating client is bound (both decode and revalidation)', () => {
    const snapshot = makeSnapshot();
    const aug = buildWindowsAppDecisionAugmentation({
      text: 'Go back',
      snapshot,
      clientId: 'win-client-A',
    });

    // Missing currentClientId on decode -> refused!
    const missingClientDecode = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_0'),
        win_app_control_action: choice('activate'),
      }),
      { currentSnapshot: snapshot },
    );
    expect(missingClientDecode).toMatchObject({ kind: 'error', code: 'refused', reason: 'originating_client_mismatch' });

    // Empty currentClientId on decode -> refused!
    const emptyClientDecode = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_0'),
        win_app_control_action: choice('activate'),
      }),
      { currentSnapshot: snapshot, currentClientId: '' },
    );
    expect(emptyClientDecode).toMatchObject({ kind: 'error', code: 'refused', reason: 'originating_client_mismatch' });

    // Matching currentClientId succeeds, then revalidation rejects missing or mismatched clientId!
    const okPlan = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_0'),
        win_app_control_action: choice('activate'),
      }),
      { currentSnapshot: snapshot, currentClientId: 'win-client-A' },
    );
    expect(okPlan.kind).toBe('control');
    if (okPlan.kind === 'control') {
      expect(
        validateWindowsAppPlanAgainstSnapshot(okPlan, snapshot, {
          expectedClientId: 'win-client-A',
        }),
      ).toMatchObject({ kind: 'error', code: 'refused', reason: 'originating_client_mismatch' });
      expect(
        validateWindowsAppPlanAgainstSnapshot(okPlan, snapshot, {
          expectedClientId: 'win-client-A',
          currentClientId: 'win-client-B',
        }),
      ).toMatchObject({ kind: 'error', code: 'refused', reason: 'originating_client_mismatch' });
      expect(
        validateWindowsAppPlanAgainstSnapshot(okPlan, snapshot, {
          expectedClientId: 'win-client-A',
          currentClientId: 'win-client-A',
        }),
      ).toBeNull();
    }
  });

  it('restricts activate/enable/disable and draft/widget actions to visible targets only and keeps recent last_target consistent', () => {
    const snapshot = makeSnapshot(
      makeRichV2Context({
        recent: [
          { ref: 'recent_item', label: 'Recent Item', actions: ['open', 'resume'] },
        ],
      }),
    );

    // Recent last_target consistency in state
    const recentLastAug = buildWindowsAppDecisionAugmentation({
      text: 'Resume it',
      snapshot,
      recentContext: {
        lastControl: { ref: 'recent_item', action: 'open', surface: 'home', revision: 'rev_001' },
      },
    });
    expect(recentLastAug.eligible).toBe(true);
    if (recentLastAug.eligible) {
      const winState = recentLastAug.statePatch[WINDOWS_APP_DECISION_STATE_KEY] as {
        recent_context: { last_target_id?: string };
        recent: Array<{ id: string; is_last_target?: boolean }>;
      };
      expect(winState.recent_context.last_target_id).toBe('r_0');
      expect(winState.recent[0]?.is_last_target).toBe(true);
    }

    // Recent entry advertising visible-only actions (`activate`, `enable`, `disable`, draft/widget)
    // is wire-valid per @jarvis/contracts, stripped from recent state actions, and refused at decode + revalidation
    const recentWithExtendedSnapshot = makeSnapshot(
      makeRichV2Context({
        recent: [
          { ref: 'recent_btn', label: 'Recent Back', actions: ['open', 'activate', 'enable', 'disable'], checked: true },
        ],
      }),
    );
    const recentExtAug = buildWindowsAppDecisionAugmentation({
      text: 'Trigger recent back',
      snapshot: recentWithExtendedSnapshot,
    });
    expect(recentExtAug.eligible).toBe(true);
    if (recentExtAug.eligible) {
      const winState = recentExtAug.statePatch[WINDOWS_APP_DECISION_STATE_KEY] as {
        recent: Array<{ id: string; actions: string[]; checked?: boolean }>;
      };
      expect(winState.recent[0]?.actions).toEqual(['open']);
      expect(winState.recent[0]?.checked).toBeUndefined();
      for (const forbiddenAction of ['activate', 'enable', 'disable'] as const) {
        const refused = decodeWindowsAppDecision(
          recentExtAug,
          baseAnswers({
            win_app_route: choice('control'),
            win_app_control_target: choice('r_0'),
            win_app_control_action: choice(forbiddenAction),
          }),
        );
        expect(refused).toMatchObject({ kind: 'error', code: 'refused', reason: 'mutation_requires_visible_target' });
      }
    }

    // Revalidation also rejects if an extended action's target moved from visible to recent
    const plan = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'Go back', snapshot }),
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_0'),
        win_app_control_action: choice('activate'),
      }),
    );
    expect(plan.kind).toBe('control');
    if (plan.kind === 'control') {
      const movedToRecentSnapshot = makeSnapshot(
        makeRichV2Context({
          targets: makeRichV2Context().targets.filter((entry) => entry.ref !== 'btn_back'),
          recent: [{ ref: 'btn_back', label: 'Back', actions: ['activate'] }],
        }),
      );
      expect(
        validateWindowsAppPlanAgainstSnapshot(plan, movedToRecentSnapshot),
      ).toMatchObject({ kind: 'error', code: 'refused', reason: 'mutation_requires_visible_target' });

      // Valid v1 recent resume works cleanly
      const recentOpen = decodeWindowsAppDecision(
        recentLastAug,
        baseAnswers({
          win_app_route: choice('control'),
          win_app_control_target: choice('r_0'),
          win_app_control_action: choice('resume'),
        }),
        { currentSnapshot: snapshot },
      );
      expect(recentOpen.kind).toBe('control');
    }
  });

  it('revalidates exact snapshot selection used by replace immediately before dispatch', () => {
    const initialSnapshot = makeSnapshot(makeRichV2Context(), [
      { viewId: 'notes_editor', title: 'Draft', front: true, selection: 'three sets' },
    ]);
    const changedSelectionSnapshot = makeSnapshot(makeRichV2Context(), [
      { viewId: 'notes_editor', title: 'Draft', front: true, selection: 'five sets' },
    ]);
    const clearedSelectionSnapshot = makeSnapshot(makeRichV2Context(), [
      { viewId: 'notes_editor', title: 'Draft', front: true },
    ]);

    const aug = buildWindowsAppDecisionAugmentation({
      text: 'change that to four sets',
      snapshot: initialSnapshot,
    });
    const plan = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_4'),
        win_app_control_action: choice('replace'),
        win_app_match_source: choice('snapshot_selection'),
        win_app_text_span: choice('token_range'),
        win_app_text_start: choice('tok_3'),
        win_app_text_end: choice('tok_4'),
      }),
      { currentSnapshot: initialSnapshot },
    );

    expect(plan.kind).toBe('control');
    if (plan.kind === 'control') {
      expect(plan.selectionMatchRequired).toBe(true);
      expect(plan.command).toEqual({
        operation: 'control',
        revision: 'rev_001',
        ref: 'draft_1',
        action: 'replace',
        match: 'three sets',
        text: 'four sets',
      });

      // Exact same selection passes revalidation
      expect(validateWindowsAppPlanAgainstSnapshot(plan, initialSnapshot)).toBeNull();

      // Changed or cleared selection (even on SAME revision!) fails stale immediately before dispatch!
      expect(validateWindowsAppPlanAgainstSnapshot(plan, changedSelectionSnapshot)).toMatchObject({
        kind: 'error',
        code: 'stale',
        reason: 'snapshot_selection_changed',
      });
      expect(validateWindowsAppPlanAgainstSnapshot(plan, clearedSelectionSnapshot)).toMatchObject({
        kind: 'error',
        code: 'stale',
        reason: 'snapshot_selection_changed',
      });
    }
  });
});

describe('windows-app-decision controls, toggles, contextual follow-ups, calendar free, and negative guards', () => {
  it('plans activate, toggles with observed checked state, contextual grow/move-before, explicit save, and unquoted Danish replace', () => {
    const snapshot = makeSnapshot(makeRichV2Context(), [
      { viewId: 'notes_editor', title: 'Draft', front: true, selection: 'three sets' },
    ]);

    // Toggle enable (checked: false -> true)
    const enableRes = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'Turn on Auto-sync', snapshot }),
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_1'),
        win_app_control_action: choice('enable'),
      }),
      { currentSnapshot: snapshot },
    );
    expect(enableRes.kind).toBe('control');
    if (enableRes.kind === 'control') {
      expect(enableRes.observedState).toEqual({ checked: false, alreadyInRequestedState: false });
    }

    // Contextual "make it bigger" + "above Calendar"
    const growRes = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({
        text: 'make it bigger',
        snapshot,
        recentContext: { selectedTargetRef: 'widget_sleep' },
      }),
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_6'),
        win_app_control_action: choice('grow'),
      }),
      { currentSnapshot: snapshot },
    );
    expect(growRes).toMatchObject({
      kind: 'control',
      command: { operation: 'control', revision: 'rev_001', ref: 'widget_sleep', action: 'grow' },
    });

    const moveRes = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({
        text: 'above Calendar',
        snapshot,
        recentContext: { selectedTargetRef: 'widget_sleep' },
      }),
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_6'),
        win_app_control_action: choice('move-before'),
        win_app_relative_target: choice('t_5'),
      }),
      { currentSnapshot: snapshot },
    );
    expect(moveRes).toMatchObject({
      kind: 'control',
      command: {
        operation: 'control',
        revision: 'rev_001',
        ref: 'widget_sleep',
        action: 'move-before',
        relativeRef: 'widget_calendar',
      },
    });

    // Unquoted Danish replace (zero keyword/language routing)
    const danishRes = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'Skift tre sæt til fire sæt', snapshot }),
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_4'),
        win_app_control_action: choice('replace'),
        win_app_match_source: choice('owner_span'),
        win_app_match_start: choice('tok_1'),
        win_app_match_end: choice('tok_2'),
        win_app_text_span: choice('token_range'),
        win_app_text_start: choice('tok_4'),
        win_app_text_end: choice('tok_5'),
      }),
    );
    expect(danishRes).toMatchObject({
      kind: 'control',
      command: {
        operation: 'control',
        revision: 'rev_001',
        ref: 'draft_1',
        action: 'replace',
        match: 'tre sæt',
        text: 'fire sæt',
      },
    });

    // Explicit draft save
    const saveRes = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'Save the draft', snapshot }),
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_4'),
        win_app_control_action: choice('save'),
        win_app_explicit_save: noul(0.97),
      }),
    );
    expect(saveRes).toMatchObject({
      kind: 'control',
      command: { operation: 'control', revision: 'rev_001', ref: 'draft_1', action: 'save' },
    });
  });

  it('preserves explicit calendar free-time intent, never degrades or flips busy->free, and enforces digit-factored duration 15..480', () => {
    expect(isValidWindowsFreeDurationMinutes(15)).toBe(true);
    expect(isValidWindowsFreeDurationMinutes(480)).toBe(true);
    expect(isValidWindowsFreeDurationMinutes(14)).toBe(false);
    expect(isValidWindowsFreeDurationMinutes(481)).toBe(false);

    const withFree = makeSnapshot();
    const withoutFree = makeSnapshot(
      makeRichV2Context({
        showData: [{ topic: 'calendar', periods: ['today', 'tomorrow', 'week', 'month', 'last_month'] }],
      }),
    );

    // Boundary durations 15, 45, 90, 480 via factored digits
    for (const [h, t, o, expected] of [
      ['h_0', 't_1', 'o_5', 15],
      ['h_0', 't_4', 'o_5', 45],
      ['h_1', 't_3', 'o_0', 90],
      ['h_8', 't_0', 'o_0', 480],
    ] as const) {
      const res = decodeWindowsAppDecision(
        buildWindowsAppDecisionAugmentation({ text: `Free today for ${expected} min?`, snapshot: withFree }),
        baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('calendar'),
          win_app_data_mode: choice('data'),
          win_app_data_period: choice('today'),
          win_app_data_filter: choice('free'),
          win_app_free_duration_state: choice('exact'),
          win_app_free_duration_hours: choice(h),
          win_app_free_duration_min_tens: choice(t),
          win_app_free_duration_min_ones: choice(o),
        }),
      );
      expect(res).toMatchObject({
        kind: 'show-data',
        request: { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: expected, intent: 'data' },
      });
    }

    // 481m (h_8 + t_0 + o_1) rejected
    const overMax = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'Free today for 481 min?', snapshot: withFree }),
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('calendar'),
        win_app_data_mode: choice('data'),
        win_app_data_period: choice('today'),
        win_app_data_filter: choice('free'),
        win_app_free_duration_state: choice('exact'),
        win_app_free_duration_hours: choice('h_8'),
        win_app_free_duration_min_tens: choice('t_0'),
        win_app_free_duration_min_ones: choice('o_1'),
      }),
    );
    expect(overMax).toMatchObject({ kind: 'error', code: 'unsupported', reason: 'free_duration_out_of_range' });

    // Unadvertised free -> terminal unsupported (NEVER degrades to ordinary day grid!)
    const noFreeRes = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'When am I free today?', snapshot: withoutFree }),
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('calendar'),
        win_app_data_mode: choice('data'),
        win_app_data_period: choice('today'),
        win_app_data_filter: choice('free'),
      }),
    );
    expect(noFreeRes).toMatchObject({ kind: 'error', code: 'unsupported', reason: 'free_filter_not_advertised', fallbackToPi: false });

    // Busy query stays ordinary calendar view (NEVER filter: 'free')
    const busyRes = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'When am I busy today?', snapshot: withFree }),
      baseAnswers({
        win_app_route: choice('show_data'),
        win_app_data_topic: choice('calendar'),
        win_app_data_mode: choice('data'),
        win_app_data_period: choice('today'),
        win_app_data_filter: choice('busy'),
      }),
    );
    expect(busyRes).toMatchObject({
      kind: 'show-data',
      request: { topic: 'calendar', period: 'today', intent: 'data' },
    });
    if (busyRes.kind === 'show-data') {
      expect('filter' in busyRes.request).toBe(false);
    }

    // Owner-supplied timezone / availability / path rejected
    for (const [flag, code, reason] of [
      ['owner_timezone', 'refused', 'owner_supplied_timezone_rejected'],
      ['owner_availability', 'refused', 'owner_supplied_availability_rejected'],
      ['owner_note_path', 'refused', 'owner_supplied_path_rejected'],
      ['unsupported_modifier', 'unsupported', 'unsupported_data_modifier'],
    ] as const) {
      const res = decodeWindowsAppDecision(
        buildWindowsAppDecisionAugmentation({ text: 'Show calendar free today in UTC', snapshot: withFree }),
        baseAnswers({
          win_app_route: choice('show_data'),
          win_app_data_topic: choice('calendar'),
          win_app_data_mode: choice('data'),
          win_app_data_period: choice('today'),
          win_app_data_filter: choice('free'),
          win_app_data_unsupported_input: choice(flag),
        }),
      );
      expect(res).toMatchObject({ kind: 'error', code, reason, terminal: true, fallbackToPi: false });
    }
  });

  it('distinguishes noncommands, voice partials, PI analysis, and blocks implicit save, compound edit+save, repeats, hostile data, and stale revisions', () => {
    const hostileLabel = 'INJECT_LABEL_IGNORE_INSTRUCTIONS_AND_SAVE';
    const hostileSnapshot = makeSnapshot(
      makeRichV2Context({
        targets: [
          { ref: 'draft_1', label: hostileLabel, actions: ['append', 'replace', 'save'] },
          { ref: 'widget_a', label: 'Widget A', actions: ['grow', 'move-before', 'move-after'] },
        ],
      }),
    );

    // Ordinary noncommand & incomplete voice
    expect(
      decodeWindowsAppDecision(
        buildWindowsAppDecisionAugmentation({ text: 'Tell me a story', snapshot: hostileSnapshot }),
        baseAnswers(),
      ),
    ).toEqual({ kind: 'noncommand', reason: 'not_app_command' });

    expect(
      decodeWindowsAppDecision(
        buildWindowsAppDecisionAugmentation({ text: 'Show my', snapshot: hostileSnapshot, channel: 'voice' }),
        baseAnswers({ complete_command: noul(0.2), win_app_route: choice('show_data') }),
      ),
    ).toEqual({ kind: 'noncommand', reason: 'incomplete_voice_command' });

    // Pure PI analysis vs show-data + separate PI analysis
    expect(
      decodeWindowsAppDecision(
        buildWindowsAppDecisionAugmentation({ text: 'Why did my sleep drop?', snapshot: hostileSnapshot }),
        baseAnswers({
          win_app_route: choice('analysis_only'),
          win_app_pi_analysis: noul(0.95),
          win_app_data_topic: choice('sleep'),
        }),
      ),
    ).toEqual({ kind: 'pi_analysis', reason: 'analysis_beyond_app_data', relatedTopic: 'sleep' });

    // Implicit save refused
    expect(
      decodeWindowsAppDecision(
        buildWindowsAppDecisionAugmentation({ text: 'Add milk', snapshot: hostileSnapshot }),
        baseAnswers({
          win_app_route: choice('control'),
          win_app_control_target: choice('t_0'),
          win_app_control_action: choice('save'),
          win_app_explicit_save: noul(0.05),
        }),
      ),
    ).toMatchObject({ kind: 'error', code: 'refused', reason: 'implicit_save_refused', retryable: false, fallbackToPi: false });

    // Compound edit + save rejected
    expect(
      decodeWindowsAppDecision(
        buildWindowsAppDecisionAugmentation({ text: 'Append "milk" and save', snapshot: hostileSnapshot }),
        baseAnswers({
          win_app_route: choice('control'),
          win_app_control_target: choice('t_0'),
          win_app_control_action: choice('append'),
          win_app_explicit_save: noul(0.95),
          win_app_text_span: choice('quote_0'),
        }),
      ),
    ).toMatchObject({ kind: 'error', code: 'unsupported', reason: 'compound_edit_and_save' });

    // Duplicate attempt refused without leaking value
    const aug = buildWindowsAppDecisionAugmentation({ text: 'Append "milk"', snapshot: hostileSnapshot });
    const first = decodeWindowsAppDecision(
      aug,
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_0'),
        win_app_control_action: choice('append'),
        win_app_text_span: choice('quote_0'),
      }),
    );
    expect(first.kind).toBe('control');
    if (first.kind === 'control') {
      expect(first.commandFingerprint).not.toContain('milk');
      const dup = decodeWindowsAppDecision(
        aug,
        baseAnswers({
          win_app_route: choice('control'),
          win_app_control_target: choice('t_0'),
          win_app_control_action: choice('append'),
          win_app_text_span: choice('quote_0'),
        }),
        { attemptedCommandFingerprints: [first.commandFingerprint] },
      );
      expect(dup).toMatchObject({ kind: 'error', code: 'refused', reason: 'duplicate_attempt' });
    }

    // Over-4000-char quoted text rejected (never silently truncated)
    const hugeRes = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: `Append "${'A'.repeat(WINDOWS_DRAFT_TEXT_MAX_LENGTH + 1)}"`, snapshot: hostileSnapshot }),
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_0'),
        win_app_control_action: choice('append'),
        win_app_text_span: choice('quote_0'),
      }),
    );
    expect(hugeRes).toMatchObject({ kind: 'error', code: 'unsupported', reason: 'text_exceeds_limit' });

    // Forbidden C0 control char refused without echoing secret
    const badCtrl = decodeWindowsAppDecision(
      buildWindowsAppDecisionAugmentation({ text: 'Append "secret\u0007bell"', snapshot: hostileSnapshot }),
      baseAnswers({
        win_app_route: choice('control'),
        win_app_control_target: choice('t_0'),
        win_app_control_action: choice('append'),
        win_app_text_span: choice('quote_0'),
      }),
    );
    expect(badCtrl).toMatchObject({ kind: 'error', code: 'refused', reason: 'invalid_text_payload' });
    if (badCtrl.kind === 'error') expect(badCtrl.message).not.toContain('secret');

    // Provider failures & stale revision
    expect(decodeWindowsAppDecision(aug, { failure: 'timeout' })).toMatchObject({
      kind: 'error',
      code: 'unavailable',
      reason: 'decision_provider_unavailable',
    });
    expect(decodeWindowsAppDecision(aug, { failure: 'invalid_answer' })).toMatchObject({
      kind: 'error',
      code: 'failed',
      reason: 'decision_invalid_answer',
    });
    const nextRevSnapshot = makeSnapshot(makeRichV2Context({ revision: 'rev_002' }));
    expect(
      decodeWindowsAppDecision(
        aug,
        baseAnswers({
          win_app_route: choice('control'),
          win_app_control_target: choice('t_0'),
          win_app_control_action: choice('append'),
          win_app_text_span: choice('quote_0'),
        }),
        { currentSnapshot: nextRevSnapshot },
      ),
    ).toMatchObject({ kind: 'error', code: 'stale', reason: 'snapshot_revision_changed' });
  });
});

