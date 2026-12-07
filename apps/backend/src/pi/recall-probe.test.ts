import { expect, it } from 'vitest';
import { MEMORY_EMBEDDING_DIMENSIONS } from '../core/memory-embeddings.js';
import { rankByCosineSimilarity, type MemoryRecord } from '../database/memory-store.js';
import { readFusedRecallContext } from './context.js';

// Fictional memories. The offline embedder groups related words independently of the expected record IDs.
const concepts = [
  ['stage', 'rehearsal', 'theatre', 'play'],
  ['telescope', 'astronomy', 'stargazing', 'observatory'],
  ['pottery', 'kiln', 'ceramics'],
  ['choir', 'singing', 'conductor'],
  ['climbing', 'bouldering', 'crag'],
  ['gardening', 'seedlings', 'greenhouse'],
  ['commute', 'bicycle', 'cycling'],
  ['bread', 'baking', 'sourdough'],
];
const facts = [
  'The stage production still needs its painted backdrop.',
  'The telescope belongs on the north terrace.',
  'The pottery studio has a new firing schedule.',
  'Mira conducts the local choir.',
  'I chose the indoor climbing wall for winter.',
  'The greenhouse needs a new irrigation timer.',
  'My bicycle is parked at the east entrance.',
  'Bake the bread in the covered iron pot.',
];

const words = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
function embed(value: string) {
  const tokens = new Set(words(value));
  const vector = Array<number>(MEMORY_EMBEDDING_DIMENSIONS).fill(0);
  concepts.forEach((vocabulary, axis) => {
    vector[axis] = vocabulary.filter(word => tokens.has(word)).length;
  });
  return vector;
}

const records: MemoryRecord[] = facts.map((content, index) => ({
  id: String(index + 1), key: String(index + 1), category: 'fixture', content,
  sourceMessageId: String(100 + index), settingsAction: null, sourceText: content,
  sourceTextTruncated: false, revision: 1, updatedAt: new Date('2026-01-01T12:00:00Z'),
}));
const vectors = records.map(value => ({ value, embedding: embed(value.content) }));
const store = {
  supportsVectorSearch: () => true,
  async searchByFullText(terms: readonly string[], limit: number) {
    const scored = records.map(record => ({
      record, score: terms.filter(term => words(record.content).includes(term)).length,
    }));
    return { method: 'fulltext' as const, memories: scored.filter(hit => hit.score > 0)
      .sort((a, b) => b.score - a.score).slice(0, limit).map(hit => hit.record) };
  },
  async searchByVector(vector: readonly number[], _model: string, limit: number) {
    return rankByCosineSimilarity(vector, vectors, limit);
  },
};

// Include follow-ups, profile-only context, direct lexical matches and genuinely unrelated prompts.
const probes: Array<[prompt: string, recent: string, profile: string, expected: number | null]> = [
  ['What should I do today?', 'We have rehearsal tonight.', '', 0],
  ["What's next?", '', 'I am getting into astronomy.', 1],
  ['Good morning', 'The kiln is ready.', '', 2],
  ['Anything I should know?', 'I have a singing lesson.', '', 3],
  ['How is my training going?', 'I have been bouldering.', '', 4],
  ['Anything I am forgetting?', '', 'I spend my weekends gardening.', 5],
  ['Where should I go?', 'We were discussing my commute.', '', 6],
  ['What did I decide about baking?', '', '', 7],
  ['Which terrace for the telescope?', '', '', 1],
  ['Who is Mira?', '', '', 3],
  ['Where is my bicycle?', '', '', 6],
  ['What material is the pot for the bread?', '', '', 7],
  ['What changed in the greenhouse?', '', '', 5],
  ['How did we settle it?', 'I asked about the crag.', '', 4],
  ['What about it?', '', '', null],
  ['Describe plate tectonics.', '', '', null],
];

function topSource(context: string): string | undefined {
  const line = context.split('\n').at(-1);
  if (!line?.startsWith('[{')) return undefined;
  const matches = JSON.parse(line) as Array<{ source: { messageId?: string } }>;
  return matches[0]?.source.messageId;
}

it('compares source-linked top results against current-message keyword recall on 16 offline prompts', async () => {
  const signal = new AbortController().signal;
  let lexicalHits = 0;
  let fusedHits = 0;
  for (const [prompt, recent, profile, expected] of probes) {
    const lexical = await readFusedRecallContext(store, '', prompt, signal);
    const fused = await readFusedRecallContext(store, profile, prompt, signal, {
      recentTurns: recent ? [recent] : [], embedder: { model: 'offline', embed: async value => embed(value) },
    });
    if (expected === null) {
      expect(fused.count, prompt).toBe(0);
      continue;
    }
    const match = records[expected]!;
    if (topSource(lexical.context) === match.sourceMessageId) lexicalHits += 1;
    if (topSource(fused.context) === match.sourceMessageId) fusedHits += 1;
    expect(topSource(fused.context), prompt).toBe(match.sourceMessageId);
  }
  expect(fusedHits).toBe(14);
  expect(lexicalHits).toBe(5);
});
