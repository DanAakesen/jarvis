import { createHash } from 'node:crypto';
import type { ApprovalModelPort } from '../core/approval-interpreter.js';
import type { VaultIndexStore } from '../database/memory-store.js';
import { readAttachedOwnerMessage } from '../core/owner-message.js';
import { ToolRefusal, type JarvisTool } from '../core/tool-registry.js';
import { workStatusReadout } from '../factory/work-status-readout.js';
import { FridaLookupAdapter } from '../health/nutrition/frida.js';
import { HealthQueryService, type HealthReaders } from '../health/query.js';
import { createHealthChanges } from '../health/revisions.js';
import { healthFoodReviewTool } from '../health/tools/food-review.js';
import { gymTools } from '../health/tools/gym.js';
import { healthNutritionTargetsTool } from '../health/tools/nutrition-targets.js';
import { healthQueryTool } from '../health/tools/query.js';
import type { BackendModule } from '../modules.js';
import { FakeNutrition, FakeNutritionTargets, fridaStubFetch } from '../pi/conformance/groups/health-nutrition.testkit.js';
import type { ConformanceContext } from '../pi/conformance/types.testkit.js';
import { createVaultModule } from '../vault/index.js';
import { VaultWriteConflictError, type createGitHubVaultClient } from '../vault/github-client.js';
import type { MemoryConversationStore } from './parity-memory-store.testkit.js';

/**
 * The daily-core tools Dan uses most: Jarvis work (Factory/GitHub), notes, tasks, gym lifts and nutrition. Notes, tasks, gym and
 * nutrition are the production tool code on in-memory vault, index, lift and nutrition stores. Factory tools are contract fixtures
 * with the real tool names and result shapes, because their stores are SQL- or GitHub-backed: they read the owner message the same
 * way the real ones do, so they carry the same channel facts, but they say nothing about the real tools' own logic.
 */

export interface FakeVault {
  loseWriteAckAt?: number;
  readonly files: Map<string, { content: string; sha: string }>;
  readonly writes: Array<{ path: string; expectedSha: string | undefined }>;
}

const shaOf = (content: string) => createHash('sha1').update(content).digest('hex');

function createFakeVault(today: string): { vault: FakeVault; client: unknown; indexStore: VaultIndexStore } {
  const files: FakeVault['files'] = new Map();
  const writes: FakeVault['writes'] = [];
  const put = (path: string, content: string) => { const sha = shaOf(content); files.set(path, { content, sha }); return sha; };
  put('Personal/Personal tasks.md', `# Personal tasks\n\n- [ ] Pay rent 📅 ${today}\n`);
  put('Personal/Ideas.md', '# Ideas\n\nA reading list for the winter.\n');
  const vault: FakeVault = { files, writes };
  const client = {
    async read(path: string) { const file = files.get(path); return file ? { path, sha: file.sha, content: file.content } : null; },
    async write(path: string, content: string, _message: string, expectedSha: string | undefined) {
      writes.push({ path, expectedSha });
      if (files.get(path)?.sha !== expectedSha) throw new VaultWriteConflictError();
      const sha = put(path, content);
      if (vault.loseWriteAckAt === writes.length) throw new Error('Vault acknowledgement lost');
      return sha;
    },
    async tree() { return [...files].map(([path, file]) => ({ path, sha: file.sha, size: Buffer.byteLength(file.content) })); },
  };
  const hits = (terms: readonly string[], limit: number) => [...files].filter(([path]) => !path.endsWith('Personal tasks.md'))
    .filter(([, file]) => terms.some(term => file.content.toLowerCase().includes(term.toLowerCase())))
    .slice(0, limit).map(([path, file]) => ({ path, heading: path.replace(/\.md$/u, ''), content: file.content, score: 1 }));
  const indexStore = {
    async initialize() {},
    supportsVectorSearch: () => false,
    async summary() { return { notes: files.size, chunks: files.size, embeddedChunks: 0, latestIndexedAt: null }; },
    async files() { return []; },
    async replaceFile() {},
    async deleteFiles() {},
    async graphFiles() { return []; },
    async graphData() { return { links: [], similarities: [], embeddings: [] }; },
    async searchByVector() { return []; },
    // Reads the vault directly, so a note saved a moment ago is found without waiting for the background index.
    async searchByTerms(terms: readonly string[], limit: number) { return hits(terms, limit); },
  } as unknown as VaultIndexStore;
  return { vault, client, indexStore };
}

