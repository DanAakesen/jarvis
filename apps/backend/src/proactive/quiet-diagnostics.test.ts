import { describe, expect, it } from 'vitest';
import {
  classifyBrainQuietDiagnostic,
  classifyEventExplainQuietDiagnostic,
  classifyWakeQuietDiagnostic,
} from './quiet-diagnostics.js';
import type { SourceStatus } from './types.js';
import type { WakeLogEntry } from './wake-log.js';

const baseBrain = {
  available: true,
  enabled: true,
  paused: false,
  budgetState: 'ok' as const,
  slotsRemaining: 10,
  slotsQuiet: false,
  lastTick: null,
  lastWake: null,
  lastSuccessfulWakeAt: null,
  lastOutreach: null,
  lastDigest: null,
  situation: { missingSources: [], staleSources: [], disabledSources: [] },
  sources: [] as SourceStatus[],
};

describe('quiet diagnostics (Item 2)', () => {
  it('confirms delivery only when an owner-visible chat message was recorded', () => {
    const delivered = classifyBrainQuietDiagnostic({
      ...baseBrain,
      lastWake: { at: '2026-11-16T09:00:00.000Z', outcome: 'ok' },
      lastOutreach: { at: '2026-11-16T09:00:00.000Z', outcome: 'sent' },
    });
    expect(delivered).toMatchObject({
      status: 'delivered',
      reason: null,
      deliveryConfirmed: true,
      deliveryEvidence: 'chat_message',
      lastSuccessfulCheckAt: '2026-11-16T09:00:00.000Z',
    });

    const silentOk = classifyBrainQuietDiagnostic({
      ...baseBrain,
      lastWake: { at: '2026-11-16T09:00:00.000Z', outcome: 'ok' },
      lastOutreach: { at: '2026-11-16T09:00:00.000Z', outcome: 'quiet' },
    });
    expect(silentOk).toMatchObject({
      status: 'quiet',
      reason: 'intentional_silence',
      deliveryConfirmed: false,
      deliveryEvidence: 'none',
      lastSuccessfulCheckAt: '2026-11-16T09:00:00.000Z',
    });
  });

  it('distinguishes paused, budget, delayed, no_new_evidence, filtered, failed_delivery, and source health', () => {
    expect(classifyBrainQuietDiagnostic({ ...baseBrain, paused: true })).toMatchObject({
      status: 'blocked', reason: 'paused', deliveryConfirmed: false,
    });
    expect(classifyBrainQuietDiagnostic({ ...baseBrain, budgetState: 'exhausted' })).toMatchObject({
      status: 'blocked', reason: 'budget', deliveryConfirmed: false,
    });
    expect(classifyBrainQuietDiagnostic({ ...baseBrain, slotsRemaining: 0 })).toMatchObject({
      status: 'delayed', reason: 'delayed', deliveryConfirmed: false,
    });
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain,
      lastTick: { at: '2026-11-16T09:30:00.000Z', outcome: 'idle' },
      lastSuccessfulWakeAt: '2026-11-16T08:00:00.000Z',
    })).toMatchObject({
      status: 'quiet', reason: 'no_new_evidence', lastSuccessfulCheckAt: '2026-11-16T08:00:00.000Z',
    });
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain,
      lastOutreach: { at: '2026-11-16T09:30:00.000Z', outcome: 'held', reason: 'Missing verified source evidence.' },
    })).toMatchObject({
      status: 'quiet', reason: 'filtered', deliveryConfirmed: false,
    });
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain,
      lastWake: { at: '2026-11-16T09:30:00.000Z', outcome: 'error' },
      lastSuccessfulWakeAt: '2026-11-16T07:00:00.000Z',
    })).toMatchObject({
      status: 'failed', reason: 'failed_delivery', lastSuccessfulCheckAt: '2026-11-16T07:00:00.000Z',
    });
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain,
      sources: [{ id: 'mail', label: 'Mail', enabled: true, state: 'unavailable', reason: 'provider_timeout', observedAt: null }],
    })).toMatchObject({
      status: 'failed', reason: 'failed_source', sourceHealth: { failed: ['mail'] },
    });
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain,
      situation: { missingSources: ['calendar'], staleSources: [], disabledSources: [] },
    })).toMatchObject({
      status: 'quiet', reason: 'missing_source', sourceHealth: { missing: ['calendar'] },
    });
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain,
      situation: { missingSources: [], staleSources: ['x'], disabledSources: [] },
    })).toMatchObject({
      status: 'quiet', reason: 'stale_source', sourceHealth: { stale: ['x'] },
    });
  });

  it('prefers newer pause, failure or silence evidence over an older delivery or digest', () => {
    const delivered = { at: '2026-11-16T09:00:00.000Z', outcome: 'sent' as const };
    expect(classifyBrainQuietDiagnostic({ ...baseBrain, paused: true, lastOutreach: delivered })).toMatchObject({
      status: 'blocked', reason: 'paused', deliveryConfirmed: false, deliveryEvidence: 'none',
    });
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain,
      lastDigest: { at: '2026-11-10T07:00:00.000Z', outcome: 'digest sent outreach' },
      lastWake: { at: '2026-11-16T09:30:00.000Z', outcome: 'error' },
    })).toMatchObject({ status: 'failed', deliveryConfirmed: false });
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain,
      lastDigest: { at: '2026-11-10T07:00:00.000Z', outcome: 'digest sent outreach' },
      lastWake: { at: '2026-11-16T09:30:00.000Z', outcome: 'ok' },
    })).toMatchObject({ status: 'quiet', reason: 'intentional_silence', deliveryConfirmed: false });
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain,
      lastOutreach: delivered,
      lastTick: { at: '2026-11-16T09:10:00.000Z', outcome: 'idle' },
    })).toMatchObject({ status: 'delivered', deliveryConfirmed: true });
  });

  it('lets the ticker\'s real refusals and failures outrank an older delivery or digest', () => {
    const delivered = { at: '2026-11-16T09:00:00.000Z', outcome: 'sent' as const };
    const newer = (outcome: string) => ({ at: '2026-11-16T09:30:00.000Z', outcome });
    for (const outcome of ['spaced', 'daily_budget', 'daily_cap', 'waiting']) {
      expect(classifyBrainQuietDiagnostic({ ...baseBrain, lastOutreach: delivered, lastTick: newer(outcome) }))
        .toMatchObject({ status: 'delayed', reason: 'delayed', deliveryConfirmed: false, deliveryEvidence: 'none' });
    }
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain, lastDigest: { at: '2026-11-10T07:00:00.000Z', outcome: 'digest sent outreach' }, lastTick: newer('failed'),
    })).toMatchObject({ status: 'failed', deliveryConfirmed: false });
    expect(classifyBrainQuietDiagnostic({ ...baseBrain, lastOutreach: delivered, lastTick: newer('budget_exhausted') }))
      .toMatchObject({ status: 'blocked', reason: 'budget', deliveryConfirmed: false });
    expect(classifyBrainQuietDiagnostic({ ...baseBrain, lastOutreach: delivered, lastTick: newer('daily_cap') }).summary)
      .toMatch(/daily limit/);
    // A refusal older than the delivery does not hide it.
    expect(classifyBrainQuietDiagnostic({
      ...baseBrain, lastOutreach: { at: '2026-11-16T09:40:00.000Z', outcome: 'sent' }, lastTick: newer('spaced'),
    })).toMatchObject({ status: 'delivered', deliveryConfirmed: true });
  });

  it('classifies wake-log entries and event explanations accurately', () => {
    const silentWake: WakeLogEntry = {
      at: '2026-11-16T08:00:00.000Z', trigger: 'scheduled',
      outcomes: [{ code: 'quiet', count: 1, reason: 'unchanged' }], messages: [],
    };
    expect(classifyWakeQuietDiagnostic(silentWake)).toEqual({
      quietReason: 'no_new_evidence', deliveryConfirmed: false, lastSuccessfulCheckAt: '2026-11-16T08:00:00.000Z',
    });

    const failedWake: WakeLogEntry = {
      at: '2026-11-16T08:30:00.000Z', trigger: 'scheduled',
      outcomes: [{ code: 'failed', count: 1 }], messages: [],
    };
    expect(classifyWakeQuietDiagnostic(failedWake)).toEqual({
      quietReason: 'failed_delivery', deliveryConfirmed: false, lastSuccessfulCheckAt: null,
    });

    expect(classifyEventExplainQuietDiagnostic({
      state: 'handled', outcome: 'background_outreach:sent', nextStep: null, why: 'Sent.',
    })).toEqual({ quietReason: null, deliveryConfirmed: true });

    expect(classifyEventExplainQuietDiagnostic({
      state: 'closed_below_floor', outcome: 'priority_below_floor', nextStep: null, why: 'Below floor.',
    })).toEqual({ quietReason: 'filtered', deliveryConfirmed: false });

    for (const outcome of ['stale', 'baseline']) {
      expect(classifyEventExplainQuietDiagnostic({
        state: 'closed_other', outcome, nextStep: null, why: 'Not reviewed.',
      })).toEqual({ quietReason: 'filtered', deliveryConfirmed: false });
    }
    expect(classifyEventExplainQuietDiagnostic({
      state: 'waiting', outcome: 'background_outreach:held:delivery_error:timeout', nextStep: 'wake', why: 'Waiting.',
    })).toEqual({ quietReason: 'failed_delivery', deliveryConfirmed: false });
  });

  it('surfaces lastUrgentSpacingBypass reason and timestamp in brain diagnostics', () => {
    const withoutBypass = classifyBrainQuietDiagnostic({
      ...baseBrain,
      lastWake: { at: '2026-11-16T09:00:00.000Z', outcome: 'ok' },
    });
    expect(withoutBypass.lastUrgentSpacingBypass).toBeUndefined();

    const withBypass = classifyBrainQuietDiagnostic({
      ...baseBrain,
      lastWake: { at: '2026-11-16T09:05:00.000Z', outcome: 'ok' },
      lastUrgentSpacingBypass: {
        at: '2026-11-16T09:05:00.000Z',
        reason: 'imminent_owner_event',
      },
    });
    expect(withBypass.lastUrgentSpacingBypass).toEqual({
      at: '2026-11-16T09:05:00.000Z',
      reason: 'imminent_owner_event',
    });
  });
});
