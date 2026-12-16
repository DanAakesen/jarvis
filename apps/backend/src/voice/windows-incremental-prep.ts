import type { WorkspaceSnapshot } from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import { createReflexTargets, type ReflexTarget } from '../core/reflex.js';
import type { VisualContext } from '../core/visual-context.js';
import { listWindowsWebDestinations } from '../core/web-destinations.js';
import type { SharedTabScrollState } from '../core/windows-browser.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import { VOICE_TURN_QUIET_MS } from './live-protocol.js';

/** Shortened quiet wait when active continuous scrolling is running and the utterance is a clean standalone stop. */
export const VOICE_WINDOWS_STOP_QUIET_MS = 250;

/**
 * Conservative shortened quiet wait when a Windows Voice utterance ends cleanly with terminal punctuation and
 * shows no continuation or trailing-qualifier risk. Any late delta resets `lastDeltaAt` and re-evaluates.
 */
export const VOICE_WINDOWS_SAFE_QUIET_MS = 850;

const TASK_LIST_TIMEOUT_MS = 150;

export type WindowsIncrementalPrepInvalidationReason =
  | 'new_delta'
  | 'context_revision'
  | 'grant_changed'
  | 'visual_source'
  | 'delegation_superseded'
  | 'session_end';

export interface WindowsVoiceQuietWaitInput {
  readonly text: string;
  readonly revision: number;
  readonly hasWindowsOrigin: boolean;
  readonly continuousScrollActive: boolean;
}

export interface WindowsVoiceQuietWaitDecision {
  readonly waitMs: number;
  readonly shortened: boolean;
  readonly reason: 'default' | 'active_scroll_stop' | 'complete_terminal_utterance';
}

export interface WindowsVoicePrepSnapshotInput {
  readonly groupId: string;
  readonly text: string;
  readonly revision: number;
  readonly origin: WindowsTurnOrigin | undefined;
  readonly contextRevision: number;
  readonly visualSource: VisualContext['source'] | undefined;
}

export interface WindowsVoicePrepTakeInput extends WindowsVoicePrepSnapshotInput {
  readonly signal: AbortSignal;
}

export interface WindowsVoiceIncrementalPrepOptions {
  /** Local opt-in gate (default false). */
  readonly enabled: boolean;
  readonly request: FastifyRequest;
}

interface PreparedEntry {
  readonly groupId: string;
  readonly fingerprint: string;
  readonly targets: readonly ReflexTarget[];
}

interface InFlightPrep {
  readonly groupId: string;
  readonly fingerprint: string;
  readonly controller: AbortController;
  readonly promise: Promise<PreparedEntry | undefined>;
}

const STANDALONE_SCROLL_STOP_PATTERN =
  /^(?:please\s+)?(?:stop|hold|pause|halt|stop\s+scroll(?:ing)?|stop\s+reading|stop\s+det|stop\s+nu|stop\s+med\s+at\s+(?:scrolle|rulle|læse)|hold\s+op|vent)(?:\s+please|\s+tak|\s+nu)?[.!]?$/iu;

const TRAILING_CONTINUATION_WORDS = new Set([
  // English connectors, prepositions, articles, and trailing qualifiers
  'and', 'or', 'but', 'so', 'then', 'with', 'without', 'in', 'into', 'on', 'onto', 'to', 'for', 'from',
  'at', 'by', 'as', 'of', 'the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'your', 'please',
  'also', 'plus', 'except', 'instead', 'more', 'slowly', 'faster',
  // Danish connectors, prepositions, articles, and trailing qualifiers
  'og', 'eller', 'men', 'så', 'med', 'uden', 'i', 'ind', 'på', 'til', 'for', 'fra', 'ved', 'af', 'som',
  'den', 'det', 'de', 'en', 'et', 'min', 'mit', 'mine', 'tak', 'lige', 'lidt', 'mere', 'også', 'langsomt',
]);

const OPEN_ENDED_LEADING_VERBS = new Set([
  // English verbs that commonly accept trailing qualifiers ("Open dr.dk [in a new tab]", "Scroll down [slowly]")
  'open', 'go', 'navigate', 'visit', 'load', 'browse', 'search', 'find', 'scroll', 'read',
  'type', 'write', 'enter', 'add', 'remove', 'delete', 'move', 'show', 'set', 'change', 'edit',
  // Danish equivalents
  'åbn', 'åbne', 'gå', 'besøg', 'søg', 'find', 'rul', 'rulle', 'læs', 'skriv', 'tilføj', 'fjern',
  'slet', 'flyt', 'vis', 'sæt', 'skift', 'rediger',
]);

