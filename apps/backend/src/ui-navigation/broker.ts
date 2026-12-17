import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import {
  isUiNavigationCancelFrame,
  isUiNavigationCapability,
  isUiNavigationCommand,
  isUiNavigationContextSnapshot,
  isUiNavigationReceipt,
  uiNavigationLimits,
  type UiNavigationCancelFrame,
  type UiNavigationCancelReason,
  type UiNavigationCapability,
  type UiNavigationCommand,
  type UiNavigationCommandAction,
  type UiNavigationContextSnapshot,
  type UiNavigationPlatform,
  type UiNavigationReceipt,
  type UiNavigationReceiptOutcome,
  type UiNavigationRoute,
  type UiNavigationRowRef,
} from '@jarvis/contracts';

export type UiNavigationAction = UiNavigationCommandAction;
export type UiNavigationDraftStatus = 'draft_filled' | 'unchanged';

function commandRoute(command: UiNavigationCommand): UiNavigationRoute | undefined {
  return command.action === 'navigate' ? command.route : undefined;
}

function commandTargetRef(command: UiNavigationCommand): string | undefined {
  return command.action === 'select_item' || command.action === 'open_item' ? command.targetRef : undefined;
}

export interface UiNavigationTurnContext {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly pinnedRevision?: string;
}

export const uiNavigationTurn = new AsyncLocalStorage<UiNavigationTurnContext>();

export type UiNavigationTransportFrame =
  | { readonly kind: 'command'; readonly command: UiNavigationCommand }
  | { readonly kind: 'cancel'; readonly cancel: UiNavigationCancelFrame };

export type UiNavigationTransportSender = (frame: UiNavigationTransportFrame) => boolean;

export interface UiNavigationStoredSnapshot extends UiNavigationContextSnapshot {
  readonly revision: string;
  readonly receivedAtMs: number;
  readonly expiresAtMs: number;
  readonly expiresAt: string;
}

export interface UiNavigationBoundSession {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly deviceInstanceId: string;
  readonly platform: UiNavigationPlatform;
  readonly capability: UiNavigationCapability;
  snapshot?: UiNavigationStoredSnapshot | undefined;
  transport?: UiNavigationTransportSender | undefined;
  readonly negotiatedAtMs: number;
}

export interface UiNavigationDispatchInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly action: UiNavigationAction;
  readonly route?: UiNavigationRoute;
  readonly targetRef?: string;
  readonly ordinal?: number;
  readonly filter?: string;
  readonly range?: string;
  readonly sort?: string;
  readonly view?: string;
  readonly draft?: {
    readonly field: string;
    readonly text: string;
    readonly mode: 'stage_only';
    readonly preserveUnsavedEdits: true;
    readonly expectedDraftRevision?: string;
  };
  readonly decisionCalled?: boolean;
  readonly timeoutMs?: number;
}

export interface UiNavigationDispatchResult {
  readonly ok: boolean;
  readonly outcome: UiNavigationReceiptOutcome;
  readonly commandId?: string;
  readonly action: UiNavigationAction;
  readonly route?: UiNavigationRoute;
  readonly targetRef?: string;
  readonly activeRoute?: UiNavigationRoute;
  readonly nextRevision?: string;
  readonly draftStatus?: UiNavigationDraftStatus;
  readonly saved: false;
  readonly reason?: string;
  readonly deduplicated?: boolean;
  readonly outcomeUnknown?: boolean;
  readonly decisionCalled: boolean;
  readonly message: string;
}

export type UiNavigationTurnOwner = 'navigate_jarvis_ui' | 'control_windows' | 'ask_jarvis';

export interface UiNavigationBrokerOptions {
  readonly contextTtlMs?: number;
  readonly defaultCommandTimeoutMs?: number;
  readonly now?: () => number;
  readonly logger?: Logger;
}

interface PendingCommand {
  readonly ownerId: string;
  readonly command: UiNavigationCommand;
  readonly turnKey: string;
  readonly startedAtMs: number;
  readonly decisionCalled: boolean;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: UiNavigationDispatchResult) => void;
}

interface SettledCommandRecord {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly deviceInstanceId: string;
  readonly commandId: string;
  readonly result: UiNavigationDispatchResult;
  readonly settledAtMs: number;
}

interface PinnedSnapshotRecord {
  readonly sessionId: string;
  readonly deviceInstanceId: string;
  readonly snapshot: UiNavigationStoredSnapshot;
  readonly pinnedAtMs: number;
}

const DEFAULT_CONTEXT_TTL_MS = 120_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const MAX_SESSIONS_PER_OWNER = 8;
const MAX_SETTLED_RECORDS = 200;
const MAX_TURN_OWNERS = 200;

/**
 * Neutralizes untrusted UI label text so model prompts and logs never see control characters
 * or instruction-framing delimiters. Labels remain strictly passive data.
 */
