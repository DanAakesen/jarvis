import { hasCredentialMarker } from '../core/memory-policy.js';
import type {
  ConversationChannel, ConversationHistoryMessage, ConversationLanguage, ConversationStore,
} from '../core/conversation-store.js';
import type { NowFeedSnapshot, NowFeedStore } from '../core/now.js';
import type { SourceId } from '../proactive/types.js';
import { GPT_LIVE_DEPLOYMENT } from '../voice/live-protocol.js';
import type { PiSituationService, PiSituationView } from './situation.js';

const DEDUP_WINDOW_MS = 45 * 60_000;
const RECENT_GREETING_QUIET_MS = 5 * 60_000;
const CONTINUITY_WINDOW_MS = 45 * 60_000;
const DIRECT_VOICE_FRESH_MS = 5 * 60_000;
const MAX_SURFACE_MENTIONS = 12;
const STARTUP_READ_TIMEOUT_MS = 400;
const MAX_SPOKEN_CHARS = 220;
const MAX_NOTE_MESSAGE_CHARS = 260;

export type BriefingKind = 'agenda' | 'work' | 'development' | 'priority';
export type GreetingFreshness = 'fresh' | 'stale' | 'missing';

export interface GreetingBriefingItem {
  readonly id: string;
  readonly kind: BriefingKind;
  readonly source: string;
  readonly text: string;
  readonly aloudSafe: boolean;
  readonly fingerprint: string;
  readonly observedAt?: string | null;
}

export interface VoiceStartupGreetingPlan {
  readonly text: string;
  readonly freshness: GreetingFreshness;
  readonly deduped: boolean;
  readonly spokenItemCount: number;
  readonly fingerprints: readonly string[];
  markDelivered(sessionId?: string): void;
}

export interface PiContinuityLocalState {
  readonly nowFeed: NowFeedSnapshot | null;
  readonly history: readonly ConversationHistoryMessage[];
}

export interface PiTurnContinuityInput {
  readonly channel: 'chat' | 'voice';
  readonly sessionId?: string | undefined;
  readonly messageId: string;
  readonly carPlay?: boolean | undefined;
  readonly situation: PiSituationView | null;
  readonly vaultContext?: string | undefined;
  readonly localState?: PiContinuityLocalState | undefined;
}

export interface PiTurnContinuityResult {
  readonly notes: readonly string[];
  readonly freshness: GreetingFreshness;
  readonly hasPrecedingJarvisTurn: boolean;
}

export interface OwnerGreetingContinuity {
  prepareVoiceStartupGreeting(input: {
    readonly language: ConversationLanguage;
    readonly sessionId?: string | undefined;
    readonly carPlay?: boolean | undefined;
    readonly signal: AbortSignal;
  }): Promise<VoiceStartupGreetingPlan>;
  readLocalState(signal: AbortSignal): Promise<PiContinuityLocalState>;
  buildPiTurnNotes(input: PiTurnContinuityInput): PiTurnContinuityResult;
  recordDirectVoiceSpeech(sessionId: string, text: string, options?: { readonly isGreeting?: boolean }): void;
  recordPiReply(input: {
    readonly channel: 'chat' | 'voice';
    readonly sessionId?: string | undefined;
    readonly text: string;
  }): void;
}

export interface OwnerGreetingContinuityOptions {
  readonly timeZone: string;
  readonly situation?: Pick<PiSituationService, 'read'> | undefined;
  readonly nowFeed?: Pick<NowFeedStore, 'read'> | undefined;
  readonly vaultPriorities?: ((signal: AbortSignal) => Promise<string>) | undefined;
  readonly conversationStore?: Pick<ConversationStore, 'getHistory'> | undefined;
  readonly now?: (() => Date) | undefined;
}

const ALOUD_SAFE_SOURCES: ReadonlySet<SourceId> = new Set([
  'calendar', 'travel', 'todos', 'factory', 'weather', 'news', 'x',
]);

