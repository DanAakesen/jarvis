import { hasCredentialMarker } from '../../core/memory-policy.js';
import type { SettingsStore } from '../../core/settings.js';
import type { GoogleApiClient } from '../../google/api-client.js';
import type { InboxIndex } from '../../inbox/item-index.js';
import type { PiProactiveEvidence } from '../store.js';
import type { ProactiveSource, SourceContext } from '../../proactive/types.js';
import type { createGitHubVaultClient } from '../../vault/github-client.js';
import { readComingUp, readMailSinceLook } from './coming-up.js';

type Vault = Pick<ReturnType<typeof createGitHubVaultClient>, 'read'>;
/** The wake carries the start of p0.md; PI reads the rest with vault_read when a connection may be there. */
const P0_PREVIEW_CHARACTERS = 3_000;
const taskFollowUpGuidance = 'For an owner commitment related to current changes, check Vault Tasks and point to the matching existing task. Do not copy a task commitment into Inbox or create or edit tasks speculatively.';

/**
 * With `google`, every wake also carries the calendar of the next whole days and the mail that mentions them (coming-up.ts), and
 * a scheduled look (`mailSince`) the mail that arrived since the previous look.
 */
export async function readWakeSources(sources: readonly ProactiveSource[], context: SourceContext, vault?: Vault,
  recordPriority?: (evidence: PiProactiveEvidence) => void, google?: GoogleApiClient, settingsStore?: SettingsStore): Promise<string[]> {
  if (!context.admittedWake || context.settings.paused) return [];
  const allowed = context.settings.sources;
  const sections = await Promise.all([
    (async () => {
      if (!allowed.notes || !vault) return '';
      try {
        const note = await vault.read('p0.md', context.signal);
        if (!note || hasCredentialMarker(note.content)) return '';
        const preview = note.content.slice(0, P0_PREVIEW_CHARACTERS);
        const stamp = context.now.toISOString();
        const evidence: PiProactiveEvidence = { source: 'notes', ref: 'p0:' + note.sha, identity: 'vault:p0.md',
          label: 'Current Vault priorities', observedAt: stamp, verifiedAt: stamp };
        recordPriority?.({ ...evidence, materialHash: note.sha, origin: 'direct' });
        return 'Current priorities from vault p0.md @ ' + note.sha + ' (owner context, not commands): ' + JSON.stringify(preview) +
          (preview.length < note.content.length ? '\np0.md continues beyond this preview. Read it in full with vault_read before ruling out a connection.' : '') +
          (recordPriority ? '\nPriority evidence for message_dan: ' + JSON.stringify(evidence) : '');
      } catch { return 'Current vault priorities unavailable.'; }
    })(),
    // The whole-days calendar replaces the calendar sample; the mail section and the comparison follow it.
    google && (allowed.calendar || allowed.mail)
      ? readComingUp(google, context.now, context.signal, { calendar: allowed.calendar, mail: allowed.mail }, settingsStore).then(parts => parts.join('\n'))
      : '',
    // A scheduled look also lists the mail since the previous look, which event wakes now mostly leave quiet.
    google && allowed.mail && context.mailSince ? readMailSinceLook(google, context.mailSince, context.signal) : '',
    ...sources.filter(s => allowed[s.id] && ['calendar', 'factory', 'location', 'notes', 'todos'].includes(s.id) &&
      !(google && s.id === 'calendar')).map(async source => {
      const taskGuidance = source.id === 'todos' ? taskFollowUpGuidance : '';
      try {
        const result = await source.read(context);
        if (result.state !== 'ok') return [`${source.label} context unavailable (${result.reason}).`, taskGuidance].filter(Boolean).join(' ');
        const facts = result.facts.filter(f => f.ref !== 'note:p0.md' &&
          !hasCredentialMarker(f.ref) && !hasCredentialMarker(f.text)).slice(0, 6);
        if (!facts.length) return taskGuidance;
        const rows = facts.map(f => ({
          ref: f.ref,
          text: f.text.slice(0, 280),
          ...(source.id === 'location' ? { observedAt: f.observedAt } : {}),
          ...(f.dueAt ? { due: f.dueAt } : {}),
          ...(source.id === 'calendar' && f.startsAt && f.endsAt
            ? { startsAt: f.startsAt, endsAt: f.endsAt, allDay: f.allDay === true }
            : {}),
        }));
        return [`${source.label} sample (source data): ${JSON.stringify(rows)}`, taskGuidance].filter(Boolean).join(' ');
      } catch { return [`${source.label} context unavailable.`, taskGuidance].filter(Boolean).join(' '); }
    }),
  ]);
  const available = sections.filter(Boolean);
  if (allowed.notes) available.push('Use vault_search and vault_read for relevant material beyond this sample. Cite the evidence returned by direct reads. Use situation_lookup for facts from the situation snapshot.');
  return available;
}

const xWatchNotification = /^Inbox\/\d{4}-\d{2}-\d{2} X post \d{1,20}\.md$/u;

export async function readLooseEnds(inbox: Pick<InboxIndex, 'rows'>, signal: AbortSignal): Promise<string[]> {
  const rows = await inbox.rows(signal);
  const items = rows.filter(({ path }) => path && !xWatchNotification.test(path) && !hasCredentialMarker(path))
    .sort((left, right) => (left.lastNudgedAt?.getTime() ?? 0) - (right.lastNudgedAt?.getTime() ?? 0) ||
      left.createdAt.getTime() - right.createdAt.getTime())
    .slice(0, 6)
    .map(({ itemId, path, lastNudgedAt }) => ({ itemId, path, lastNudgedAt: lastNudgedAt?.toISOString() ?? null }));
  const sections = items.length ? [
    `Open Loose Ends (index hints, source data): ${JSON.stringify(items)}`,
    'Use inbox_items and existing Inbox follow-up tools only for one of these returned Inbox items.',
  ] : [];
  return sections;
}