function hasUnbalancedDelimiters(text: string): boolean {
  let parens = 0;
  let brackets = 0;
  let doubleQuotes = 0;
  for (const ch of text) {
    if (ch === '(') parens += 1;
    else if (ch === ')') parens -= 1;
    else if (ch === '[') brackets += 1;
    else if (ch === ']') brackets -= 1;
    else if (ch === '"') doubleQuotes += 1;
    if (parens < 0 || brackets < 0) return true;
  }
  return parens !== 0 || brackets !== 0 || doubleQuotes % 2 !== 0;
}

/**
 * Pure conservative quiet-wait evaluator for Windows Voice delegated turns.
 * Only shortens the default quiet wait when safe and never cuts off likely trailing qualifiers.
 */
export function computeDelegatedQuietWaitMs(
  enabled: boolean,
  input: WindowsVoiceQuietWaitInput,
): WindowsVoiceQuietWaitDecision {
  if (!enabled || !input.hasWindowsOrigin || input.revision < 1) {
    return { waitMs: VOICE_TURN_QUIET_MS, shortened: false, reason: 'default' };
  }
  const trimmed = input.text.trim();
  if (!trimmed) {
    return { waitMs: VOICE_TURN_QUIET_MS, shortened: false, reason: 'default' };
  }

  // Priority 1: immediate cancellation while continuous browser scroll is actively running.
  if (input.continuousScrollActive && STANDALONE_SCROLL_STOP_PATTERN.test(trimmed)) {
    return { waitMs: VOICE_WINDOWS_STOP_QUIET_MS, shortened: true, reason: 'active_scroll_stop' };
  }

  // Priority 2: only shorten complete terminal-punctuated utterances with no trailing-qualifier risk.
  if (!/[.!]$/.test(trimmed) || trimmed.endsWith('...') || trimmed.endsWith('..')) {
    return { waitMs: VOICE_TURN_QUIET_MS, shortened: false, reason: 'default' };
  }
  if (hasUnbalancedDelimiters(trimmed)) {
    return { waitMs: VOICE_TURN_QUIET_MS, shortened: false, reason: 'default' };
  }

  const body = trimmed.slice(0, -1).trim();
  const words = body.split(/\s+/u).filter(Boolean);
  if (words.length < 3) {
    return { waitMs: VOICE_TURN_QUIET_MS, shortened: false, reason: 'default' };
  }

  const normalizeWord = (word: string) =>
    word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  const firstWord = normalizeWord(words[0]!);
  const lastWord = normalizeWord(words[words.length - 1]!);
  if (!lastWord || TRAILING_CONTINUATION_WORDS.has(lastWord)) {
    return { waitMs: VOICE_TURN_QUIET_MS, shortened: false, reason: 'default' };
  }

  // Short open-ended commands ("Open dr.dk.", "Scroll down.") keep full wait so trailing qualifiers
  // ("in a new tab", "slowly") are never cut off prematurely.
  if (OPEN_ENDED_LEADING_VERBS.has(firstWord) && words.length < 5) {
    return { waitMs: VOICE_TURN_QUIET_MS, shortened: false, reason: 'default' };
  }

  return {
    waitMs: VOICE_WINDOWS_SAFE_QUIET_MS,
    shortened: true,
    reason: 'complete_terminal_utterance',
  };
}

function workspaceDigest(snapshot: WorkspaceSnapshot | undefined): string {
  if (!snapshot) return 'none';
  return JSON.stringify({
    windows: snapshot.windows.map((w) => [w.viewId, w.title, w.state, w.placement, w.region, w.pinned, w.front]),
    contextPanelOpen: snapshot.contextPanelOpen,
    view: snapshot.view,
    controlContext: snapshot.controlContext,
  });
}

function scrollDigest(state: SharedTabScrollState | undefined): string {
  if (!state) return 'none';
  return [
    state.supportsContinuousScroll ? '1' : '0',
    state.continuousScrollActive ? '1' : '0',
    state.snapshotId ?? '',
    state.lastScrollDirection ?? '',
  ].join(':');
}

export interface WindowsVoiceIncrementalPrep {
  /** Evaluates the current quiet wait for a Windows Voice delegated turn. */
  readonly quietWaitMs: (input: {
    readonly text: string;
    readonly revision: number;
    readonly hasWindowsOrigin: boolean;
    readonly origin: WindowsTurnOrigin | undefined;
  }) => WindowsVoiceQuietWaitDecision;
  /** Side-effect-free preparation triggered by `session.input_transcript.delta`. Never executes or calls Decision. */
  readonly onDelta: (input: WindowsVoicePrepSnapshotInput) => void;
  /** Cancels in-flight prep and clears cached targets on newer input, grant/context/source change, or supersession. */
  readonly invalidate: (reason: WindowsIncrementalPrepInvalidationReason) => void;
  /** Revalidates the live fingerprint at final stable dispatch; returns precomputed targets only on exact match. */
  readonly takeTargets: (input: WindowsVoicePrepTakeInput) => Promise<readonly ReflexTarget[] | undefined>;
  /** Releases cached state and cancels any pending read on session teardown. */
  readonly close: () => void;
}