// Privacy boundary for spoken Voice openings (English & Danish): never read medical, financial or secret details aloud.
const SENSITIVE_ALOUD_PATTERN =
  /\b(doctor|physician|dentist|hospital|clinic|therap\w*|psych\w*|diagnos\w*|prescription|medication|blood\s+test|bank\w*|iban|account\s+number|routing\s+number|salary|payroll|tax\w*|debt|mortgage|credit\s+card|card\s+number|cpr|ssn|social\s+security|password|passcode|pin\s+code|otp|one-time\s+code|secret|confidential|private\s+mail|læge\w*|tandlæge\w*|hospital\w*|klinik\w*|terapi\w*|diagnose\w*|recept\w*|medicin\w*|blodprøve\w*|konto\w*|løn\w*|skat\w*|gæld\w*|realkredit\w*|kortnummer|nemid|mitid|kodeord|adgangskode|hemmel\w*|fortrolig\w*)\b/iu;

const TOKEN_STOP_WORDS = new Set((
  'about after again also around back been before being between both check could details doing from good have help here ' +
  'into just like look make more morning evening mind next note notes only open pick plan prep quick ready research ' +
  'right said session shall should show some start status step still sure take talk tell that them then there these ' +
  'they thing this time today tomorrow want week what when where which while with would your ' +
  'aften efter eller gerne godaften godmorgen har her hjertet hjælpe hurtig hvad hvis ikke kan kort lave med mere ' +
  'mindre morgen næste noget også skal skridt status tjekke vil vores'
).split(' '));

