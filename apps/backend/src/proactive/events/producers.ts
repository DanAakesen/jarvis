import { createHash } from 'node:crypto';
import type { ActivityAlert } from '../../alerts.js';
import { taskStatusMessage, taskStatusNotification } from '../../factory/task-status-notifications.js';
import type { TaskEventMessage } from '../../factory/task-store.js';
import type { GithubWebhookMapping } from '../../github/webhook-mapping.js';
import { VAULT_REPOSITORY } from '../../vault/github-client.js';
import { hasCredentialMarker } from '../../core/memory-policy.js';
import { dayKey, localTimeLabel } from '../time.js';
import type { SourceFact } from '../types.js';
import { EVENT_DETAIL_MAX_BYTES, EVENT_SUMMARY_MAX, type ProactiveEventInput } from './types.js';
import { calendarSpanContent, contentField, EVENT_CONTENT_KEY, eventContent } from './content.js';
import { groupKey } from './priority/signals.js';

/**
 * One line of free text that came from outside. Control, format (zero-width, bidirectional, tag) and line or paragraph
 * separator characters become spaces, as the queue does for a summary, so none reaches the wake through `detail`.
 */
function oneLine(value: string, max: number): string {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/gu, ' ').trim()).slice(0, max).join('');
}

/** GitHub titles, comments and commit messages are external text; never carry credential-like content to PI. */
function safeExternalText(value: string, max: number): string {
  const cleaned = oneLine(value, max);
  return hasCredentialMarker(value) || hasCredentialMarker(cleaned) ? '[redacted content]' : cleaned;
}

function safeExternalBytes(value: string, maxBytes: number): string {
  const cleaned = safeExternalText(value, maxBytes);
  let result = '';
  for (const character of cleaned) {
    if (Buffer.byteLength(result + character, 'utf8') > maxBytes) break;
    result += character;
  }
  return result;
}

/** The summary column counts UTF-16 units, so clip by units and never split a surrogate pair. */
function summaryLine(value: string): string {
  const line = value.replace(/\s+/gu, ' ').trim();
  return line.length <= EVENT_SUMMARY_MAX
    ? line
    : `${line.slice(0, EVENT_SUMMARY_MAX - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`;
}

/** Copenhagen date and time, the way Dan reads a clock. */
function localStamp(date: Date): string {
  return `${dayKey(date)} ${localTimeLabel(date)}`;
}

/**
 * One GitHub signal. The key is made only of what the payload says, so a redelivery of the same webhook is the
 * same event whatever the summary, detail or clock says. Nothing here decides whether Dan hears about it.
 */
function githubSignal(
  kind: string, key: string, summary: string, detail: Record<string, unknown>, occurredAt: Date,
  identity?: string, material?: unknown,
): ProactiveEventInput {
  const dedupeKey = `github:${key}`;
  return {
    source: 'github', kind, dedupeKey, material: material ?? dedupeKey, summary: summaryLine(summary), detail, occurredAt,
    ...(identity ? { identity } : {}),
  };
}

/**
 * What the GitHub webhook tells the queue: build and deploy results, and what happens to the tracked repositories
 * (a release, an issue opened, closed or reopened, a comment, a pull request opened, merged or sent for review, a
 * failed check on the default branch). A push is not news on its own and the Jarvis label starts a task instead.
 * A new kind also needs its mapping in `github/webhook-mapping.ts`, its event in `githubWebhookEvents` and the App manifest, and
 * a row in `pi/brain/signals.test.ts`, which runs the real `message_dan` against it.
 */
export function githubEvent(mapping: GithubWebhookMapping, now: Date): ProactiveEventInput | undefined {
  const event = githubEventWithoutGroup(mapping, now);
  if (!event) return undefined;
  // Burst collapse folds only events about the same repository; the scoring path sees an opaque hash, never the name.
  const group = groupKey(mapping.repository);
  return group ? { ...event, signals: { ...event.signals, group } } : event;
}

