import type { FastifyInstance } from 'fastify';
import { localDateKey, localDayStart } from '../core/windows-show-data-time.js';
import { safeErrorFields } from '../logging.js';
import type { FactoryOverviewService } from './overview-service.js';
import type { Project } from './projects.js';
import type { ReleaseCapture } from './release-capture.js';
import {
  buildReleaseTimeline, buildReleaseTimelineDetail, compareReleases, dayDates, nowIdPattern, observationIdsFor,
  timelineLookBehind, timelinePageSize, timelineTimeZone, type TimelineNowPicture, type TimelinePointRecord,
  type TimelineScope,
} from './release-timeline.js';

const maxResponseBytes = 1024 * 1024;
const maxSqlBigInt = 9_223_372_036_854_775_807n;
const itemReleaseLimit = 100;
const idPattern = '^[1-9][0-9]{0,18}$';

const isId = (value: string) => new RegExp(idPattern, 'u').test(value) && BigInt(value) <= maxSqlBigInt;
const dayStartOf = (at: number) => localDayStart(localDateKey(new Date(at), timelineTimeZone), timelineTimeZone).getTime();
const scopeOf = (project: Project): TimelineScope => ({ projectId: project.id, repository: project.repo });

async function projectOf(app: FastifyInstance, id: string): Promise<Project | undefined> {
  return (await app.projectStore!.list()).find((project) => project.id === id && project.active);
}

/** The Overview's own groups, so both pages always count the same. Unreadable or still loading is said as such. */
async function currentOf(service: FactoryOverviewService | null, project: Project): Promise<TimelineNowPicture> {
  const none = { observationId: null, members: null, observedAt: null, complete: false, stale: false };
  if (!service) return { status: 'unavailable', ...none };
  try {
    const read = await service.classification(project);
    // Just after a project is moved the Overview can still hold the old repository's reading.
    if (!read || read.repository.toLowerCase() !== project.repo.toLowerCase()) return { status: 'pending', ...none };
    const { members, observedAt, complete, stale } = read;
    return { status: 'ready', observationId: null, members, observedAt, complete, stale };
  } catch {
    return { status: 'unavailable', ...none, stale: true };
  }
}

/** Keeps the Now picture so its detail can show exactly it; releases are not given it here. */
async function keptNow(keep: ReleaseCapture['keep'], project: Project, now: TimelineNowPicture): Promise<TimelineNowPicture> {
  if (now.status !== 'ready' || !now.members || now.observedAt === null) return now;
  try {
    const observationId = await keep(project,
      { startedAt: now.observedAt, observedAt: now.observedAt, complete: now.complete, members: now.members });
    return { ...now, observationId };
  } catch {
    // The row still counts; only its detail cannot be opened this time.
    return now;
  }
}

