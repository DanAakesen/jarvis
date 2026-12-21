import { isPiCall, isPiWake } from '../core/pi-authority.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from '../core/tool-registry.js';
import { listReadout } from '../core/list-readout.js';
import type { ProactiveStore } from '../proactive/store.js';
import type { SourceResult } from '../proactive/types.js';
import { shouldRedact } from '../vault/index.js';
import type { PiTurnGrant, PiTurnRegistry } from './turns.js';
import type { PiProactiveEvidence } from './store.js';

export function createXSearchTool(options: {
  registry: PiTurnRegistry; settings: ProactiveStore['settings']; now(): Date;
  search(query: string, now: Date, signal: AbortSignal): Promise<SourceResult>;
}): JarvisTool {
  // Concurrent or repeated lookups in the same live turn share one provider read.
  const searches = new WeakMap<PiTurnGrant, Map<string, Promise<SourceResult>>>();
  return {
    name: 'search_x', sensitive: true,
    description: 'Search recent public posts on X (Twitter) for news about a concrete topic. Searches beyond saved people and topics. Use public search terms only. One page of up to ten posts from the past week. Cite the source URL for a useful finding. This read does not add a watch.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['query'],
      properties: { query: { type: 'string', minLength: 1, maxLength: 512, description: 'Public topic, product or announcement to look up on X.' } } },
    execution: { defaultEffect: 'read' },
    // The posts are only counted: what a stranger wrote is not read out. One page holds at most ten, and the tool does not say if there are more.
    readout: listReadout({
      items: 'posts',
      noun: { en: { one: 'post on X', many: 'posts on X' }, da: { one: 'opslag på X', many: 'opslag på X' } },
      bound: 10,
    }),
    searchEvidence: () => true,
    async execute(input, request, signal) {
      if (!isPiCall(request)) throw new ToolRefusal('X search needs an active Jarvis turn.');
      const { query } = input as { query: string };
      const terms = query.trim();
      if (!terms || /[\p{Cc}\p{Cf}]/u.test(terms) || /\S+@\S+\.\S+/u.test(terms) || shouldRedact(terms)) {
        throw new ToolRefusal('Use a public search topic without private correspondence or credentials.');
      }
      const wake = isPiWake(request);
      const grant = wake ? options.registry.findBrain(request.headers['x-jarvis-brain'])
        : options.registry.resolveActivation(request.headers['x-jarvis-activation']);
      if (wake) {
        if (!grant?.brain) throw new ToolRefusal('This background review has ended.');
        const settings = await options.settings.read();
        if (settings.paused || !settings.sources.x) throw new ToolRefusal('X search is switched off in Proactive.');
      }
      let cache = grant && searches.get(grant);
      if (grant && !cache) { cache = new Map(); searches.set(grant, cache); }
      const cacheKey = terms.replace(/\s+/gu, ' ').toLocaleLowerCase('en');
      let lookup = cache?.get(cacheKey);
      if (!lookup) {
        lookup = options.search(terms, options.now(), signal);
        cache?.set(cacheKey, lookup);
      }
      const result = await lookup;
      if (result.state !== 'ok') {
        const reasons: Record<string, string> = { no_provider: 'The X connection is unavailable.',
          not_authorised: 'X denied recent-search access.', credits_exhausted: 'The X account has insufficient credit.',
          rate_limited: 'X has rate-limited recent searches.' };
        throw new ToolFailure(reasons[result.reason ?? ''] ?? 'The X search could not be completed.');
      }
      const posts = result.facts.map(fact => {
        const id = fact.ref.slice('x:post:'.length);
        const existing = grant?.brain?.evidence?.find(item => item.source === 'x' && (item.xPostId === id || item.ref === fact.ref));
        const evidence: PiProactiveEvidence = existing ?? { source: 'x', ref: fact.ref, identity: fact.ref,
          label: fact.label, observedAt: fact.observedAt, verifiedAt: result.observedAt, origin: 'direct' };
        if (grant?.brain && !existing) (grant.brain.evidence ??= []).push(evidence);
        const { source, ref, identity, label, observedAt, verifiedAt } = evidence;
        return { url: `https://x.com/i/status/${id}`, text: fact.text, postedAt: fact.observedAt,
          evidence: { source, ref, identity, label, observedAt, verifiedAt } };
      });
      return { posts };
    },
  };
}