function githubEventWithoutGroup(mapping: GithubWebhookMapping, now: Date): ProactiveEventInput | undefined {
  const by = (actor: string | null) => actor ? ` (by ${actor})` : '';
  if (mapping.kind === 'push') {
    // Vault pushes are reviewed from the indexed note changes below, so they must not create a second GitHub wake.
    if (mapping.repository.toLowerCase() === VAULT_REPOSITORY.toLowerCase() || mapping.commits.length === 0) return undefined;
    const commits = mapping.commits.slice(-3).map(commit => ({
      sha: commit.sha.slice(0, 12),
      message: safeExternalBytes(commit.message, 80),
      ...(commit.added.length ? { added: commit.added.slice(0, 4).map(path => safeExternalBytes(path, 60)) } : {}),
      ...(commit.modified.length ? { modified: commit.modified.slice(0, 4).map(path => safeExternalBytes(path, 60)) } : {}),
      ...(commit.removed.length ? { removed: commit.removed.slice(0, 4).map(path => safeExternalBytes(path, 60)) } : {}),
    }));
    const lead = commits.map(commit => commit.message).filter(message => message !== '[redacted content]').slice(0, 2).join('; ');
    const branch = mapping.ref.startsWith('refs/heads/') ? mapping.ref.slice('refs/heads/'.length) : mapping.ref;
    const detail: Record<string, unknown> = {
      repository: safeExternalBytes(mapping.repository, 100), branch: safeExternalBytes(branch, 60), sha: mapping.sha.slice(0, 12),
      commits, ...(mapping.before ? { before: mapping.before.slice(0, 12) } : {}),
      ...(mapping.url ? { url: safeExternalBytes(mapping.url, 300) } : {}),
      ...(mapping.actor ? { actor: safeExternalBytes(mapping.actor, 60) } : {}),
    };
    let droppedCommit = mapping.commits.length > commits.length;
    while (Buffer.byteLength(JSON.stringify(detail), 'utf8') > EVENT_DETAIL_MAX_BYTES && commits.length > 1) {
      commits.shift();
      droppedCommit = true;
    }
    if (droppedCommit) detail.truncated = true;
    while (Buffer.byteLength(JSON.stringify(detail), 'utf8') > EVENT_DETAIL_MAX_BYTES) {
      const last = commits.at(-1);
      if (!last) break;
      const paths = ['added', 'modified', 'removed'] as const;
      const category = paths.find(key => Array.isArray(last[key]) && last[key]!.length > 0);
      if (category) {
        (last[category] as string[]).pop();
        detail.truncated = true;
      } else if (last.message) {
        last.message = safeExternalBytes(last.message, Math.max(0, Buffer.byteLength(last.message, 'utf8') - 32));
        detail.truncated = true;
      } else if (commits.length > 0) {
        commits.pop();
        detail.truncated = true;
      } else break;
    }
    return {
      source: 'github', kind: 'push.commits',
      dedupeKey: `github:push:${mapping.repository}:${mapping.ref}`,
      identity: `github:push:${mapping.repository}:${mapping.ref}`,
      material: mapping.sha,
      summary: summaryLine(`Push to ${oneLine(branch, 80)} on ${mapping.repository}: ${lead || `${commits.length} commit${commits.length === 1 ? '' : 's'}`}${by(mapping.actor)}`),
      detail,
      occurredAt: new Date(mapping.at),
    };
  }
  if (mapping.kind === 'workflow_run') {
    if (mapping.status !== 'completed') return undefined;
    const result = mapping.conclusion ?? 'unknown';
    return {
      source: 'github', kind: `workflow_run.${result}`,
      dedupeKey: `github:workflow_run:${mapping.repository}:${mapping.id}:${result}`,
      summary: `Workflow "${safeExternalText(mapping.name, 80)}" ${result} on ${mapping.repository} (${oneLine(mapping.branch, 60)})`,
      detail: {
        repository: mapping.repository, workflow: safeExternalText(mapping.name, 80), branch: oneLine(mapping.branch, 60),
        trigger: mapping.event, deployment: mapping.deploymentWorkflow === true, runNumber: mapping.runNumber,
        ...(mapping.url ? { url: mapping.url } : {}),
      },
      occurredAt: mapping.completedAt ? new Date(mapping.completedAt) : now,
      // A failed deploy is the producer's own marker; decay never closes it unseen.
      ...(result === 'failure' && mapping.deploymentWorkflow === true ? { signals: { importance: 'high' as const } } : {}),
    };
  }
  if (mapping.kind === 'deployment_status') {
    return {
      source: 'github', kind: `deployment_status.${mapping.status}`,
      dedupeKey: `github:deployment_status:${mapping.repository}:${mapping.id}:${mapping.status}`,
      summary: `Deployment to ${oneLine(mapping.environment, 60)} ${mapping.status} on ${mapping.repository}`,
      detail: { repository: mapping.repository, environment: oneLine(mapping.environment, 60) },
      occurredAt: new Date(mapping.at),
    };
  }
  if (mapping.kind === 'release') {
    const name = mapping.name && mapping.name !== mapping.tag ? ` "${safeExternalText(mapping.name, 100)}"` : '';
    return githubSignal(
      'release.published', `release:${mapping.repository}:${mapping.id}:${mapping.publishedAt}`,
      `${mapping.prerelease ? 'Pre-release' : 'Release'} ${safeExternalText(mapping.tag, 80)}${name} published on ${mapping.repository}${by(mapping.actor)}`,
      {
        repository: mapping.repository, tag: safeExternalText(mapping.tag, 80), prerelease: mapping.prerelease,
        ...(mapping.url ? { url: mapping.url } : {}),
        ...(mapping.actor ? { actor: mapping.actor } : {}),
      },
      new Date(mapping.publishedAt),
    );
  }
  if (mapping.kind === 'issue') {
    if (mapping.action === 'edited') {
      const beforeTitle = mapping.beforeTitle === undefined ? undefined : safeExternalText(mapping.beforeTitle, 180);
      const title = safeExternalText(mapping.title, 180);
      const beforeBody = mapping.beforeBody === undefined ? undefined : safeExternalText(mapping.beforeBody, 180);
      const body = mapping.body === undefined ? undefined : safeExternalText(mapping.body, 180);
      const material = { title, beforeTitle: beforeTitle ?? null, beforeBody: beforeBody ?? null, body: body ?? null };
      return githubSignal(
        'issues.edited', `issues:${mapping.repository}#${mapping.number}:edited:${mapping.at}`,
        `Issue #${mapping.number} changed on ${mapping.repository}: ${title}${by(mapping.actor)}`,
        {
          repository: mapping.repository, number: mapping.number,
          ...(mapping.url ? { url: mapping.url } : {}),
          ...(beforeTitle !== undefined ? { beforeTitle } : {}),
          ...(beforeBody !== undefined ? { beforeBody } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(mapping.actor ? { actor: mapping.actor } : {}),
        },
        new Date(mapping.at), `github:issue:${mapping.repository}#${mapping.number}`, material,
      );
    }
    return githubSignal(
      `issues.${mapping.action}`, `issues:${mapping.repository}#${mapping.number}:${mapping.action}:${mapping.at}`,
      `Issue #${mapping.number} ${mapping.action} on ${mapping.repository}: ${safeExternalText(mapping.title, 150)}${by(mapping.actor)}`,
      {
        repository: mapping.repository, number: mapping.number,
        ...(mapping.url ? { url: mapping.url } : {}),
        ...(mapping.actor ? { actor: mapping.actor } : {}),
      },
      new Date(mapping.at),
    );
  }
  if (mapping.kind === 'issue_comment') {
    const what = mapping.pullRequest ? 'pull request' : 'issue';
    const title = safeExternalText(mapping.title, 100);
    const excerpt = safeExternalText(mapping.excerpt, 150);
    return githubSignal(
      'issue_comment.created', `issue_comment:${mapping.repository}:${mapping.id}`,
      `${mapping.commenter ?? 'Someone'} commented on ${what} #${mapping.number} on ${mapping.repository} ("${title}")${excerpt ? `: ${excerpt}` : ''}`,
      {
        repository: mapping.repository, number: mapping.number, pullRequest: mapping.pullRequest,
        ...(mapping.url ? { url: mapping.url } : {}),
        ...(mapping.commenter ? { commenter: mapping.commenter } : {}),
      },
      new Date(mapping.at),
    );
  }
  if (mapping.kind === 'pull_request' && mapping.activity) {
    const { activity } = mapping;
    const title = safeExternalText(activity.title, 150);
    const subject = `#${mapping.number} on ${mapping.repository}: ${title}`;
    const detail = {
      repository: mapping.repository, number: mapping.number, branch: oneLine(mapping.branch, 60),
      ...(mapping.url ? { url: mapping.url } : {}),
      ...(activity.actor ? { actor: activity.actor } : {}),
    };
    if (activity.action === 'opened') {
      return githubSignal(
        'pull_request.opened', `pull_request:${mapping.repository}#${mapping.number}:opened`,
        `Pull request ${subject} (${oneLine(mapping.branch, 60)})${by(activity.author)}`,
        detail, new Date(mapping.openedAt),
      );
    }
    if (activity.action === 'closed' && mapping.state === 'merged') {
      const mergedAt = mapping.mergedAt ?? activity.updatedAt;
      return githubSignal(
        'pull_request.closed', `pull_request:${mapping.repository}#${mapping.number}:closed:${mergedAt}`,
        `Pull request ${subject} was merged${by(activity.actor)}`,
        { ...detail, merged: true }, new Date(mergedAt),
      );
    }
    if (activity.action === 'closed' && mapping.state === 'closed') {
      return githubSignal(
        'pull_request.closed_unmerged', `pull_request:${mapping.repository}#${mapping.number}:closed:${activity.updatedAt}`,
        `Pull request ${subject} was closed without merging${by(activity.actor)}`,
        { ...detail, merged: false }, new Date(activity.updatedAt),
      );
    }
    if (activity.action === 'synchronize') {
      const commit = activity.commitSha ?? mapping.headSha;
      return githubSignal(
        'pull_request.synchronized', `pull_request:${mapping.repository}#${mapping.number}:synchronize:${commit}`,
        `Pull request ${subject} received commit ${commit.slice(0, 12)}${by(activity.actor)}`,
        { ...detail, commitSha: commit }, new Date(activity.updatedAt), `github:pull-request:${mapping.repository}#${mapping.number}`, commit,
      );
    }
    if (activity.action === 'review_submitted' || activity.action === 'review_dismissed') {
      const state = activity.reviewState ?? (activity.action === 'review_dismissed' ? 'dismissed' : 'commented');
      const excerpt = activity.reviewExcerpt ? safeExternalText(activity.reviewExcerpt, 180) : '';
      const reviewIdentity = activity.reviewId === undefined
        ? `${activity.reviewer ?? 'unknown'}:${activity.updatedAt}`
        : String(activity.reviewId);
      const material = { state, excerpt, commitSha: activity.commitSha ?? null };
      return githubSignal(
        `pull_request.${state}`,
        `pull_request_review:${mapping.repository}#${mapping.number}:${reviewIdentity}`,
        `${activity.reviewer ?? 'A reviewer'} ${state.replace('_', ' ')} pull request ${subject}${excerpt ? `: ${excerpt}` : ''}`,
        {
          ...detail, reviewState: state,
          ...(activity.reviewer ? { reviewer: activity.reviewer } : {}),
          ...(activity.commitSha ? { commitSha: activity.commitSha.slice(0, 12) } : {}),
          ...(excerpt ? { reviewExcerpt: excerpt } : {}),
          ...((activity.reviewUrl ?? mapping.url) ? { url: activity.reviewUrl ?? mapping.url } : {}),
        },
        new Date(activity.updatedAt), `github:pull-request-review:${mapping.repository}#${mapping.number}:${reviewIdentity}`, material,
      );
    }
    if (activity.action === 'review_requested') {
      return githubSignal(
        'pull_request.review_requested',
        `pull_request:${mapping.repository}#${mapping.number}:review_requested:${activity.reviewer ?? 'unknown'}:${activity.updatedAt}`,
        `Review requested from ${activity.reviewer ?? 'a reviewer'} on pull request ${subject}${by(activity.actor)}`,
        { ...detail, ...(activity.reviewer ? { reviewer: activity.reviewer } : {}) }, new Date(activity.updatedAt),
      );
    }
    return undefined;
  }
  // Only a check that failed on the default branch: failures on a pull request branch belong to that pull request.
  if (mapping.kind === 'check_run') {
    if (mapping.status !== 'completed' || mapping.conclusion !== 'failure' || mapping.id === null ||
        mapping.branch === null || mapping.branch !== mapping.defaultBranch) return undefined;
    return {
      ...githubSignal(
        'check_run.failure', `check_run:${mapping.repository}:${mapping.id}:failure`,
        `Check "${oneLine(mapping.name ?? 'unnamed', 100)}" failed on ${mapping.repository} (${oneLine(mapping.branch, 60)})`,
        {
          repository: mapping.repository, check: mapping.name === null ? null : oneLine(mapping.name, 100),
          branch: oneLine(mapping.branch, 60), sha: mapping.headSha.slice(0, 12),
          ...(mapping.url ? { url: mapping.url } : {}),
        },
        mapping.completedAt ? new Date(mapping.completedAt) : now,
      ),
      // A broken default branch is the producer's own marker; decay never closes it unseen.
      signals: { importance: 'high' },
    };
  }
  return undefined;
}

/** Activity alerts (budget, deploy, sandbox, credential, task start) reach the queue as they are recorded. */
export function alertEvent(alert: ActivityAlert, now: Date): ProactiveEventInput | undefined {
  // Outreach cards are written through the same alert store; reading them back would loop.
  if (alert.type === 'proactive_outreach') return undefined;
  return {
    source: 'alert', kind: alert.type, dedupeKey: `alert:${alert.dedupeKey}`, summary: oneLine(alert.title, 400),
    detail: alert.link ? { link: alert.link } : {}, occurredAt: now,
    // Every alert is a failure, crash, expiry or threshold the system raised for Dan.
    signals: { importance: 'high' },
  };
}

/**
 * What a Worker (a Factory coding session) reports: it finished, needs attention, was cancelled or opened a pull request.
 * The same four states the chat notification uses, so the brain hears exactly what Dan's chat hears. Other task events are
 * progress noise and stay out of the queue.
 */
export function workerEvent(event: TaskEventMessage, now: Date): ProactiveEventInput | undefined {
  const notification = taskStatusNotification(event);
  if (!notification) return undefined;
  const at = Date.parse(event.at);
  return {
    source: 'worker', kind: `task.${notification.state.replace(/([a-z])([A-Z])/gu, '$1_$2').toLowerCase()}`,
    dedupeKey: `worker:${event.taskId}:${notification.state}`,
    summary: oneLine(taskStatusMessage(event.taskId, notification.state, notification.url), 400),
    detail: { taskId: event.taskId, state: notification.state, ...(notification.url ? { pullRequestUrl: notification.url } : {}) },
    occurredAt: Number.isFinite(at) ? new Date(at) : now,
  };
}

/**
 * A source fact becomes an event keyed by what it says. The same mail or calendar entry keeps its key
 * between polls; a changed time or text makes a new key, which is how a change reaches the queue.
 */
export function factEvent(source: 'mail' | 'calendar', fact: SourceFact, now: Date): ProactiveEventInput {
  const identity = `${source}:${fact.identity ?? fact.ref}`;
  const material = [
    fact.text, fact.startsAt ?? null, fact.endsAt ?? null, fact.dueAt ?? null,
  ];
  const fingerprint = createHash('sha256').update(JSON.stringify([identity, ...material])).digest('hex').slice(0, 40);
  const detail: Record<string, unknown> = {};
  detail.identity = fact.identity ?? fact.ref;
  detail.ref = fact.ref;
  if (fact.startsAt) detail.startsAt = fact.startsAt;
  if (fact.endsAt) detail.endsAt = fact.endsAt;
  if (fact.allDay !== undefined) detail.allDay = fact.allDay;
  // An all-day fact holds Copenhagen midnights, so its days are read back in that zone.
  const day = (instant: string | null | undefined) => instant && fact.allDay ? dayKey(new Date(instant)) : instant ?? undefined;
  const content = eventContent(
    contentField(source === 'mail' ? 'Mail' : 'Calendar entry', fact.text, 300),
    ...calendarSpanContent(day(fact.startsAt), day(fact.endsAt)),
  );
  if (content) detail[EVENT_CONTENT_KEY] = content;
  const observed = Date.parse(fact.observedAt);
  const subjectMs = Date.parse(fact.startsAt ?? fact.dueAt ?? '');
  return {
    source, kind: source === 'mail' ? 'message.new' : 'event.new_or_changed',
    identity, material,
    dedupeKey: `${source}:${fingerprint}`,
    summary: oneLine(`${fact.label}: ${fact.text}`, 400),
    detail,
    // Calendar entries are about the future; the change itself just happened.
    occurredAt: source === 'mail' && Number.isFinite(observed) ? new Date(observed) : now,
    // The owner's own inbox and calendar, and bulk mail is already left out upstream.
    signals: {
      ownerDirect: true,
      ...(Number.isFinite(subjectMs) ? { subjectAt: new Date(subjectMs) } : {}),
      ...(fact.highPriority ? { importance: 'high' as const } : {}),
    },
  };
}

/**
 * One event per pair of overlapping timed calendar entries, from the facts the 15-minute poll already read.
 * All-day entries never clash. The pair is keyed by both entries and both time ranges, whichever order the
 * calendar listed them in, so the same clash keeps its key between polls and a moved entry makes a new one.
 * Whether Dan hears about it is not decided here.
 */
export function clashEvents(facts: readonly SourceFact[], now: Date): ProactiveEventInput[] {
  const timed = facts.flatMap((fact) => {
    const start = Date.parse(fact.startsAt ?? '');
    const end = Date.parse(fact.endsAt ?? '');
    return fact.kind === 'event' && fact.allDay !== true && Number.isFinite(start) && Number.isFinite(end) && start < end
      ? [{ id: fact.identity ?? fact.ref, text: fact.text, start, end }] : [];
  });
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40);
  const events: ProactiveEventInput[] = [];
  for (const [index, left] of timed.entries()) {
    for (const right of timed.slice(index + 1)) {
      const overlapStart = Math.max(left.start, right.start);
      const overlapEnd = Math.min(left.end, right.end);
      if (left.id === right.id || overlapStart >= overlapEnd) continue;
      const [first, second] = left.id < right.id ? [left, right] : [right, left];
      const [earlier, later] = left.start < right.start || left.start === right.start && left.id < right.id
        ? [left, right] : [right, left];
      const range = (entry: typeof first) => ({
        ref: entry.id, startsAt: new Date(entry.start).toISOString(), endsAt: new Date(entry.end).toISOString(),
      });
      const [startsAt, endsAt] = [new Date(overlapStart), new Date(overlapEnd)];
      const entries = [range(first), range(second)];
      const content = eventContent(
        `Two calendar entries overlap from ${startsAt.toISOString()} to ${endsAt.toISOString()}`,
        contentField('Earlier', earlier.text, 120), contentField('Later', later.text, 120),
      );
      events.push({
        source: 'calendar', kind: 'calendar.clash',
        identity: `calendar:clash:${hash([first.id, second.id])}`,
        material: entries,
        dedupeKey: `calendar:clash:${hash(entries)}`,
        summary: summaryLine(
          `Calendar clash from ${localStamp(startsAt)} to ${localStamp(endsAt)}: "${oneLine(earlier.text, 100)}" overlaps "${oneLine(later.text, 100)}"`,
        ),
        detail: {
          startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), entries,
          ...(content ? { [EVENT_CONTENT_KEY]: content } : {}),
        },
        // The clash is about the future; finding it just happened.
        occurredAt: now,
        signals: { ownerDirect: true, subjectAt: startsAt },
      });
    }
  }
  return events;
}