export interface FakeGym {
  readonly lifts: Array<Record<string, unknown>>;
  /** Every lift store create and history read, counted before the store dedupes. */
  readonly calls: Array<'create' | 'read'>;
}

function createFakeGym(): { gym: FakeGym; access: Parameters<typeof gymTools>[0] } {
  const lifts: FakeGym['lifts'] = [
    { id: '00000000-0000-4000-8000-0000000000a1', exerciseName: 'Squat', weightKg: 100, reps: 5, sets: 1, performedAt: '2026-11-16T17:00:00.000Z', deletedAt: null, updatedAt: '2026-11-16T17:00:00.000Z', revision: 1, workoutId: null, vault: 'synced', idempotencyKey: 'seed-1' },
    { id: '00000000-0000-4000-8000-0000000000a2', exerciseName: 'Deadlift', weightKg: 120, reps: 3, sets: 1, performedAt: '2026-11-17T17:30:00.000Z', deletedAt: null, updatedAt: '2026-11-17T17:30:00.000Z', revision: 1, workoutId: null, vault: 'synced', idempotencyKey: 'seed-2' },
  ];
  const present = (entry: Record<string, unknown>) => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'idempotencyKey'));
  const calls: FakeGym['calls'] = [];
  const store = {
    async history({ limit }: { limit: number }) {
      calls.push('read');
      return { items: [...lifts].sort((a, b) => String(b.performedAt).localeCompare(String(a.performedAt))).slice(0, limit).map(present), next: null };
    },
    async create(value: Record<string, unknown>) {
      calls.push('create');
      const existing = lifts.find(entry => entry.idempotencyKey === value.idempotencyKey);
      if (existing) return { entry: present(existing), replayed: true };
      const entry = {
        id: `00000000-0000-4000-8000-${String(lifts.length + 1).padStart(12, '0')}`, exerciseName: value.exerciseName, weightKg: value.weightKg,
        reps: value.reps, sets: value.sets, performedAt: value.performedAt, deletedAt: null, updatedAt: value.performedAt, revision: 1,
        workoutId: value.workoutId ?? null, vault: 'synced', idempotencyKey: value.idempotencyKey,
      };
      lifts.push(entry);
      return { entry: present(entry), replayed: false };
    },
    async update() { return null; },
    async delete() { return null; },
  };
  return { gym: { lifts, calls }, access: { lifts: () => store, workouts: () => ({ ...store, history: async () => ({ items: [] }) }) } as never };
}

export interface FactoryFixture {
  readonly issues: Array<{ title: string; body: string; executor: string; ownerMessage: string }>;
  /** Every status read and issue request, counted before `create_issue` dedupes. */
  readonly calls: Array<'status' | 'issue'>;
}
export interface Nutrition {
  readonly store: FakeNutrition;
  /** The operation of every `health_food_review` handler run; the tool audit redacts a sensitive tool's arguments. */
  readonly reviews: string[];
  /** Every meal store write, counted before the store replays a repeated commit. */
  readonly writes: string[];
  /** The text model that reads Dan's answer to a shown estimate (`healthTextModel` in production). A scenario sets it. */
  reader: ApprovalModelPort;
}

function createNutrition(owner: string): { nutrition: Nutrition; tools: JarvisTool[] } {
  const context = { owner, down: new Set<string>() } as unknown as ConformanceContext;
  const meals = new FakeNutrition(context, createHealthChanges());
  const targets = new FakeNutritionTargets({ restingKcal: 2700, deficitKcal: 300, proteinGrams: 150 });
  const nutrition: Nutrition = { store: meals, reviews: [], writes: [], reader: async () => JSON.stringify({ status: 'unanswered' }) };
  const store = meals as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const operation of ['resolveEstimate', 'log', 'correct', 'remove']) {
    const write = store[operation]!.bind(meals);
    store[operation] = (...args) => { nutrition.writes.push(operation); return write(...args); };
  }
  const frida = new FridaLookupAdapter(fridaStubFetch(context));
  const review = healthFoodReviewTool(() => meals, Date.now, (input, _request, signal) => frida.lookup(input, signal), (prompt, signal) => nutrition.reader(prompt, signal));
  return {
    nutrition,
    tools: [
      { ...review, execute: (input, request, signal) => {
        nutrition.reviews.push((input as { change: { operation: string } }).change.operation);
        return review.execute(input, request, signal);
      } },
      healthQueryTool(new HealthQueryService({ nutrition: () => meals } as unknown as HealthReaders)),
      healthNutritionTargetsTool(() => targets),
    ],
  };
}