export function registerReleaseTimelineRoutes(
  app: FastifyInstance, overview: () => FactoryOverviewService | null, keep: ReleaseCapture['keep'],
) {
  const send = (reply: import('fastify').FastifyReply, value: unknown) =>
    Buffer.byteLength(JSON.stringify(value)) > maxResponseBytes
      ? reply.code(413).send({ error: 'Response too large' })
      : reply.header('Cache-Control', 'no-store').send(value);

  app.get<{ Params: { id: string }; Querystring: { before?: string } }>('/factory/projects/:id/release-timeline', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', pattern: idPattern } }, required: ['id'], additionalProperties: false },
      querystring: { type: 'object', properties: { before: { type: 'string', pattern: idPattern } }, additionalProperties: false },
    },
  }, async (request, reply) => {
    const { before } = request.query;
    if (!isId(request.params.id) || (before !== undefined && !isId(before))) return reply.code(400).send({ error: 'Invalid request' });
    const store = app.releaseTimelineStore;
    if (!store || !app.projectStore) return reply.code(503).send({ error: 'Release history unavailable' });
    try {
      const project = await projectOf(app, request.params.id);
      if (!project) return reply.code(404).send({ error: 'Not found' });
      const at = Date.now();
      const scope = scopeOf(project);
      const latest = await store.points(scope, { limit: timelineLookBehind });
      const points = before === undefined ? latest
        : await store.points(scope, { olderThan: before, limit: timelineLookBehind });
      if (!latest || !points) return reply.code(404).send({ error: 'Not found' });
      const now = await keptNow(keep, project, await currentOf(overview(), project));
      const oldestDay = dayDates(points.slice(0, timelinePageSize)).at(-1);
      const from = Math.min(dayStartOf(at), oldestDay ? localDayStart(oldestDay, timelineTimeZone).getTime() : at);
      const [headers, historySince] = await Promise.all([store.headers(scope, from), store.historySince(scope)]);
      const observations = await store.observations(scope, observationIdsFor({ points, latest, headers, at }));
      return send(reply, buildReleaseTimeline({
        project: { id: project.id, repo: project.repo }, at, now, latest, points, headers, observations, historySince,
      }));
    } catch (error) {
      request.log.warn({ reqId: request.id, ...safeErrorFields(error) }, 'factory.release_timeline_unavailable');
      return reply.code(503).send({ error: 'Release history unavailable' });
    }
  });

  app.get<{ Params: { id: string; pointId: string }; Querystring: { offset?: number } }>(
    '/factory/projects/:id/release-timeline/:pointId', {
      schema: {
        params: {
          type: 'object',
          properties: { id: { type: 'string', pattern: idPattern }, pointId: { type: 'string', maxLength: 100 } },
          required: ['id', 'pointId'],
          additionalProperties: false,
        },
        querystring: {
          type: 'object', properties: { offset: { type: 'integer', minimum: 0, maximum: 100_000 } }, additionalProperties: false,
        },
      },
    }, async (request, reply) => {
      const { id, pointId } = request.params;
      const pinned = nowIdPattern.exec(pointId);
      // A Now id names a baseline release and its picture together, or neither.
      if (!isId(id) || (!pinned && !isId(pointId)) || (pinned && (pinned[2] === '0') !== (pinned[3] === '0'))) {
        return reply.code(400).send({ error: 'Invalid request' });
      }
      const store = app.releaseTimelineStore;
      if (!store || !app.projectStore) return reply.code(503).send({ error: 'Release history unavailable' });
      try {
        const project = await projectOf(app, id);
        if (!project) return reply.code(404).send({ error: 'Not found' });
        const at = Date.now();
        const scope = scopeOf(project);
        const offset = request.query.offset ?? 0;
        const releases = await store.points(scope, { limit: itemReleaseLimit, contents: true }) ?? [];
        const shared = { project: { id: project.id, repo: project.repo }, at, offset, releases };
        if (pinned) {
          const [, observationId, baselineId, baselineObservationId, observedAt, stale] = pinned;
          const expired = () => reply.code(410).send({ error: 'Snapshot expired' });
          const seenAt = Number(observedAt);
          let latest: TimelinePointRecord[] = [];
          let baseline: TimelinePointRecord | null = null;
          if (baselineId !== '0') {
            baseline = isId(baselineId!) ? await store.point(scope, baselineId!) : null;
            if (!baseline || baseline.observationId !== baselineObservationId || baseline.observedAt === null ||
                baseline.observedAt > seenAt || baseline.eventAt > seenAt) return expired();
            const newest = await store.points(scope, { limit: timelineLookBehind }) ?? [];
            // Releases that came after this picture are not counted as skipped by it.
            latest = [...newest.filter((point) => compareReleases(point, baseline!) < 0 && point.eventAt <= seenAt), baseline];
          }
          const ids = [observationId!, ...baseline ? [baselineObservationId!] : []];
          if (!ids.every(isId)) return expired();
          const observations = await store.observations(scope, ids);
          const observation = observations.get(observationId!);
          // The id's time must be one at which that picture was seen.
          if (!observation || seenAt < observation.firstSeenAt || seenAt > observation.lastSeenAt ||
              (baseline && !observations.has(baselineObservationId!))) return expired();
          const headers = await store.headers(scope, baseline?.observedAt ?? seenAt);
          return send(reply, buildReleaseTimelineDetail({
            ...shared, points: [], latest, headers, observations, current: null,
            nowPicture: { id: pointId, observation, observedAt: seenAt, stale: stale === '1', baselineId: baseline?.id ?? null },
          }));
        }
        const point = await store.point(scope, pointId);
        if (!point) return reply.code(404).send({ error: 'Not found' });
        const older = await store.points(scope, { olderThan: pointId, limit: timelineLookBehind }) ?? [];
        const points = [point, ...older];
        const baseline = older.find((entry) => entry.observation === 'observed');
        const headers = await store.headers(scope, baseline?.observedAt ?? point.observedAt ?? point.eventAt);
        const observations = await store.observations(scope,
          [point.observationId, baseline?.observationId].filter((entry): entry is string => Boolean(entry)));
        const now = await currentOf(overview(), project);
        return send(reply, buildReleaseTimelineDetail({
          ...shared, points, latest: [], headers, observations, nowPicture: null,
          current: now.members ? { members: now.members, stale: now.stale } : null,
        }));
      } catch (error) {
        request.log.warn({ reqId: request.id, ...safeErrorFields(error) }, 'factory.release_timeline_unavailable');
        return reply.code(503).send({ error: 'Release history unavailable' });
      }
    });
}