export function sanitizeUntrustedUiHint(raw: string): string {
  let stripped = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      stripped += ' ';
    } else if (ch !== '<' && ch !== '>') {
      stripped += ch;
    }
  }
  return stripped.replace(/\s+/gu, ' ').trim().slice(0, uiNavigationLimits.maxHintChars);
}

function sanitizeRowRef(ref: UiNavigationRowRef): UiNavigationRowRef {
  return {
    ref: ref.ref,
    ordinal: ref.ordinal,
    hint: sanitizeUntrustedUiHint(ref.hint),
    ...(ref.kind ? { kind: ref.kind } : {}),
  };
}

function digestCommandPayload(input: UiNavigationDispatchInput): string {
  const canonical = JSON.stringify({
    sessionId: input.sessionId,
    turnId: input.turnId,
    action: input.action,
    route: input.route ?? null,
    targetRef: input.targetRef ?? null,
    ordinal: input.ordinal ?? null,
    filter: input.filter ?? null,
    range: input.range ?? null,
    sort: input.sort ?? null,
    view: input.view ?? null,
    draft: input.draft
      ? {
          field: input.draft.field,
          textHash: createHash('sha256').update(input.draft.text).digest('hex'),
          expectedDraftRevision: input.draft.expectedDraftRevision ?? null,
        }
      : null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function makeRevision(sequence: number): string {
  return `nav_${sequence}_${randomBytes(6).toString('hex')}`;
}

function sessionKey(ownerId: string, sessionId: string): string {
  return `${ownerId}::${sessionId}`;
}

function turnKey(ownerId: string, turnId: string): string {
  return `${ownerId}::${turnId}`;
}

export class UiNavigationBroker {
  private readonly contextTtlMs: number;
  private readonly defaultCommandTimeoutMs: number;
  private readonly now: () => number;
  private readonly logger: Logger | undefined;

  private readonly sessions = new Map<string, UiNavigationBoundSession>();
  private readonly pendingByCommandId = new Map<string, PendingCommand>();
  private readonly settledByCommandId = new Map<string, SettledCommandRecord>();
  private readonly settledByTurnDigest = new Map<string, SettledCommandRecord>();
  private readonly pinnedByTurn = new Map<string, PinnedSnapshotRecord>();
  private readonly chatTurnBindings = new Map<string, { readonly sessionId: string; readonly atMs: number }>();
  private readonly turnOwners = new Map<string, { readonly owner: UiNavigationTurnOwner; readonly atMs: number }>();

  constructor(options: UiNavigationBrokerOptions = {}) {
    this.contextTtlMs = options.contextTtlMs ?? DEFAULT_CONTEXT_TTL_MS;
    this.defaultCommandTimeoutMs = options.defaultCommandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;
  }

  /**
   * Negotiates UI navigation capability for an authenticated owner + foreground session.
   * Each session binds server-side to exactly one foreground deviceInstanceId.
   */
  registerSession(
    ownerId: string,
    sessionId: string,
    capability: unknown,
    transport?: UiNavigationTransportSender,
  ): { readonly ok: true; readonly session: UiNavigationBoundSession } | { readonly ok: false; readonly reason: string } {
    const cleanOwner = ownerId.trim();
    const cleanSession = sessionId.trim();
    if (!cleanOwner || !cleanSession || cleanSession.length > 128) {
      return { ok: false, reason: 'invalid_session' };
    }
    if (!isUiNavigationCapability(capability)) {
      return { ok: false, reason: 'invalid_capability' };
    }

    const key = sessionKey(cleanOwner, cleanSession);
    const existing = this.sessions.get(key);
    if (existing && existing.deviceInstanceId !== capability.deviceInstanceId) {
      return { ok: false, reason: 'device_mismatch' };
    }

    // Evict oldest session for this owner if over bound.
    if (!existing) {
      const ownerSessions = [...this.sessions.entries()]
        .filter(([, s]) => s.ownerId === cleanOwner)
        .sort((a, b) => a[1].negotiatedAtMs - b[1].negotiatedAtMs);
      while (ownerSessions.length >= MAX_SESSIONS_PER_OWNER) {
        const oldest = ownerSessions.shift();
        if (oldest) this.unregisterSession(cleanOwner, oldest[1].sessionId, 'superseded');
      }
    }

    const bound: UiNavigationBoundSession = {
      ownerId: cleanOwner,
      sessionId: cleanSession,
      deviceInstanceId: capability.deviceInstanceId,
      platform: capability.platform,
      capability,
      snapshot: existing?.snapshot,
      transport: transport ?? existing?.transport,
      negotiatedAtMs: this.now(),
    };
    this.sessions.set(key, bound);
    return { ok: true, session: bound };
  }

  hasBoundSession(ownerId: string, sessionId: string | undefined): boolean {
    if (!sessionId) return false;
    return this.sessions.has(sessionKey(ownerId, sessionId));
  }

  getBoundSession(ownerId: string, sessionId: string | undefined): UiNavigationBoundSession | undefined {
    if (!sessionId) return undefined;
    return this.sessions.get(sessionKey(ownerId, sessionId));
  }

  /**
   * Attaches a command/cancel transport (SSE `/now/events` or Voice WS) strictly to a previously
   * negotiated `(ownerId, sessionId, deviceInstanceId)`. Returns a detach callback.
   */
  attachTransport(
    ownerId: string,
    sessionId: string,
    deviceInstanceId: string,
    sender: UiNavigationTransportSender,
  ): (() => void) | undefined {
    const session = this.sessions.get(sessionKey(ownerId, sessionId));
    if (!session || session.deviceInstanceId !== deviceInstanceId) return undefined;
    session.transport = sender;
    return () => {
      const current = this.sessions.get(sessionKey(ownerId, sessionId));
      if (current && current.transport === sender) {
        current.transport = undefined;
        this.cancelPendingForSession(ownerId, sessionId, 'disconnected');
      }
    };
  }

  unregisterSession(ownerId: string, sessionId: string, reason: UiNavigationCancelReason = 'disconnected'): void {
    this.cancelPendingForSession(ownerId, sessionId, reason);
    this.sessions.delete(sessionKey(ownerId, sessionId));
  }

  /**
   * Stores an ephemeral, bounded semantic snapshot for a bound foreground session.
   * Assigns an opaque server-side revision and cancels any in-flight command when
   * manual navigation or view changes supersede it.
   */
  publishContext(
    ownerId: string,
    rawSnapshot: unknown,
  ):
    | { readonly ok: true; readonly snapshot: UiNavigationStoredSnapshot }
    | { readonly ok: false; readonly statusCode: 400 | 403 | 409; readonly reason: string } {
    if (!isUiNavigationContextSnapshot(rawSnapshot)) {
      return { ok: false, statusCode: 400, reason: 'invalid_context_snapshot' };
    }
    const session = this.sessions.get(sessionKey(ownerId, rawSnapshot.sessionId));
    if (!session) {
      return { ok: false, statusCode: 403, reason: 'unbound_session' };
    }
    if (session.deviceInstanceId !== rawSnapshot.deviceInstanceId) {
      return { ok: false, statusCode: 403, reason: 'device_mismatch' };
    }
    if (session.snapshot && rawSnapshot.sequence <= session.snapshot.sequence) {
      return { ok: false, statusCode: 409, reason: 'stale_sequence' };
    }

    const receivedAtMs = this.now();
    const expiresAtMs = receivedAtMs + this.contextTtlMs;
    const revision = makeRevision(rawSnapshot.sequence);
    const sanitized: UiNavigationStoredSnapshot = {
      ...rawSnapshot,
      revision,
      receivedAtMs,
      expiresAtMs,
      expiresAt: new Date(expiresAtMs).toISOString(),
      rowRefs: rawSnapshot.rowRefs.slice(0, uiNavigationLimits.maxRowRefs).map(sanitizeRowRef),
      ...(rawSnapshot.activeSelection
        ? {
            activeSelection: {
              ref: rawSnapshot.activeSelection.ref,
              ...(rawSnapshot.activeSelection.hint
                ? { hint: sanitizeUntrustedUiHint(rawSnapshot.activeSelection.hint) }
                : {}),
            },
          }
        : {}),
      ...(rawSnapshot.editableFields
        ? { editableFields: rawSnapshot.editableFields.slice(0, uiNavigationLimits.maxDraftFields) }
        : {}),
    };

    const previous = session.snapshot;
    session.snapshot = sanitized;

    // Manual navigation or view change while a command is still pending cancels the in-flight command.
    if (previous && (previous.activeRoute !== sanitized.activeRoute || previous.sequence < sanitized.sequence)) {
      this.cancelPendingForSession(ownerId, rawSnapshot.sessionId, 'manual_navigation');
    }

    return { ok: true, snapshot: sanitized };
  }

  getFreshSnapshot(ownerId: string, sessionId: string): UiNavigationStoredSnapshot | undefined {
    const session = this.sessions.get(sessionKey(ownerId, sessionId));
    if (!session?.snapshot) return undefined;
    if (this.now() > session.snapshot.expiresAtMs) return undefined;
    return session.snapshot;
  }

  /**
   * Freezes the active semantic snapshot at utterance / turn start so slow transcription
   * or a list reorder mid-utterance cannot retarget an ordinal or selection reference.
   */
  pinUtteranceSnapshot(ownerId: string, sessionId: string, turnId: string): UiNavigationStoredSnapshot | undefined {
    const session = this.sessions.get(sessionKey(ownerId, sessionId));
    if (!session?.snapshot) return undefined;
    if (this.now() > session.snapshot.expiresAtMs) return undefined;
    const record: PinnedSnapshotRecord = {
      sessionId,
      deviceInstanceId: session.deviceInstanceId,
      snapshot: session.snapshot,
      pinnedAtMs: this.now(),
    };
    this.pinnedByTurn.set(turnKey(ownerId, turnId), record);
    this.pruneTurnMaps();
    return session.snapshot;
  }

  getPinnedSnapshot(ownerId: string, turnId: string): UiNavigationStoredSnapshot | undefined {
    const record = this.pinnedByTurn.get(turnKey(ownerId, turnId));
    if (!record) return undefined;
    if (this.now() > record.snapshot.expiresAtMs) return undefined;
    return record.snapshot;
  }

  clearPinnedSnapshot(ownerId: string, turnId: string): void {
    this.pinnedByTurn.delete(turnKey(ownerId, turnId));
  }

  /**
   * Server-side Chat turn binding: binds an authenticated owner's Chat message ID to a negotiated
   * UI navigation session and pins its current snapshot at turn start.
   */
  bindChatTurn(ownerId: string, messageId: string, sessionId: string): boolean {
    if (!this.hasBoundSession(ownerId, sessionId)) return false;
    this.chatTurnBindings.set(turnKey(ownerId, messageId), { sessionId, atMs: this.now() });
    this.pinUtteranceSnapshot(ownerId, sessionId, messageId);
    this.pruneTurnMaps();
    return true;
  }

  getChatTurnBinding(ownerId: string, messageId: string): string | undefined {
    return this.chatTurnBindings.get(turnKey(ownerId, messageId))?.sessionId;
  }

  unbindChatTurn(ownerId: string, messageId: string): void {
    this.chatTurnBindings.delete(turnKey(ownerId, messageId));
    this.clearPinnedSnapshot(ownerId, messageId);
  }

  /**
   * Enforces one execution owner per turn across `navigate_jarvis_ui`, `control_windows`, and `ask_jarvis`.
   * Re-claiming for the same owner is allowed (e.g. deduplicated replay); a competing owner is refused.
   */
  claimTurnExecution(
    ownerId: string,
    turnId: string,
    owner: UiNavigationTurnOwner,
  ): { readonly allowed: true } | { readonly allowed: false; readonly existingOwner: UiNavigationTurnOwner } {
    const key = turnKey(ownerId, turnId);
    const existing = this.turnOwners.get(key);
    if (existing && existing.owner !== owner) {
      return { allowed: false, existingOwner: existing.owner };
    }
    this.turnOwners.set(key, { owner, atMs: this.now() });
    this.pruneTurnMaps();
    return { allowed: true };
  }

  /**
   * Cancels in-flight commands for a bound session (optionally narrowed to one turn),
   * emitting validated cancel frames to the foreground device.
   */
  cancelPendingForSession(
    ownerId: string,
    sessionId: string,
    reason: UiNavigationCancelReason,
    turnId?: string,
  ): number {
    let cancelled = 0;
    const session = this.sessions.get(sessionKey(ownerId, sessionId));
    for (const pending of this.pendingByCommandId.values()) {
      if (pending.settled) continue;
      if (pending.ownerId !== ownerId || pending.command.sessionId !== sessionId) continue;
      if (turnId && pending.command.turnId !== turnId) continue;

      cancelled += 1;
      const cancelFrame: UiNavigationCancelFrame = {
        version: 1,
        commandId: pending.command.commandId,
        sessionId: pending.command.sessionId,
        deviceInstanceId: pending.command.deviceInstanceId,
        reason,
      };
      if (isUiNavigationCancelFrame(cancelFrame) && session?.transport && reason !== 'disconnected') {
        try {
          session.transport({ kind: 'cancel', cancel: cancelFrame });
        } catch {
          // Transport errors leave outcome truthful below.
        }
      }
      const outcome: UiNavigationReceiptOutcome = reason === 'disconnected' ? 'unverified' : 'cancelled';
      const route = commandRoute(pending.command);
      const targetRef = commandTargetRef(pending.command);
      const result: UiNavigationDispatchResult = {
        ok: false,
        outcome,
        commandId: pending.command.commandId,
        action: pending.command.action,
        ...(route ? { route } : {}),
        ...(targetRef ? { targetRef } : {}),
        ...(pending.command.action === 'fill_draft' ? { draftStatus: 'unchanged' } : {}),
        saved: false,
        reason,
        ...(outcome === 'unverified' ? { outcomeUnknown: true } : {}),
        decisionCalled: pending.decisionCalled,
        message: outcome === 'unverified'
          ? 'The app disconnected before confirming the UI change, so its state could not be verified. Nothing was retried.'
          : `Cancelled the pending UI command (${reason}).`,
      };
      this.settlePending(pending, result);
    }
    return cancelled;
  }

  /**
   * Validates, deduplicates, dispatches, and awaits a client receipt for one bounded UI command.
   */
  async dispatchCommand(
    ownerId: string,
    input: UiNavigationDispatchInput,
    signal?: AbortSignal,
  ): Promise<UiNavigationDispatchResult> {
    const startedAtMs = this.now();
    const decisionCalled = input.decisionCalled === true;

    const session = this.sessions.get(sessionKey(ownerId, input.sessionId));
    if (!session) {
      return this.logAndReturn(undefined, input.action, decisionCalled, startedAtMs, {
        ok: false,
        outcome: 'unsupported',
        action: input.action,
        saved: false,
        reason: 'unbound_session',
        decisionCalled,
        message: 'Contextual UI navigation is not bound to this session. Nothing was changed.',
      });
    }

    // Deduplicate identical command replays on the same turn without dispatching again.
    const digestKey = `${ownerId}::${digestCommandPayload(input)}`;
    const prior = this.settledByTurnDigest.get(digestKey);
    if (prior) {
      return {
        ...prior.result,
        deduplicated: true,
      };
    }

    // Validate capability support.
    if (!session.capability.supportedCommands.includes(input.action)) {
      return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
        ok: false,
        outcome: 'unsupported',
        action: input.action,
        saved: false,
        reason: 'unsupported_command',
        decisionCalled,
        message: `This client does not support the "${input.action}" UI command.`,
      });
    }
    if (input.action === 'navigate') {
      if (!input.route || !session.capability.supportedRoutes.includes(input.route)) {
        return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
          ok: false,
          outcome: 'unsupported',
          action: input.action,
          ...(input.route ? { route: input.route } : {}),
          saved: false,
          reason: 'unsupported_route',
          decisionCalled,
          message: 'That view is not supported on this Jarvis client.',
        });
      }
    }

    // Validate snapshot freshness and utterance-start pinning.
    const liveSnapshot = session.snapshot;
    if (!liveSnapshot || this.now() > liveSnapshot.expiresAtMs) {
      return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
        ok: false,
        outcome: 'stale',
        action: input.action,
        saved: false,
        reason: 'snapshot_expired_or_missing',
        decisionCalled,
        message: 'The current screen context is stale or missing. Refresh the view and try again.',
      });
    }

    const pinned = this.pinnedByTurn.get(turnKey(ownerId, input.turnId));
    if (pinned) {
      if (this.now() > pinned.snapshot.expiresAtMs) {
        return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
          ok: false,
          outcome: 'stale',
          action: input.action,
          saved: false,
          reason: 'pinned_snapshot_expired',
          decisionCalled,
          message: 'The screen context from when you started speaking expired before execution. Nothing was changed.',
        });
      }
      if (pinned.snapshot.revision !== liveSnapshot.revision) {
        return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
          ok: false,
          outcome: 'stale',
          action: input.action,
          saved: false,
          reason: 'view_changed_since_utterance_start',
          decisionCalled,
          message: 'The screen changed after you started speaking, so nothing was selected or changed.',
        });
      }
    }

    // Validate allowed commands on the active view.
    if (!liveSnapshot.allowedCommands.includes(input.action)) {
      return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
        ok: false,
        outcome: 'unsupported',
        action: input.action,
        saved: false,
        reason: 'command_not_allowed_on_view',
        decisionCalled,
        message: `The current view does not allow "${input.action}".`,
      });
    }

    // Validate row references strictly against the live snapshot (never invented).
    if (input.action === 'select_item' || input.action === 'open_item') {
      const matched = liveSnapshot.rowRefs.find((row) => row.ref === input.targetRef);
      if (!matched || (input.ordinal !== undefined && matched.ordinal !== input.ordinal)) {
        return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
          ok: false,
          outcome: 'stale',
          action: input.action,
          ...(input.targetRef ? { targetRef: input.targetRef } : {}),
          saved: false,
          reason: 'row_ref_not_visible',
          decisionCalled,
          message: 'That item is no longer visible in the current list. Nothing was opened.',
        });
      }
    }

    // Validate draft staging safety: stage_only + editable field + draft revision check.
    if (input.action === 'fill_draft') {
      if (!input.draft || input.draft.mode !== 'stage_only' || input.draft.preserveUnsavedEdits !== true) {
        return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
          ok: false,
          outcome: 'unsupported',
          action: input.action,
          draftStatus: 'unchanged',
          saved: false,
          reason: 'draft_must_be_stage_only',
          decisionCalled,
          message: 'Draft updates are stage-only and cannot auto-save or overwrite unsaved edits.',
        });
      }
      const editable = liveSnapshot.editableFields ?? [];
      if (!editable.includes(input.draft.field)) {
        return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
          ok: false,
          outcome: 'unsupported',
          action: input.action,
          draftStatus: 'unchanged',
          saved: false,
          reason: 'field_not_editable',
          decisionCalled,
          message: `The field "${input.draft.field}" is not editable on the current screen. Nothing was changed.`,
        });
      }
      if (
        liveSnapshot.draftState &&
        liveSnapshot.draftState.field === input.draft.field &&
        (
          (liveSnapshot.draftState.hasUnsavedEdits && !input.draft.expectedDraftRevision) ||
          (input.draft.expectedDraftRevision && liveSnapshot.draftState.revision !== input.draft.expectedDraftRevision)
        )
      ) {
        return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
          ok: false,
          outcome: 'stale',
          action: input.action,
          draftStatus: 'unchanged',
          saved: false,
          reason: 'draft_revision_conflict',
          decisionCalled,
          message: 'The draft changed locally before this update arrived, so your unsaved edits were preserved.',
        });
      }
    }

    if (signal?.aborted) {
      return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
        ok: false,
        outcome: 'cancelled',
        action: input.action,
        ...(input.action === 'fill_draft' ? { draftStatus: 'unchanged' } : {}),
        saved: false,
        reason: 'barge_in',
        decisionCalled,
        message: 'Cancelled before dispatch because the turn was interrupted.',
      });
    }

    if (!session.transport) {
      return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
        ok: false,
        outcome: 'unverified',
        action: input.action,
        ...(input.action === 'fill_draft' ? { draftStatus: 'unchanged' } : {}),
        saved: false,
        reason: 'transport_not_connected',
        outcomeUnknown: false,
        decisionCalled,
        message: 'No live UI channel is connected for this session right now. Nothing was changed.',
      });
    }

    const commandId = `uinav_${randomUUID()}`;
    const timeoutMs = Math.min(
      Math.max(500, input.timeoutMs ?? this.defaultCommandTimeoutMs),
      uiNavigationLimits.maxCommandTtlMs,
    );
    const base = {
      version: 1 as const,
      commandId,
      turnId: input.turnId,
      sessionId: session.sessionId,
      deviceInstanceId: session.deviceInstanceId,
      revision: liveSnapshot.revision,
      expiresAt: this.now() + timeoutMs,
    };
    const candidateCommand: unknown = (() => {
      switch (input.action) {
        case 'navigate':
          return { ...base, action: 'navigate', route: input.route };
        case 'back':
          return { ...base, action: 'back' };
        case 'select_item':
        case 'open_item':
          return {
            ...base,
            action: input.action,
            targetRef: input.targetRef,
            ...(input.ordinal !== undefined ? { ordinal: input.ordinal } : {}),
          };
        case 'filter':
          return { ...base, action: 'filter', filter: input.filter };
        case 'set_range':
          return { ...base, action: 'set_range', range: input.range };
        case 'sort':
          return { ...base, action: 'sort', sort: input.sort };
        case 'set_view':
          return { ...base, action: 'set_view', view: input.view };
        case 'fill_draft':
          return { ...base, action: 'fill_draft', draft: input.draft };
      }
    })();

    if (!isUiNavigationCommand(candidateCommand)) {
      return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
        ok: false,
        outcome: 'unsupported',
        action: input.action,
        saved: false,
        reason: 'invalid_command_shape',
        decisionCalled,
        message: 'The UI command could not be validated against the contract. Nothing was sent.',
      });
    }
    const command: UiNavigationCommand = candidateCommand;

    const delivered = (() => {
      try {
        return session.transport({ kind: 'command', command });
      } catch {
        return false;
      }
    })();

    if (!delivered) {
      return this.logAndReturn(session.platform, input.action, decisionCalled, startedAtMs, {
        ok: false,
        outcome: 'unverified',
        commandId,
        action: input.action,
        ...(input.action === 'fill_draft' ? { draftStatus: 'unchanged' } : {}),
        saved: false,
        reason: 'transport_send_failed',
        outcomeUnknown: true,
        decisionCalled,
        message: 'The UI command could not be confirmed on the device stream. Nothing was retried.',
      });
    }

    const cmdRoute = commandRoute(command);
    const cmdTargetRef = commandTargetRef(command);

    return new Promise<UiNavigationDispatchResult>((resolve) => {
      const pending: PendingCommand = {
        ownerId,
        command,
        turnKey: digestKey,
        startedAtMs,
        decisionCalled,
        settled: false,
        timer: setTimeout(() => {
          const cancelFrame: UiNavigationCancelFrame = {
            version: 1,
            commandId,
            sessionId: command.sessionId,
            deviceInstanceId: command.deviceInstanceId,
            reason: 'expired',
          };
          if (isUiNavigationCancelFrame(cancelFrame) && session.transport) {
            try { session.transport({ kind: 'cancel', cancel: cancelFrame }); } catch { /* ignore */ }
          }
          this.settlePending(pending, {
            ok: false,
            outcome: 'unverified',
            commandId,
            action: command.action,
            ...(cmdRoute ? { route: cmdRoute } : {}),
            ...(cmdTargetRef ? { targetRef: cmdTargetRef } : {}),
            ...(command.action === 'fill_draft' ? { draftStatus: 'unchanged' } : {}),
            saved: false,
            reason: 'receipt_timeout',
            outcomeUnknown: true,
            decisionCalled,
            message: 'The app did not acknowledge the UI command in time, so its state could not be verified. Nothing was retried.',
          });
        }, timeoutMs),
        resolve,
      };
      pending.timer.unref?.();

      const onAbort = () => {
        if (pending.settled) return;
        const cancelFrame: UiNavigationCancelFrame = {
          version: 1,
          commandId,
          sessionId: command.sessionId,
          deviceInstanceId: command.deviceInstanceId,
          reason: 'barge_in',
        };
        if (isUiNavigationCancelFrame(cancelFrame) && session.transport) {
          try { session.transport({ kind: 'cancel', cancel: cancelFrame }); } catch { /* ignore */ }
        }
        this.settlePending(pending, {
          ok: false,
          outcome: 'cancelled',
          commandId,
          action: command.action,
          ...(cmdRoute ? { route: cmdRoute } : {}),
          ...(cmdTargetRef ? { targetRef: cmdTargetRef } : {}),
          ...(command.action === 'fill_draft' ? { draftStatus: 'unchanged' } : {}),
          saved: false,
          reason: 'barge_in',
          decisionCalled,
          message: 'Cancelled the pending UI command because you started speaking again.',
        });
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        const originalResolve = pending.resolve;
        pending.resolve = (res) => {
          signal.removeEventListener('abort', onAbort);
          originalResolve(res);
        };
      }

      this.pendingByCommandId.set(commandId, pending);
    });
  }

  /**
   * Accepts and deduplicates a client receipt for a previously dispatched command.
   */
  acknowledgeReceipt(
    ownerId: string,
    rawReceipt: unknown,
  ):
    | {
        readonly ok: true;
        readonly commandId: string;
        readonly outcome: UiNavigationReceiptOutcome;
        readonly deduplicated: boolean;
        readonly revision?: string;
      }
    | { readonly ok: false; readonly statusCode: 400 | 403 | 404; readonly reason: string } {
    if (!isUiNavigationReceipt(rawReceipt)) {
      return { ok: false, statusCode: 400, reason: 'invalid_receipt' };
    }
    const session = this.sessions.get(sessionKey(ownerId, rawReceipt.sessionId));
    if (!session || session.deviceInstanceId !== rawReceipt.deviceInstanceId) {
      return { ok: false, statusCode: 403, reason: 'device_mismatch' };
    }

    // Deduplicate already-settled receipts idempotently without modifying the original outcome.
    const alreadySettled = this.settledByCommandId.get(rawReceipt.commandId);
    if (alreadySettled) {
      if (
        alreadySettled.ownerId !== ownerId ||
        alreadySettled.sessionId !== rawReceipt.sessionId ||
        alreadySettled.deviceInstanceId !== rawReceipt.deviceInstanceId
      ) {
        return { ok: false, statusCode: 403, reason: 'receipt_owner_mismatch' };
      }
      return {
        ok: true,
        commandId: rawReceipt.commandId,
        outcome: alreadySettled.result.outcome,
        deduplicated: true,
        ...(alreadySettled.result.nextRevision ? { revision: alreadySettled.result.nextRevision } : {}),
      };
    }

    const pending = this.pendingByCommandId.get(rawReceipt.commandId);
    if (!pending) {
      return { ok: false, statusCode: 404, reason: 'unknown_or_expired_command' };
    }
    if (
      pending.ownerId !== ownerId ||
      pending.command.sessionId !== rawReceipt.sessionId ||
      pending.command.deviceInstanceId !== rawReceipt.deviceInstanceId
    ) {
      return { ok: false, statusCode: 403, reason: 'receipt_device_mismatch' };
    }

    const applied = rawReceipt.outcome === 'applied';
    const draftStatus: UiNavigationDraftStatus | undefined = pending.command.action === 'fill_draft'
      ? (rawReceipt.draftStatus ?? (applied ? 'draft_filled' : 'unchanged'))
      : rawReceipt.draftStatus;

    const message = this.formatReceiptMessage(pending.command, rawReceipt, draftStatus);
    const route = commandRoute(pending.command);
    const targetRef = commandTargetRef(pending.command);
    const result: UiNavigationDispatchResult = {
      ok: applied,
      outcome: rawReceipt.outcome,
      commandId: rawReceipt.commandId,
      action: pending.command.action,
      ...(route ? { route } : {}),
      ...(targetRef ? { targetRef } : {}),
      ...(rawReceipt.appliedRoute ? { activeRoute: rawReceipt.appliedRoute } : {}),
      ...(rawReceipt.nextRevision ? { nextRevision: rawReceipt.nextRevision } : {}),
      ...(draftStatus ? { draftStatus } : {}),
      saved: false,
      ...(rawReceipt.reason ? { reason: rawReceipt.reason } : {}),
      ...(rawReceipt.outcome === 'unverified' ? { outcomeUnknown: true } : {}),
      decisionCalled: pending.decisionCalled,
      message,
    };

    if (applied && session.snapshot && rawReceipt.nextRevision) {
      session.snapshot = {
        ...session.snapshot,
        revision: rawReceipt.nextRevision,
        ...(rawReceipt.appliedRoute ? { activeRoute: rawReceipt.appliedRoute } : {}),
      };
    }

    this.settlePending(pending, result);
    return {
      ok: true,
      commandId: rawReceipt.commandId,
      outcome: rawReceipt.outcome,
      deduplicated: false,
      ...(rawReceipt.nextRevision ? { revision: rawReceipt.nextRevision } : {}),
    };
  }

  private formatReceiptMessage(
    command: UiNavigationCommand,
    receipt: UiNavigationReceipt,
    draftStatus: UiNavigationDraftStatus | undefined,
  ): string {
    if (receipt.outcome === 'applied') {
      if (command.action === 'fill_draft') {
        return draftStatus === 'draft_filled'
          ? `Draft filled in "${command.draft?.field ?? 'field'}" (not saved). Review and save when ready.`
          : 'Draft left unchanged (not saved).';
      }
      if (command.action === 'navigate' && command.route) {
        return `Opened ${command.route}.`;
      }
      if (command.action === 'back') return 'Navigated back.';
      if (command.action === 'open_item') return 'Opened the selected item.';
      if (command.action === 'select_item') return 'Selected the item.';
      if (command.action === 'filter') return 'Applied the filter.';
      if (command.action === 'set_range') return 'Updated the date range.';
      if (command.action === 'sort') return 'Updated the sort order.';
      if (command.action === 'set_view') return 'Updated the view.';
    }
    if (receipt.outcome === 'stale') {
      return 'The screen changed before the command could apply, so nothing was changed.';
    }
    if (receipt.outcome === 'ambiguous') {
      return 'More than one matching item was found. Please clarify which one you meant.';
    }
    if (receipt.outcome === 'unsupported') {
      return 'That UI action is not supported on the current view.';
    }
    if (receipt.outcome === 'cancelled') {
      return 'The UI command was cancelled before applying.';
    }
    return 'The UI command outcome could not be verified. Nothing was retried.';
  }

  private settlePending(pending: PendingCommand, result: UiNavigationDispatchResult): void {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.timer);
    this.pendingByCommandId.delete(pending.command.commandId);

    const record: SettledCommandRecord = {
      ownerId: pending.ownerId,
      sessionId: pending.command.sessionId,
      deviceInstanceId: pending.command.deviceInstanceId,
      commandId: pending.command.commandId,
      result,
      settledAtMs: this.now(),
    };
    this.settledByCommandId.set(pending.command.commandId, record);
    this.settledByTurnDigest.set(pending.turnKey, record);
    this.pruneSettled();

    const session = this.sessions.get(sessionKey(pending.ownerId, pending.command.sessionId));
    this.logTelemetry(session?.platform, pending.command.action, result.outcome, pending.decisionCalled, pending.startedAtMs);
    pending.resolve(result);
  }

  private logAndReturn(
    platform: UiNavigationPlatform | undefined,
    action: UiNavigationAction,
    decisionCalled: boolean,
    startedAtMs: number,
    result: UiNavigationDispatchResult,
  ): UiNavigationDispatchResult {
    this.logTelemetry(platform, action, result.outcome, decisionCalled, startedAtMs);
    return result;
  }

  private logTelemetry(
    platform: UiNavigationPlatform | undefined,
    action: UiNavigationAction,
    outcome: UiNavigationReceiptOutcome,
    decisionCalled: boolean,
    startedAtMs: number,
  ): void {
    if (!this.logger) return;
    const ms = Math.max(0, Math.min(600_000, Math.round(this.now() - startedAtMs)));
    this.logger.info(
      {
        ...(platform ? { platform } : {}),
        action,
        outcome,
        decisionCalled,
        ms,
      },
      'ui_navigation.command',
    );
  }

  private pruneSettled(): void {
    while (this.settledByCommandId.size > MAX_SETTLED_RECORDS) {
      const firstKey = this.settledByCommandId.keys().next().value;
      if (firstKey === undefined) break;
      this.settledByCommandId.delete(firstKey);
    }
    while (this.settledByTurnDigest.size > MAX_SETTLED_RECORDS) {
      const firstKey = this.settledByTurnDigest.keys().next().value;
      if (firstKey === undefined) break;
      this.settledByTurnDigest.delete(firstKey);
    }
  }

  private pruneTurnMaps(): void {
    while (this.pinnedByTurn.size > MAX_TURN_OWNERS) {
      const firstKey = this.pinnedByTurn.keys().next().value;
      if (firstKey === undefined) break;
      this.pinnedByTurn.delete(firstKey);
    }
    while (this.chatTurnBindings.size > MAX_TURN_OWNERS) {
      const firstKey = this.chatTurnBindings.keys().next().value;
      if (firstKey === undefined) break;
      this.chatTurnBindings.delete(firstKey);
    }
    while (this.turnOwners.size > MAX_TURN_OWNERS) {
      const firstKey = this.turnOwners.keys().next().value;
      if (firstKey === undefined) break;
      this.turnOwners.delete(firstKey);
    }
  }
}
