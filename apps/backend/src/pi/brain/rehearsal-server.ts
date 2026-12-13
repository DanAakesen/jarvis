import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type sql from 'mssql';
import { createPiStore } from '../../database/pi-store.js';
import { createProactiveEventStore, readRecordedEvents } from '../../database/proactive-event-store.js';
import { readOnlyPriorityPolicies } from '../../database/proactive-priority-store.js';
import type { ProactiveStore } from '../../proactive/store.js';
import { createPiBackgroundSlotService } from '../activation-slots.js';
import { parseRehearsalRequest, type RehearsalRequest, type RehearsalRunnerOptions } from './rehearsal.js';

/**
 * The loopback door of the PI rehearsal (#2249). It listens on 127.0.0.1 only, on a port the Container Apps ingress does not target
 * (the ingress sends to the main port), so only a process inside the backend's own container reaches it, such as
 * `az containerapp exec` running `rehearsal-cli --wake`. It answers one route, refuses any request that is not from a loopback
 * address or that carries a forwarding header, takes no secret and stores nothing.
 */
export const REHEARSAL_PORT = 3901;
export const REHEARSAL_PATH = '/pi/rehearsal';
const MAX_BODY_BYTES = 4_096;
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const forwardingHeaders = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'x-original-host'];

/** The production reads a rehearsal needs. None of them writes; a missing priority policy reads as the default without being stored. */
export function sqlRehearsalSources(pool: sql.ConnectionPool, owner: string, proactive: ProactiveStore) {
  const liveQueue = createProactiveEventStore(pool, owner);
  const livePiStore = createPiStore(pool);
  return {
    proactive,
    piStore: {
      readBrainSwitch: livePiStore.readBrainSwitch,
      latestProactiveMessageFeedback: livePiStore.latestProactiveMessageFeedback,
      recentMorningCheckIns: livePiStore.recentMorningCheckIns,
      recentOutreach: livePiStore.recentOutreach,
    },
    policies: readOnlyPriorityPolicies(pool, owner),
    slotStatus: (at: Date) => createPiBackgroundSlotService({ queue: liveQueue, proactive, now: () => at }).status(),
    outcomeStats: (since: Date) => liveQueue.outcomeStats(since),
    load: (query: RehearsalRequest) => readRecordedEvents(pool, owner, query),
  } satisfies Partial<RehearsalRunnerOptions>;
}

interface RehearsalLogger {
  info(data: Record<string, string | number | boolean>, message: string): void;
  warn(data: Record<string, string | number | boolean>, message: string): void;
}

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Whether a request may reach the rehearsal: from this machine, and not passed on by a proxy. */
export function isLocalRequest(request: Pick<IncomingMessage, 'headers' | 'socket'>): boolean {
  return loopback.has(request.socket.remoteAddress ?? '') && forwardingHeaders.every((name) => request.headers[name] === undefined);
}

export function startRehearsalListener(
  runner: { run(request: RehearsalRequest): Promise<{ readonly status: 'done' | 'refused' | 'failed'; readonly text: string }> },
  logger: RehearsalLogger,
  port = REHEARSAL_PORT,
) {
  const answer = (response: ServerResponse, status: number, text: string) => {
    response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    response.end(text);
  };
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    if (!isLocalRequest(request)) return answer(response, 403, 'Forbidden.\n');
    if (request.method !== 'POST' || request.url !== REHEARSAL_PATH) return answer(response, 404, 'Not found.\n');
    const body = await readBody(request);
    if (body === undefined) return answer(response, 413, 'The request is too large.\n');
    let parsed: RehearsalRequest;
    try { parsed = parseRehearsalRequest(JSON.parse(body)); } catch (error) {
      return answer(response, 400, error instanceof RangeError ? `${error.message}\n` : 'The request is not JSON.\n');
    }
    const started = Date.now();
    const result = await runner.run(parsed);
    // Counts and codes only: the text holds personal content and goes to the caller's terminal alone.
    logger.info({ status: result.status, wake: parsed.wake, durationMs: Date.now() - started }, 'pi.rehearsal');
    return answer(response, result.status === 'done' ? 200 : result.status === 'refused' ? 409 : 500, result.text);
  };
  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      logger.warn({ error: error instanceof Error ? error.name : 'unknown' }, 'pi.rehearsal_failed');
      if (!response.headersSent) answer(response, 500, `PI rehearsal failed (${error instanceof Error ? error.name : 'unknown'}).\n`);
      else response.end();
    });
  });
  server.on('error', (error: NodeJS.ErrnoException) => {
    // The rehearsal is a tool; the backend keeps serving without it.
    logger.warn({ code: error.code ?? 'unknown', port }, 'pi.rehearsal_listener_unavailable');
  });
  server.listen(port, '127.0.0.1');
  return {
    server,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