function fixtureTools(): { tools: JarvisTool[]; factory: FactoryFixture } {
  const factory: FactoryFixture = { issues: [], calls: [] };
  const owner = async (request: Parameters<JarvisTool['execute']>[1], signal: AbortSignal) => {
    const message = await readAttachedOwnerMessage(request, signal);
    if (!message) throw new ToolRefusal('A verified Dan message is required for this change.');
    return message;
  };
  const tools: JarvisTool[] = [
    {
      name: 'get_work_status',
      description: 'Status of Jarvis work: the project, its Factory tasks, pull requests and deployments. Read-only. Fixture with the real tool name and result shape.',
      inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 100 }, project: { type: 'string', maxLength: 80 } }, additionalProperties: false },
      execution: { defaultEffect: 'read' },
      readout: workStatusReadout,
      execute: async () => {
        factory.calls.push('status');
        return {
          verdict: 'in_progress', project: { id: '1', name: 'Jarvis', repo: 'DanAakesen/jarvis' }, issue: null,
          tasks: [{ id: '412', issueNumber: null, title: 'Keep chat and voice behaving the same', state: 'Running', activity: null, attemptCount: 1, linked: false }],
          pullRequests: [{ number: 2004, url: 'https://github.com/DanAakesen/jarvis/pull/2004', state: 'merged', draft: false, merged: true, checks: 'passed', mergeSha: 'a'.repeat(40) }],
          deployments: [{ sha: 'a'.repeat(40), status: 'pending', source: 'release', url: null }], warnings: [], partial: false,
        };
      },
    },
    {
      name: 'create_issue',
      description: 'Create a GitHub issue for the work Dan describes in Jarvis\'s own repository, without another approval. Fixture with the real tool name and result shape.',
      inputSchema: {
        type: 'object', properties: { title: { type: 'string', minLength: 1, maxLength: 200 }, body: { type: 'string', minLength: 1, maxLength: 4000 }, executor: { type: 'string', enum: ['jarvis', 'copilot', 'none'] }, project: { type: 'string', maxLength: 80 } },
        required: ['title', 'body'], additionalProperties: false,
      },
      execution: { defaultEffect: 'action' },
      execute: async (input, request, signal) => {
        factory.calls.push('issue');
        const source = await owner(request, signal);
        const { title, body, executor } = input as { title: string; body: string; executor?: string };
        if (!factory.issues.some(issue => issue.ownerMessage === source.id && issue.title === title)) {
          factory.issues.push({ title, body, executor: executor ?? 'jarvis', ownerMessage: source.id });
        }
        return { status: 'created', repository: 'DanAakesen/jarvis', taskCode: 'P11-211', title: `P11-211: ${title}`, issue: 2011 };
      },
    },
  ];
  return { tools, factory };
}

export interface DailyCore {
  readonly indexVault: () => Promise<void>;
  readonly modules: BackendModule[];
  readonly vault: FakeVault;
  readonly gym: FakeGym;
  readonly factory: FactoryFixture;
  readonly nutrition: Nutrition;
}

export function createDailyCore(store: MemoryConversationStore, today: string, owner: string): DailyCore {
  const { vault, client, indexStore } = createFakeVault(today);
  const { gym, access } = createFakeGym();
  const { tools, factory } = fixtureTools();
  const { nutrition, tools: nutritionTools } = createNutrition(owner);
  const vaultModule = createVaultModule({
    client: client as ReturnType<typeof createGitHubVaultClient>, indexStore,
    memoryStore: {
      getSourceMessage: async (messageId: string) => {
        const message = store.messages.find(candidate => candidate.id === messageId && candidate.role === 'dan');
        return message ? { messageId, text: message.text } : null;
      },
    } as never,
  });
  return {
    modules: [vaultModule, { id: 'gym', tools: gymTools({ ...access, phoneNotes: client }), registerRoutes: async () => {} }, { id: 'factory-fixture', tools, registerRoutes: async () => {} }, { id: 'nutrition', tools: nutritionTools, registerRoutes: async () => {} }],
    async indexVault() { await vaultModule.synchronize(new AbortController().signal); },
    vault, gym, factory, nutrition,
  };
}
