import type { FastifyInstance } from 'fastify';
import type { SystemHealth, SystemHealthComponent, SystemStatusValue, WorkStatus } from '@jarvis/contracts';
import { systemSmokeCheckIds } from '@jarvis/contracts';
import { isRuntimeService } from '../system-status.js';
import { JARVIS_REPOSITORY } from '../factory/project-context.js';
import { ToolRefusal, type JarvisTool } from './tool-registry.js';
import { systemHealthReadout } from './system-health-readout.js';

const hourMs = 60 * 60_000;
const staleMs = 5 * 60_000;
// A check stamped a moment after this lookup began (the last-error entry is stamped when it is read) is not from the future.
const futureToleranceMs = 30_000;
const subsystemIds = ['database', 'foundry.chat', 'foundry.voice', 'foundry.embeddings',
  'vault_index', 'github_app', 'google', 'pc_bridge', 'runner', 'deployed_commit', 'last_error'] as const;
const credentialNames = ['codex-login', 'copilot-token', 'github-app', 'github-app-key'] as const;

/** Bounded process-local diagnostics contain counts and verdicts, never tool input or result text. */
export class SystemHealthDiagnostics {
  private readonly buckets = new Map<number, { invalid: number; failed: number }>();
  private work?: { status: SystemStatusValue; checkedAt: string; detail: string };

  constructor(private readonly now: () => number = Date.now) {}

  record(kind: 'invalid' | 'failed'): void {
    const minute = Math.floor(this.now() / 60_000);
    this.prune(minute);
    const bucket = this.buckets.get(minute) ?? { invalid: 0, failed: 0 };
    bucket[kind] = Math.min(1_000, bucket[kind] + 1);
    this.buckets.set(minute, bucket);
  }

  counts(): { invalid: number; failed: number } {
    this.prune(Math.floor(this.now() / 60_000));
    return [...this.buckets.values()].reduce((sum, bucket) => ({
      invalid: Math.min(1_000, sum.invalid + bucket.invalid),
      failed: Math.min(1_000, sum.failed + bucket.failed),
    }), { invalid: 0, failed: 0 });
  }

  /**
   * Health keeps every failure: the verdict no longer encodes them (a failure is not a request for Dan), so a failed deployment, failed
   * checks, a pull request closed without merging or a task that needs attention still make the work check degraded. A verified delivery
   * stays verified: an earlier failed attempt does not degrade it. On work that only waits for Dan's test, a leftover task or a closed pull
   * request is history, not a failure.
   */
  /** `idle` marks a `waiting` that only means no agent is executing. */
  recordWork(status: WorkStatus, idle = false): void {
    const current = status.verdict !== 'ready_for_test';
    const done = status.verdict === 'delivered' || status.verdict === 'completed';
    const failing = !done && (status.deployments.some((deployment) => deployment.status === 'failed') ||
      status.pullRequests.some((pull) => (current && pull.state === 'closed') || (pull.state === 'open' && pull.checks === 'failed')) ||
      (current && status.tasks.some((task) => task.state === 'NeedsAttention')));
    const attention = failing || status.verdict === 'needs_attention' || (status.verdict === 'waiting' && !idle);
    const unconfirmed = status.partial || (status.verdict === 'unconfirmed' && !failing);
    this.work = { status: unconfirmed ? 'unknown' : attention ? 'degraded' : 'ok',
      checkedAt: new Date(this.now()).toISOString(),
      detail: status.partial ? 'Latest work lookup was incomplete.' :
        attention ? 'Latest work lookup needs attention.' :
          status.verdict === 'unconfirmed' ? 'Latest work lookup could not confirm delivery.' : 'Latest work lookup needs no attention.' };
  }

  peekWork() { return this.work; }

  private prune(minute: number): void {
    for (const key of this.buckets.keys()) if (key <= minute - 60) this.buckets.delete(key);
  }
}

function timestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/u.test(value)) return null;
  const date = Date.parse(value);
  return Number.isFinite(date) ? new Date(date).toISOString() : null;
}

function statusValue(value: unknown): SystemStatusValue {
  return value === 'ok' || value === 'degraded' || value === 'down' ? value : 'unknown';
}

async function read<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([operation(), new Promise<undefined>((resolve) => {
      abort = () => resolve(undefined);
      signal.addEventListener('abort', abort, { once: true });
    })]);
  } catch { return undefined; }
  finally { if (abort) signal.removeEventListener('abort', abort); }
}

