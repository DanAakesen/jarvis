import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import {
  isWorkspaceCommand,
  isWorkspaceControlContext,
  isWorkspaceSnapshot,
  type WorkspaceControlContext,
  type WorkspaceSnapshot,
} from '@jarvis/contracts';
import { ToolRefusal } from './tool-registry.js';
import { isJarvisToolCall, isModelToolCallScopeActive } from './tool-origin.js';
import { windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';
import { validateWindowsShowDataCommand } from './windows-app-decision.js';
import { WindowsV2DispatchError, WindowsV2Refusal } from './workspace-commands.js';
import {
  WindowsShowDataError,
  assertSnapshotSupportsShowData,
  resolveWindowsShowData,
  validateWindowsDataRequest,
  type WindowsDataRequest,
  type WindowsShowDataCommand,
} from './windows-show-data.js';
import { assertValidTimeZone } from './windows-show-data-time.js';
import {
  computeWindowsV2CommandDigest,
  createTrustedCalendarAvailability,
  createTrustedWindowsNotePath,
  type WindowsShowDataV2Command,
  type WindowsShowDataV2PrecheckRequest,
  type WindowsShowDataV2Receipt,
  type WindowsShowDataV2Request,
} from './workspace-control-v2.js';

export interface WindowsShowDataAdapterOptions {
  /** Actual owner IANA time zone (for example `Europe/Copenhagen`). Required for DST-accurate day ranges. */
  readonly timeZone: string;
  /** Optional explicit Windows turn origin; defaults to `windowsTurn.getStore()` and must match it if active. */
  readonly origin?: WindowsTurnOrigin;
  /** Optional exact SSE session ID expected for the originating Windows client. */
  readonly expectedSessionId?: string;
  /** Optional exact v2 control-context revision expected from the originating Windows client. */
  readonly expectedRevision?: string;
  /** Optional explicit wire target (`'desktop'` only when validated by the caller). */
  readonly target?: 'desktop';
  /** Optional maximum age in milliseconds for the originating Windows screen snapshot. */
  readonly maxSnapshotAgeMs?: number;
  /** Optional clock override for deterministic tests; defaults to the broker's clock. */
  readonly now?: () => Date;
  /** Optional command ID generator for deterministic tests; defaults to `randomUUID`. */
  readonly createCommandId?: () => string;
}

export interface WindowsShowDataAdapterResult {
  readonly receipt: WindowsShowDataV2Receipt;
  readonly answer: string;
}

function hasPresentHeaderValue(
  headers: FastifyRequest['headers'] | undefined,
  name: string,
): boolean {
  const raw = headers?.[name];
  if (typeof raw === 'string') return raw.trim().length > 0;
  if (Array.isArray(raw)) return raw.some((item) => typeof item === 'string' && item.trim().length > 0);
  return false;
}

function hasTruthySmokeHeader(headers: FastifyRequest['headers'] | undefined): boolean {
  if (hasPresentHeaderValue(headers, 'x-jarvis-smoke-approval')) return true;
  const raw = headers?.['x-jarvis-smoke'];
  const values = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  return values.some((value) => {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes';
  });
}

function hasBlockedBearerCredentialPrefix(headers: FastifyRequest['headers'] | undefined): boolean {
  const raw = headers?.authorization;
  const values = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  return values.some((value) => /^Bearer\s+(?:jw|ji|jp)\./i.test(value.trim()));
}

function hasBlockedRouteConfig(config: unknown): boolean {
  if (!config || typeof config !== 'object') return false;
  const record = config as Record<string, unknown>;
  return Boolean(
    record.jarvisDeploySmoke ||
    record.jarvisAgent ||
    record.jarvisRunner ||
    record.jarvisPcBridge ||
    record.jarvisPhoneEvents ||
    record.jarvisPhoneMedia ||
    record.jarvisPhoneCallback ||
    record.jarvisHealthMcp ||
    record.jarvisHealthMcpMetadata ||
    record.jarvisHealthUpload ||
    record.jarvisNutritionExport ||
    record.githubWebhook,
  );
}

const blockedRequestPathPattern = /(?:^|\/)(?:(?:deploy-)?smoke|watch\/transcribe|inbox\/(?:capture|mcp))(?:\/|\?|#|$)/i;

function hasBlockedRequestPath(request: FastifyRequest): boolean {
  const candidates = [request.routeOptions?.url, request.url, request.raw?.url];
  return candidates.some((candidate) => typeof candidate === 'string' && blockedRequestPathPattern.test(candidate));
}

/**
 * Verifies that `request` carries a real authenticated owner principal (Chat HTTP or Voice WebSocket)
 * matching `request.server.ownerObjectId` (and `origin.ownerId` when provided), with no agent, wake,
 * PI MCP, model-tool-call (including wrapped requests), smoke config/path/headers, watch/inbox credentials,
 * or service principal flags.
 * Never synthesizes or infers an owner principal from `agentPrincipal` or `origin.ownerId`.
 */
export function hasAuthenticatedOwnerPrincipal(
  request: FastifyRequest,
  origin?: Pick<WindowsTurnOrigin, 'ownerId'>,
): boolean {
  const ownerObjectId = request.server?.ownerObjectId;
  if (typeof ownerObjectId !== 'string' || !ownerObjectId.trim()) return false;
  if (
    request.agentPrincipal ||
    request.nutritionExportPrincipal ||
    request.runnerPrincipal ||
    request.pcBridgePrincipal ||
    request.phoneEventGridPrincipal ||
    request.deployPrincipal ||
    request.healthConnectorPrincipal ||
    request.piMcpAccess ||
    request.watchCredentialHash ||
    request.inboxCaptureCredentialHash ||
    request.inboxCredentialAccess ||
    request.jarvisPi !== undefined ||
    isJarvisToolCall(request) ||
    isModelToolCallScopeActive() ||
    hasTruthySmokeHeader(request.headers) ||
    hasPresentHeaderValue(request.headers, 'x-jarvis-pi') ||
    hasBlockedBearerCredentialPrefix(request.headers) ||
    hasBlockedRouteConfig(request.routeOptions?.config) ||
    hasBlockedRequestPath(request)
  ) {
    return false;
  }
  const principal = request.principal;
  if (!principal || typeof principal.objectId !== 'string' || !principal.objectId.trim()) {
    return false;
  }
  if (principal.objectId.toLowerCase() !== ownerObjectId.toLowerCase()) {
    return false;
  }
  return origin === undefined || origin.ownerId.toLowerCase() === ownerObjectId.toLowerCase();
}

/**
 * Preserves an omitted `period` on generic `intent: 'view'` requests after canonical field validation
 * so supported generic views are not rewritten to a data default period, while keeping `intent: 'data'`
 * requests strict so unsupported data defaults fail closed with zero silent substitution.
 */
export function preserveGenericViewPeriodOmission(
  rawInput: { readonly period?: unknown },
  validated: WindowsDataRequest,
): WindowsDataRequest {
  if (validated.intent !== 'view' || rawInput.period !== undefined) {
    return validated;
  }
  switch (validated.topic) {
    case 'steps':
      return { topic: 'steps', intent: 'view' };
    case 'sleep':
      return { topic: 'sleep', intent: 'view' };
    case 'usage':
      return { topic: 'usage', intent: 'view' };
    case 'training':
      return {
        topic: 'training',
        ...(validated.muscle !== undefined ? { muscle: validated.muscle } : {}),
        intent: 'view',
      };
    case 'tasks':
      if (validated.filter === 'overdue') return validated;
      return {
        topic: 'tasks',
        ...(validated.scope !== undefined ? { scope: validated.scope } : {}),
        intent: 'view',
      };
    case 'calendar':
      if (validated.filter === 'free') return validated;
      return { topic: 'calendar', intent: 'view' };
    case 'note':
      return validated;
  }
}

/**
 * Validates and passes through an actual live `WorkspaceSnapshot` or v2 `WorkspaceControlContext`
 * directly to the show-data resolver using `@jarvis/contracts` wire validators, without mutating
 * or fabricating capability flags (such as `notePath` or `muscles`).
 * Fails closed when `version !== 2` or `showData` is missing or empty.
 */
export function buildResolverShowDataSnapshot(
  input: WorkspaceSnapshot | WorkspaceControlContext,
): WorkspaceSnapshot | WorkspaceControlContext | undefined {
  if (isWorkspaceSnapshot(input)) {
    const context = input.controlContext;
    if (context?.version !== 2 || !Array.isArray(context.showData) || context.showData.length === 0) {
      return undefined;
    }
    return input;
  }
  if (isWorkspaceControlContext(input)) {
    if (input.version !== 2 || !Array.isArray(input.showData) || input.showData.length === 0) {
      return undefined;
    }
    return input;
  }
  return undefined;
}

function toBrokerPrecheckRequest(input: WindowsDataRequest): WindowsShowDataV2PrecheckRequest {
  switch (input.topic) {
    case 'steps':
      return {
        topic: 'steps',
        ...(input.period !== undefined ? { period: input.period } : {}),
      };
    case 'sleep':
    case 'usage':
      return {
        topic: input.topic,
        ...(input.period !== undefined ? { period: input.period } : {}),
      };
    case 'training':
      return {
        topic: 'training',
        ...(input.period !== undefined ? { period: input.period } : {}),
        ...(input.muscle !== undefined ? { muscle: input.muscle } : {}),
      };
    case 'tasks':
      return {
        topic: 'tasks',
        ...(input.period !== undefined ? { period: input.period } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.filter !== undefined ? { filter: input.filter } : {}),
      } as WindowsShowDataV2PrecheckRequest;
    case 'calendar':
      if (input.filter === 'free') {
        return {
          topic: 'calendar',
          period: input.period,
          filter: 'free',
        };
      }
      return {
        topic: 'calendar',
        ...(input.period !== undefined ? { period: input.period } : {}),
      };
    case 'note':
      return { topic: 'note' };
  }
}

function toTrustedBrokerShowDataRequest(
  command: WindowsShowDataCommand,
  commandId: string,
  timeZone: string,
  nowMs: number,
): WindowsShowDataV2Request {
  switch (command.topic) {
    case 'steps':
      return {
        commandId,
        topic: 'steps',
        ...(command.period !== undefined ? { period: command.period } : {}),
      };
    case 'sleep':
    case 'usage':
      return {
        commandId,
        topic: command.topic,
        ...(command.period !== undefined ? { period: command.period } : {}),
      };
    case 'training':
      return {
        commandId,
        topic: 'training',
        ...(command.period !== undefined ? { period: command.period } : {}),
        ...(command.muscle !== undefined ? { muscle: command.muscle } : {}),
      };
    case 'tasks':
      return {
        commandId,
        topic: 'tasks',
        ...(command.period !== undefined ? { period: command.period } : {}),
        ...(command.scope !== undefined ? { scope: command.scope } : {}),
        ...(command.filter !== undefined ? { filter: command.filter } : {}),
      } as WindowsShowDataV2Request;
    case 'calendar':
      if (command.filter === 'free') {
        let trustedAvailability;
        try {
          trustedAvailability = createTrustedCalendarAvailability(command.availability, {
            period: command.period,
            expectedTimeZone: timeZone,
            nowMs,
          });
        } catch (error) {
          throw new ToolRefusal(
            error instanceof Error
              ? error.message
              : 'Verified personal calendar availability could not be validated, so nothing was shown.',
          );
        }
        return {
          commandId,
          topic: 'calendar',
          period: command.period,
          filter: 'free',
          availability: trustedAvailability,
        };
      }
      return {
        commandId,
        topic: 'calendar',
        ...(command.period !== undefined ? { period: command.period } : {}),
      };
    case 'note': {
      let trustedPath;
      try {
        trustedPath = createTrustedWindowsNotePath(command.notePath);
      } catch {
        throw new ToolRefusal('The resolved note path did not pass contract validation, so nothing was shown.');
      }
      return {
        commandId,
        topic: 'note',
        notePath: trustedPath,
      };
    }
  }
}

function isConfirmedShowDataReceipt(
  receipt: WindowsShowDataV2Receipt | undefined,
  binding: { readonly ownerId: string; readonly clientId: string; readonly sessionId: string },
  expectedCommandId: string,
  expectedRequest: WindowsShowDataV2Request,
  expectedCommandDigest: string,
): receipt is WindowsShowDataV2Receipt {
  if (!receipt || receipt.applied !== true) return false;
  if (receipt.commandId !== expectedCommandId) return false;
  if (receipt.ownerId !== binding.ownerId) return false;
  if (receipt.clientId !== binding.clientId) return false;
  if (receipt.sessionId !== binding.sessionId) return false;
  if (receipt.operation !== 'show-data') return false;
  if (receipt.topic !== expectedRequest.topic) return false;
  const expectedPeriod = 'period' in expectedRequest ? expectedRequest.period : undefined;
  const expectedScope = 'scope' in expectedRequest ? expectedRequest.scope : undefined;
  const expectedFilter = 'filter' in expectedRequest ? expectedRequest.filter : undefined;
  const expectedMuscle = 'muscle' in expectedRequest ? expectedRequest.muscle : undefined;
  if (receipt.period !== expectedPeriod) return false;
  if (receipt.scope !== expectedScope) return false;
  if (receipt.filter !== expectedFilter) return false;
  if (receipt.muscle !== expectedMuscle) return false;
  if (receipt.commandDigest !== expectedCommandDigest) return false;
  // Receipts must never expose private note paths or calendar availability.
  if (Object.hasOwn(receipt, 'notePath') || Object.hasOwn(receipt, 'availability')) return false;
  return true;
}

/**
 * Server-only adapter wiring `resolveWindowsShowData` to `WorkspaceCommandBroker` (#2563).
 *
 * Enforces:
 * 1. Authenticated originating owner Windows turn (never PI, agent, wake, model tool call, smoke, or non-Windows).
 * 2. Live v2 Windows snapshot with real `showData` capabilities BEFORE any data access.
 * 3. Authoritative server resolution with explicit owner `timeZone` and live v2 `snapshot`.
 * 4. Post-async recheck of active turn, authenticated owner principal, client, session, freshness, revision,
 *    and `assertSnapshotSupportsShowData` on fresh context.
 * 5. Fresh `commandId`, shared `@jarvis/contracts` `isWorkspaceCommand` verification, single bound dispatch with no replay/fallback,
 *    and confirmed `applied: true` receipt matching commandId, owner, client, session, topic, muscle, and commandDigest before returning `{ receipt, answer }`.
 */
export async function resolveAndDispatchWindowsShowData(
  request: FastifyRequest,
  input: WindowsDataRequest,
  signal: AbortSignal,
  options: WindowsShowDataAdapterOptions,
): Promise<WindowsShowDataAdapterResult> {
  if (signal.aborted) {
    throw new WindowsV2DispatchError('not_sent', 'cancelled_before_send', 'Workspace command was cancelled.');
  }

  // Enforce verified owner principal BEFORE any origin, broker, or private lookup.
  if (!hasAuthenticatedOwnerPrincipal(request)) {
    throw new ToolRefusal('Version 2 Windows show-data requires an authenticated owner turn, so nothing was shown.');
  }

  const rawTarget = (options as { readonly target?: unknown }).target;
  if (rawTarget !== undefined && rawTarget !== 'desktop') {
    throw new WindowsV2Refusal(
      'invalid_command',
      'The Windows show-data target must be desktop when specified, so nothing was shown.',
    );
  }

  let actualOwnerZone: string;
  try {
    actualOwnerZone = assertValidTimeZone(options.timeZone);
  } catch {
    throw new ToolRefusal('The owner time zone is invalid, so nothing was shown.');
  }

  const activeOrigin = windowsTurn.getStore();
  if (!activeOrigin) {
    throw new WindowsV2Refusal(
      'missing_origin',
      'Only an active authenticated Windows turn can run version 2 show-data commands.',
    );
  }
  const origin = options.origin ?? activeOrigin;
  if (
    activeOrigin.ownerId !== origin.ownerId ||
    activeOrigin.clientId !== origin.clientId ||
    activeOrigin.surface !== origin.surface ||
    activeOrigin.tabId !== origin.tabId ||
    activeOrigin.grant !== origin.grant
  ) {
    throw new WindowsV2Refusal(
      'origin_disconnected',
      'The Windows turn origin does not match the active request, so nothing was shown.',
    );
  }

  if (!hasAuthenticatedOwnerPrincipal(request, origin)) {
    throw new ToolRefusal('Version 2 Windows show-data requires an authenticated owner turn, so nothing was shown.');
  }

  const broker = request.server.workspaceCommands;
  if (!broker) {
    throw new ToolRefusal('The workspace command broker is unavailable, so nothing was shown.');
  }

  // Validate input first so model-supplied notePath/availability and invalid fields are rejected immediately.
  const validatedInput = preserveGenericViewPeriodOmission(
    input as { readonly period?: unknown },
    validateWindowsDataRequest(input),
  );

  // Bind originating authenticated Windows client and require live v2 + real showData BEFORE any data access.
  const bound = broker.bindWindowsControlV2(origin, {
    requireActiveTurn: true,
    ...(options.expectedSessionId !== undefined ? { expectedSessionId: options.expectedSessionId } : {}),
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
  });
  if (!bound.ok) {
    throw new WindowsV2Refusal(bound.code, bound.reason);
  }
  const binding = bound.value;
  if (options.expectedRevision !== undefined && binding.revision !== options.expectedRevision) {
    throw new WindowsV2Refusal('stale_revision', 'The Windows screen changed since it was read, so nothing was shown.');
  }
  const liveInitial = broker.readBoundWindowsControlV2Snapshot(binding, {
    requireActiveTurn: true,
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
  });
  if (!liveInitial.ok) {
    throw new WindowsV2Refusal(liveInitial.code, liveInitial.reason);
  }
  const initialSnapshot = buildResolverShowDataSnapshot(liveInitial.value);
  if (!initialSnapshot) {
    throw new WindowsV2Refusal(
      'capability_unavailable',
      'The originating Windows app does not advertise version 2 show-data capabilities, so nothing was shown.',
    );
  }

  const precheck = broker.precheckWindowsShowDataV2(binding, toBrokerPrecheckRequest(validatedInput), {
    requireActiveTurn: true,
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
  });
  if (!precheck.ok) {
    throw new WindowsV2Refusal(precheck.code, precheck.reason);
  }

  const nowDate = options.now ?? (() => new Date(broker.currentTimeMs()));
  const resolved = await resolveWindowsShowData(request, validatedInput, signal, {
    timeZone: actualOwnerZone,
    snapshot: initialSnapshot,
    now: nowDate,
  });

  if (signal.aborted) {
    throw new WindowsV2DispatchError('not_sent', 'cancelled_before_send', 'Workspace command was cancelled.');
  }

  // Recheck active Windows turn origin and authenticated owner principal after async resolution before dispatch.
  const postAsyncOrigin = windowsTurn.getStore();
  if (!postAsyncOrigin) {
    throw new WindowsV2Refusal(
      'missing_origin',
      'Only an active authenticated Windows turn can dispatch version 2 show-data commands.',
    );
  }
  if (
    postAsyncOrigin.ownerId !== binding.ownerId ||
    postAsyncOrigin.clientId !== binding.clientId ||
    postAsyncOrigin.surface !== binding.originSurface ||
    postAsyncOrigin.tabId !== binding.originTabId ||
    postAsyncOrigin.grant !== binding.originGrant
  ) {
    throw new WindowsV2Refusal(
      'origin_disconnected',
      'The originating Windows turn changed while data was loading, so nothing was shown.',
    );
  }
  if (!hasAuthenticatedOwnerPrincipal(request, postAsyncOrigin)) {
    throw new ToolRefusal('Version 2 Windows show-data requires an authenticated owner turn, so nothing was shown.');
  }

  // Recheck exact originating client, SSE session, freshness, version 2, and revision on the fresh live snapshot after async resolution.
  const fresh = broker.readBoundWindowsControlV2Snapshot(binding, {
    requireActiveTurn: true,
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
  });
  if (!fresh.ok) {
    throw new WindowsV2Refusal(fresh.code, fresh.reason);
  }
  const freshSnapshot = buildResolverShowDataSnapshot(fresh.value);
  if (!freshSnapshot) {
    throw new WindowsV2Refusal(
      'capability_unavailable',
      'The originating Windows app no longer advertises version 2 show-data capabilities, so nothing was shown.',
    );
  }
  try {
    assertSnapshotSupportsShowData(freshSnapshot, resolved.command);
  } catch (error) {
    if (error instanceof WindowsShowDataError && error.code === 'capability_unavailable') {
      throw new WindowsV2Refusal(
        'capability_unavailable',
        'The originating Windows screen no longer advertises that view, so nothing was shown.',
      );
    }
    throw error;
  }

  // Mint commandId and verify the complete wire payload via shared planner + @jarvis/contracts validators.
  const commandId = (options.createCommandId ?? randomUUID)();
  const cleanedCommand: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(resolved.command)) {
    if (value !== undefined) cleanedCommand[key] = value;
  }
  const commandWithoutId = options.target === 'desktop'
    ? { target: 'desktop' as const, ...cleanedCommand }
    : cleanedCommand;
  const plannerWireCheck = validateWindowsShowDataCommand(commandWithoutId);
  if (!plannerWireCheck.ok) {
    throw new ToolRefusal('The resolved Windows show-data command failed shared wire contract validation, so nothing was shown.');
  }
  const wireCandidate = {
    commandId,
    ...commandWithoutId,
  };
  if (!isWorkspaceCommand(wireCandidate)) {
    throw new ToolRefusal('The resolved Windows show-data command failed shared wire contract validation, so nothing was shown.');
  }

  const baseTrustedRequest = toTrustedBrokerShowDataRequest(
    resolved.command,
    commandId,
    actualOwnerZone,
    nowDate().getTime(),
  );
  const trustedRequest: WindowsShowDataV2Request = options.target === 'desktop'
    ? { ...baseTrustedRequest, target: 'desktop' }
    : baseTrustedRequest;

  const expectedCommandDigest = computeWindowsV2CommandDigest(wireCandidate as WindowsShowDataV2Command);

  // Single-session dispatch with no replay/fallback; throws unless exact originating session confirms applied receipt.
  const receipt = await broker.dispatchWindowsShowDataV2(binding, trustedRequest, signal, {
    requireActiveTurn: true,
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
    expectedTimeZone: actualOwnerZone,
  });

  if (!isConfirmedShowDataReceipt(receipt, binding, commandId, trustedRequest, expectedCommandDigest)) {
    throw new WindowsV2DispatchError(
      'uncertain',
      'unconfirmed_receipt',
      'The originating Windows app did not confirm showing that data, so the answer was withheld.',
    );
  }

  return {
    receipt,
    answer: resolved.answer,
  };
}
