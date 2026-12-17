import type { VaultIndexStore, VaultSearchHit } from '../database/memory-store.js';
import { copenhagenDayStart } from '../proactive/time.js';
import type { ProactiveStore } from '../proactive/store.js';
import type { SourceStatus } from '../proactive/types.js';
import type { PiStore } from './store.js';
import type { Basis, WatchPicture } from './watch/picture.js';
import type { WatchView } from './watch/store.js';
import { readVaultPathHits } from './vault-context.js';

export type WatchCostBasis = 'estimated_shared_wake';

export interface PiWatchLastTold {
  readonly at: string;
  readonly kind: 'finding' | 'standing';
  readonly messageId: string;
  readonly link: string | null;
}

export interface PiDerivedWatchItem {
  readonly id: string;
  readonly title: string;
  readonly why: string;
  readonly change: string;
  readonly stop: string;
  readonly inferred: boolean;
  readonly address: string | null;
  readonly checkedAt: string;
  readonly nextCheckAt: string | null;
  readonly coverage: { readonly url: string; readonly verified: string; readonly gap?: string | undefined } | string;
  readonly basis: readonly { readonly source: Basis['source']; readonly identity: string; readonly verifiedAt: string }[];
  readonly lastTold: PiWatchLastTold | null;
  readonly looksToday: number;
  readonly costTodayDkk: number;
  readonly costMonthDkk: number;
  readonly costBasis: WatchCostBasis;
}

export interface PiStandingWatchItem {
  readonly name: string;
  readonly title: string;
  readonly excerpt: string;
  readonly nextLook: string | null;
  readonly lastLook: string | null;
  readonly looksToday: number;
  readonly costTodayDkk: number;
  readonly costMonthDkk: number;
  readonly costBasis: WatchCostBasis;
}

export interface PiStoppedWatchItem {
  readonly id: string;
  readonly title: string;
  readonly closedAt: string;
  readonly reason: string;
  readonly byOwner: boolean;
}

export type PiPriorityCoverageStatus = 'covered' | 'uncovered' | 'unknown';

export interface PiPriorityCoverageItem {
  readonly section: string;
  readonly text: string;
  readonly covered: boolean | null;
  readonly coverageStatus: PiPriorityCoverageStatus;
  readonly matchedWatchIds: readonly string[];
}

export interface PiWatchesResponse {
  readonly asOf: string;
  readonly paused: boolean;
  readonly notesSourceEnabled: boolean;
  readonly newsSourceEnabled: boolean;
  readonly disabledSources: readonly string[];
  readonly pictureUnavailable: boolean;
  readonly standingUnavailable: boolean;
  readonly prioritiesUnavailable: boolean;
  readonly priorityCoverageStatus: 'verified' | 'unknown' | 'disabled';
  readonly costBasis: WatchCostBasis;
  readonly derived: readonly PiDerivedWatchItem[];
  readonly standing: readonly PiStandingWatchItem[];
  readonly stopped: readonly PiStoppedWatchItem[];
  readonly priorities: readonly PiPriorityCoverageItem[];
  readonly uncoveredPriorities: readonly { readonly section: string; readonly text: string }[];
  readonly unknownPriorities: readonly { readonly section: string; readonly text: string }[];
  readonly sources: readonly SourceStatus[];
  readonly totals: {
    readonly activeCount: number;
    readonly derivedCount: number;
    readonly standingCount: number;
    readonly stoppedCount: number;
    readonly uncoveredPriorityCount: number | null;
    readonly unknownPriorityCount: number;
    readonly looksToday: number;
    readonly costTodayDkk: number;
    readonly costMonthDkk: number;
  };
}

export interface PiWatchesDeps {
  readonly picture?: Pick<WatchPicture, 'inspect'> | undefined;
  readonly watches?: { list(signal: AbortSignal): Promise<readonly WatchView[]> } | undefined;
  readonly proactive?: Pick<ProactiveStore, 'settings' | 'sources'> | undefined;
  readonly piStore?: Pick<PiStore, 'watchActivity'> | undefined;
  readonly vaultIndex?: Partial<Pick<VaultIndexStore, 'searchByPath'>> | undefined;
  readonly now?: (() => Date) | undefined;
}