/**
 * An explicit owner reminder whose push delivery ended without reaching a device, after its retries. The reminder is the identity
 * and the due time its material, so one failure is one event and a rescheduled reminder that fails again is a new one.
 * The reminder belongs to a task, so the event rests on the Todos source: it is what the wake can offer as evidence when
 * the brain tells Dan, and Dan's Todos switch governs it like any other source. `evidenceSources` comes first so the wake's
 * clipped `detail=` can never cut it off.
 */
export function reminderFailureEvent(failure: {
  scheduleId: string;
  occurrenceAt: Date;
  title: string;
  reason: string | null;
  providerOutcome: string | null;
  attempts: number;
  recipients: number;
  accepted: number;
}, now: Date): ProactiveEventInput {
  const occurrence = failure.occurrenceAt.toISOString();
  return {
    source: 'reminder', kind: 'reminder.delivery_failed',
    identity: `reminder:${failure.scheduleId}`,
    material: { occurrenceAt: occurrence },
    dedupeKey: `reminder:delivery_failed:${failure.scheduleId}:${occurrence}`,
    summary: summaryLine(
      `Reminder "${oneLine(failure.title, 80)}" due ${localStamp(failure.occurrenceAt)} could not be delivered to a device (${failure.reason ?? 'delivery failed'}) after ${failure.attempts} attempt${failure.attempts === 1 ? '' : 's'}`,
    ),
    detail: {
      evidenceSources: ['todos'],
      reminderId: failure.scheduleId, occurrenceAt: occurrence, reason: failure.reason,
      providerOutcome: failure.providerOutcome, attempts: failure.attempts,
      recipients: failure.recipients, accepted: failure.accepted,
    },
    occurredAt: now,
    signals: { ownerDirect: true, subjectAt: failure.occurrenceAt, importance: 'high' },
  };
}
