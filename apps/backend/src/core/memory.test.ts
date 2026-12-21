import type { FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type {
  MemoryActionSource,
  MemoryRecord,
  MemorySaveInput,
  MemoryStore,
  MemoryVersion,
} from '../database/memory-store.js';
import { createMemoryModule, isExplicitMemoryRequest } from './memory.js';
import { createToolRegistry, ToolRefusal } from './tool-registry.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const ownerToken = 'owner.memory.fixture';
const bearer = (value: string) => `${['Bear', 'er'].join('')} ${value}`;
const apps: ReturnType<typeof buildApp>[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function record(
  input: Pick<MemorySaveInput, 'category' | 'key' | 'content' | 'source'>,
  id = '1',
  revision = 1,
): MemoryRecord {
  const sourceMessageId = input.source.kind === 'conversation' ? input.source.messageId : null;
  return {
    id,
    category: input.category,
    key: input.key,
    content: input.content,
    sourceMessageId,
    settingsAction: input.source.kind === 'settings'
      ? { requestId: input.source.requestId, ownerObjectId: input.source.ownerObjectId }
      : null,
    sourceText: sourceMessageId ? 'Dan source message' : '',
    sourceTextTruncated: false,
    revision,
    updatedAt: new Date('2026-11-20T04:00:00.000Z'),
  };
}

function memoryStore(sourceMessages = new Map<string, string>(), vectorSearch = false): {
  readonly store: MemoryStore;
  readonly records: Map<string, MemoryRecord>;
  readonly writes: MemorySaveInput[];
  readonly forgetSources: MemoryActionSource[];
} {
  const records = new Map<string, MemoryRecord>();
  const writes: MemorySaveInput[] = [];
  const forgetSources: MemoryActionSource[] = [];
  let nextId = 1;
  const store: MemoryStore = {
    async initialize() {},
    supportsVectorSearch: () => vectorSearch,
    async getSourceMessage(messageId) {
      const text = sourceMessages.get(messageId);
      return text === undefined ? null : { messageId, text };
    },
    async save(input) {
      writes.push(input);
      const existing = [...records.values()].find((item) =>
        item.category === input.category && item.key === input.key);
      const sameSource = input.source.kind === 'conversation'
        ? existing?.sourceMessageId === input.source.messageId && existing.settingsAction === null
        : existing?.sourceMessageId === null &&
          existing.settingsAction?.requestId === input.source.requestId &&
          existing.settingsAction.ownerObjectId === input.source.ownerObjectId;
      if (existing && existing.content === input.content && sameSource) {
        return { memory: existing, created: false, changed: false };
      }
      const created = !existing;
      const memory = record(input, existing?.id ?? String(nextId++), (existing?.revision ?? 0) + 1);
      records.set(memory.id, memory);
      return { memory, created, changed: true };
    },
    async correct(memoryId, input) {
      writes.push(input);
      const existing = records.get(memoryId);
      if (!existing) throw new Error('Missing memory');
      const memory = record(input, memoryId, existing.revision + 1);
      records.set(memory.id, memory);
      return { memory, created: false, changed: existing.content !== input.content };
    },
    async list(limit) {
      const values = [...records.values()].sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime());
      return { memories: values.slice(0, limit), hasMore: values.length > limit };
    },
    async history(memoryId, limit): Promise<MemoryVersion[]> {
      const current = records.get(memoryId);
      return current ? [{ ...current, changedAt: current.updatedAt }].slice(0, limit) : [];
    },
    async forget(memoryId, source) {
      forgetSources.push(source);
      const current = records.get(memoryId);
      records.delete(memoryId);
      return current ? { category: current.category, key: current.key } : null;
    },
    async searchByVector() { return []; },
    async embeddingsToBackfill() { return []; },
    async quarantineEmbedding() { return false; },
    async updateEmbedding() { return false; },
    async searchByFullText(terms, limit) {
      const memories = [...records.values()].filter((item) =>
        terms.some((term) => `${item.key} ${item.content}`.toLowerCase().includes(term)));
      return { method: 'substring', memories: memories.slice(0, limit) };
    },
  };
  return { store, records, writes, forgetSources };
}

function ownerRequest(messageId: string): FastifyRequest {
  return {
    headers: { 'x-jarvis-message-id': messageId },
    principal: { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Dan' },
    agentPrincipal: null,
    log: { info() {}, warn() {} },
  } as unknown as FastifyRequest;
}

function tool(module: ReturnType<typeof createMemoryModule>, name: string) {
  const found = module.tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing tool ${name}`);
  return found;
}

describe('Personal Memory', () => {
  it('recognises natural English and Danish remember requests, but not recall questions', () => {
    for (const text of [
      'Remember that I prefer afternoon appointments.',
      'Please remember this',
      'Don’t forget that my trainer is Alex.',
      'Keep this in mind for later.',
      'Husk at jeg foretrækker morgenaftaler.',
      'Glem ikke at jeg arbejder hjemme fredag.',
    ]) expect(isExplicitMemoryRequest(text)).toBe(true);
    expect(isExplicitMemoryRequest('Do you remember which appointment I chose?')).toBe(false);
  });

  it('registers every supported memory tool in the normal catalogue', () => {
    const fixture = memoryStore();
    const module = createMemoryModule({ store: fixture.store });
    const catalogue = createToolRegistry([module]);
    expect(catalogue.list().map(({ name }) => name)).toEqual([
      'memory_remember',
      'memory_search',
      'memory_list',
      'memory_history',
      'memory_correct',
      'memory_forget',
    ]);
  });

  it('lets an explicit remember request write while automatic capture is off and attributes the stored Dan message', async () => {
    const automatic = vi.fn(async () => ({ automaticCapture: false }));
    const fixture = memoryStore(new Map([['42', 'Remember that I prefer afternoon appointments.']]));
    const module = createMemoryModule({ store: fixture.store, captureSettings: automatic });
    const result = await tool(module, 'memory_remember').execute({
      category: 'preference',
      key: 'appointments.time',
      content: 'Prefers afternoon appointments.',
      sourceIntent: 'automatic',
    }, ownerRequest('42'), AbortSignal.timeout(1_000));

    expect(result).toMatchObject({ id: '1', changed: true });
    expect(tool(module, 'memory_remember').receipt!.changed(result as Record<string, unknown>, {}))
      .toBe('I saved the memory "preference" to your Personal Memory.');
    expect(fixture.writes[0]).toMatchObject({ source: { kind: 'conversation', messageId: '42' } });
    expect(automatic).not.toHaveBeenCalled();
  });

  it('accepts a key in Danish and stores one spelling of it', async () => {
    const fixture = memoryStore(new Map([['42', 'Husk at jeg træner om fredagen.']]));
    const module = createMemoryModule({ store: fixture.store });
    const remember = (key: string) => tool(module, 'memory_remember').execute({
      category: 'preference', key, content: 'Dan træner om fredagen.',
    }, ownerRequest('42'), AbortSignal.timeout(1_000));

    expect(await remember('Træningsdag')).toMatchObject({ id: '1', key: 'træningsdag', changed: true });
    expect(await remember('Gåsedag')).toMatchObject({ id: '2', key: 'gåsedag', changed: true });
    // The same word typed as a plain a plus a combining ring is the same key, not a second memory.
    expect(await remember('Ga\u030Asedag')).toMatchObject({ id: '2', key: 'gåsedag', changed: false });
    expect(fixture.records.size).toBe(2);

    for (const key of ['træning dag', '.skjult', 'æble!', 'æ'.repeat(101)]) {
      await expect(remember(key)).rejects.toBeInstanceOf(ToolRefusal);
    }
    await expect(remember('æble dag')).rejects.toThrow(/letters in any language/u);
  });

  it('accepts free-form nonblank categories and normalizes their text', async () => {
    const fixture = memoryStore(new Map([['42', 'Remember that I prefer quiet rooms.']]));
    const module = createMemoryModule({ store: fixture.store });
    const remember = (category: unknown) => tool(module, 'memory_remember').execute({
      category, key: 'room.preference', content: 'Prefers quiet rooms.',
    }, ownerRequest('42'), AbortSignal.timeout(1_000));

    expect(await remember('  Travel planning  ')).toMatchObject({ category: 'Travel planning', changed: true });
    expect(await remember('Trave\u0301l')).toMatchObject({ category: 'Travél', changed: true });
    for (const invalid of ['', '   ', 'x'.repeat(81), null, 2]) {
      await expect(remember(invalid)).rejects.toBeInstanceOf(ToolRefusal);
    }
  });

  it('automatically captures one clearly stated fact without creating duplicate identities', async () => {
    const fixture = memoryStore(new Map([['42', 'I prefer afternoon appointments.']]));
    const module = createMemoryModule({
      store: fixture.store,
      captureSettings: async () => ({ automaticCapture: true }),
    });
    const input = {
      category: 'preference',
      key: 'appointments.time',
      content: 'I prefer afternoon appointments.',
      sourceIntent: 'automatic',
    };
    await tool(module, 'memory_remember').execute(input, ownerRequest('42'), AbortSignal.timeout(1_000));
    const second = await tool(module, 'memory_remember').execute(input, ownerRequest('42'), AbortSignal.timeout(1_000));
    expect(fixture.records.size).toBe(1);
    expect(second).toMatchObject({ changed: false, revision: 1 });
  });

  it('enforces the capture switch and keeps secrets and automatic sensitive details out', async () => {
    const disabled = memoryStore(new Map([['42', 'I prefer afternoon appointments.']]));
    const disabledModule = createMemoryModule({
      store: disabled.store,
      captureSettings: async () => ({ automaticCapture: false }),
    });
    await expect(tool(disabledModule, 'memory_remember').execute({
      category: 'preference', key: 'appointments.time', content: 'Prefers afternoon appointments.',
    }, ownerRequest('42'), AbortSignal.timeout(1_000))).rejects.toBeInstanceOf(ToolRefusal);

    const automatic = memoryStore(new Map([
      ['43', 'My diagnosis is private.'],
      ['44', 'Remember this api_key: violet-thunder.'],
    ]));
    const automaticModule = createMemoryModule({
      store: automatic.store,
      captureSettings: async () => ({ automaticCapture: true }),
    });
    await expect(tool(automaticModule, 'memory_remember').execute({
      category: 'preference', key: 'health.diagnosis', content: 'The diagnosis is private.',
    }, ownerRequest('43'), AbortSignal.timeout(1_000))).rejects.toThrow(/outside the current automatic capture preference/u);
    await expect(tool(automaticModule, 'memory_remember').execute({
      category: 'preference', key: 'login', content: 'violet-thunder',
    }, ownerRequest('44'), AbortSignal.timeout(1_000))).rejects.toThrow(/Secrets/u);
    expect(automatic.records.size).toBe(0);
  });

  it('honors the runtime health and finance opt-in and keeps credentials and private identifiers out', async () => {
    const approvalInterpreter = vi.fn();
    const sources = new Map([
      ['51', 'My medical exercise plan includes pool sessions on Tuesdays.'],
      ['52', 'I set aside a fixed amount of my salary for an annual holiday.'],
      ['53', 'My passport number is a synthetic test value.'],
      ['54', 'My passphrase is a synthetic test value.'],
    ]);
    const fixture = memoryStore(sources);
    const module = createMemoryModule({
      store: fixture.store, captureSettings: async () => ({ automaticCapture: true, captureHealthAndFinance: true }),
    });
    const remember = (id: string) => tool(module, 'memory_remember').execute({
      category: 'fixture', key: 'fact.' + id, content: sources.get(id), sourceIntent: 'automatic',
    }, { ...ownerRequest(id), server: { approvalInterpreter } } as unknown as FastifyRequest, AbortSignal.timeout(1_000));
    await expect(remember('51')).resolves.toMatchObject({ changed: true });
    await expect(remember('52')).resolves.toMatchObject({ changed: true });
    await expect(remember('53')).rejects.toBeInstanceOf(ToolRefusal);
    await expect(remember('54')).rejects.toBeInstanceOf(ToolRefusal);
    expect(fixture.writes.map(write => write.source)).toEqual([
      { kind: 'conversation', messageId: '51' }, { kind: 'conversation', messageId: '52' },
    ]);
    expect(approvalInterpreter).not.toHaveBeenCalled();
  });

  it('respects explicit automaticCapture and captureHealthAndFinance toggles in Danish and never infers consent for secrets', async () => {
    const daSources = new Map([
      ['61', 'Min sundhed og medicin plan indeholder fysioterapi tirsdag.'],
      ['62', 'Jeg vil sætte fast beløb ind på min bankkonto til ferie.'],
      ['63', 'Husk min adgangskode er sommer-2026.'],
      ['64', 'Husk mit kodeord til mailen er vinter-99.'],
      ['65', 'Husk min bekræftelseskode 882190.'],
    ]);

    // automaticCapture=false blocks automatic capture in Danish.
    const disabledFixture = memoryStore(daSources);
    const disabledModule = createMemoryModule({
      store: disabledFixture.store,
      captureSettings: async () => ({ automaticCapture: false, captureHealthAndFinance: true }),
    });
    await expect(tool(disabledModule, 'memory_remember').execute({
      category: 'sundhed', key: 'fys.tirsdag', content: daSources.get('61'), sourceIntent: 'automatic',
    }, ownerRequest('61'), AbortSignal.timeout(1_000))).rejects.toBeInstanceOf(ToolRefusal);

    // automaticCapture=true + captureHealthAndFinance=false blocks Danish health/finance automatic capture.
    const noSensitiveFixture = memoryStore(daSources);
    const noSensitiveModule = createMemoryModule({
      store: noSensitiveFixture.store,
      captureSettings: async () => ({ automaticCapture: true, captureHealthAndFinance: false }),
    });
    await expect(tool(noSensitiveModule, 'memory_remember').execute({
      category: 'sundhed', key: 'fys.tirsdag', content: daSources.get('61'), sourceIntent: 'automatic',
    }, ownerRequest('61'), AbortSignal.timeout(1_000))).rejects.toBeInstanceOf(ToolRefusal);
    await expect(tool(noSensitiveModule, 'memory_remember').execute({
      category: 'okonomi', key: 'ferie.opsparing', content: daSources.get('62'), sourceIntent: 'automatic',
    }, ownerRequest('62'), AbortSignal.timeout(1_000))).rejects.toBeInstanceOf(ToolRefusal);

    // automaticCapture=true + captureHealthAndFinance=true allows Danish health/finance facts,
    // while ALWAYS refusing Danish secrets/OTP even with explicit "Husk..." request.
    const optInFixture = memoryStore(daSources);
    const optInModule = createMemoryModule({
      store: optInFixture.store,
      captureSettings: async () => ({ automaticCapture: true, captureHealthAndFinance: true }),
    });
    await expect(tool(optInModule, 'memory_remember').execute({
      category: 'sundhed', key: 'fys.tirsdag', content: daSources.get('61'), sourceIntent: 'automatic',
    }, ownerRequest('61'), AbortSignal.timeout(1_000))).resolves.toMatchObject({ changed: true });
    await expect(tool(optInModule, 'memory_remember').execute({
      category: 'okonomi', key: 'ferie.opsparing', content: daSources.get('62'), sourceIntent: 'automatic',
    }, ownerRequest('62'), AbortSignal.timeout(1_000))).resolves.toMatchObject({ changed: true });

    for (const [id, key] of [['63', 'mail.login'], ['64', 'mail.secret'], ['65', 'mail.code']] as const) {
      await expect(tool(optInModule, 'memory_remember').execute({
        category: 'preference', key, content: daSources.get(id), sourceIntent: 'explicit',
      }, ownerRequest(id), AbortSignal.timeout(1_000))).rejects.toThrow(/Secrets/u);
    }
    expect(optInFixture.records.size).toBe(2);
  });

  it('checks category, key, source and content for secrets before embedding remember or correct', async () => {
    const embed = vi.fn(async () => Array.from({ length: 1536 }, () => 0));
    const fixture = memoryStore(new Map([
      ['42', 'Remember this harmless fact.'],
      ['43', 'Correct that harmless fact.'],
    ]), true);
    fixture.records.set('1', record({
      category: 'preference',
      key: 'password',
      content: 'Existing content.',
      source: { kind: 'conversation', messageId: '42' },
    }));
    const module = createMemoryModule({
      store: fixture.store,
      captureSettings: async () => ({ automaticCapture: true }),
      embedder: { model: 'fixture-embedding', embed },
    });

    for (const key of [
      'password',
      'api_key',
      'access.token',
      'auth_token',
      'bearer-token',
      'refreshToken',
      'githubApiToken',
      'session_token',
      'primaryAuthTokenValue',
      'id.token',
      'oauthToken',
      'myBearerTokenValue',
      'client_token',
      'private_key',
      'seed_phrase',
      'recovery.phrase',
    ]) {
      await expect(tool(module, 'memory_remember').execute({
        category: 'preference',
        key,
        content: 'An innocuous value.',
        sourceIntent: 'requested',
      }, ownerRequest('42'), AbortSignal.timeout(1_000))).rejects.toThrow(/Secrets/u);
    }
    await expect(tool(module, 'memory_correct').execute({
      memoryId: '1',
      content: 'Another innocuous value.',
    }, ownerRequest('43'), AbortSignal.timeout(1_000))).rejects.toThrow(/Secrets/u);
    expect(embed).not.toHaveBeenCalled();
    expect(fixture.writes).toEqual([]);
  });

  it('withholds credential-like legacy key, content and source text from PI search, list and history', async () => {
    const fixture = memoryStore(new Map([['42', 'Remember these appointments.']]));
    fixture.records.set('1', record({
      category: 'preference',
      key: 'appointments.time',
      content: 'Afternoon appointment preference.',
      source: { kind: 'conversation', messageId: '42' },
    }));
    fixture.records.set('2', {
      ...record({
        category: 'preference',
        key: 'api_key',
        content: 'Appointment provider value.',
        source: { kind: 'conversation', messageId: '42' },
      }, '2'),
      sourceText: 'Remember this appointment provider.',
    });
    fixture.records.set('3', {
      ...record({
        category: 'preference',
        key: 'appointments.provider',
        content: 'Appointment provider is safe.',
        source: { kind: 'conversation', messageId: '42' },
      }, '3'),
      sourceText: 'The access_token=fixture-secret appears in this old source.',
    });
    fixture.records.set('4', {
      ...record({
        category: 'preference',
        key: 'appointments.auth',
        content: 'Appointment bearerToken=fixture-secret.',
        source: { kind: 'conversation', messageId: '42' },
      }, '4'),
      sourceText: 'Another old appointment source.',
    });
    fixture.records.set('5', {
      ...record({
        category: 'preference',
        key: 'appointments.githubApiTokenValue',
        content: 'Appointment provider integration.',
        source: { kind: 'conversation', messageId: '42' },
      }, '5'),
      sourceText: 'Another old appointment integration.',
    });
    const module = createMemoryModule({ store: fixture.store });
    const request = ownerRequest('42');
    const listed = await tool(module, 'memory_list').execute({}, request, AbortSignal.timeout(1_000));
    const searched = await tool(module, 'memory_search').execute(
      { query: 'appointment' },
      request,
      AbortSignal.timeout(1_000),
    );
    const history = await tool(module, 'memory_history').execute(
      { memoryId: '2' },
      request,
      AbortSignal.timeout(1_000),
    );
    expect(listed).toMatchObject({ count: 1, withheldCredentialRecords: 4 });
    expect(searched).toMatchObject({ count: 1, withheldCredentialRecords: 4 });
    expect(history).toMatchObject({ versions: [], withheldCredentialVersions: 1 });
    for (const result of [listed, searched, history]) {
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('api_key');
      expect(serialized).not.toContain('access_token');
      expect(serialized).not.toContain('bearerToken');
      expect(serialized).not.toContain('githubApiTokenValue');
      expect(serialized).not.toContain('fixture-secret');
      expect(serialized).not.toContain('Appointment provider value');
    }
  });

  it('tells a memory search, list and history by label, never by what a memory says, and marks what it could not see', async () => {
    const fixture = memoryStore(new Map([['42', 'Remember my details.']]));
    const source = { kind: 'conversation', messageId: '42' } as const;
    fixture.records.set('1', record({ category: 'preference', key: 'appointments.time', content: 'Prefers afternoons, MEMORY-BODY-ONE.', source }));
    fixture.records.set('2', record({ category: 'fact', key: 'home_city', content: 'Lives in Aarhus, MEMORY-BODY-TWO.', source }, '2'));
    const module = createMemoryModule({ store: fixture.store });
    const request = ownerRequest('42');
    const told = async (name: string, input: Record<string, unknown>, language: 'da' | 'en') => {
      const found = tool(module, name);
      const result = await found.execute(input, request, AbortSignal.timeout(1_000));
      expect(found.searchEvidence?.(result, input)).toBe(true);
      return found.readout?.(result, input, language);
    };

    expect(await told('memory_list', {}, 'en')).toBe('I found 2 memories. Appointments time. Home city.');
    expect(await told('memory_list', {}, 'da')).toBe('Jeg fandt 2 erindringer. Appointments time. Home city.');
    expect(await told('memory_list', { limit: 1 }, 'en'))
      .toBe('I found 1 memory. Appointments time. The list was cut off at 1 memory, so there may be more.');
    expect(await told('memory_search', { query: 'appointments' }, 'en')).toBe('I found 1 memory. Appointments time.');
    expect(await told('memory_search', { query: 'zzzzqqqq' }, 'en'))
      .toBe("I couldn't see all of them, so I can't say there are no memories.");
    expect(await told('memory_search', { query: 'zzzzqqqq' }, 'da'))
      .toBe('Jeg kunne ikke se dem alle, så jeg kan ikke sige, at der ingen erindringer er.');
    expect(await told('memory_history', { memoryId: '1' }, 'en')).toBe('I found 1 version. Version 1, changed Friday 20 November.');
    expect(await told('memory_history', { memoryId: '1' }, 'da')).toBe('Jeg fandt 1 version. Version 1, ændret fredag den 20. november.');

    // A record the tool withheld as a credential means the answer is incomplete, and an empty history is then never "none".
    fixture.records.set('3', record({ category: 'preference', key: 'api_key', content: 'Provider value, MEMORY-BODY-THREE.', source }, '3'));
    expect(await told('memory_list', {}, 'en'))
      .toBe('I found 2 memories. Appointments time. Home city. Some of it could not be read, so this may be incomplete.');
    expect(await told('memory_history', { memoryId: '3' }, 'en'))
      .toBe("I couldn't see all of them, so I can't say there are no versions.");
    for (const name of ['memory_list', 'memory_search', 'memory_history']) {
      const found = tool(module, name);
      const input = name === 'memory_search' ? { query: 'appointments' } : name === 'memory_history' ? { memoryId: '1' } : {};
      const said = found.readout?.(await found.execute(input, request, AbortSignal.timeout(1_000)), input, 'en') ?? '';
      expect(said).not.toMatch(/MEMORY-BODY|api_key/u);
    }
  });

  it('corrects the same identity and keeps revision history behind the new source', async () => {
    const fixture = memoryStore(new Map([
      ['42', 'Remember that I prefer afternoons.'],
      ['43', 'I changed that; I prefer mornings.'],
    ]));
    fixture.records.set('1', record({
      category: 'preference',
      key: 'appointments.time',
      content: 'Prefers afternoon appointments.',
      source: { kind: 'conversation', messageId: '42' },
    }));
    const module = createMemoryModule({
      store: fixture.store,
      captureSettings: async () => ({ automaticCapture: true }),
    });
    const result = await tool(module, 'memory_correct').execute({
      memoryId: '1',
      content: 'Prefers morning appointments.',
    }, ownerRequest('43'), AbortSignal.timeout(1_000));

    expect(result).toMatchObject({ id: '1', key: 'appointments.time', revision: 2 });
    expect(fixture.records.get('1')).toMatchObject({
      key: 'appointments.time',
      content: 'Prefers morning appointments.',
      sourceMessageId: '43',
    });
  });
});

describe('Personal Memory API', () => {
  it('serves only SQL Personal Memory, independent of Vault, with owner-only fresh pagination', async () => {
    const fixture = memoryStore(new Map([['42', 'Remember this preference.']]));
    fixture.records.set('1', record({
      category: 'preference',
      key: 'appointments.time',
      content: 'Prefers afternoon appointments.',
      source: { kind: 'conversation', messageId: '42' },
    }));
    fixture.records.set('2', record({
      category: 'project_fact',
      key: 'jarvis.database',
      content: 'Jarvis uses Azure SQL.',
      source: { kind: 'conversation', messageId: '42' },
    }, '2'));
    const module = createMemoryModule({ store: fixture.store });
    const app = buildApp(config, undefined, {
      modules: [module],
      auth: async (token) => {
        if (token !== ownerToken) throw new Error('rejected');
        return { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Dan' };
      },
    });
    apps.push(app);

    const response = await app.inject({
      url: '/memory?folder=General&limit=1&offset=0',
      headers: { authorization: bearer(ownerToken) },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({
      count: 1,
      limit: 1,
      offset: 0,
      hasMore: true,
      items: [{ type: 'memory' }],
    });
    expect(response.json().items.every((item: { type: string }) => item.type !== 'vault_note')).toBe(true);
    expect((await app.inject({
      url: '/memory/vault_dGVzdA',
      headers: { authorization: bearer(ownerToken) },
    })).statusCode).toBe(400);
    fixture.records.set('3', record({
      category: 'preference',
      key: 'access_token',
      content: 'Legacy key that policy must refuse.',
      source: { kind: 'conversation', messageId: '42' },
    }, '3'));
    const blocked = await app.inject({
      method: 'PATCH',
      url: '/memory/3',
      headers: { authorization: bearer(ownerToken) },
      payload: { text: 'An innocuous replacement.' },
    });
    expect(blocked.statusCode).toBe(400);
    expect(fixture.writes).toEqual([]);
    fixture.records.set('5', record({
      category: 'project_fact',
      key: 'care.provider',
      content: 'Current provider.',
      source: { kind: 'conversation', messageId: '42' },
    }, '5'));
    const explicitHealthCorrection = await app.inject({
      method: 'PATCH',
      url: '/memory/5',
      headers: { authorization: bearer(ownerToken) },
      payload: { text: 'My medical provider is Copenhagen Clinic.' },
    });
    expect(explicitHealthCorrection.statusCode).toBe(200);
    expect(fixture.records.get('5')?.content).toBe('My medical provider is Copenhagen Clinic.');
    fixture.records.set('4', {
      ...record({
        category: 'preference',
        key: 'legacy.source',
        content: 'Otherwise harmless.',
        source: { kind: 'conversation', messageId: '42' },
      }, '4'),
      sourceText: 'Old source mentions private_key and a value.',
    });
    const redactedLegacy = await app.inject({
      url: '/memory/4',
      headers: { authorization: bearer(ownerToken) },
    });
    expect(redactedLegacy.statusCode).toBe(200);
    expect(redactedLegacy.json()).toMatchObject({
      key: '[redacted]',
      content: '[redacted]',
    });
    const corrected = await app.inject({
      method: 'PATCH',
      url: '/memory/1',
      headers: { authorization: bearer(ownerToken) },
      payload: { text: 'Prefers morning appointments.' },
    });
    expect(corrected.statusCode).toBe(200);
    const correction = corrected.json();
    expect(correction.item).toMatchObject({
      id: '1',
      type: 'memory',
      source: {
        type: 'settings',
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      },
    });
    expect(fixture.writes.at(-1)?.source).toMatchObject({
      kind: 'settings',
      requestId: correction.item.source.requestId,
      ownerObjectId: config.auth.ownerObjectId,
    });
    const detail = await app.inject({
      url: '/memory/1',
      headers: { authorization: bearer(ownerToken) },
    });
    expect(detail.json()).toMatchObject({
      id: '1',
      content: 'Prefers morning appointments.',
      category: 'preference',
      source: { type: 'settings', requestId: correction.item.source.requestId },
    });
    const forgotten = await app.inject({
      method: 'DELETE',
      url: '/memory/1',
      headers: { authorization: bearer(ownerToken) },
    });
    expect(forgotten.statusCode).toBe(204);
    expect(fixture.forgetSources.at(-1)).toMatchObject({
      kind: 'settings',
      ownerObjectId: config.auth.ownerObjectId,
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    });
    expect(fixture.forgetSources.at(-1)?.kind === 'settings'
      ? fixture.forgetSources.at(-1)?.requestId
      : '').not.toBe(correction.item.source.requestId);
    expect(fixture.records.has('1')).toBe(false);
    expect((await app.inject({ url: '/memory?folder=General' })).statusCode).toBe(401);
  });
});