export async function getSystemHealth(app: FastifyInstance, signal: AbortSignal,
  now = Date.now()): Promise<SystemHealth> {
  signal = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  const components: SystemHealthComponent[] = [];
  const add = (id: string, status: SystemStatusValue, detail: string, checkedAt: unknown,
    recovery: SystemHealthComponent['recovery'] = [], freshness: boolean | number = false) => {
    const at = timestamp(checkedAt);
    const maxAge = typeof freshness === 'number' ? freshness : staleMs;
    if (freshness && status !== 'unknown' && (!at || now - Date.parse(at) > maxAge || Date.parse(at) > now + futureToleranceMs)) {
      status = 'unknown';
      detail = 'Cached check is stale or has no valid timestamp.';
    }
    components.push({ id, status, detail, checkedAt: at,
      recovery: status === 'ok' ? [] : recovery.filter(({ tool }) => app.jarvisTools.get(tool)) });
  };
  let snapshot;
  try { snapshot = app.systemStatusReader.peek?.(); } catch { /* Missing cached state is unknown. */ }
  for (const id of subsystemIds) {
    const entry = snapshot?.entries.find((item) => item.id === id);
    const status = statusValue(entry?.status);
    const detail = !entry ? 'No verified cached check is available.' :
      entry.details?.configured === false ? 'Component is not configured.' :
      entry.details?.reason === 'status_history_unavailable' ? 'Service status history could not be read or saved.' :
      entry.details?.reason === 'embedding_request_failed' ? 'The latest embedding request failed.' :
      entry.details?.deploymentAvailable === false ? 'Required model deployment is unavailable.' :
      entry.details?.catalogue === 'fallback' ? 'Model catalogue is using fallback configuration.' :
      id === 'pc_bridge' && entry.details?.connected === false ? 'Jarvis is not open on the PC.' :
      id === 'vault_index' && status === 'degraded' ? 'Vault index is stale or embedding coverage is incomplete.' :
      status === 'unknown' ? 'No verified cached check is available.' :
      entry.details?.reason === 'check_failed' ? 'Component check failed.' :
      id === 'last_error' && status !== 'ok' ? 'A recent HTTP server error was recorded.' :
      id === 'last_error' && typeof entry.details?.occurredAt === 'string'
        ? 'Only an older historical HTTP server error is recorded.' :
      status === 'ok' && isRuntimeService(id) ? 'No service failure is reported.' :
      status === 'ok' ? 'Cached component check passed.' :
      status === 'down' ? 'Cached component check failed.' : 'Cached component check reports reduced availability.';
    add(id, status, detail, entry?.checkedAt, [],
      !isRuntimeService(id));
  }
  for (const id of systemSmokeCheckIds) {
    const entry = snapshot?.smoke?.entries.find((item) => item.id === id);
    const status = statusValue(entry?.status);
    add(`smoke.${id}`, status, status === 'unknown' ? 'No cached smoke check is available.' :
      status === 'ok' ? 'Cached smoke check passed.' : 'Cached smoke check did not pass.',
    entry?.checkedAt, [], true);
  }
  const [credentials, jobs, projects] = await Promise.all([
    app.credentialStatusStore ? read(() => app.credentialStatusStore!.list(), signal) : undefined,
    read(() => app.backgroundJobs.recentFailures(new Date(now - hourMs), new Date(now), signal), signal),
    app.projectStore ? read(() => app.projectStore!.list(), signal) : undefined,
  ]);
  for (const name of credentialNames) {
    const credential = credentials?.find((item) => item.name === name);
    const expiry = timestamp(credential?.expiresAt);
    const expired = expiry !== null && Date.parse(expiry) <= now;
    const expiring = expiry !== null && Date.parse(expiry) <= now + 7 * 24 * hourMs;
    const status = !credential ? 'unknown' : expired || credential.status === 'failed' ? 'down' :
      credential.status === 'unknown' ? 'unknown' : expiring || credential.status === 'renew_soon' ? 'degraded' : 'ok';
    add(`credential.${name}`, status, expired ? 'Credential has expired.' :
      status === 'down' ? 'Credential check or renewal failed.' :
      status === 'degraded' ? 'Credential expires soon or needs renewal.' :
      status === 'ok' ? 'Stored credential status is healthy.' : 'Credential status is unavailable.',
    credential?.lastCheckedAt ?? credential?.lastRenewedAt,
    name === 'codex-login' && app.renewCodexCredential && app.ownerInteractions
      ? [{ tool: 'renew_credential', description: 'Renew codex-login when the owner requests it.' }] : []);
  }
  add('background_jobs', jobs ? jobs.count ? 'degraded' : 'ok' : 'unknown',
    jobs ? `${jobs.count === 1_000 ? '1000 or more' : jobs.count} failed background jobs in the last hour of retained history.` :
      'Background job history is unavailable.', new Date(now).toISOString());

  const project = projects?.find((item) => item.active && item.repo.toLowerCase() === JARVIS_REPOSITORY.toLowerCase());
  const records = project && app.releaseViewStore
    ? await read(() => app.releaseViewStore!.read(project.id), signal) : undefined;
  const deployment = records?.deployments.filter((item) => item.environment.toLowerCase() === 'production')
    .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))[0];
  const run = records?.workflowRuns.filter((item) => ['deploy', 'deploy.yml', '.github/workflows/deploy.yml']
    .includes(item.workflow.toLowerCase())).sort((a, b) =>
    (b.startedAt ?? b.completedAt ?? '').localeCompare(a.startedAt ?? a.completedAt ?? '') || b.id.localeCompare(a.id))[0];
  const useRun = run && (!deployment || Date.parse(run.completedAt ?? run.startedAt ?? '') >= Date.parse(deployment.at));
  const deployStatus = useRun ? run.status !== 'completed' ? 'degraded' :
    run.conclusion === 'success' ? 'ok' : run.conclusion === null ? 'unknown' : 'down' :
    deployment ? deployment.status === 'success' ? 'ok' : deployment.status === 'failure' ? 'down' : 'degraded' : 'unknown';
  add('deployment', deployStatus, deployStatus === 'ok' ? 'Latest recorded production deployment succeeded.' :
    deployStatus === 'down' ? 'Latest recorded production deployment failed or was cancelled.' :
      deployStatus === 'degraded' ? 'Latest recorded production deployment is pending.' : 'No recorded production deployment result is available.',
  useRun ? run.completedAt ?? run.startedAt : deployment?.at,
  [{ tool: 'get_deployment_status', description: 'Read the latest deploy workflow for the Jarvis project.' }]);
  const work = app.systemHealthDiagnostics.peekWork();
  add('work', work?.status ?? 'unknown', work?.detail ?? 'No cached work-status lookup is available.', work?.checkedAt,
    [{ tool: 'get_work_status', description: 'Read work evidence using an issue number, task ID or short query.' }], true);
  const counts = app.systemHealthDiagnostics.counts();
  for (const [id, count] of [['tool.invalid_arguments', counts.invalid], ['tool.failures', counts.failed]] as const) {
    add(id, count ? 'degraded' : 'ok', `${count === 1_000 ? '1000 or more' : count} events in the last hour of this backend process.`,
      new Date(now).toISOString());
  }
  return { components };
}

