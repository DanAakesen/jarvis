import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import {
  isWorkspaceCommand,
  type WorkspaceControlShowDataCapability,
} from '@jarvis/contracts';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import { windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';
import { WindowsV2Refusal } from './workspace-commands.js';
import {
  WindowsShowDataError,
  assertSnapshotSupportsShowData,
  resolveWindowsShowData,
  validateWindowsDataRequest,
  type WindowsCapabilitySnapshotV2,
  type WindowsDataRequest,
  type WindowsShowDataCommand,
  type WindowsShowDataTopicCapability,
} from './windows-show-data.js';
import { assertValidTimeZone } from './windows-show-data-time.js';
import {
  createTrustedCalendarAvailability,
  createTrustedWindowsNotePath,
  type WindowsShowDataV2PrecheckRequest,
  type WindowsShowDataV2Receipt,
  type WindowsShowDataV2Request,
  type WorkspaceControlContextV2,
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

/**
 * Verifies that `request` carries a real authenticated owner principal (Chat HTTP or Voice WebSocket)
 * matching `request.server.ownerObjectId` and `origin.ownerId`, with no agent or service principal flags.
 * Never synthesizes or infers an owner principal from `agentPrincipal` or `origin.ownerId`.
 */
export function hasAuthenticatedOwnerPrincipal(
  request: FastifyRequest,
  origin: Pick<WindowsTurnOrigin, 'ownerId'>,
): boolean {
  const ownerObjectId = request.server?.ownerObjectId;
  if (!ownerObjectId) return false;
  if (
    request.agentPrincipal ||
    request.nutritionExportPrincipal ||
    request.runnerPrincipal ||
    request.pcBridgePrincipal ||
    request.phoneEventGridPrincipal ||
    request.deployPrincipal ||
    request.healthConnectorPrincipal ||
    request.piMcpAccess ||
    request.jarvisPi === 'wake'
  ) {
    return false;
  }
  const principal = request.principal;
  if (!principal || typeof principal.objectId !== 'string' || !principal.objectId) {
    return false;
  }
  return (
    principal.objectId.toLowerCase() === ownerObjectId.toLowerCase() &&
    origin.ownerId.toLowerCase() === ownerObjectId.toLowerCase()
  );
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
 * Translates a contract-validated `@jarvis/contracts` v2 `WorkspaceControlContext` into the resolver's
 * `WindowsCapabilitySnapshotV2` shape without mutating standalone resolver files or fabricating unadvertised capabilities.
 * Both `version` and `showData` are optional on `WorkspaceControlContext`; this fails closed when either is missing.
 *
 * Temporary compatibility shim for pre-fix standalone `windows-show-data.ts`: maps canonical wire `muscle: true`
 * and `{ topic: 'note' }` to `muscles: true` / `{ topic: 'note', notePath: true }`. Collapses to direct pass-through
 * `{ version: 2, showData: context.showData }` once the corrected standalone resolver commit lands.
 */
export function buildResolverShowDataSnapshot(
  context: WorkspaceControlContextV2,
): WindowsCapabilitySnapshotV2 | undefined {
  if (context.version !== 2 || !Array.isArray(context.showData) || context.showData.length === 0) {
    return undefined;
  }
  const capabilities: WindowsShowDataTopicCapability[] = context.showData.map(
    (entry: WorkspaceControlShowDataCapability): WindowsShowDataTopicCapability => {
      switch (entry.topic) {
        case 'steps':
        case 'sleep':
        case 'usage':
          return {
            topic: entry.topic,
            ...(entry.periods ? { periods: entry.periods } : {}),
          };
        case 'training':
          return {
            topic: 'training',
            ...(entry.periods ? { periods: entry.periods } : {}),
            ...(entry.muscle === true ? { muscles: true } : {}),
          };
        case 'tasks':
          return {
            topic: 'tasks',
            ...(entry.periods ? { periods: entry.periods } : {}),
            ...(entry.scopes ? { scopes: entry.scopes } : {}),
            ...(entry.filters ? { filters: entry.filters } : {}),
          };
        case 'calendar':
          return {
            topic: 'calendar',
            ...(entry.periods ? { periods: entry.periods } : {}),
            ...(entry.filters ? { filters: entry.filters } : {}),
          };
        case 'note':
          // The wire contract advertises `{ topic: 'note' }` with no extra keys; the resolver expects `notePath: true`.
          return { topic: 'note', notePath: true };
      }
    },
  );
  return { version: 2, showData: capabilities };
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
      if (input.filter === 'overdue') {
        return {
          topic: 'tasks',
          filter: 'overdue',
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
        };
      }
      return {
        topic: 'tasks',
        ...(input.period !== undefined ? { period: input.period } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
      };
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
      if (command.filter === 'overdue') {
        return {
          commandId,
          topic: 'tasks',
          filter: 'overdue',
          ...(command.scope !== undefined ? { scope: command.scope } : {}),
        };
      }
      return {
        commandId,
        topic: 'tasks',
        ...(command.period !== undefined ? { period: command.period } : {}),
        ...(command.scope !== undefined ? { scope: command.scope } : {}),
      };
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

/**
 * Server-only adapter wiring `resolveWindowsShowData` to `WorkspaceCommandBroker` (#2563).
 *
 * Enforces:
 * 1. Authenticated originating owner Windows turn (never PI or non-Windows).
 * 2. Live v2 Windows snapshot with real `showData` capabilities BEFORE any data access.
 * 3. Authoritative server resolution with explicit owner `timeZone` and live v2 `snapshot`.
 * 4. Post-async recheck of client, session, freshness, revision, and `assertSnapshotSupportsShowData` on fresh context.
 * 5. Fresh `commandId`, shared `@jarvis/contracts` `isWorkspaceCommand` verification, single bound dispatch with no replay/fallback,
 *    and confirmed `applied: true` receipt from the exact originating session before returning `{ receipt, answer }`.
 */
export async function resolveAndDispatchWindowsShowData(
  request: FastifyRequest,
  input: WindowsDataRequest,
  signal: AbortSignal,
  options: WindowsShowDataAdapterOptions,
): Promise<WindowsShowDataAdapterResult> {
  if (signal.aborted) {
    throw new ToolFailure('Workspace command was cancelled.');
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
    activeOrigin.surface !== origin.surface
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
  const initialSnapshot = buildResolverShowDataSnapshot(binding.controlContext);
  if (!initialSnapshot) {
    throw new WindowsV2Refusal(
      'capability_unavailable',
      'The originating Windows app does not advertise version 2 show-data capabilities, so nothing was shown.',
    );
  }

  const precheck = broker.precheckWindowsShowDataV2(
    binding,
    toBrokerPrecheckRequest(validatedInput),
    options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : undefined,
  );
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
    throw new ToolFailure('Workspace command was cancelled.');
  }

  // Recheck exact originating client, SSE session, freshness, version 2, and revision on fresh context after async resolution.
  const fresh = broker.readBoundWindowsControlV2Context(
    binding,
    options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : undefined,
  );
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

  // Mint commandId and verify the complete wire payload via shared @jarvis/contracts validator.
  const commandId = (options.createCommandId ?? randomUUID)();
  const cleanedCommand: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(resolved.command)) {
    if (value !== undefined) cleanedCommand[key] = value;
  }
  const wireCandidate = {
    commandId,
    ...(options.target === 'desktop' ? { target: 'desktop' as const } : {}),
    ...cleanedCommand,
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

  // Single-session dispatch with no replay/fallback; throws unless exact originating session confirms applied receipt.
  const receipt = await broker.dispatchWindowsShowDataV2(binding, trustedRequest, signal, {
    ...(options.maxSnapshotAgeMs !== undefined ? { maxSnapshotAgeMs: options.maxSnapshotAgeMs } : {}),
    expectedTimeZone: actualOwnerZone,
  });

  return {
    receipt,
    answer: resolved.answer,
  };
}
