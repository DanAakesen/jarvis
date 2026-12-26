import { describe, expect, it, vi } from 'vitest';
import { createMemoryProactiveStore, defaultProactiveSettings } from '../proactive/store.js';
import { createMemoryEventQueueStore } from '../proactive/events/event-queue.js';
import { sourceIds, type ProactiveSource, type SourceResult } from '../proactive/types.js';
import { createSourceChangePoller } from '../proactive/events/scheduled-producers.js';
import { hasCredentialMarkerDeep } from '../core/memory-policy.js';
import {
  createMemoryPiSituationStore,
  createPiSituationService,
  parsePiSituationState,
  piSituationHash,
  projectSourceObservations,
  sanitizeLegacyPiSituationState,
  PiSituationError,
  type PiSituationState,
} from './situation.js';
import { buildFullSituationState } from './situation.testkit.js';

const owner = '11111111-1111-4111-8111-111111111111';
const signal = () => new AbortController().signal;
const at = new Date('2026-11-19T05:00:00.000Z');

function state(overrides: Partial<PiSituationState> = {}): PiSituationState {
  return parsePiSituationState({
    version: 1,
    asOf: at.toISOString(),
    summary: 'One compact cross-source model.',
    summaryRefIds: ['mail:42', 'location:device'],
    sources: sourceIds.map((id) => ({
      id,
      state: id === 'mail' || id === 'location' ? 'fresh' : 'missing',
      observedAt: id === 'mail' || id === 'location' ? at.toISOString() : null,
      expiresAt: id === 'location' ? new Date(at.getTime() + 3_600_000).toISOString() : null,
      reason: id === 'mail' || id === 'location' ? null : 'not_observed',
      refIds: id === 'mail' ? ['mail:42'] : id === 'location' ? ['location:device'] : [],
    })),
    refs: [
      {
        id: 'mail:42', source: 'mail', identity: 'mail:42', label: 'Travel confirmation',
        observedAt: at.toISOString(), expiresAt: null, verifiedAt: at.toISOString(),
      },
      {
        id: 'location:device', source: 'location', identity: 'location:device', label: 'Near Copenhagen',
        observedAt: at.toISOString(), expiresAt: new Date(at.getTime() + 3_600_000).toISOString(),
        verifiedAt: at.toISOString(),
      },
    ],
    facts: [
      {
        id: 'fact:mail', source: 'mail', refIds: ['mail:42'], text: 'Flight confirmation exists.',
        observedAt: at.toISOString(), expiresAt: null, stale: false,
      },
      {
        id: 'fact:location', source: 'location', refIds: ['location:device'], text: 'Coarse position near Copenhagen.',
        observedAt: at.toISOString(), expiresAt: new Date(at.getTime() + 3_600_000).toISOString(), stale: false,
      },
    ],
    followUps: [{ id: 'follow:trip', text: 'Check the departure before leaving.', dueAt: null, refIds: ['mail:42'] }],
    ...overrides,
  });
}

function setup(sources: readonly ProactiveSource[] = []) {
  const store = createMemoryPiSituationStore(state().refs.map((ref) => ({
    ...ref,
    verifiedAt: ref.verifiedAt!,
    activatedAt: ref.verifiedAt!,
    invalidatedAt: null,
    staleReason: null,
  })));
  const proactive = createMemoryProactiveStore(owner, () => at);
  const service = createPiSituationService({
    owner,
    store,
    proactive,
    sources,
    now: () => at,
  });
  return { store, proactive, service };
}

/** A store whose 8 KiB context is full of owner-linked facts, so no further source metadata can be projected into it. */
async function setupFullContext(now: () => Date) {
  const observedAt = at.toISOString();
  const { state: full } = buildFullSituationState(observedAt);
  const seededAuthority = full.refs.map((ref) => ({
    ...ref, verifiedAt: ref.verifiedAt!, activatedAt: ref.verifiedAt!, invalidatedAt: null, staleReason: null,
  }));
  const store = createMemoryPiSituationStore(seededAuthority);
  const proactive = createMemoryProactiveStore(owner, now);
  const service = createPiSituationService({ owner, store, proactive, sources: [], now });
  await service.read(signal());
  for (const id of ['factory', 'nutrition', 'location'] as const) {
    await proactive.sources.upsert({
      id, label: id, enabled: true, state: 'ok', reason: null, observedAt,
    });
  }
  const record = store.records.get(owner)!;
  store.records.set(owner, {
    ...record, state: full, hash: piSituationHash(full), authoritativeRefs: seededAuthority,
  });
  store.authorities.set(owner, seededAuthority);
  return { full, store, proactive, service, observedAt };
}