/**
 * Side-effect-free incremental preparation for Windows Voice `session.input_transcript.delta` events (#2581).
 * Precomputes typed `ReflexTarget[]` and caches running task IDs per open utterance without ever invoking
 * Decision, executing partial commands, or making per-delta paid/service calls.
 */
export function createWindowsVoiceIncrementalPrep(
  options: WindowsVoiceIncrementalPrepOptions,
): WindowsVoiceIncrementalPrep {
  const { enabled, request } = options;
  let prepared: PreparedEntry | undefined;
  let inFlight: InFlightPrep | undefined;
  let cachedTasks: { readonly groupId: string; readonly taskIds: readonly string[] } | undefined;

  const resolveScrollState = (origin: WindowsTurnOrigin | undefined): SharedTabScrollState | undefined => {
    if (!origin?.tabId || !origin.grant) return undefined;
    return request.server.workspaceCommands?.windowsBrowserScrollState?.(origin, origin.tabId);
  };

  const buildFingerprint = (
    input: WindowsVoicePrepSnapshotInput,
    workspace: WorkspaceSnapshot | undefined,
    sharedTabScroll: SharedTabScrollState | undefined,
    toolsDigest: string,
  ): string => {
    const origin = input.origin;
    const ownerId = request.principal?.objectId ?? '';
    return [
      input.groupId,
      String(input.revision),
      input.text,
      ownerId,
      origin?.clientId ?? '',
      origin?.ownerId ?? '',
      origin?.surface ?? '',
      origin?.tabId ?? '',
      origin?.grant ?? '',
      String(input.contextRevision),
      input.visualSource ?? '',
      workspaceDigest(workspace),
      scrollDigest(sharedTabScroll),
      request.server.toolCallStore ? '1' : '0',
      request.server.jarvisTools.get('health_query')?.moduleId === 'health' ? '1' : '0',
      toolsDigest,
    ].join('\u0000');
  };

  const loadTaskIds = async (
    groupId: string,
    workspace: WorkspaceSnapshot | undefined,
    signal: AbortSignal,
  ): Promise<readonly string[]> => {
    if (cachedTasks?.groupId === groupId) return cachedTasks.taskIds;
    if (!request.server.jarvisTools.get('pause_task')?.reflexSafe || !request.server.taskStore) {
      cachedTasks = { groupId, taskIds: [] };
      return [];
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const running = request.server.taskStore.list({ state: 'Running', limit: 100, offset: 0 });
      const tasks = workspace
        ? await Promise.race([
          running,
          new Promise<[]>((resolve) => {
            timeout = setTimeout(() => resolve([]), TASK_LIST_TIMEOUT_MS);
          }),
        ])
        : await running;
      if (signal.aborted) return [];
      const taskIds = tasks.map(({ id }) => id);
      cachedTasks = { groupId, taskIds };
      return taskIds;
    } catch {
      return [];
    } finally {
      clearTimeout(timeout);
    }
  };

  const cancelInFlight = (): void => {
    if (!inFlight) return;
    inFlight.controller.abort();
    inFlight = undefined;
  };

  const invalidate = (reason: WindowsIncrementalPrepInvalidationReason): void => {
    cancelInFlight();
    prepared = undefined;
    if (reason === 'grant_changed' || reason === 'delegation_superseded' || reason === 'session_end') {
      cachedTasks = undefined;
    }
  };

  const quietWaitMs = (input: {
    readonly text: string;
    readonly revision: number;
    readonly hasWindowsOrigin: boolean;
    readonly origin: WindowsTurnOrigin | undefined;
  }): WindowsVoiceQuietWaitDecision => {
    const scrollState = resolveScrollState(input.origin);
    return computeDelegatedQuietWaitMs(enabled, {
      text: input.text,
      revision: input.revision,
      hasWindowsOrigin: input.hasWindowsOrigin,
      continuousScrollActive: Boolean(scrollState?.supportsContinuousScroll && scrollState.continuousScrollActive),
    });
  };

  const onDelta = (input: WindowsVoicePrepSnapshotInput): void => {
    if (!enabled) return;
    const origin = input.origin;
    if (!origin || !request.principal || origin.ownerId !== request.principal.objectId) {
      invalidate('new_delta');
      return;
    }
    if (!input.text.trim()) return;

    if (cachedTasks && cachedTasks.groupId !== input.groupId) {
      cachedTasks = undefined;
    }
    cancelInFlight();
    prepared = undefined;

    const workspace = request.server.workspaceCommands?.snapshot(request.principal.objectId);
    const tools = request.server.jarvisTools.list();
    const toolsDigest = tools.map((tool) => `${tool.name}:${tool.reflexSafe ? '1' : '0'}`).join(',');
    const sharedTab = Boolean(origin.tabId && origin.grant);
    const sharedTabScroll = resolveScrollState(origin);
    const fingerprint = buildFingerprint(input, workspace, sharedTabScroll, toolsDigest);

    const controller = new AbortController();
    const promise = (async (): Promise<PreparedEntry | undefined> => {
      const taskIds = await loadTaskIds(input.groupId, workspace, controller.signal);
      if (controller.signal.aborted) return undefined;
      // Re-check live workspace/scroll state after async task read before storing targets.
      const currentWorkspace = request.server.workspaceCommands?.snapshot(request.principal!.objectId);
      const currentScroll = resolveScrollState(origin);
      const currentTools = request.server.jarvisTools.list();
      const currentToolsDigest = currentTools.map((tool) => `${tool.name}:${tool.reflexSafe ? '1' : '0'}`).join(',');
      const currentFingerprint = buildFingerprint(input, currentWorkspace, currentScroll, currentToolsDigest);
      if (currentFingerprint !== fingerprint) return undefined;

      const canOpenWeb = origin.surface !== 'widget';
      const webDestinations = canOpenWeb ? listWindowsWebDestinations(input.text) : [];
      const targets = createReflexTargets(
        currentTools,
        [...taskIds],
        sharedTab ? input.text : undefined,
        currentWorkspace,
        '',
        {
          windows: true,
          turnEnding: true,
          health: request.server.jarvisTools.get('health_query')?.moduleId === 'health',
          ...(sharedTab ? { sharedTab: true } : {}),
          ...(currentScroll ? { sharedTabScroll: currentScroll } : {}),
          ...(webDestinations.length > 0 ? { webDestinations } : {}),
        },
      );
      if (controller.signal.aborted) return undefined;
      const entry: PreparedEntry = { groupId: input.groupId, fingerprint, targets };
      prepared = entry;
      return entry;
    })().finally(() => {
      if (inFlight?.controller === controller) inFlight = undefined;
    });

    inFlight = { groupId: input.groupId, fingerprint, controller, promise };
    void promise.catch(() => {});
  };

  const takeTargets = async (input: WindowsVoicePrepTakeInput): Promise<readonly ReflexTarget[] | undefined> => {
    if (!enabled || input.signal.aborted) return undefined;
    const origin = input.origin;
    if (!origin || !request.principal || origin.ownerId !== request.principal.objectId) {
      prepared = undefined;
      return undefined;
    }

    const workspace = request.server.workspaceCommands?.snapshot(request.principal.objectId);
    const sharedTabScroll = resolveScrollState(origin);
    const tools = request.server.jarvisTools.list();
    const toolsDigest = tools.map((tool) => `${tool.name}:${tool.reflexSafe ? '1' : '0'}`).join(',');
    const liveFingerprint = buildFingerprint(input, workspace, sharedTabScroll, toolsDigest);

    if (prepared?.fingerprint === liveFingerprint) {
      const hit = prepared.targets;
      prepared = undefined;
      return hit;
    }

    const pending = inFlight;
    if (pending && pending.fingerprint === liveFingerprint) {
      const result = await new Promise<PreparedEntry | undefined>((resolve) => {
        if (input.signal.aborted) {
          resolve(undefined);
          return;
        }
        const onAbort = () => resolve(undefined);
        input.signal.addEventListener('abort', onAbort, { once: true });
        void pending.promise.then(
          (entry) => {
            input.signal.removeEventListener('abort', onAbort);
            resolve(entry);
          },
          () => {
            input.signal.removeEventListener('abort', onAbort);
            resolve(undefined);
          },
        );
      });
      if (!input.signal.aborted && result?.fingerprint === liveFingerprint) {
        prepared = undefined;
        return result.targets;
      }
    }

    // Any fingerprint mismatch (delta, grant, context revision, visual source, workspace, scroll) discards stale prep.
    prepared = undefined;
    return undefined;
  };

  const close = (): void => {
    invalidate('session_end');
  };

  return {
    quietWaitMs,
    onDelta,
    invalidate,
    takeTargets,
    close,
  };
}
