import { describe, expect, it } from 'vitest';
import { systemSmokeCheckIds, type SystemSmokeStatus, type SystemStatusEntry } from '@jarvis/contracts';
import { createSystemStatusReader, createSystemSmokeReader } from './system-status.js';

const checkAt = '2026-11-19T01:00:00.000Z';

describe('system status evidence', () => {
  it('ages a backend error out of degraded status without hiding the historical record', async () => {
    let now = Date.parse(checkAt);
    const reader = createSystemStatusReader({}, 'abc1234', () => now);
    const initial = await reader.read();
    expect(initial.entries.find(entry => entry.id === 'last_error')).toMatchObject({
      status: 'ok',
      details: { occurredAt: null, recent: false },
    });

    reader.recordError('/synthetic', 503);
    now += 1_000;
    expect((await reader.read()).entries.find(entry => entry.id === 'last_error')).toMatchObject({
      status: 'degraded',
      details: {
        occurredAt: checkAt,
        route: '/synthetic',
        statusCode: 503,
        recent: true,
      },
    });

    now += 6 * 60_000;
    expect((await reader.read()).entries.find(entry => entry.id === 'last_error')).toMatchObject({
      status: 'ok',
      details: { occurredAt: checkAt, recent: false },
    });
  });

  it('keeps successful runtime evidence through inactivity', async () => {
    let now = Date.parse(checkAt);
    const reader = createSystemStatusReader({
      'foundry.chat': async () => ({
        status: 'unknown',
        details: { configured: true, engine: 'pi', runtimeProbe: 'not_run' },
      }),
    }, undefined, () => now);
    reader.recordEvidence('foundry.chat', {
      status: 'ok',
      checkedAt: checkAt,
      details: { engine: 'pi', evidence: 'runtime-turn', channel: 'chat', outcome: 'ok' },
    });

    expect((await reader.read()).entries.find(entry => entry.id === 'foundry.chat')).toMatchObject({
      status: 'ok',
      checkedAt: checkAt,
      details: { configured: true, runtimeProbe: 'runtime', outcome: 'ok' },
    });

    now += 16 * 60_000;
    expect((await reader.read()).entries.find(entry => entry.id === 'foundry.chat')).toMatchObject({
      status: 'ok',
      checkedAt: checkAt,
      details: { runtimeProbe: 'runtime', lastEvidenceAt: checkAt },
    });
  });

  it('keeps a failure through inactivity and clears it on a successful run', async () => {
    let now = Date.parse(checkAt);
    const reader = createSystemStatusReader({
      runner: async () => ({ status: 'unknown', details: { configured: true, healthProbe: 'not_run' } }),
    }, undefined, () => now);
    reader.recordEvidence('runner', { status: 'down', checkedAt: checkAt, details: { reason: 'runner_failed' } });
    now += 16 * 60_000;
    expect((await reader.read()).entries.find(entry => entry.id === 'runner')).toMatchObject({
      status: 'down', checkedAt: checkAt,
      details: { runtimeProbe: 'runtime', reason: 'runner_failed' },
    });
    reader.recordEvidence('runner', { status: 'ok', checkedAt: new Date(now).toISOString() });
    const recovered = (await reader.read()).entries.find(entry => entry.id === 'runner');
    expect(recovered?.status).toBe('ok');
    expect(recovered?.details).not.toHaveProperty('lastRuntimeStatus');
    expect(recovered?.details).not.toHaveProperty('reason');
  });

  it('recovers the latest conclusive result after a restart and exposes unreadable evidence', async () => {
    let now = Date.parse(checkAt);
    let unavailable = false;
    const rows = new Map<string, SystemStatusEntry>();
    const store = {
      async write(entry: SystemStatusEntry) { rows.set(entry.id, entry); },
      async read() {
        if (unavailable) throw new Error('offline');
        return [...rows.values()];
      },
    };
    const probes = { runner: async () => ({ status: 'ok' as const, details: { configured: true } }) };
    const create = () => createSystemStatusReader(probes, undefined, () => now, store);
    const first = create();
    first.recordEvidence('runner', { status: 'down', checkedAt: checkAt });
    await first.flush();
    now += 86_400_000;
    const next = create();
    next.recordEvidence('runner', { status: 'unknown', checkedAt: new Date(now).toISOString() });
    expect((await next.read()).entries.find(entry => entry.id === 'runner')).toMatchObject({ status: 'down', checkedAt: checkAt });
    next.recordEvidence('runner', { status: 'ok', checkedAt: new Date(now).toISOString() });
    next.recordEvidence('runner', { status: 'down', checkedAt: checkAt });
    expect((await next.read()).entries.find(entry => entry.id === 'runner')?.status).toBe('ok');
    unavailable = true;
    expect((await next.read()).entries.find(entry => entry.id === 'runner')).toMatchObject({
      status: 'unknown', details: { reason: 'status_history_unavailable' },
    });
  });

  it('maps the embedding smoke check without claiming a runner check', async () => {
    const reader = createSystemStatusReader({
      'foundry.embeddings': async () => ({ status: 'unknown', details: { configured: true } }),
      runner: async () => ({ status: 'ok', details: { configured: true } }),
    }, undefined, () => Date.parse(checkAt), {
      read: async () => [{ id: 'runner', status: 'down', checkedAt: checkAt, details: { smokeCheck: 'research' } }],
      write: async () => {},
    });
    const smoke: SystemSmokeStatus = {
      checkedAt: checkAt,
      entries: systemSmokeCheckIds.map(id => ({
        id,
        status: id === 'foundry.embeddings' ? 'ok' : 'unknown',
        checkedAt: checkAt,
      })),
    };
    reader.recordSmoke(smoke);
    const snapshot = await reader.read();
    expect(snapshot.entries.find(entry => entry.id === 'foundry.embeddings')).toMatchObject({
      status: 'ok',
      details: { evidence: 'smoke', smokeCheck: 'foundry.embeddings' },
    });
    const runner = snapshot.entries.find(entry => entry.id === 'runner');
    expect(runner).toMatchObject({ status: 'ok', details: { configured: true } });
    expect(runner?.details).not.toHaveProperty('smokeCheck');
    expect(runner?.details).not.toHaveProperty('evidence');
  });

  it('does not convert a configuration read into a successful embedding invocation', async () => {
    const reader = createSystemStatusReader({
      'foundry.embeddings': async () => ({ status: 'ok', details: { configured: true, catalogue: 'live' } }),
    }, undefined, () => Date.parse(checkAt));
    const report = await createSystemSmokeReader(reader, {}, () => Date.parse(checkAt)).run();
    expect(report.entries.find(item => item.id === 'foundry.embeddings')?.status).toBe('unknown');
    const entry = (await reader.read()).entries.find(item => item.id === 'foundry.embeddings');
    expect(entry?.details).not.toHaveProperty('evidence');
  });

  it('reruns a probe on consecutive reads and retains the latest snapshot for diagnostics', async () => {
    let failed = false;
    const reader = createSystemStatusReader({
      runner: async () => {
        if (failed) throw new Error('check unavailable');
        return { status: 'unknown', details: { configured: true, healthProbe: 'not_run' } };
      },
    }, undefined, () => Date.parse(checkAt));
    reader.recordEvidence('runner', { status: 'ok', checkedAt: checkAt });
    expect((await reader.read()).entries.find(entry => entry.id === 'runner')?.status).toBe('ok');
    failed = true;
    expect((await reader.read()).entries.find(entry => entry.id === 'runner')).toMatchObject({
      status: 'down', details: { reason: 'check_failed' },
    });
    failed = false;
    expect(reader.peek?.()?.entries.find(entry => entry.id === 'runner')?.status).toBe('down');
    expect((await reader.read()).entries.find(entry => entry.id === 'runner')?.status).toBe('ok');
  });

  it('clears superseded failure details when newer runtime evidence succeeds', async () => {
    const reader = createSystemStatusReader({
      'foundry.chat': async () => ({
        status: 'unknown',
        details: { configured: true, engine: 'pi', runtimeProbe: 'not_run' },
      }),
    }, undefined, () => Date.parse(checkAt));
    reader.recordEvidence('foundry.chat', {
      status: 'down',
      checkedAt: checkAt,
      details: {
        configured: true, evidence: 'deploy-smoke', smokePart: 'core',
        reason: 'smoke_failed',
      },
    });
    await reader.read();
    reader.recordEvidence('foundry.chat', {
      status: 'ok',
      checkedAt: checkAt,
      details: {
        configured: true, evidence: 'runtime-turn', channel: 'chat',
        outcome: 'ok', source: 'turn',
      },
    });
    const entry = (await reader.read()).entries.find(candidate => candidate.id === 'foundry.chat')!;
    expect(entry).toMatchObject({
      status: 'ok',
      details: { evidence: 'runtime-turn', outcome: 'ok', runtimeProbe: 'runtime' },
    });
    expect(entry.details).not.toHaveProperty('reason');
    expect(entry.details).not.toHaveProperty('smokePart');
  });

  it('does not let smoke evidence overwrite an unconfigured component', async () => {
    const reader = createSystemStatusReader({
      runner: async () => ({
        status: 'down',
        details: { configured: false },
      }),
    }, undefined, () => Date.parse(checkAt));
    reader.recordEvidence('runner', {
      status: 'ok',
      checkedAt: checkAt,
      details: { configured: true, evidence: 'smoke' },
    });
    expect((await reader.read()).entries.find(entry => entry.id === 'runner')).toMatchObject({
      status: 'down',
      details: { configured: false },
    });
  });
});