describe('PI situational state', () => {
  it('initializes and persists a valid source-complete state on first read', async () => {
    const { service, store } = setup();
    const first = await service.read(signal());
    expect(first.revision).toBe(1);
    expect(first.state?.sources).toHaveLength(sourceIds.length);
    expect(first.state?.facts).toEqual([]);
    expect(store.records.get(owner)?.state).toEqual(first.state);
  });

  it('requires the bounded schema and refuses credentials', () => {
    expect(() => parsePiSituationState({ ...state(), summary: 'token ghp_' + 'A'.repeat(36) }))
      .toThrow(PiSituationError);
    expect(() => parsePiSituationState({ ...state(), facts: [{ ...state().facts[0]!, refIds: ['unknown'] }] }))
      .toThrow(PiSituationError);
    const tokenState = state();
    tokenState.sources.find(({ id }) => id === 'memory')!.refIds = ['memory:token'];
    tokenState.refs.push({
      id: 'memory:token', source: 'memory', identity: 'memory:token',
      label: 'Integration token', observedAt: at.toISOString(), expiresAt: null,
    });
    expect(() => parsePiSituationState({
      ...tokenState,
      facts: [...tokenState.facts, {
        id: 'fact:memory-token',
        source: 'memory',
        refIds: ['memory:token'],
        text: 'githubApiTokenValue=legacy-secret',
        observedAt: at.toISOString(),
        expiresAt: null,
        stale: false,
      }],
    })).toThrow(PiSituationError);
  });

  it.each([
    ['summary', (value: PiSituationState) => { value.summary = 'Legacy api_token=one'; }],
    ['source reason', (value: PiSituationState) => {
      value.sources.find(({ id }) => id === 'mail')!.reason = 'Legacy authToken=two';
    }],
    ['ref identity', (value: PiSituationState) => {
      value.refs[0]!.identity = 'mail:bearer_token=three';
    }],
    ['ref label', (value: PiSituationState) => {
      value.refs[0]!.label = 'Legacy privateTokenValue';
    }],
    ['fact id', (value: PiSituationState) => {
      value.facts[0]!.id = 'fact:accessTokenValue';
    }],
    ['fact text', (value: PiSituationState) => {
      value.facts[0]!.text = 'Legacy oauth_token=four';
    }],
    ['follow-up id', (value: PiSituationState) => {
      value.followUps[0]!.id = 'follow:refreshTokenValue';
    }],
    ['follow-up text', (value: PiSituationState) => {
      value.followUps[0]!.text = 'Legacy session_token=five';
    }],
    ['reference IDs', (value: PiSituationState) => {
      const oldId = value.refs[0]!.id;
      const newId = 'mail:githubApiTokenValue';
      value.refs[0]!.id = newId;
      value.sources.find(({ id }) => id === 'mail')!.refIds = [newId];
      value.summaryRefIds = value.summaryRefIds.map((id) => id === oldId ? newId : id);
      for (const item of [...value.facts, ...value.followUps]) {
        item.refIds = item.refIds.map((id) => id === oldId ? newId : id);
      }
    }],
  ] as const)('sanitizes a credential-like legacy %s before strict parse', (_name, mutate) => {
    const legacy = state();
    mutate(legacy);
    const sanitized = sanitizeLegacyPiSituationState(legacy);
    expect(sanitized.changed).toBe(true);
    expect(hasCredentialMarkerDeep(sanitized.state)).toBe(false);
    expect(() => parsePiSituationState(sanitized.state)).not.toThrow();
  });

  it('commits revision-checked state and rejects a stale hash without overwriting it', async () => {
    const { service, store } = setup();
    const first = await service.read(signal());
    const committed = await service.commit({
      expectedRevision: first.revision,
      expectedHash: first.hash,
      policyRevision: first.policyRevision,
      state: state(),
      activation: { id: '00000000-0000-4000-8000-000000000001', type: 'chat', source: 'chat', at },
    }, signal());
    expect(committed.record).toMatchObject({ revision: 2 });
    await expect(service.commit({
      expectedRevision: first.revision,
      expectedHash: first.hash,
      policyRevision: first.policyRevision,
      state: state(),
      activation: { id: '00000000-0000-4000-8000-000000000002', type: 'chat', source: 'chat', at },
    }, signal())).rejects.toMatchObject({ code: 'conflict' });
    expect(store.records.get(owner)?.revision).toBe(2);
  });

  it('refuses model-minted references that were never observed or verified by a provider', async () => {
    const store = createMemoryPiSituationStore();
    const proactive = createMemoryProactiveStore(owner, () => at);
    const service = createPiSituationService({
      owner,
      store,
      proactive,
      sources: [],
      now: () => at,
    });
    const first = await service.read(signal());
    await expect(service.commit({
      expectedRevision: first.revision,
      expectedHash: first.hash,
      policyRevision: first.policyRevision,
      state: state(),
      activation: { id: '00000000-0000-4000-8000-000000000024', type: 'chat', source: 'chat', at },
    }, signal())).rejects.toMatchObject({ code: 'invalid' });
    expect(store.records.get(owner)?.state.refs).toEqual([]);
  });

  it('canonicalizes reference identity, label and observation from provider authority', async () => {
    const { service, store } = setup();
    const first = await service.read(signal());
    const submitted = state();
    submitted.refs[0] = {
      ...submitted.refs[0]!,
      identity: 'invented-identity',
      label: 'Invented label',
      observedAt: new Date(at.getTime() - 1_000).toISOString(),
    };
    await service.commit({
      expectedRevision: first.revision,
      expectedHash: first.hash,
      policyRevision: first.policyRevision,
      state: submitted,
      activation: { id: '00000000-0000-4000-8000-000000000026', type: 'chat', source: 'chat', at },
    }, signal());
    expect(store.records.get(owner)?.state.refs[0]).toMatchObject({
      identity: 'mail:42',
      label: 'Travel confirmation',
      observedAt: at.toISOString(),
    });
  });

  it('applies a bounded patch without replacing unrelated source facts', async () => {
    const { service, store } = setup();
    const first = await service.read(signal());
    const initial = await service.commit({
      expectedRevision: first.revision,
      expectedHash: first.hash,
      policyRevision: first.policyRevision,
      state: state(),
      activation: { id: '00000000-0000-4000-8000-000000000014', type: 'chat', source: 'chat', at },
    }, signal());
    const patched = await service.patch({
      expectedRevision: initial.record.revision,
      expectedHash: initial.record.hash,
      policyRevision: first.policyRevision,
      patch: {
        upsertFacts: [{
          ...state().facts[0]!,
          text: 'Flight departure moved to 17:30.',
        }],
      },
      activation: { id: '00000000-0000-4000-8000-000000000015', type: 'chat', source: 'chat', at },
    }, signal());
    expect(patched).toMatchObject({ changed: true });
    expect(store.records.get(owner)?.state.facts).toEqual([
      expect.objectContaining({ id: 'fact:mail', text: 'Flight departure moved to 17:30.' }),
      expect.objectContaining({ id: 'fact:location', text: 'Coarse position near Copenhagen.' }),
    ]);
  });

  it('excludes disabled-source contributions while retaining explicit stale storage', async () => {
    const { service, store, proactive } = setup();
    const initial = await service.read(signal());
    const withExpiredMail = state();
    withExpiredMail.sources.find(({ id }) => id === 'mail')!.expiresAt =
      new Date(at.getTime() - 60_000).toISOString();
    await service.commit({
      expectedRevision: initial.revision,
      expectedHash: initial.hash,
      policyRevision: initial.policyRevision,
      state: withExpiredMail,
      activation: { id: '00000000-0000-4000-8000-000000000003', type: 'event', source: 'mail', at },
    }, signal());
    await proactive.settings.patch({ sources: { mail: false } });
    const latest = await service.read(signal());
    expect(latest.disabledSources).toContain('mail');
    expect(latest.state?.facts.some(({ source }) => source === 'mail')).toBe(false);

    const replacement = state();
    replacement.summary = 'A newer summary must not add mail data.';
    const result = await service.commit({
      expectedRevision: latest.revision,
      expectedHash: latest.hash,
      policyRevision: latest.policyRevision,
      state: replacement,
      activation: { id: '00000000-0000-4000-8000-000000000004', type: 'event', source: 'mail', at },
    }, signal());
    expect(result.excluded).toContain('mail');
    const stored = store.records.get(owner)!;
    expect(stored.state.summary).toBe('');
    expect(stored.state.summaryRefIds).toEqual([]);
    expect(stored.state.facts.filter(({ source }) => source === 'mail').every(({ stale }) => stale)).toBe(true);
    expect((await service.read(signal())).state?.facts.some(({ source }) => source === 'mail')).toBe(false);
  });

  it('rejects an unrelated commit rather than truncating preserved stale facts', async () => {
    const { service, store, proactive } = setup();
    const first = await service.read(signal());
    await service.commit({
      expectedRevision: first.revision,
      expectedHash: first.hash,
      policyRevision: first.policyRevision,
      state: state(),
      activation: {
        id: '00000000-0000-4000-8000-000000000030',
        type: 'chat',
        source: 'chat',
        at,
      },
    }, signal());
    await proactive.settings.patch({ sources: { mail: false } });
    const before = structuredClone(store.records.get(owner)!);
    const disabled = await service.read(signal());
    const submitted = structuredClone(disabled.state!);
    submitted.facts.push(...Array.from({ length: 23 }, (_, index) => ({
      id: `fact:limit:${index}`,
      source: 'location' as const,
      refIds: ['location:device'],
      text: 'L',
      observedAt: at.toISOString(),
      expiresAt: null,
      stale: false,
    })));
    await expect(service.commit({
      expectedRevision: disabled.revision,
      expectedHash: disabled.hash,
      policyRevision: disabled.policyRevision,
      state: submitted,
      activation: {
        id: '00000000-0000-4000-8000-000000000031',
        type: 'chat',
        source: 'chat',
        at,
      },
    }, signal())).rejects.toThrow(/24-fact limit/u);
    expect(store.records.get(owner)).toEqual(before);
  });

  it('bounds a full context while retaining authority when a refresh would add a 49th ref', async () => {
    const compactAt = '2026-11-19T05:00:00Z';
    const refSources = ['factory', 'nutrition', 'health', 'travel', 'location', 'weather'] as const;
    let refNumber = 0;
    const refs = refSources.flatMap((source) => Array.from({ length: 8 }, () => ({
      id: String(refNumber++),
      source,
      identity: 'x',
      label: 'x',
      observedAt: compactAt,
      expiresAt: null,
    })));
    const authority = refs.map((ref) => ({
      ...ref,
      activatedAt: ref.verifiedAt,
      invalidatedAt: null,
      staleReason: null,
    }));
    const store = createMemoryPiSituationStore(authority);
    const proactive = createMemoryProactiveStore(owner, () => at);
    await proactive.settings.patch({ sources: { weather: false } });
    for (const id of refSources) {
      await proactive.sources.upsert({
        id, label: id, enabled: id !== 'weather', state: 'ok', reason: null, observedAt: compactAt,
      });
    }
    const raw = parsePiSituationState({
      version: 1,
      asOf: compactAt,
      summary: '',
      summaryRefIds: [],
      sources: sourceIds.map((id) => {
        const sourceRefs = refs.filter((ref) => ref.source === id);
        return {
          id,
          state: sourceRefs.length ? 'fresh' as const : 'missing' as const,
          observedAt: sourceRefs.length ? compactAt : null,
          ...(sourceRefs.length ? { verifiedAt: compactAt } : {}),
          expiresAt: null,
          reason: sourceRefs.length ? null : 'not_observed',
          refIds: sourceRefs.map(({ id: value }) => value),
        };
      }),
      refs,
      facts: [],
      followUps: [],
    });
    store.records.set(owner, {
      owner,
      revision: 1,
      state: raw,
      hash: piSituationHash(raw),
      asOf: at,
      updatedAt: at,
      authoritativeRefs: authority,
      lastActivation: null,
    });
    const service = createPiSituationService({
      owner,
      store,
      proactive,
      sources: [{
        id: 'mail',
        label: 'Mail',
        async read() {
          return {
            source: 'mail' as const,
            state: 'ok' as const,
            reason: null,
            observedAt: at.toISOString(),
            facts: [{
              ref: 'mail:new',
              identity: 'mail:new',
              kind: 'mail',
              label: 'New',
              text: 'New mail',
              observedAt: at.toISOString(),
            }],
          };
        },
      }],
      now: () => at,
    });
    await expect(service.refresh('mail', signal())).resolves.toMatchObject({ changed: true, admissible: true });
    const committed = store.records.get(owner)!;
    expect(committed.state.refs).toHaveLength(48);
    expect(committed.authoritativeRefs).toHaveLength(49);
    expect(committed.authoritativeRefs.filter(({ source }) => source === 'mail')).toHaveLength(1);
    expect(committed.state.refs).toHaveLength(48);
    expect(committed.state.refs.filter(({ source }) => source === 'weather')).toHaveLength(8);
    expect(committed.state.sources.find(({ id }) => id === 'weather')?.refIds).toEqual([]);
    for (const source of committed.state.sources) {
      expect(source.refIds.every((refId) => committed.state.refs.some(({ id }) => id === refId))).toBe(true);
    }
  });

  it('honors explicit fact and ref removals inside disabled-source retention', async () => {
    const { service, store, proactive } = setup();
    const first = await service.read(signal());
    const initial = state();
    initial.facts.push({
      id: 'fact:mail:extra',
      source: 'mail',
      refIds: ['mail:42'],
      text: 'A second mail fact.',
      observedAt: at.toISOString(),
      expiresAt: null,
      stale: false,
    });
    const committed = await service.commit({
      expectedRevision: first.revision,
      expectedHash: first.hash,
      policyRevision: first.policyRevision,
      state: initial,
      activation: {
        id: '00000000-0000-4000-8000-000000000032',
        type: 'chat',
        source: 'chat',
        at,
      },
    }, signal());
    await proactive.settings.patch({ sources: { mail: false } });
    const disabled = await service.read(signal());
    const factRemoved = await service.patch({
      expectedRevision: committed.record.revision,
      expectedHash: committed.record.hash,
      policyRevision: disabled.policyRevision,
      patch: { removeFactIds: ['fact:mail:extra'] },
      activation: {
        id: '00000000-0000-4000-8000-000000000033',
        type: 'chat',
        source: 'chat',
        at,
      },
    }, signal());
    expect(store.records.get(owner)?.state.facts.some(({ id }) => id === 'fact:mail:extra'))
      .toBe(false);
    const refRemoved = await service.patch({
      expectedRevision: factRemoved.record.revision,
      expectedHash: factRemoved.record.hash,
      policyRevision: disabled.policyRevision,
      patch: { removeRefIds: ['mail:42'] },
      activation: {
        id: '00000000-0000-4000-8000-000000000034',
        type: 'chat',
        source: 'chat',
        at,
      },
    }, signal());
    const stored = refRemoved.record.state;
    expect(stored.refs.some(({ id }) => id === 'mail:42')).toBe(false);
    expect(stored.facts.some(({ refIds }) => refIds.includes('mail:42'))).toBe(false);
    expect(stored.followUps.some(({ refIds }) => refIds.includes('mail:42'))).toBe(false);
  });

  it('keeps location available when Weather is off and refuses a disabled source lookup', async () => {
    const location: ProactiveSource = {
      id: 'location',
      label: 'Location',
      async read() {
        return {
          source: 'location', state: 'ok', reason: null, observedAt: at.toISOString(),
          facts: [{
            ref: 'location:device', identity: 'location:device', kind: 'location',
            label: 'Near Copenhagen', text: 'Coarse position', observedAt: at.toISOString(),
          }],
        };
      },
    };
    const { service, proactive } = setup([location]);
    const initial = await service.read(signal());
    expect(initial.freshSources).not.toContain('location');
    await expect(service.refresh('location', signal())).resolves.toMatchObject({ changed: true });
    expect((await service.read(signal())).freshSources).toContain('location');
    await service.commit({
      expectedRevision: (await service.read(signal())).revision,
      expectedHash: (await service.read(signal())).hash,
      policyRevision: initial.policyRevision, state: state(),
      activation: { id: '00000000-0000-4000-8000-000000000005', type: 'chat', source: 'chat', at },
    }, signal());
    await proactive.settings.patch({ sources: { weather: false, location: true, mail: false } });
    await expect(service.lookup({ source: 'mail', ref: 'mail:42' }, signal())).rejects.toMatchObject({ code: 'invalid' });
    await expect(service.lookup({ source: 'location', ref: 'location:device' }, signal())).resolves.toMatchObject({
      source: 'location', ref: 'location:device',
    });
  });

  it('withholds credential-like legacy Memory state and lookup results from PI context', async () => {
    const memory: ProactiveSource = {
      id: 'memory',
      label: 'Memory',
      async read() {
        return {
          source: 'memory', state: 'ok', reason: null, observedAt: at.toISOString(),
          facts: [{
            ref: 'memory:42', identity: 'memory:42', kind: 'memory',
            label: 'githubApiTokenValue', text: 'bearer_token=fixture-secret',
            observedAt: at.toISOString(),
          }],
        };
      },
    };
    const { service, store, proactive } = setup([memory]);
    await proactive.sources.upsert({
      id: 'memory', label: 'Memory', enabled: true, state: 'ok', reason: null,
      observedAt: at.toISOString(),
    });
    const legacy = state();
    legacy.summary = 'Legacy bearerToken=fixture-secret';
    legacy.summaryRefIds = ['memory:42'];
    legacy.sources.find(({ id }) => id === 'memory')!.state = 'fresh';
    legacy.sources.find(({ id }) => id === 'memory')!.observedAt = at.toISOString();
    legacy.sources.find(({ id }) => id === 'memory')!.refIds = ['memory:42'];
    legacy.refs.push({
      id: 'memory:42', source: 'memory', identity: 'memory:42', label: 'githubApiTokenValue',
      observedAt: at.toISOString(), expiresAt: null,
    });
    legacy.facts.push({
      id: 'fact:memory', source: 'memory', refIds: ['memory:42'],
      text: 'bearer_token=fixture-secret', observedAt: at.toISOString(), expiresAt: null, stale: false,
    });
    store.records.set(owner, {
      owner,
      revision: 1,
      state: legacy,
      hash: piSituationHash(legacy),
      asOf: at,
      updatedAt: at,
      lastActivation: null,
    });

    const view = await service.read(signal());
    expect(view.state?.summary).toBe('');
    expect(view.state?.summaryRefIds).toEqual([]);
    expect(view.state?.refs.some(({ source }) => source === 'memory')).toBe(false);
    expect(view.state?.facts.some(({ source }) => source === 'memory')).toBe(false);
    expect(JSON.stringify(view.state)).not.toContain('bearer');
    expect(JSON.stringify(view.state)).not.toContain('githubApiToken');
    await expect(service.lookup({ source: 'memory', ref: 'memory:42' }, signal()))
      .rejects.toMatchObject({ code: 'redacted' });
  });

  it('marks only the failed source stale and keeps unrelated verified facts usable', async () => {
    const { service, store, proactive } = setup();
    const initial = await service.read(signal());
    await service.commit({
      expectedRevision: initial.revision, expectedHash: initial.hash, policyRevision: initial.policyRevision, state: state(),
      activation: { id: '00000000-0000-4000-8000-000000000006', type: 'scheduled', source: 'timer', at },
    }, signal());
    const baseline = store.records.get(owner)!;
    await service.markFailed({
      activation: {
        id: '00000000-0000-4000-8000-000000000007',
        type: 'scheduled',
        source: 'timer',
        at: new Date(at.getTime() + 60_000),
      },
      expectedRevision: baseline.revision,
      expectedHash: baseline.hash,
      sources: ['mail'],
    }, signal());
    expect(store.records.get(owner)?.state.facts.find(({ source }) => source === 'mail')?.stale).toBe(true);
    expect(store.records.get(owner)?.state.facts.find(({ source }) => source === 'location')?.stale).toBe(false);
    const failed = await service.read(signal());
    expect(failed.staleSources).not.toContain('location');
    expect(store.records.get(owner)?.state.summary).toBe('One compact cross-source model.');
    expect((await proactive.sources.list()).find(({ id }) => id === 'mail'))
      .toMatchObject({ state: 'stale', reason: 'activation_failed' });
    expect(failed.state?.summary).toBe('');
    expect(failed.state?.summaryRefIds).toEqual([]);
  });

  it('keeps the latest text a source reported in this process only, bounded, and never in the PI context', async () => {
    const { service, store, proactive } = setup();
    const observedAt = at.toISOString();
    const fact = (ref: string, text: string, kind: 'health' | 'mail' | 'location' = 'health') =>
      ({ ref, identity: ref, kind, label: `${kind} · ${ref}`, text, observedAt });
    const observe = (source: 'health' | 'mail' | 'location', facts: ReturnType<typeof fact>[]) =>
      service.observe(source, { source, state: 'ok', reason: null, observedAt, facts }, signal());
    await observe('health', [
      fact('progress', 'Squat up five kilos since June.' + ' x'.repeat(400)),
      fact('private', 'githubApiTokenValue=fixture-secret'),
    ]);
    await observe('mail', [fact('message', 'A confirmation subject', 'mail')]);
    await observe('location', [fact('device', 'Home address text', 'location')]);
    const view = await service.read(signal());
    const refs = new Map(view.state!.refs.map(ref => [ref.identity, ref]));
    const progress = view.observed!.get(refs.get('progress')!.id)!;
    expect(progress.materialHash).toBe(refs.get('progress')!.materialHash);
    expect(Array.from(progress.text!).length).toBe(500);
    // A credential-like fact is known and withheld, so it is not mistaken for text that has not arrived.
    expect(view.observed!.get(refs.get('private')!.id)).toMatchObject({ text: null });
    expect(view.observed!.has(refs.get('message')!.id)).toBe(false);
    expect(view.observed!.has(refs.get('device')!.id)).toBe(false);
    const { text } = await service.context(signal());
    expect(text).not.toContain('Squat up five');
    expect(JSON.stringify(store.records.get(owner))).not.toContain('Squat up five');

    // The next accepted observation replaces the text wholesale, and a disabled source keeps none.
    await observe('health', [fact('progress', 'Squat up six kilos.')]);
    const next = await service.read(signal());
    expect([...next.observed!.values()].map(entry => entry.text)).toEqual(['Squat up six kilos.']);
    await proactive.settings.patch({ sources: { health: false } });
    await observe('health', [fact('progress', 'Disabled.')]);
    expect([...(await service.read(signal())).observed!.values()]).toEqual([]);
  });

  it('refreshes one source observation and invalidates only facts tied to changed evidence', async () => {
    const { service, store } = setup();
    const first = await service.read(signal());
    await service.commit({
      expectedRevision: first.revision, expectedHash: first.hash, policyRevision: first.policyRevision,
      state: state(),
      activation: { id: '00000000-0000-4000-8000-000000000019', type: 'chat', source: 'chat', at },
    }, signal());
    await expect(service.observe('mail', {
      source: 'mail',
      state: 'ok',
      reason: null,
      observedAt: at.toISOString(),
      facts: [{
        ref: 'mail:42',
        identity: 'gmail-message:42',
        kind: 'mail',
        label: 'Travel confirmation',
        text: 'The itinerary now leaves at 17:30.',
        observedAt: at.toISOString(),
      }],
    }, signal())).resolves.toMatchObject({ changed: true, baseline: false });
    const facts = store.records.get(owner)!.state.facts;
    expect(facts.find(({ source }) => source === 'mail')).toMatchObject({
      stale: true,
      staleReason: 'source_material_changed',
    });
    expect(facts.find(({ source }) => source === 'location')).toMatchObject({ stale: false });
  });

  it('keeps durable observation receipts and digest events when model context is near its byte limit', async () => {
    const makeNearLimitState = (identityPadding: number) => {
      const observedAt = at.toISOString();
      const sources: PiSituationState['sources'] = sourceIds.map((id) => {
        const refs = id === 'factory' ? 8 : id === 'nutrition' ? 6 : id === 'location' ? 1 : 0;
        const refIds = Array.from({ length: refs }, (_, index) => `${id}:fixture-${index}`);
        return {
          id,
          state: refs > 0 ? 'fresh' as const : 'missing' as const,
          observedAt: refs > 0 ? observedAt : null,
          ...(refs > 0 ? { verifiedAt: observedAt } : {}),
          expiresAt: null,
          reason: refs > 0 ? null : 'not_observed',
          refIds,
        };
      });
      const refs = (['factory', 'nutrition', 'location'] as const).flatMap((source) => {
        const count = source === 'factory' ? 8 : source === 'nutrition' ? 6 : 1;
        return Array.from({ length: count }, (_, index) => {
          const value = `${source}:fixture-${index}`;
          return {
            id: value,
            source,
            identity: `fixture-identity-${value}-${'x'.repeat(identityPadding)}`,
            label: `Synthetic ${source} context`,
            observedAt,
            expiresAt: null,
            materialHash: 'a'.repeat(64),
            verifiedAt: observedAt,
          };
        });
      });
      return parsePiSituationState({
        ...state(),
        summary: '', summaryRefIds: [], sources, refs,
        facts: [{
          id: 'fact:fixture', source: 'factory', refIds: ['factory:fixture-0'],
          text: 'Synthetic owner fact retained during observation.', observedAt, expiresAt: null, stale: false,
        }],
        followUps: [{
          id: 'follow:fixture', text: 'Synthetic owner follow-up retained.', dueAt: null,
          refIds: ['factory:fixture-0'],
        }],
      });
    };
    let initial: PiSituationState | undefined;
    let initialBytes = 0;
    for (let padding = 0; padding <= 240; padding += 1) {
      try {
        const candidate = makeNearLimitState(padding);
        const bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
        if (bytes <= 7_990 && bytes > initialBytes) {
          initial = candidate;
          initialBytes = bytes;
        }
      } catch { /* The search only uses the bounded schema and never retains oversized fixtures. */ }
    }
    expect(initial).toBeDefined();
    expect(initialBytes).toBeGreaterThan(7_700);
    const observedTodoRefs = Array.from({ length: 8 }, (_, index) => ({
      id: `todos:${String(index).padStart(48, '0')}`,
      source: 'todos' as const,
      identity: `vault-task:synthetic-${index}`,
      label: 'Todo list',
      observedAt: at.toISOString(),
      expiresAt: null,
      materialHash: 'b'.repeat(64),
      verifiedAt: at.toISOString(),
    }));
    const fullContext = {
      ...initial!,
      sources: initial!.sources.map((entry) => entry.id === 'todos'
        ? { ...entry, state: 'fresh' as const, observedAt: at.toISOString(), verifiedAt: at.toISOString(),
          reason: null, refIds: observedTodoRefs.map(({ id }) => id) }
        : entry),
      refs: [...initial!.refs, ...observedTodoRefs],
    };
    expect(Buffer.byteLength(JSON.stringify(fullContext), 'utf8')).toBeGreaterThan(8_192);

    const seededAuthority = initial!.refs.map((ref) => ({
      ...ref,
      activatedAt: ref.verifiedAt!,
      invalidatedAt: null,
      staleReason: null,
    }));
    const store = createMemoryPiSituationStore(seededAuthority);
    const proactive = createMemoryProactiveStore(owner, () => at);
    const service = createPiSituationService({ owner, store, proactive, sources: [], now: () => at });
    await service.read(signal());
    for (const id of ['factory', 'nutrition', 'location'] as const) {
      await proactive.sources.upsert({
        id, label: id, enabled: true, state: 'ok', reason: null,
        observedAt: at.toISOString(),
      });
    }
    const record = store.records.get(owner)!;
    const hash = piSituationHash(initial!);
    store.records.set(owner, { ...record, state: initial!, hash, authoritativeRefs: seededAuthority });
    store.authorities.set(owner, seededAuthority);

    let facts = Array.from({ length: 35 }, (_, index) => ({
      ref: `vault-task:synthetic-${index}`,
      identity: `vault-task:synthetic-${index}`,
      kind: 'commitment' as const,
      label: 'Synthetic task',
      text: `Synthetic task ${index}`,
      observedAt: at.toISOString(),
    }));
    const queue = createMemoryEventQueueStore();
    const queued: unknown[] = [];
    const sink = { enqueue: async (event: unknown) => { queued.push(event); } };
    const poller = createSourceChangePoller({
      sources: [{ id: 'todos', label: 'Todo list', async read() {
        return { source: 'todos', state: 'ok', reason: null, observedAt: at.toISOString(), facts };
      } }],
      sink,
      queue,
      now: () => at,
      settings: async () => defaultProactiveSettings(),
      observe: (source, result, abort) => service.observe(source, result, abort),
    });

    await expect(poller.poll()).resolves.toBeUndefined();
    expect(queued).toHaveLength(35);
    facts = facts.map((fact, index) => index === 34
      ? { ...fact, text: 'Synthetic task 34 changed once' }
      : fact);
    await expect(poller.poll()).resolves.toBeUndefined();
    expect(queued).toHaveLength(36);
    expect(queued[35]).toMatchObject({ source: 'todos', baseline: false, kind: 'observation.changed' });
    await expect(poller.poll()).resolves.toBeUndefined();
    expect(queued).toHaveLength(36);
    const updated = store.records.get(owner)!;
    expect(Buffer.byteLength(JSON.stringify(updated.state), 'utf8')).toBeLessThanOrEqual(8_192);
    expect(updated.state.sources.find(({ id }) => id === 'todos')).toMatchObject({ state: 'fresh' });
    expect(updated.state.facts).toEqual(initial!.facts);
    expect(updated.state.followUps).toEqual(initial!.followUps);
    expect(updated.authoritativeRefs.filter(({ source }) => source === 'todos')).toHaveLength(8);
    expect(updated.authoritativeRefs.filter(({ source }) => ['factory', 'nutrition', 'location'].includes(source))).toHaveLength(15);
  });

  it('commits durable source status when an owner-linked projection cannot fit', async () => {
    const { full, store, proactive, service, observedAt } = await setupFullContext(() => at);

    await expect(service.observe('todos', {
      source: 'todos', state: 'ok', reason: null, observedAt, facts: [],
    }, signal())).resolves.toMatchObject({ admissible: true });
    const persisted = store.records.get(owner)!;
    expect(persisted.state.refs).toEqual(full.refs);
    expect(persisted.state.facts).toEqual(full.facts);
    expect(persisted.state.followUps).toEqual(full.followUps);
    expect(Buffer.byteLength(JSON.stringify(persisted.state), 'utf8')).toBeLessThanOrEqual(8_192);
    expect(await proactive.sources.list()).toContainEqual(expect.objectContaining({ id: 'todos', state: 'ok' }));
  });

  it.each([
    { firstCount: 2, fail: false }, { firstCount: 0, fail: false },
    { firstCount: 2, fail: true }, { firstCount: 0, fail: true },
  ])('reports a change outside the full projection (initial items $firstCount, failed read $fail)', async ({ firstCount, fail }) => {
    let clock = new Date(at);
    const { full, store, proactive, service } = await setupFullContext(() => clock);
    const fact = (index: number, text = `Synthetic item ${index}`) => ({
      ref: `travel:synthetic-${index}`, identity: `travel:synthetic-${index}`, kind: 'travel' as const,
      label: 'Synthetic itinerary', text, observedAt: clock.toISOString(),
    });
    let facts = Array.from({ length: firstCount }, (_, index) => fact(index));
    const queue = createMemoryEventQueueStore();
    // Other processed events for this source do not establish a successful observation.
    const earlier = await queue.enqueue({ source: 'travel', kind: 'observation.unavailable',
      dedupeKey: 'earlier', summary: 'Earlier failure', occurredAt: clock }, clock);
    await queue.settle([{ id: earlier.id, outcome: 'silence' }], clock);
    let unavailable = false;
    const start = () => createSourceChangePoller({
      sources: [{ id: 'travel', label: 'Travel', async read() {
        if (unavailable) throw new Error('Unavailable');
        return { source: 'travel', state: 'ok', reason: null, observedAt: clock.toISOString(), facts };
      } }],
      sink: { enqueue: async (event) => { await queue.enqueue(event, clock); } },
      queue,
      now: () => clock,
      settings: async () => defaultProactiveSettings(),
      observe: (source, result, abort) => service.observe(source, result, abort),
    });
    const advance = () => { clock = new Date(clock.getTime() + 60_000); };

    const poller = start();
    await poller.poll();
    const afterFirst = store.records.get(owner)!;
    expect(afterFirst.state.refs).toEqual(full.refs);
    expect(afterFirst.state.facts).toEqual(full.facts);
    expect(afterFirst.state.sources.find(({ id }) => id === 'travel')).toMatchObject({ state: 'missing', observedAt: null });
    expect(afterFirst.authoritativeRefs.filter(({ source }) => source === 'travel')).toHaveLength(firstCount);
    expect(await queue.hasSource('travel', 'observation.baseline')).toBe(firstCount === 0);
    expect(await queue.hasWork(clock)).toBe(false);

    if (fail) {
      advance();
      unavailable = true;
      await poller.poll();
      unavailable = false;
      const receipts = store.records.get(owner)!.authoritativeRefs.filter(ref => ref.source === 'travel');
      expect(receipts.filter(ref => ref.invalidatedAt === clock.toISOString() && ref.staleReason === 'read_failed')).toHaveLength(firstCount);
    }
    await poller.stop();
    const restarted = start();
    advance();
    // Even identical facts are fresh evidence after a failed observation.
    if (!firstCount) facts = [fact(0)];
    else if (!fail) facts[0] = fact(0, 'Synthetic item 0 changed');
    await restarted.poll();
    const due = await queue.peekDue(clock, 10);
    expect(due).toMatchObject([{ source: 'travel', kind: 'observation.changed' }]);

    advance();
    await restarted.poll();
    expect(await queue.peekDue(clock, 10)).toEqual(due);
    const finalState = store.records.get(owner)!.state;
    expect(finalState.refs).toEqual(full.refs);
    expect(finalState.facts).toEqual(full.facts);
    expect(Buffer.byteLength(JSON.stringify(finalState), 'utf8')).toBeLessThanOrEqual(8_192);
    expect(await proactive.sources.list()).toContainEqual(expect.objectContaining({ id: 'travel', state: 'ok' }));
  });

  it('mirrors source metadata into the compact state only while it fits the cap', async () => {
    const { full, observedAt } = await setupFullContext(() => at);
    const later = new Date(at.getTime() + 60_000).toISOString();
    const travel = { source: 'travel' as const, state: 'ok' as const, reason: null, observedAt, verifiedAt: later };
    const factory = { source: 'factory' as const, state: 'ok' as const, reason: null, observedAt: null, verifiedAt: later };

    expect(projectSourceObservations(full, [travel])).toEqual(full);
    const projected = projectSourceObservations(full, [travel, factory]);
    expect(projected.sources.find(({ id }) => id === 'travel')).toEqual(full.sources.find(({ id }) => id === 'travel'));
    expect(projected.sources.find(({ id }) => id === 'factory')).toMatchObject({ state: 'fresh', verifiedAt: later });
    expect(Buffer.byteLength(JSON.stringify(projected), 'utf8')).toBeLessThanOrEqual(8_192);

    expect(projectSourceObservations(state(), [travel]).sources.find(({ id }) => id === 'travel'))
      .toMatchObject({ state: 'fresh', observedAt, verifiedAt: later, reason: null });
  });

  it('gives the room to a source that is already projected before one that is not', async () => {
    const { full, observedAt } = await setupFullContext(() => at);
    const size = (value: PiSituationState) => Buffer.byteLength(JSON.stringify(value), 'utf8');
    const roomy = { ...full, refs: full.refs.map((ref) => ({ ...ref, identity: ref.identity.slice(0, -4) })) };
    const later = new Date(at.getTime() + 60_000).toISOString();
    const travel = { source: 'travel' as const, state: 'ok' as const, reason: null, observedAt, verifiedAt: later };
    const slack = 8_192 - size(roomy);
    const travelCost = size(projectSourceObservations(roomy, [travel])) - size(roomy);
    expect(travelCost).toBeGreaterThan(0);
    expect(slack).toBeGreaterThanOrEqual(travelCost);
    expect(roomy.sources.find(({ id }) => id === 'travel')!.verifiedAt).toBeUndefined();
    expect(roomy.sources.find(({ id }) => id === 'factory')!.verifiedAt).toBeDefined();
    // The factory rewrite costs one byte more than what is left after Travel, so only one of the two can fit.
    const factory = {
      source: 'factory' as const, state: 'ok' as const, reason: 'r'.repeat(slack - travelCost + 3),
      observedAt, verifiedAt: later,
    };

    const projected = projectSourceObservations(roomy, [travel, factory]);
    expect(projected.sources.find(({ id }) => id === 'factory')).toMatchObject({ state: 'fresh', verifiedAt: later, reason: factory.reason });
    expect(projected.sources.find(({ id }) => id === 'travel')).toEqual(roomy.sources.find(({ id }) => id === 'travel'));
    expect(size(projected)).toBeLessThanOrEqual(8_192);
  });

  it('keeps one source within its eight-reference limit when retained references remain', async () => {
    const { store, service } = setup();
    const first = await service.read(signal());
    await service.commit({
      expectedRevision: first.revision,
      expectedHash: first.hash,
      policyRevision: first.policyRevision,
      state: state(),
      activation: { id: '00000000-0000-4000-8000-000000000008', type: 'chat', source: 'chat', at },
    }, signal());
    const facts = Array.from({ length: 8 }, (_, index) => ({
      ref: `mail:fresh-${index}`, identity: `mail:fresh-${index}`, kind: 'mail' as const,
      label: 'Synthetic message', text: `Synthetic message ${index}`, observedAt: at.toISOString(),
    }));

    await service.observe('mail', { source: 'mail', state: 'ok', reason: null, observedAt: at.toISOString(), facts }, signal());
    const persisted = store.records.get(owner)!.state;
    const mailRefs = persisted.refs.filter(({ source }) => source === 'mail');
    expect(mailRefs).toHaveLength(9);
    expect(mailRefs.some(({ id }) => id === 'mail:42')).toBe(true);
    expect(persisted.sources.find(({ id }) => id === 'mail')!.refIds).toHaveLength(8);
    expect(persisted.facts.find(({ id }) => id === 'fact:mail')).toMatchObject({ stale: true });
    expect(() => parsePiSituationState(persisted)).not.toThrow();
  });

  it('refreshes an already-projected source to the matching later authority generation', async () => {
    let currentAt = new Date(at);
    const store = createMemoryPiSituationStore();
    const proactive = createMemoryProactiveStore(owner, () => currentAt);
    const createService = () => createPiSituationService({
      owner, store, proactive, sources: [], now: () => currentAt,
    });
    const firstObservedAt = currentAt.toISOString();
    const firstResult = {
      source: 'todos' as const, state: 'ok' as const, reason: null, observedAt: firstObservedAt,
      facts: [{
        ref: 'task:stable', identity: 'task:stable', kind: 'commitment' as const,
        label: 'Synthetic task', text: 'Synthetic task content.', observedAt: firstObservedAt,
      }],
    };
    await createService().observe('todos', firstResult, signal());
    const initialRef = store.records.get(owner)!.state.refs.find(({ source }) => source === 'todos')!;
    expect(initialRef.verifiedAt).toBe(firstObservedAt);

    currentAt = new Date(at.getTime() + 1_000);
    const refreshedObservedAt = currentAt.toISOString();
    await createService().observe('todos', {
      ...firstResult,
      observedAt: refreshedObservedAt,
      facts: firstResult.facts.map((fact) => ({ ...fact, observedAt: refreshedObservedAt })),
    }, signal());
    const refreshed = store.records.get(owner)!;
    const refreshedRef = refreshed.state.refs.find(({ source }) => source === 'todos')!;
    const authority = refreshed.authoritativeRefs.find(({ id }) => id === refreshedRef.id)!;
    expect(refreshedRef.verifiedAt).toBe(refreshedObservedAt);
    expect(authority.verifiedAt).toBe(refreshedObservedAt);
    expect(authority.invalidatedAt).toBeNull();
  });

  it('keeps authority when a bounded observation would exceed the context ref-count limit', async () => {
    const observedAt = at.toISOString();
    const counts = { factory: 8, nutrition: 8, location: 8, health: 8, travel: 8, weather: 1 } as const;
    let refNumber = 0;
    const refs = Object.entries(counts).flatMap(([source, count]) => Array.from({ length: count }, () => {
      const id = String(refNumber++);
      return {
        id,
        source: source as PiSituationState['refs'][number]['source'],
        identity: 'i',
        label: 'x',
        observedAt,
        expiresAt: null,
      };
    }));
    const snapshot = parsePiSituationState({
      ...state(),
      summary: '', summaryRefIds: [],
      sources: sourceIds.map((id) => {
        const sourceRefs = refs.filter((ref) => ref.source === id);
        return {
          id,
          state: sourceRefs.length ? 'fresh' as const : 'missing' as const,
          observedAt: sourceRefs.length ? observedAt : null,
          ...(sourceRefs.length ? { verifiedAt: observedAt } : {}),
          expiresAt: null,
          reason: sourceRefs.length ? null : 'not_observed',
          refIds: sourceRefs.map(({ id: value }) => value),
        };
      }),
      refs,
      facts: [], followUps: [],
    });
    expect(snapshot.refs).toHaveLength(41);
    const seededAuthority = snapshot.refs.map((ref) => ({
      ...ref,
      activatedAt: ref.verifiedAt!,
      invalidatedAt: null,
      staleReason: null,
    }));
    const store = createMemoryPiSituationStore(seededAuthority);
    const proactive = createMemoryProactiveStore(owner, () => at);
    const service = createPiSituationService({ owner, store, proactive, sources: [], now: () => at });
    await service.read(signal());
    for (const id of Object.keys(counts) as (keyof typeof counts)[]) {
      await proactive.sources.upsert({
        id, label: id, enabled: true, state: 'ok', reason: null, observedAt,
      });
    }
    const existing = store.records.get(owner)!;
    store.records.set(owner, {
      ...existing, state: snapshot, hash: piSituationHash(snapshot), authoritativeRefs: seededAuthority,
    });
    store.authorities.set(owner, seededAuthority);

    const result = {
      source: 'todos' as const,
      state: 'ok' as const,
      reason: null,
      observedAt,
      facts: Array.from({ length: 35 }, (_, index) => ({
        ref: `vault-task:count-${index}`,
        identity: `vault-task:count-${index}`,
        kind: 'commitment' as const,
        label: 'Synthetic task',
        text: `Synthetic task ${index}`,
        observedAt,
      })),
    };
    const first = await service.observe('todos', result, signal());
    const committed = store.records.get(owner)!;
    expect(first).toMatchObject({ changed: true, admissible: true });
    expect(committed.state.refs.length).toBeLessThanOrEqual(48);
    expect(committed.authoritativeRefs.filter(({ source }) => source === 'todos')).toHaveLength(8);
    expect(committed.authoritativeRefs.filter(({ source }) => source !== 'todos')).toHaveLength(41);
    await expect(service.observe('todos', result, signal()))
      .resolves.toMatchObject({ changed: false, admissible: true });
  });

  it('keeps a verified mail summary when a calendar refresh fails', async () => {
    const { service, store } = setup();
    const first = await service.read(signal());
    await service.commit({
      expectedRevision: first.revision, expectedHash: first.hash, policyRevision: first.policyRevision,
      state: state(),
      activation: { id: '00000000-0000-4000-8000-000000000023', type: 'chat', source: 'chat', at },
    }, signal());
    await service.observe('calendar', {
      source: 'calendar',
      state: 'unavailable',
      reason: 'read_failed',
      observedAt: at.toISOString(),
      facts: [],
    }, signal());
    const stored = store.records.get(owner)!;
    expect(stored.state.summary).toBe('One compact cross-source model.');
    expect(stored.state.facts.find(({ source }) => source === 'mail')).toMatchObject({ stale: false });
    expect(stored.state.sources.find(({ id }) => id === 'calendar')).toMatchObject({
      state: 'missing',
    });
  });

  it('does not stale a newer successful state from an older failed activation', async () => {
    const { service, store } = setup();
    const firstView = await service.read(signal());
    const first = await service.commit({
      expectedRevision: firstView.revision, expectedHash: firstView.hash, policyRevision: firstView.policyRevision, state: state(),
      activation: { id: '00000000-0000-4000-8000-000000000011', type: 'chat', source: 'chat', at },
    }, signal());
    const secondState = state();
    secondState.summary = 'A newer successful activation confirmed the state.';
    await service.commit({
      expectedRevision: first.record.revision,
      expectedHash: first.record.hash,
      policyRevision: firstView.policyRevision,
      state: secondState,
      activation: { id: '00000000-0000-4000-8000-000000000012', type: 'event', source: 'mail', at },
    }, signal());
    await service.markFailed({
      activation: {
        id: '00000000-0000-4000-8000-000000000013', type: 'chat', source: 'chat',
        at: new Date(at.getTime() + 60_000),
      },
      expectedRevision: first.record.revision,
      expectedHash: first.record.hash,
      sources: ['mail'],
    }, signal());
    expect(store.records.get(owner)).toMatchObject({ revision: 3 });
    expect(store.records.get(owner)?.state.facts.every(({ stale }) => !stale)).toBe(true);
  });

  it('persists a disable epoch and requires a newer provider observation before evidence returns', async () => {
    const clock = { current: at };
    const provider: ProactiveSource = {
      id: 'mail',
      label: 'Mail',
      async read() {
        return {
          source: 'mail',
          state: 'ok',
          reason: null,
          observedAt: at.toISOString(),
          facts: [{
            ref: 'message:epoch',
            identity: 'gmail-message:epoch',
            kind: 'mail',
            label: 'Epoch mail',
            text: 'Authoritative mail.',
            observedAt: at.toISOString(),
          }],
        };
      },
    };
    const store = createMemoryPiSituationStore();
    const proactive = createMemoryProactiveStore(owner, () => clock.current);
    const service = createPiSituationService({
      owner,
      store,
      proactive,
      sources: [provider],
      now: () => clock.current,
    });
    const queue = createMemoryEventQueueStore();
    service.attachEvents(queue);
    await service.refresh('mail', signal());
    let view = await service.read(signal());
    const refId = view.state!.refs.find(({ source }) => source === 'mail')!.id;
    await service.patch({
      expectedRevision: view.revision,
      expectedHash: view.hash,
      policyRevision: view.policyRevision,
      patch: {
        summary: { text: 'Mail matters.', refIds: [refId] },
        upsertFacts: [{
          id: 'fact:epoch',
          source: 'mail',
          refIds: [refId],
          text: 'The provider confirms the mail.',
          observedAt: at.toISOString(),
          expiresAt: null,
          stale: false,
        }],
        upsertFollowUps: [{
          id: 'follow:epoch',
          text: 'Follow the mail.',
          dueAt: new Date(at.getTime() + 30 * 60_000).toISOString(),
          refIds: [refId],
        }],
      },
      activation: { id: '00000000-0000-4000-8000-000000000025', type: 'chat', source: 'chat', at },
    }, signal());
    await service.synchronizeFollowUps(signal());
    expect(await queue.nextDueAt()).toEqual(new Date(at.getTime() + 30 * 60_000));
    await proactive.settings.patch({ sources: { mail: false } });
    const stored = store.records.get(owner)!;
    store.records.set(owner, {
      ...stored,
      authoritativeRefs: stored.authoritativeRefs.map((ref) =>
        ref.source === 'mail'
          ? { ...ref, invalidatedAt: at.toISOString(), staleReason: 'source_disabled' }
          : ref),
    });
    store.authorities.set(owner, [...store.records.get(owner)!.authoritativeRefs]);
    await service.synchronizeFollowUps(signal());
    expect(await queue.nextDueAt()).toBeNull();
    const disabledView = await service.read(signal());
    const unrelatedCommit = await service.commit({
      expectedRevision: disabledView.revision,
      expectedHash: disabledView.hash,
      policyRevision: disabledView.policyRevision,
      state: disabledView.state!,
      activation: {
        id: '00000000-0000-4000-8000-000000000027',
        type: 'chat',
        source: 'chat',
        at,
      },
    }, signal());
    const unrelatedPatch = await service.patch({
      expectedRevision: unrelatedCommit.record.revision,
      expectedHash: unrelatedCommit.record.hash,
      policyRevision: disabledView.policyRevision,
      patch: { asOf: new Date(at.getTime() + 1).toISOString() },
      activation: {
        id: '00000000-0000-4000-8000-000000000028',
        type: 'chat',
        source: 'chat',
        at,
      },
    }, signal());
    await service.markFailed({
      expectedRevision: unrelatedPatch.record.revision,
      expectedHash: unrelatedPatch.record.hash,
      sources: ['calendar'],
      activation: {
        id: '00000000-0000-4000-8000-000000000029',
        type: 'scheduled',
        source: 'timer',
        at: new Date(at.getTime() + 2),
      },
    }, signal());
    await proactive.settings.patch({ sources: { mail: true } });
    await service.synchronizeFollowUps(signal());
    expect(await queue.nextDueAt()).toBeNull();
    view = await service.read(signal());
    expect(view.state?.refs.some(({ source }) => source === 'mail')).toBe(false);
    expect(view.state?.facts.some(({ source }) => source === 'mail')).toBe(false);
    expect(view.state?.followUps.some(({ refIds }) => refIds.includes(refId))).toBe(false);
    expect(view.state?.summary).toBe('');

    await expect(service.lookup({ source: 'mail', ref: 'message:epoch' }, signal()))
      .rejects.toMatchObject({ code: 'invalid' });
    await service.observe('mail', await provider.read({ now: clock.current, signal: signal(), settings: await proactive.settings.read() }), signal());
    await service.synchronizeFollowUps(signal());
    expect((await service.read(signal())).state?.refs.some(({ source }) => source === 'mail')).toBe(false);

    clock.current = new Date(at.getTime() + 1);
    await service.refresh('mail', signal());
    await service.synchronizeFollowUps(signal());
    const restored = await service.read(signal());
    expect(restored.state?.refs.some(({ source }) => source === 'mail')).toBe(true);
    expect(restored.state?.refs.find(({ source }) => source === 'mail'))
      .toMatchObject({
        observedAt: at.toISOString(),
        verifiedAt: clock.current.toISOString(),
      });
    expect(restored.state?.facts).toContainEqual(expect.objectContaining({
      id: 'fact:epoch',
      stale: false,
    }));
    expect(restored.state?.summary).toBe('Mail matters.');
    expect(restored.state?.followUps.map(({ id }) => id)).toContain('follow:epoch');
    expect(await queue.nextDueAt()).toEqual(new Date(at.getTime() + 30 * 60_000));
  });

  it('preserves direct poll freshness and skips undated watch cancellations without losing a real deadline', async () => {
    const { service, store, proactive } = setup();
    const first = await service.read(signal());
    const dueAt = new Date(at.getTime() + 30 * 60_000).toISOString();
    await service.commit({
      expectedRevision: first.revision, expectedHash: first.hash, policyRevision: first.policyRevision,
      state: state({ followUps: [
        { id: 'watch:open', text: 'Watch', dueAt: null, refIds: ['mail:42'] },
        { id: 'follow:trip', text: 'Check the trip', dueAt, refIds: ['mail:42'] },
      ] }),
      activation: { id: '00000000-0000-4000-8000-000000000020', type: 'chat', source: 'chat', at },
    }, signal());
    const commit = vi.spyOn(store, 'commit');
    const result: SourceResult = { source: 'calendar', state: 'ok', reason: null, facts: [], observedAt: at.toISOString() };
    await service.observe('calendar', result, signal(), at);
    expect(commit.mock.calls[0]![0].followUpActions).toEqual([expect.objectContaining({ operation: 'upsert', followUpId: 'follow:trip' })]);
    await proactive.sources.upsert({ id: 'calendar', label: 'Calendar', enabled: true, state: 'ok', reason: null,
      observedAt: at.toISOString(), verifiedAt: new Date(at.getTime() + 100).toISOString() });
    await expect(service.observe('calendar', result, signal(), at)).resolves.toMatchObject({ admissible: false });
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('schedules, updates and cancels evidence-linked dueAt follow-ups through the event queue', async () => {
    const { service } = setup();
    const queue = createMemoryEventQueueStore();
    let wakes = 0;
    service.attachEvents(queue, () => { wakes += 1; });
    const first = await service.read(signal());
    const dueAt = new Date(at.getTime() + 30 * 60_000);
    const firstState = state({
      followUps: [{ id: 'follow:trip', text: 'Check in before departure.', dueAt: dueAt.toISOString(), refIds: ['mail:42'] }],
    });
    const committed = await service.commit({
      expectedRevision: first.revision, expectedHash: first.hash, policyRevision: first.policyRevision,
      state: firstState,
      activation: { id: '00000000-0000-4000-8000-000000000020', type: 'chat', source: 'chat', at },
    }, signal());
    expect(wakes).toBe(1);
    expect(await queue.nextDueAt()).toBeNull();
    await service.synchronizeFollowUps(signal());
    expect(await queue.nextDueAt()).toEqual(dueAt);
    expect(await queue.claim(at, 10, 60_000)).toEqual([]);
    const movedAt = new Date(dueAt.getTime() + 15 * 60_000);
    const moved = await service.patch({
      expectedRevision: committed.record.revision,
      expectedHash: committed.record.hash,
      policyRevision: first.policyRevision,
      patch: {
        upsertFollowUps: [{
          id: 'follow:trip',
          text: 'Check in before the revised departure.',
          dueAt: movedAt.toISOString(),
          refIds: ['mail:42'],
        }],
      },
      activation: { id: '00000000-0000-4000-8000-000000000022', type: 'chat', source: 'chat', at },
    }, signal());
    await service.synchronizeFollowUps(signal());
    expect(moved.changed).toBe(true);
    expect(await queue.nextDueAt()).toEqual(movedAt);
    const cancelled = await service.patch({
      expectedRevision: moved.record.revision,
      expectedHash: moved.record.hash,
      policyRevision: first.policyRevision,
      patch: { removeFollowUpIds: ['follow:trip'] },
      activation: { id: '00000000-0000-4000-8000-000000000021', type: 'chat', source: 'chat', at },
    }, signal());
    await service.synchronizeFollowUps(signal());
    expect(cancelled.changed).toBe(true);
    expect(await queue.nextDueAt()).toBeNull();
  });
});
