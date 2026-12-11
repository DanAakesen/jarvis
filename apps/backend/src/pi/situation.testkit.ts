import { sourceIds } from '../proactive/types.js';
import { parsePiSituationState, type PiSituationState } from './situation.js';

const MAX_BYTES = 8_192;
const MIN_FULL_BYTES = 8_150;
const linkedSources = ['factory', 'nutrition', 'location'] as const;

/**
 * A synthetic situational state that holds the 8 KiB cap almost exactly. Every reference is required by an owner-linked
 * fact, so a new observation can neither evict a reference nor fit its own source metadata. The in-memory and the SQL
 * tests build their "too full to project" context from this one function so both stores meet the same limit.
 */
export function buildFullSituationState(observedAt: string): { readonly state: PiSituationState; readonly bytes: number } {
  const build = (padding: number) => {
    const refs = linkedSources.flatMap((source) => {
      const count = source === 'factory' ? 8 : source === 'nutrition' ? 6 : 1;
      return Array.from({ length: count }, (_, index) => {
        const id = `${source}:protected-${index}`;
        return {
          id, source, identity: `${id}-${'x'.repeat(padding)}`, label: 'Synthetic linked context',
          observedAt, expiresAt: null, materialHash: 'c'.repeat(64), verifiedAt: observedAt,
        };
      });
    });
    return parsePiSituationState({
      version: 1, asOf: observedAt, summary: '', summaryRefIds: [],
      sources: sourceIds.map((id) => {
        const sourceRefs = refs.filter((ref) => ref.source === id);
        return {
          id, state: sourceRefs.length ? 'fresh' as const : 'missing' as const,
          observedAt: sourceRefs.length ? observedAt : null,
          ...(sourceRefs.length ? { verifiedAt: observedAt } : {}),
          expiresAt: null, reason: sourceRefs.length ? null : 'not_observed',
          refIds: sourceRefs.map(({ id: value }) => value),
        };
      }),
      refs,
      facts: linkedSources.flatMap((source) => {
        const sourceRefs = refs.filter((ref) => ref.source === source);
        return Array.from({ length: Math.ceil(sourceRefs.length / 4) }, (_, index) => ({
          id: `fact:protected-${source}-${index}`, source,
          refIds: sourceRefs.slice(index * 4, index * 4 + 4).map(({ id }) => id),
          text: 'Synthetic owner-linked fact.', observedAt, expiresAt: null, stale: false,
        }));
      }),
      followUps: [],
    });
  };

  let full: PiSituationState | undefined;
  let fullBytes = 0;
  for (let padding = 0; padding <= 400; padding += 1) {
    try {
      const candidate = build(padding);
      const bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
      if (bytes <= MAX_BYTES && bytes > fullBytes) {
        full = candidate;
        fullBytes = bytes;
      }
    } catch { /* Keep only valid bounded synthetic snapshots. */ }
  }
  if (!full || fullBytes <= MIN_FULL_BYTES) throw new Error('The full-context fixture could not be built.');
  const needed = new Set(full.facts.flatMap(({ refIds }) => refIds));
  if (full.refs.some(({ id }) => !needed.has(id))) throw new Error('Every fixture reference must be required by a fact.');
  return { state: full, bytes: fullBytes };
}