export const getSystemHealthTool: JarvisTool = {
  name: 'get_system_health',
  description: 'Diagnose cached system and smoke checks, credential expiry, recent failed jobs, recorded deployment, work evidence and tool failure counts. Returns bounded safe reasons and available recovery tools only; never runs probes or repairs.',
  execution: {
    defaultEffect: 'read',
    operation: {
      field: 'operation',
      // PI cannot set `operation`, so its health lookup has none; an unknown one is refused before anything runs.
      effects: { list_capabilities: 'read', confirmation_test: 'action', '*': 'read' },
    },
  },
  readout: systemHealthReadout,
  wakeRefusal: (input) => (input?.operation === 'confirmation_test' ? 'Confirmation tests only run in a live turn. Nothing was done.' : undefined),
  inputSchema: {
    type: 'object',
    properties: { operation: { type: 'string', enum: ['list_capabilities', 'confirmation_test'] } },
    additionalProperties: false,
  },
  reflexSafe: true,
  execute: async (input, request, signal) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some((key) => key !== 'operation')) {
      throw new ToolRefusal('System health request is invalid.');
    }
    if (!request.principal && !request.agentPrincipal) throw new ToolRefusal('System health requires an authenticated Jarvis identity.');
    const operation = (input as { operation?: unknown }).operation;
    if (operation === 'list_capabilities') {
      if (request.headers['x-jarvis-smoke'] !== 'true' || !request.agentPrincipal) {
        throw new ToolRefusal('Capability listing is available only to the deployment smoke check.');
      }
      const tools = request.server.jarvisTools.list().map(({ name }) => name);
      return {
        capabilities: [
          `Notes: ${tools.filter((name) => name.startsWith('vault_')).join(', ')}`,
          `Calendar: ${tools.filter((name) => name.startsWith('calendar_')).join(', ')}`,
          `GitHub tools: ${tools.filter((name) => name.startsWith('github_')).join(', ')}`,
        ],
      };
    }
    if (operation === 'confirmation_test') {
      if (request.headers['x-jarvis-smoke'] !== 'true' || !request.agentPrincipal) {
        throw new ToolRefusal('The no-op confirmation check is available only to the deployment smoke check.');
      }
      if (request.headers['x-jarvis-smoke-approval'] !== 'true') {
        throw new ToolRefusal('Confirmation required; the no-op action was not executed.');
      }
      return { executed: true, confirmation: 'No-op smoke action completed.' };
    }
    if (operation !== undefined) throw new ToolRefusal('System health operation is invalid.');
    return getSystemHealth(request.server, signal);
  },
};