const CREDENTIAL_PATTERN = /\b(?:Bearer\s+[A-Za-z0-9._~+/-]{8,}|gh[pousr]_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{20,}|[A-Za-z0-9+/]{32,}={0,2})\b/g;
const SECRET_KV_PATTERN = /\b(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi;
const STOP_WORDS = new Set([
  'about', 'after', 'again', 'against', 'all', 'also', 'and', 'any', 'are', 'been', 'before', 'being',
  'between', 'both', 'but', 'can', 'could', 'current', 'currently', 'does', 'doing', 'done', 'each',
  'even', 'every', 'focus', 'for', 'from', 'have', 'here', 'into', 'item', 'items', 'just', 'keep',
  'make', 'more', 'most', 'must', 'need', 'next', 'note', 'notes', 'now', 'only', 'open', 'other',
  'over', 'part', 'plan', 'priority', 'priorities', 'same', 'should', 'some', 'still', 'such', 'than',
  'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'today',
  'track', 'under', 'until', 'very', 'want', 'watch', 'watching', 'week', 'what', 'when', 'where',
  'which', 'while', 'will', 'with', 'work', 'would', 'your',
]);

function roundDkk(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function sanitizeText(value: string, maxLength = 240): string {
  const cleaned = value
    .replace(CREDENTIAL_PATTERN, '[redacted]')
    .replace(SECRET_KV_PATTERN, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length <= maxLength ? cleaned : `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function isP0Path(path: string): boolean {
  const normalized = normalizePath(path);
  return normalized === 'p0.md' || normalized.endsWith('/p0.md');
}

function extractTokens(text: string): Set<string> {
  const out = new Set<string>();
  const matches = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const token of matches) {
    if (token.length < 3 || STOP_WORDS.has(token)) continue;
    out.add(token);
  }
  return out;
}

export interface ParsedPriorityItem {
  readonly section: string;
  readonly text: string;
}

export function parseP0Priorities(hits: readonly VaultSearchHit[]): ParsedPriorityItem[] {
  const p0Hits = hits.filter((hit) => isP0Path(hit.path));
  if (p0Hits.length === 0) return [];

  const items: ParsedPriorityItem[] = [];
  const seen = new Set<string>();
  let currentSection = 'Priorities';

  for (const hit of p0Hits) {
    const headingFromChunk = hit.heading?.replace(/^#+\s*/, '').trim();
    if (headingFromChunk) currentSection = sanitizeText(headingFromChunk, 100);
    const lines = hit.content.split(/\r?\n/);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed === '---' || trimmed.startsWith('<!--')) continue;
      const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
      if (heading) {
        currentSection = sanitizeText(heading[1] ?? currentSection, 100);
        continue;
      }
      const bullet = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(trimmed);
      const rawItem = bullet?.[1] ?? (trimmed.length >= 12 && !trimmed.startsWith('|') ? trimmed : null);
      if (!rawItem) continue;
      const cleaned = sanitizeText(
        rawItem
          .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
          .replace(/\[\[([^\]]+)\]\]/g, '$1')
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
          .replace(/[*_`~]/g, ''),
        220,
      );
      if (cleaned.length < 4) continue;
      const dedupeKey = `${currentSection.toLowerCase()}::${cleaned.toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      items.push({ section: currentSection, text: cleaned });
    }
  }
  return items;
}

function matchPriorityToWatches(
  priority: ParsedPriorityItem,
  derived: readonly PiDerivedWatchItem[],
  standing: readonly PiStandingWatchItem[],
): string[] {
  const priorityTokens = extractTokens(`${priority.section} ${priority.text}`);
  const itemTokens = extractTokens(priority.text);
  const matched: string[] = [];

  for (const watch of derived) {
    const basisText = watch.basis.map((ref) => ref.identity).join(' ');
    const watchText = `${watch.title} ${watch.why} ${watch.change} ${basisText}`;
    const watchTokens = extractTokens(watchText);
    let overlap = 0;
    let itemOverlap = 0;
    for (const token of priorityTokens) {
      if (watchTokens.has(token)) overlap += 1;
    }
    for (const token of itemTokens) {
      if (watchTokens.has(token)) itemOverlap += 1;
    }
    const minNeeded = itemTokens.size <= 1 ? 1 : 2;
    if (itemOverlap >= minNeeded || (overlap >= 2 && itemOverlap >= 1)) {
      matched.push(watch.id);
    }
  }

  for (const watch of standing) {
    const watchTokens = extractTokens(`${watch.title} ${watch.excerpt}`);
    let itemOverlap = 0;
    for (const token of itemTokens) {
      if (watchTokens.has(token)) itemOverlap += 1;
    }
    const minNeeded = itemTokens.size <= 1 ? 1 : 2;
    if (itemOverlap >= minNeeded) matched.push(watch.name);
  }

  return matched;
}

export async function readPiWatchesSnapshot(deps: PiWatchesDeps, signal: AbortSignal): Promise<PiWatchesResponse> {
  const now = deps.now ? deps.now() : new Date();
  const [settings, sourceStatuses, pictureData, standingResult] = await Promise.all([
    deps.proactive ? deps.proactive.settings.read().catch(() => null) : Promise.resolve(null),
    deps.proactive ? deps.proactive.sources.list().catch(() => [] as SourceStatus[]) : Promise.resolve([] as SourceStatus[]),
    deps.picture
      ? deps.picture.inspect(signal).catch(() => ({ open: [], closed: [], unavailable: true }))
      : Promise.resolve({ open: [], closed: [], unavailable: true }),
    deps.watches
      ? deps.watches.list(signal)
        .then((items) => ({ items, unavailable: false }))
        .catch(() => ({ items: [] as readonly WatchView[], unavailable: true }))
      : Promise.resolve({ items: [] as readonly WatchView[], unavailable: true }),
  ]);

  const paused = settings?.paused ?? false;
  const sourceFlags = settings?.sources;
  const notesSourceEnabled = sourceFlags ? sourceFlags.notes !== false : true;
  const newsSourceEnabled = sourceFlags ? sourceFlags.news !== false : true;
  const disabledSources = sourceFlags
    ? (Object.entries(sourceFlags) as [string, boolean][])
        .filter(([, enabled]) => !enabled)
        .map(([source]) => source)
        .sort()
    : [];

  const filteredOpen = notesSourceEnabled ? pictureData.open : [];
  const filteredClosed = notesSourceEnabled ? pictureData.closed : [];

  const utcMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [todayRows, monthRows] = deps.piStore && filteredOpen.length > 0
    ? await Promise.all([
        deps.piStore.watchActivity(copenhagenDayStart(now), signal).catch(() => []),
        deps.piStore.watchActivity(utcMonthStart, signal).catch(() => []),
      ])
    : [[], []];
  const derivedToday = new Map(todayRows.map((row) => [row.watch, row]));
  const derivedMonth = new Map(monthRows.map((row) => [row.watch, row]));

  const derived: PiDerivedWatchItem[] = filteredOpen.map((item) => ({
    id: item.id,
    title: sanitizeText(item.title, 160),
    why: sanitizeText(item.why, 240),
    change: sanitizeText(item.change, 220),
    stop: sanitizeText(item.stop, 180),
    inferred: item.inferred,
    address: item.address ? sanitizeText(item.address, 300) : null,
    checkedAt: item.checked,
    nextCheckAt: item.next,
    coverage: item.coverage,
    basis: item.basis.map((ref) => ({
      source: ref.source,
      identity: sanitizeText(ref.identity, 200),
      verifiedAt: ref.verifiedAt,
    })),
    lastTold: item.lastTold
      ? {
          at: item.lastTold.at,
          kind: item.lastTold.kind ?? 'finding',
          messageId: sanitizeText(item.lastTold.message, 120),
          link: item.lastTold.link ? sanitizeText(item.lastTold.link, 300) : null,
        }
      : null,
    looksToday: derivedToday.get(item.id)?.looks ?? 0,
    costTodayDkk: roundDkk(derivedToday.get(item.id)?.costDkk ?? 0),
    costMonthDkk: roundDkk(derivedMonth.get(item.id)?.costDkk ?? 0),
    costBasis: 'estimated_shared_wake',
  }));

  const standing: PiStandingWatchItem[] = standingResult.items.map((item) => ({
    name: item.name,
    title: sanitizeText(item.title, 160),
    excerpt: sanitizeText(item.excerpt, 240),
    nextLook: item.nextLook,
    lastLook: item.lastLook,
    looksToday: item.looksToday,
    costTodayDkk: roundDkk(item.costTodayDkk),
    costMonthDkk: roundDkk(item.costMonthDkk),
    costBasis: 'estimated_shared_wake',
  }));

  const stopped: PiStoppedWatchItem[] = filteredClosed.map((item) => ({
    id: item.id,
    title: sanitizeText(item.title, 160),
    closedAt: item.at,
    reason: sanitizeText(item.reason, 200),
    byOwner: Boolean(item.owner),
  }));

  let parsedPriorities: ParsedPriorityItem[] = [];
  let prioritiesUnavailable = false;
  if (notesSourceEnabled) {
    if (!deps.vaultIndex?.searchByPath) {
      prioritiesUnavailable = true;
    } else {
      try {
        const hits = await readVaultPathHits(deps.vaultIndex, 'p0.md', signal);
        parsedPriorities = parseP0Priorities(hits);
      } catch {
        parsedPriorities = [];
        prioritiesUnavailable = true;
      }
    }
  }

  const pictureUnavailable = pictureData.unavailable;
  const standingUnavailable = standingResult.unavailable;
  const watchEvidenceIncomplete = pictureUnavailable || standingUnavailable;
  const priorityCoverageStatus: PiWatchesResponse['priorityCoverageStatus'] = !notesSourceEnabled
    ? 'disabled'
    : prioritiesUnavailable || watchEvidenceIncomplete
      ? 'unknown'
      : 'verified';

  const priorities: PiPriorityCoverageItem[] = parsedPriorities.map((item) => {
    const matchedWatchIds = matchPriorityToWatches(item, derived, standing);
    if (matchedWatchIds.length > 0) {
      return {
        section: item.section,
        text: item.text,
        covered: true,
        coverageStatus: 'covered',
        matchedWatchIds,
      };
    }
    if (watchEvidenceIncomplete) {
      return {
        section: item.section,
        text: item.text,
        covered: null,
        coverageStatus: 'unknown',
        matchedWatchIds,
      };
    }
    return {
      section: item.section,
      text: item.text,
      covered: false,
      coverageStatus: 'uncovered',
      matchedWatchIds,
    };
  });
  const uncoveredPriorities = priorities
    .filter((item) => item.coverageStatus === 'uncovered')
    .map(({ section, text }) => ({ section, text }));
  const unknownPriorities = priorities
    .filter((item) => item.coverageStatus === 'unknown')
    .map(({ section, text }) => ({ section, text }));

  const looksToday = derived.reduce((sum, item) => sum + item.looksToday, 0)
    + standing.reduce((sum, item) => sum + item.looksToday, 0);
  const costTodayDkk = roundDkk(
    derived.reduce((sum, item) => sum + item.costTodayDkk, 0)
    + standing.reduce((sum, item) => sum + item.costTodayDkk, 0),
  );
  const costMonthDkk = roundDkk(
    derived.reduce((sum, item) => sum + item.costMonthDkk, 0)
    + standing.reduce((sum, item) => sum + item.costMonthDkk, 0),
  );

  return {
    asOf: now.toISOString(),
    paused,
    notesSourceEnabled,
    newsSourceEnabled,
    disabledSources,
    pictureUnavailable,
    standingUnavailable,
    prioritiesUnavailable,
    priorityCoverageStatus,
    costBasis: 'estimated_shared_wake',
    derived,
    standing,
    stopped,
    priorities,
    uncoveredPriorities,
    unknownPriorities,
    sources: sourceStatuses,
    totals: {
      activeCount: derived.length + standing.length,
      derivedCount: derived.length,
      standingCount: standing.length,
      stoppedCount: stopped.length,
      uncoveredPriorityCount: priorityCoverageStatus === 'verified'
        ? uncoveredPriorities.length
        : priorityCoverageStatus === 'disabled'
          ? 0
          : null,
      unknownPriorityCount: unknownPriorities.length,
      looksToday,
      costTodayDkk,
      costMonthDkk,
    },
  };
}