export function sanitizePlainText(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/https?:\/\/\S+/gu, '')
    .replace(/[`*_#>]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function isAloudSafeText(text: string): boolean {
  const clean = sanitizePlainText(text);
  if (!clean) return false;
  if (hasCredentialMarker(clean)) return false;
  if (SENSITIVE_ALOUD_PATTERN.test(clean)) return false;
  return true;
}

function distinctiveTokens(text: string): string[] {
  const matches = sanitizePlainText(text).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{4,40}/gu) ?? [];
  return [...new Set(matches.filter((word) => !TOKEN_STOP_WORDS.has(word) && !/^\d+$/u.test(word)))];
}

function fingerprintOf(text: string): string {
  return distinctiveTokens(text).slice(0, 6).join(' ');
}

function overlapsRecentMentions(
  item: Pick<GreetingBriefingItem, 'text' | 'fingerprint'>,
  recentTokenSets: readonly ReadonlySet<string>[],
): boolean {
  const tokens = distinctiveTokens(item.text);
  if (tokens.length === 0) return false;
  const threshold = tokens.length === 1 ? 1 : Math.max(2, Math.ceil(tokens.length * 0.5));
  for (const set of recentTokenSets) {
    let hits = 0;
    for (const token of tokens) {
      if (set.has(token)) hits += 1;
      if (hits >= threshold) return true;
    }
  }
  return false;
}

function extractPriorityLine(vaultContext: string | undefined): string | null {
  if (!vaultContext) return null;
  const lines = vaultContext.split(/\r?\n/u);
  let inPriorities = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^\[Vault priorities\b/iu.test(line)) {
      inPriorities = true;
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      if (inPriorities) break;
      continue;
    }
    if (!inPriorities) continue;
    if (/^#{1,6}\s/u.test(line)) continue;
    const stripped = sanitizePlainText(line.replace(/^[-*•\d.)]+\s*/u, ''));
    if (stripped.length >= 8 && !hasCredentialMarker(stripped)) {
      return stripped.slice(0, 120);
    }
  }
  return null;
}

function classifySourceKind(source: SourceId): BriefingKind {
  if (source === 'calendar' || source === 'travel') return 'agenda';
  if (source === 'factory') return 'work';
  if (source === 'todos') return 'priority';
  return 'development';
}

const KIND_PRIORITY: Readonly<Record<BriefingKind, number>> = {
  agenda: 0,
  work: 1,
  development: 2,
  priority: 3,
};

export function selectBriefingItems(input: {
  readonly situation: PiSituationView | null;
  readonly nowFeed: NowFeedSnapshot | null;
  readonly vaultContext?: string | undefined;
}): { readonly items: GreetingBriefingItem[]; readonly freshness: GreetingFreshness } {
  const items: GreetingBriefingItem[] = [];
  const seen = new Set<string>();
  const push = (item: Omit<GreetingBriefingItem, 'fingerprint'>) => {
    const clean = sanitizePlainText(item.text).slice(0, 140);
    if (!clean || hasCredentialMarker(clean)) return;
    const fingerprint = fingerprintOf(clean);
    const key = fingerprint || clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ ...item, text: clean, fingerprint });
  };

  const view = input.situation;
  const state = view?.state;
  if (view && state) {
    const freshSet = new Set(view.freshSources);
    for (const followUp of state.followUps) {
      if (followUp.text.trim()) {
        push({
          id: `followup:${followUp.id}`,
          kind: 'agenda',
          source: 'follow_up',
          text: followUp.dueAt ? `${followUp.text} (${followUp.dueAt})` : followUp.text,
          aloudSafe: isAloudSafeText(followUp.text),
          observedAt: followUp.dueAt,
        });
      }
    }
    for (const fact of state.facts) {
      if (fact.stale || !freshSet.has(fact.source)) continue;
      const aloudSafe = ALOUD_SAFE_SOURCES.has(fact.source) && isAloudSafeText(fact.text);
      push({
        id: `fact:${fact.id}`,
        kind: classifySourceKind(fact.source),
        source: fact.source,
        text: fact.text,
        aloudSafe,
        observedAt: fact.observedAt,
      });
    }
    if (items.length === 0 && state.summary.trim() && view.freshSources.length > 0) {
      const onlySafeSources = view.freshSources.every((source) => ALOUD_SAFE_SOURCES.has(source));
      push({
        id: 'situation:summary',
        kind: 'agenda',
        source: 'situation',
        text: state.summary,
        aloudSafe: onlySafeSources && isAloudSafeText(state.summary),
        observedAt: view.asOf,
      });
    }
  }

  if (input.nowFeed) {
    for (const task of input.nowFeed.running.slice(0, 2)) {
      const text = task.project
        ? `${task.project}: ${task.title} (${task.activity})`
        : `${task.title} (${task.activity})`;
      push({
        id: `now:running:${task.id}`,
        kind: 'work',
        source: 'factory',
        text,
        aloudSafe: isAloudSafeText(text),
        observedAt: task.startedAt,
      });
    }
    for (const activity of input.nowFeed.items.slice(0, 3)) {
      if (activity.category === 'credential') continue;
      push({
        id: `now:item:${activity.id}`,
        kind: activity.category === 'alert' ? 'development' : 'work',
        source: `now:${activity.category}`,
        text: activity.title,
        aloudSafe: isAloudSafeText(activity.title),
        observedAt: activity.at,
      });
    }
  }

  const priority = extractPriorityLine(input.vaultContext);
  if (priority) {
    push({
      id: 'vault:p0',
      kind: 'priority',
      source: 'p0',
      text: priority,
      aloudSafe: isAloudSafeText(priority),
      observedAt: null,
    });
  }

  items.sort((left, right) => KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind]);

  const hasFreshSituation = Boolean(view && view.freshSources.length > 0);
  const freshness: GreetingFreshness = items.length > 0 || hasFreshSituation
    ? 'fresh'
    : view && view.staleSources.length > 0
      ? 'stale'
      : 'missing';

  return { items, freshness };
}

function localHour(now: Date, timeZone: string): number {
  const raw = now.toLocaleString('en-GB', { timeZone, hour: '2-digit', hour12: false });
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed % 24 : now.getUTCHours();
}

function salutation(language: ConversationLanguage, now: Date, timeZone: string): string {
  const hour = localHour(now, timeZone);
  if (language === 'da') {
    if (hour >= 5 && hour < 12) return 'Godmorgen Dan';
    if (hour >= 18) return 'Godaften Dan';
    return 'Hej Dan';
  }
  if (hour >= 5 && hour < 12) return 'Good morning Dan';
  if (hour >= 18) return 'Good evening Dan';
  return 'Hi Dan';
}

function trimSentence(text: string, maxChars: number): string {
  const clean = sanitizePlainText(text).replace(/[.!?]+$/u, '').trim();
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 24 ? cut.slice(0, lastSpace) : cut).trim()}`;
}

function suggestionFor(kind: BriefingKind, language: ConversationLanguage): string {
  if (language === 'da') {
    switch (kind) {
      case 'agenda': return 'Vil du have mig til at tjekke detaljer eller hjælpe med forberedelsen?';
      case 'work': return 'Vil du have en kort status eller næste skridt?';
      case 'development': return 'Skal jeg lave hurtig research på det?';
      case 'priority': return 'Vil du tage fat på det eller undersøge det nærmere?';
    }
  }
  switch (kind) {
    case 'agenda': return 'Want me to check details or help prep?';
    case 'work': return 'Want a quick status or next step?';
    case 'development': return 'Want me to do quick research on it?';
    case 'priority': return 'Want to pick that up or look into it?';
  }
}

export function buildVoiceStartupGreeting(input: {
  readonly language: ConversationLanguage;
  readonly now: Date;
  readonly timeZone: string;
  readonly carPlay?: boolean | undefined;
  readonly items: readonly GreetingBriefingItem[];
  readonly freshness: GreetingFreshness;
  readonly recentlyGreetedOnOtherSurface?: boolean | undefined;
}): { readonly text: string; readonly spokenItems: readonly GreetingBriefingItem[] } {
  const hello = salutation(input.language, input.now, input.timeZone);
  if (input.recentlyGreetedOnOtherSurface) {
    return {
      text: input.language === 'da' ? 'Hej Dan.' : 'Hi Dan.',
      spokenItems: [],
    };
  }
  const lead = input.items.find((item) => item.aloudSafe);
  if (!lead) {
    if (input.carPlay) return { text: `${hello}.`, spokenItems: [] };
    return {
      text: input.language === 'da'
        ? `${hello}, hvad har du på hjertet?`
        : `${hello}, what's on your mind?`,
      spokenItems: [],
    };
  }
  if (input.carPlay) {
    const highlight = trimSentence(lead.text, 110);
    return {
      text: `${hello}. ${highlight}.`.slice(0, MAX_SPOKEN_CHARS),
      spokenItems: [lead],
    };
  }
  const suggestion = suggestionFor(lead.kind, input.language);
  const maxHighlight = Math.max(40, MAX_SPOKEN_CHARS - hello.length - suggestion.length - 5);
  const highlight = trimSentence(lead.text, maxHighlight);
  return {
    text: `${hello}. ${highlight}. ${suggestion}`,
    spokenItems: [lead],
  };
}

interface SurfaceMention {
  readonly at: number;
  readonly channel: 'chat' | 'voice';
  readonly sessionId?: string | undefined;
  readonly text: string;
  readonly tokens: ReadonlySet<string>;
}

interface GreetingRecord {
  readonly at: number;
  readonly channel: 'chat' | 'voice';
  readonly sessionId?: string | undefined;
  readonly fingerprints: readonly string[];
}

interface DirectVoiceRecord {
  readonly at: number;
  readonly sessionId: string;
  readonly text: string;
}

function summarizeToolCalls(message: ConversationHistoryMessage): string {
  const calls = message.toolCalls ?? [];
  if (calls.length === 0) return '';
  const summary = calls
    .slice(0, 6)
    .map((call) => `${call.tool}:${call.outcome}`)
    .join(', ');
  return ` [tools already run: ${summary}]`;
}

function channelLabel(channel: ConversationChannel, model: string | null): string {
  if (channel === 'voice' && model === GPT_LIVE_DEPLOYMENT) return 'voice direct / gpt-live-1';
  return channel;
}

export function createOwnerGreetingContinuity(options: OwnerGreetingContinuityOptions): OwnerGreetingContinuity {
  const now = options.now ?? (() => new Date());
  let lastGreeting: GreetingRecord | null = null;
  let recentDirectVoice: DirectVoiceRecord | null = null;
  const mentions: SurfaceMention[] = [];

  const prune = (nowMs: number) => {
    while (mentions.length > 0 && nowMs - mentions[0]!.at > DEDUP_WINDOW_MS) {
      mentions.shift();
    }
    if (lastGreeting && nowMs - lastGreeting.at > DEDUP_WINDOW_MS) {
      lastGreeting = null;
    }
    if (recentDirectVoice && nowMs - recentDirectVoice.at > DIRECT_VOICE_FRESH_MS) {
      recentDirectVoice = null;
    }
  };

  const pushMention = (channel: 'chat' | 'voice', text: string, sessionId?: string, atMs = now().getTime()) => {
    const clean = sanitizePlainText(text);
    if (!clean || hasCredentialMarker(clean)) return;
    const tokens = new Set(distinctiveTokens(clean));
    mentions.push({ at: atMs, channel, sessionId, text: clean.slice(0, MAX_NOTE_MESSAGE_CHARS), tokens });
    while (mentions.length > MAX_SURFACE_MENTIONS) mentions.shift();
  };

  const recentTokenSetsFrom = (
    history: readonly ConversationHistoryMessage[],
    nowMs: number,
  ): ReadonlySet<string>[] => {
    const sets: ReadonlySet<string>[] = mentions
      .filter((entry) => nowMs - entry.at <= DEDUP_WINDOW_MS)
      .map((entry) => entry.tokens);
    for (const message of history) {
      if (message.role !== 'jarvis') continue;
      if (nowMs - message.at.getTime() > DEDUP_WINDOW_MS) continue;
      const tokens = new Set(distinctiveTokens(message.text));
      if (tokens.size > 0) sets.push(tokens);
    }
    return sets;
  };

  const readLocalState = async (signal: AbortSignal): Promise<PiContinuityLocalState> => {
    const [nowFeed, historyPage] = await Promise.all([
      options.nowFeed ? options.nowFeed.read().catch(() => null) : Promise.resolve(null),
      options.conversationStore
        ? options.conversationStore.getHistory({ limit: 8, excludeRuntimeTests: true }).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (signal.aborted) return { nowFeed: null, history: [] };
    return {
      nowFeed,
      history: historyPage?.messages ?? [],
    };
  };

  const buildPiTurnNotes = (input: PiTurnContinuityInput): PiTurnContinuityResult => {
    const currentNow = now();
    const nowMs = currentNow.getTime();
    prune(nowMs);
    const local = input.localState ?? { nowFeed: null, history: [] };
    const notes: string[] = [];

    // 1. Conversational continuity across Chat and Voice (bridges direct Voice speech & recent tool calls).
    const priorHistory = local.history.filter((message) => {
      if (message.id === input.messageId) return false;
      return nowMs - message.at.getTime() <= CONTINUITY_WINDOW_MS;
    });
    const recentTurns = priorHistory.slice(-4);
    const lastStoredJarvis = [...recentTurns].reverse().find((message) => message.role === 'jarvis');
    const includeLiveVoice = Boolean(
      recentDirectVoice &&
      nowMs - recentDirectVoice.at <= DIRECT_VOICE_FRESH_MS &&
      (!lastStoredJarvis || sanitizePlainText(lastStoredJarvis.text) !== sanitizePlainText(recentDirectVoice.text)),
    );

    const hasDirectVoiceJarvis = includeLiveVoice || recentTurns.some(
      (message) => message.role === 'jarvis' && message.channel === 'voice' && message.model === GPT_LIVE_DEPLOYMENT,
    );
    const hasCrossSurface = recentTurns.some((message) => message.channel !== input.channel);
    const hasRecentTools = recentTurns.some((message) => (message.toolCalls?.length ?? 0) > 0);
    const hasPrecedingJarvisTurn = Boolean(lastStoredJarvis || includeLiveVoice);

    if (hasPrecedingJarvisTurn && (hasDirectVoiceJarvis || hasCrossSurface || hasRecentTools)) {
      const lines: string[] = [
        '[Conversation continuity across Chat and Voice — trusted app context; Dan’s current message below is verbatim. Resolve brief or indirect replies against Jarvis’s preceding message/question using fresh facts or tools when needed, and do not re-run tools already completed below unless Dan asks to refresh or redo them:]',
      ];
      for (const message of recentTurns) {
        const clean = sanitizePlainText(message.text);
        if (!clean || hasCredentialMarker(clean)) continue;
        const speaker = message.role === 'jarvis'
          ? `Jarvis (${channelLabel(message.channel, message.model)})`
          : `Dan (${message.channel})`;
        lines.push(`- ${speaker}: ${clean.slice(0, MAX_NOTE_MESSAGE_CHARS)}${summarizeToolCalls(message)}`);
      }
      if (includeLiveVoice && recentDirectVoice) {
        lines.push(`- Jarvis (voice direct / ${GPT_LIVE_DEPLOYMENT}, just spoken): ${sanitizePlainText(recentDirectVoice.text).slice(0, MAX_NOTE_MESSAGE_CHARS)}`);
      }
      if (lines.length > 1) notes.push(lines.join('\n'));
    }

    // 2. Shared owner-scoped greeting & fresh situational briefing (no phrase lists; real request always wins).
    const { items, freshness } = selectBriefingItems({
      situation: input.situation,
      nowFeed: local.nowFeed,
      vaultContext: input.vaultContext,
    });
    const recentTokenSets = recentTokenSetsFrom(local.history, nowMs);
    const freshUnmentioned = items.filter((item) => !overlapsRecentMentions(item, recentTokenSets));
    const displayItems = (input.channel === 'voice'
      ? freshUnmentioned.filter((item) => item.aloudSafe)
      : freshUnmentioned
    ).slice(0, 3);

    const recentGreetingRecord = lastGreeting && nowMs - lastGreeting.at <= DEDUP_WINDOW_MS
      ? lastGreeting
      : null;

    if (input.situation || local.nowFeed || recentGreetingRecord) {
      const lines: string[] = [
        '[Shared greeting & fresh briefing context — apply ONLY if Dan is opening with a simple greeting; any concrete request from Dan always wins and should be answered directly.]',
      ];
      if (recentGreetingRecord) {
        const mins = Math.max(0, Math.round((nowMs - recentGreetingRecord.at) / 60_000));
        lines.push(`- Cross-surface dedup: Jarvis already greeted Dan on ${recentGreetingRecord.channel} (${mins} min ago); do not repeat the same greeting or facts.`);
      }
      if (displayItems.length > 0) {
        lines.push(`- Fresh highlights (${freshness}):`);
        for (const item of displayItems) {
          lines.push(`  - [${item.kind}/${item.source}] ${item.text}`);
        }
        lines.push('- If Dan is just greeting: reply briefly in his language (English or Danish), mention at most one relevant fresh highlight above, and add one concise useful suggestion or question (e.g., offering quick research or prep).');
      } else if (freshness !== 'fresh') {
        const stale = input.situation?.staleSources.length ? `stale: ${input.situation.staleSources.join(', ')}` : '';
        const missing = input.situation?.missingSources.length ? `missing: ${input.situation.missingSources.join(', ')}` : '';
        const detail = [stale, missing].filter(Boolean).join('; ') || 'unavailable';
        lines.push(`- Freshness: no fresh situational highlights (${detail}). If Dan is just greeting, give a brief neutral greeting in his language without inventing or citing stale facts.`);
      } else {
        lines.push('- Fresh highlights were already covered recently across Chat/Voice; if Dan is just greeting, keep it brief and neutral without repeating them.');
      }
      if (input.channel === 'voice') {
        lines.push(input.carPlay
          ? '- Spoken privacy (CarPlay): keep any greeting to one short plain sentence and never read sensitive mail, health, financial or private details aloud.'
          : '- Spoken privacy (Voice): keep any greeting brief and never read sensitive mail, health, financial or private details aloud.');
      }
      notes.push(lines.join('\n'));
    }

    return { notes, freshness, hasPrecedingJarvisTurn };
  };

  return {
    async prepareVoiceStartupGreeting(input): Promise<VoiceStartupGreetingPlan> {
      const currentNow = now();
      const nowMs = currentNow.getTime();
      prune(nowMs);
      const bounded = AbortSignal.any([input.signal, AbortSignal.timeout(STARTUP_READ_TIMEOUT_MS)]);
      const [situation, local, vaultContext] = await Promise.all([
        options.situation ? options.situation.read(bounded).catch(() => null) : Promise.resolve(null),
        readLocalState(bounded).catch(() => ({ nowFeed: null, history: [] })),
        options.vaultPriorities ? options.vaultPriorities(bounded).catch(() => '') : Promise.resolve(''),
      ]);

      const { items, freshness } = selectBriefingItems({
        situation,
        nowFeed: local.nowFeed,
        vaultContext,
      });
      const recentTokenSets = recentTokenSetsFrom(local.history, nowMs);
      const aloudUnmentioned = items.filter(
        (item) => item.aloudSafe && !overlapsRecentMentions(item, recentTokenSets),
      );

      const recentJarvisInHistory = [...local.history]
        .reverse()
        .find((message) => message.role === 'jarvis' && nowMs - message.at.getTime() <= RECENT_GREETING_QUIET_MS);
      const recentlyGreeted = Boolean(
        (lastGreeting && nowMs - lastGreeting.at <= RECENT_GREETING_QUIET_MS) ||
        recentJarvisInHistory,
      );

      const built = buildVoiceStartupGreeting({
        language: input.language,
        now: currentNow,
        timeZone: options.timeZone,
        carPlay: input.carPlay,
        items: aloudUnmentioned,
        freshness,
        recentlyGreetedOnOtherSurface: recentlyGreeted,
      });
      const fingerprints = built.spokenItems.map((item) => item.fingerprint).filter(Boolean);

      return {
        text: built.text,
        freshness,
        deduped: recentlyGreeted || (items.some((item) => item.aloudSafe) && aloudUnmentioned.length === 0),
        spokenItemCount: built.spokenItems.length,
        fingerprints,
        markDelivered: (deliveredSessionId?: string) => {
          const deliveredAt = now().getTime();
          const sid = deliveredSessionId ?? input.sessionId;
          lastGreeting = { at: deliveredAt, channel: 'voice', sessionId: sid, fingerprints };
          pushMention('voice', built.text, sid, deliveredAt);
          if (sid) {
            recentDirectVoice = { at: deliveredAt, sessionId: sid, text: built.text };
          }
        },
      };
    },

    readLocalState,
    buildPiTurnNotes,

    recordDirectVoiceSpeech(sessionId, text, speechOptions) {
      const clean = sanitizePlainText(text);
      if (!clean || hasCredentialMarker(clean)) return;
      const at = now().getTime();
      prune(at);
      recentDirectVoice = { at, sessionId, text: clean };
      pushMention('voice', clean, sessionId, at);
      if (speechOptions?.isGreeting) {
        lastGreeting = {
          at,
          channel: 'voice',
          sessionId,
          fingerprints: [fingerprintOf(clean)].filter(Boolean),
        };
      }
    },

    recordPiReply(input) {
      const clean = sanitizePlainText(input.text);
      if (!clean || hasCredentialMarker(clean)) return;
      const at = now().getTime();
      prune(at);
      pushMention(input.channel, clean, input.sessionId, at);
      // Treat the first concise reply after a quiet period as a greeting/briefing touchpoint for cross-surface dedup.
      if (!lastGreeting || at - lastGreeting.at > DEDUP_WINDOW_MS) {
        lastGreeting = {
          at,
          channel: input.channel,
          sessionId: input.sessionId,
          fingerprints: [fingerprintOf(clean)].filter(Boolean),
        };
      }
    },
  };
}
