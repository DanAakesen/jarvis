import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import type { VaultSearchHit } from '../database/memory-store.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import { createPiRoutes } from './routes.js';
import { createMemoryPiStore } from './store.js';
import { createPiTurnRegistry } from './turns.js';
import type { WatchPicture } from './watch/picture.js';
import type { WatchView } from './watch/store.js';
import { parseP0Priorities } from './watches-status.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const ownerToken = 'owner.token.fixture';
const otherToken = 'other.token.fixture';
const bearer = (value: string) => `${['Bear', 'er'].join('')} ${value}`;
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

describe('GET /pi/watches (Item 1)', () => {
  it('parses all p0.md chunks without truncating later sections after long earlier content', () => {
    const longFiller = '- Alpha milestone detail '.repeat(120);
    const hits: VaultSearchHit[] = [
      {
        path: 'p0.md', heading: 'Top Priorities',
        content: `# Top Priorities\n${longFiller}\n- Track container registry release schedule`,
      },
      {
        path: 'p0.md', heading: 'Later Section Beyond 1500 Chars',
        content: '## Home & Travel\n- Verify winter tire booking before November\n- Renew passport before spring trip',
      },
    ];
    const items = parseP0Priorities(hits);
    expect(items.some((item) => item.text.includes('container registry release schedule'))).toBe(true);
    expect(items.some((item) => item.section === 'Home & Travel' && item.text.includes('winter tire booking'))).toBe(true);
    expect(items.some((item) => item.section === 'Home & Travel' && item.text.includes('Renew passport'))).toBe(true);
  });

  it('returns active derived, standing, stopped watches, full p0 coverage, costs, and enforces owner-only + disabled source privacy', async () => {
    const now = () => new Date('2026-11-16T10:00:00Z');
    const piStore = createMemoryPiStore(now);
    const proactive = createMemoryProactiveStore(config.auth.ownerObjectId);
    const signal = new AbortController().signal;
    await piStore.recordLook('w-derived-1', 'run-1', now(), signal);
    await piStore.allocateRunCost('run-1', 0.4, signal);

    const picture: Pick<WatchPicture, 'inspect'> = {
      async inspect() {
        return {
          open: [{
            id: 'w-derived-1',
            title: 'Container registry release schedule',
            why: 'Matches p0 container registry priority',
            change: 'New release published',
            stop: 'After v2 ships',
            inferred: false,
            basis: [{ source: 'notes', identity: 'p0.md', version: 'v1', verifiedAt: '2026-11-16T08:00:00.000Z' }],
            next: '2026-11-16T18:00:00.000Z',
            result: 'No release yet',
            checked: '2026-11-16T09:00:00.000Z',
            coverage: 'no automatic public reader',
            lastTold: {
              at: '2026-11-16T09:30:00.000Z', event: 'watch:w-derived-1', message: 'msg-123', link: 'p0.md', kind: 'standing',
            },
          }],
          closed: [{
            id: 'w-stopped-1',
            title: 'Old summer bike repair',
            anchors: [],
            at: '2026-11-01T10:00:00.000Z',
            owner: 'owner-msg-1',
            reason: 'Owner asked to stop watching',
          }],
          unavailable: false,
        };
      },
    };
    const standingWatches: WatchView[] = [{
      name: 'w-standing-1',
      title: 'Passport renewal appointment availability',
      excerpt: 'Check appointment slot availability',
      nextLook: '2026-11-16T12:00:00.000Z',
      lastLook: '2026-11-15T12:00:00.000Z',
      looksToday: 2,
      costTodayDkk: 0.12,
      costMonthDkk: 1.5,
    }];
    const vaultIndex = {
      async searchByPath(): Promise<VaultSearchHit[]> {
        return [
          {
            path: 'p0.md', heading: 'Engineering',
            content: '- Container registry release schedule',
          },
          {
            path: 'p0.md', heading: 'Personal',
            content: '- Passport renewal appointment availability\n- Uncovered winter tire booking reminder',
          },
        ];
      },
    };

    const app = buildApp(config, undefined, {
      modules: [{ id: 'pi', tools: [], registerRoutes: createPiRoutes({
        registry: createPiTurnRegistry(),
        auth: createPiAuth(config.auth.tenantId, 'A'.repeat(43)),
        monthlyCapDkk: 250,
        picture,
        watches: { async list() { return standingWatches; } },
        proactive,
        piStore,
        vaultIndex,
        now,
      }) }],
      auth: async (token) => {
        if (token === otherToken) return { objectId: '99999999-9999-4999-8999-999999999999', tenantId: config.auth.tenantId, displayName: 'Other' };
        if (token !== ownerToken) throw new Error('rejected');
        return { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' };
      },
    });
    apps.push(app);

    const forbidden = await app.inject({ method: 'GET', url: '/pi/watches', headers: { authorization: bearer(otherToken) } });
    expect(forbidden.statusCode).toBe(403);

    const response = await app.inject({ method: 'GET', url: '/pi/watches', headers: { authorization: bearer(ownerToken) } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    const body = response.json();
    expect(body).toMatchObject({
      paused: false,
      notesSourceEnabled: true,
      pictureUnavailable: false,
      costBasis: 'estimated_shared_wake',
      totals: {
        activeCount: 2,
        derivedCount: 1,
        standingCount: 1,
        stoppedCount: 1,
        uncoveredPriorityCount: 1,
        looksToday: 3,
      },
    });
    expect(body.derived[0]).toMatchObject({
      id: 'w-derived-1',
      looksToday: 1,
      costTodayDkk: 0.4,
      costMonthDkk: 0.4,
      costBasis: 'estimated_shared_wake',
      lastTold: { at: '2026-11-16T09:30:00.000Z', kind: 'standing', messageId: 'msg-123', link: 'p0.md' },
    });
    expect(body.priorityCoverageStatus).toBe('verified');
    expect(body.stopped[0]).toMatchObject({
      id: 'w-stopped-1',
      byOwner: true,
    });
    expect(body.uncoveredPriorities).toEqual([
      { section: 'Personal', text: 'Uncovered winter tire booking reminder' },
    ]);

    // When notes source is disabled, private note-derived watches & p0 priorities are suppressed.
    await proactive.settings.patch({ sources: { notes: false } });
    const redacted = await app.inject({ method: 'GET', url: '/pi/watches', headers: { authorization: bearer(ownerToken) } });
    expect(redacted.statusCode).toBe(200);
    expect(redacted.json()).toMatchObject({
      notesSourceEnabled: false,
      derived: [],
      stopped: [],
      priorities: [],
      uncoveredPriorities: [],
    });
    expect(redacted.json().disabledSources).toContain('notes');
  });

  it('surfaces pictureUnavailable honestly when the watch picture cannot be verified', async () => {
    const app = buildApp(config, undefined, {
      modules: [{ id: 'pi', tools: [], registerRoutes: createPiRoutes({
        registry: createPiTurnRegistry(),
        auth: createPiAuth(config.auth.tenantId, 'A'.repeat(43)),
        monthlyCapDkk: 250,
        picture: { async inspect() { return { open: [], closed: [], unavailable: true }; } },
      }) }],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    });
    apps.push(app);
    const res = await app.inject({ method: 'GET', url: '/pi/watches', headers: { authorization: bearer(ownerToken) } });
    expect(res.statusCode).toBe(200);
    expect(res.json().pictureUnavailable).toBe(true);
  });

  it('queries p0.md with the expanded shared path search limit (40) so late sections are represented in watch ranking', async () => {
    const searchLimits: Array<{ query: string; limit: number }> = [];
    const proactive = createMemoryProactiveStore(config.auth.ownerObjectId);
    const app = buildApp(config, undefined, {
      modules: [{ id: 'pi', tools: [], registerRoutes: createPiRoutes({
        registry: createPiTurnRegistry(),
        auth: createPiAuth(config.auth.tenantId, 'A'.repeat(43)),
        monthlyCapDkk: 250,
        proactive,
        vaultIndex: {
          async searchByPath(query, limit) {
            searchLimits.push({ query, limit });
            const earlyHits = Array.from({ length: 8 }, (_, idx) => ({
              path: 'p0.md',
              heading: `Early Section ${idx + 1}`,
              content: `## Early Section ${idx + 1}\n${'- Long early bullet with detailed notes '.repeat(12)}`,
            }));
            return [
              ...earlyHits,
              {
                path: 'p0.md',
                heading: 'Section 9 — Late Family Priority',
                content: '## Section 9 — Late Family Priority\n- Book dentist appointment for Jonas',
              },
            ];
          },
        },
      }) }],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    });
    apps.push(app);
    const res = await app.inject({ method: 'GET', url: '/pi/watches', headers: { authorization: bearer(ownerToken) } });
    expect(res.statusCode).toBe(200);
    expect(searchLimits).toEqual([{ query: 'p0.md', limit: 40 }]);
    expect(res.json().priorities).toContainEqual(expect.objectContaining({
      section: 'Section 9 — Late Family Priority',
      text: 'Book dentist appointment for Jonas',
    }));
  });

  it('pages p0.md within the SQL limit and reports unknown coverage instead of uncovered when watch evidence is unavailable', async () => {
    const calls: Array<{ limit: number; offset: number | undefined }> = [];
    const all = Array.from({ length: 45 }, (_, idx) => ({
      path: 'p0.md', heading: `Section ${idx}`, content: `## Section ${idx}\n- Priority number ${idx} alpha`,
    }));
    const app = buildApp(config, undefined, {
      modules: [{ id: 'pi', tools: [], registerRoutes: createPiRoutes({
        registry: createPiTurnRegistry(),
        auth: createPiAuth(config.auth.tenantId, 'A'.repeat(43)),
        monthlyCapDkk: 250,
        proactive: createMemoryProactiveStore(config.auth.ownerObjectId),
        picture: { async inspect() { return { open: [], closed: [], unavailable: false }; } },
        watches: { async list() { throw new Error('standing watches unreadable'); } },
        vaultIndex: {
          async searchByPath(_query, limit, _signal, offset = 0) {
            calls.push({ limit, offset });
            if (limit > 40) throw new RangeError('Vault path search bounds are invalid');
            return all.slice(offset, offset + limit);
          },
        },
      }) }],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    });
    apps.push(app);
    const res = await app.inject({ method: 'GET', url: '/pi/watches', headers: { authorization: bearer(ownerToken) } });
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual([{ limit: 40, offset: 0 }, { limit: 40, offset: 40 }]);
    const body = res.json();
    expect(body.standingUnavailable).toBe(true);
    expect(body.priorityCoverageStatus).toBe('unknown');
    expect(body.priorities).toHaveLength(45);
    expect(body.priorities.every((item: { coverageStatus: string; covered: boolean | null }) =>
      item.coverageStatus === 'unknown' && item.covered === null)).toBe(true);
    expect(body.uncoveredPriorities).toEqual([]);
    expect(body.unknownPriorities).toHaveLength(45);
    expect(body.totals).toMatchObject({ uncoveredPriorityCount: null, unknownPriorityCount: 45 });
  });

  it('verifies coverage across 121 chunks, reports unknown when a later page fails, and never reads p0.md with Notes off (#2611 R5)', async () => {
    const all = Array.from({ length: 121 }, (_, idx) => ({
      path: 'p0.md', heading: `Section ${idx}`, content: `## Section ${idx}\n- Priority number ${idx} alpha`,
    }));
    const calls: number[] = [];
    let failFromOffset = Infinity;
    const proactive = createMemoryProactiveStore(config.auth.ownerObjectId);
    const app = buildApp(config, undefined, {
      modules: [{ id: 'pi', tools: [], registerRoutes: createPiRoutes({
        registry: createPiTurnRegistry(),
        auth: createPiAuth(config.auth.tenantId, 'A'.repeat(43)),
        monthlyCapDkk: 250,
        proactive,
        picture: { async inspect() { return { open: [], closed: [], unavailable: false }; } },
        watches: { async list() { return []; } },
        vaultIndex: {
          async searchByPath(_query, limit, _signal, offset = 0) {
            calls.push(offset);
            if (offset >= failFromOffset) throw new Error('page unavailable');
            return all.slice(offset, offset + limit);
          },
        },
      }) }],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    });
    apps.push(app);
    const get = () => app.inject({ method: 'GET', url: '/pi/watches', headers: { authorization: bearer(ownerToken) } });

    const complete = (await get()).json();
    expect(calls).toEqual([0, 40, 80, 120]);
    expect(complete.priorityCoverageStatus).toBe('verified');
    expect(complete.priorities).toHaveLength(121);
    expect(complete.priorities.at(-1)).toMatchObject({ section: 'Section 120', coverageStatus: 'uncovered' });

    calls.length = 0;
    failFromOffset = 80;
    const partial = (await get()).json();
    expect(partial.priorityCoverageStatus).toBe('unknown');
    expect(partial.priorities).toEqual([]);
    expect(partial.uncoveredPriorities).toEqual([]);

    await proactive.settings.patch({ sources: { notes: false } });
    calls.length = 0;
    const off = (await get()).json();
    expect(calls).toEqual([]);
    expect(off).toMatchObject({ notesSourceEnabled: false, priorityCoverageStatus: 'disabled', priorities: [] });
  });
});
