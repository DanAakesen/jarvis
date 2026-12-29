import type { NewsFeedItem, SourcePriority } from '@jarvis/contracts';

export const sourceIds = ['todos', 'calendar', 'mail', 'weather', 'factory', 'news', 'travel', 'x', 'health', 'nutrition', 'notes', 'memory', 'location'] as const;
export type SourceId = typeof sourceIds[number];
export const findingCategories = [
  'deadline', 'clash', 'travel', 'todo', 'prep', 'news', 'weather', 'status', 'suggestion',
] as const;
export type FindingCategory = typeof findingCategories[number];
export type SuggestionScope = 'personal' | 'work' | 'unknown';
export type SuggestionScopePreference = 'all' | 'personal' | 'work';

export type RunSummary = {
  id: string;
  trigger: 'scheduled' | 'catchup' | 'manual';
  slot: string | null;
  status: 'running' | 'done' | 'failed' | 'skipped' | 'cancelled';
  reason: string | null;
  startedAt: string;
  finishedAt: string | null;
  findingCount: number;
};

/** A run that stopped before doing anything (unreadable or unsupported route). Its slot can be claimed again and it uses no manual allowance. */
export const RELEASED_RUN_REASON = 'route_blocked';
/** What a claimed run reports back. For a released run the caller writes the release again, in case the run's own write failed. */
export type ScheduledRunResult = typeof RELEASED_RUN_REASON | void;
/** A claimed run as it is handed to whoever runs it. */
export interface RunClaim<Run = RunSummary> {
  run: Run;
  generation: number;
  /** Set by a run that gave itself up having done nothing, so its release also lands once another process has closed its lapsed lease. */
  freeReclaimed?: boolean;
}
/** A run row is held this long after its claim or its last heartbeat. */
export const RUN_LEASE_MS = 10 * 60_000;

export type SourceStatus = {
  id: SourceId;
  label: string;
  enabled: boolean;
  state: 'ok' | 'unavailable' | 'stale' | 'disabled' | 'not_run';
  reason: string | null;
  observedAt: string | null;
  verifiedAt?: string | null;
  invalidatedAt?: string | null;
};

export type Item = {
  id: string;
  kind: 'finding' | 'test';
  title: string;
  body: string;
  category: 'deadline' | 'clash' | 'travel' | 'todo' | 'prep' | 'news' | 'weather' | 'status' | 'suggestion' | null;
  suggestionScope: SuggestionScope;
  ownerRequested?: boolean;
  relatedCategories?: FindingCategory[];
  urgency: 'time_critical' | 'normal' | 'fyi';
  dueAt: string | null;
  evidence: { source: SourceId; label: string; observedAt: string; task?: {path:string; version:string} }[];
  state: 'new' | 'seen' | 'dismissed' | 'snoozed';
  /** Independent of Inbox disposition. Older clients have a closed enum for state. */
  conversationState?: 'asked_in_chat';
  snoozedUntil: string | null;
  feedback: 'useful' | 'wrong' | null;
  fewerLikeThis?: boolean;
  runId: string | null;
  todoAdded: boolean;
  createdAt: string;
};

export interface SourceFact {
  ref: string;
  identity?: string;
  taskScope?: 'personal' | 'work';
  projectRelated?: boolean;
  mailSubjectFingerprint?: string;
  kind: 'todo' | 'event' | 'mail' | 'weather' | 'factory' | 'news' | 'travel' | 'health' | 'nutrition' | 'note' | 'memory' | 'commitment' | 'location';
  label: string;
  text: string;
  observedAt: string;
  dueAt?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
  allDay?: boolean;
  dueHasTime?: boolean;
  remindAtDue?: boolean;
  weatherDestination?: string;
  weatherEventRef?: string;
  highPriority?: boolean;
}

export interface NewsArticle {
  key: string;
  evidence: { key: string; content: string }[];
  priority: SourcePriority;
  publishedAt: Date;
}

export interface SourceResult {
  /** Poll input before the smaller situation snapshot limit. Never a second fetch. */
  newsBatch?: { feeds: string[]; articles: NewsArticle[] };
  source: SourceId;
  state: 'ok' | 'unavailable';
  reason: string | null;
  facts: SourceFact[];
  observedAt: string;
}

export interface ProactiveSchedule {
  briefingTimes: { morning: string; evening: string };
  digestTimes: string[];
}

export interface ProactiveSettings {
  paused: boolean;
  monthlyBudgetDkk: number;
  backgroundTurnsPerDay: number;
  /** Max ordinary proactive outreach messages per Copenhagen local day (0..24; default 8). Action receipts and requested reminders stay exempt. */
  dailyOutreachLimit?: number;
  /** Max X-triggered prompt wakes per Copenhagen local day (0..24; default 6). Independent of X daily post-read allowance and ordinary outreach. */
  dailyXWatchChecksLimit?: number;
  sources: Record<SourceId, boolean>;
  /**
   * Whether repository (GitHub) events are put on the event queue. Off unless true. It is not one of `sourceIds`: the
   * shipped iPhone app decodes that list into a closed enum and the source tables constrain their ids, so a new id
   * needs a client release and a migration. It is stored beside the source switches under `github` in `sources_json`.
   */
  repositoryEvents?: boolean;
  categories: Record<FindingCategory, boolean>;
  suggestionScope: SuggestionScopePreference;
  newsFeeds: string[];
  newsFeedItems?: NewsFeedItem[];
  brainInstructions?: string;
  schedule?: ProactiveSchedule;
}

export interface SourceContext {
  admittedWake?: boolean;
  /** A look that may not act (Home): the sections keep their data and leave out the instructions to change anything. */
  readOnly?: boolean;
  /** A scheduled look: where its list of the mail that arrived since the previous look starts (#2412). */
  mailSince?: Date;
  /** Bounded untrusted summaries/snippets from the current wake's incoming events for matching relevant open tasks. */
  wakeEventTexts?: readonly string[];
  calendarFacts?: readonly SourceFact[];
  now: Date;
  signal: AbortSignal;
  settings: ProactiveSettings;
}

export interface ProactiveSource {
  id: SourceId;
  label: string;
  read(context: SourceContext): Promise<SourceResult>;
}

export type InboxReviewResult = 'done' | 'empty' | 'deferred' | 'uncertain';

/** Evidence shared by Inbox review and alert delivery for a claimed PI review slot. */
export interface FindingsStoredContext {
  runId: string;
  trigger: RunSummary['trigger'];
  now: Date;
  signal: AbortSignal;
  /** Aborted only by Dan's "Stop"; `signal` aborts with it and for a shutdown too. */
  ownerStop?: AbortSignal;
  findings: {
    modelGenerated?: boolean;
    itemId: string;
    dedupeKey: string;
    evidenceRefs: string[];
    category: NonNullable<Item['category']>;
    suggestionScope: Item['suggestionScope'];
    relatedCategories?: Item['relatedCategories'];
    urgency: Item['urgency'];
    dueAt: string | null;
    dueHasTime: boolean;
    highPriority: boolean;
    suggestedTodo?: string;
  }[];
  facts: Pick<SourceFact & { source: SourceId },
    'ref' | 'identity' | 'taskScope' | 'projectRelated' | 'source' | 'kind' | 'text' |
    'dueAt' | 'dueHasTime' | 'remindAtDue' | 'highPriority' | 'startsAt' | 'endsAt' | 'allDay'>[];
  sources: { id: SourceId; state: 'ok' | 'unavailable'; reason?: string }[];
}
