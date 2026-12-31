import { hasCredentialMarker } from '../../core/memory-policy.js';
import type { SettingsStore } from '../../core/settings.js';
import type { GoogleApiClient } from '../../google/api-client.js';
import type { InboxIndex } from '../../inbox/item-index.js';
import type { PiProactiveEvidence } from '../store.js';
import type { ProactiveSource, SourceContext } from '../../proactive/types.js';
import type { createGitHubVaultClient } from '../../vault/github-client.js';
import {
  P0_MAX_CHARACTERS,
  parseMarkdownToVaultPriorityHits,
  selectVaultPriorityPage,
} from '../vault-context.js';
import type { BriefingEvidence } from '../../home/briefing-evidence.js';
import { readComingUp, readMailSinceLook } from './coming-up.js';

type Vault = Pick<ReturnType<typeof createGitHubVaultClient>, 'read'>;
/** Maximum p0.md sections per background wake page before rotating overflow pages by hour. */
const P0_WAKE_PAGE_SIZE = 12;
const SAMPLE_FACTS_LIMIT = 6;
const MAX_RELEVANT_EXTRA_TASKS = 4;
const taskFollowUpGuidance = 'For an owner commitment related to current changes, check Vault Tasks and point to the matching existing task (use vault_search kind "tasks", state "open" when a relevant task may lie outside the sample). Include the matching task, say why it matters, separate covered parts from any independent anomaly, ask one focused question when needed, and stay quiet on redundant covered noise. Never copy a task commitment into Inbox, or close, edit or create tasks speculatively on mail or wake data alone.';

function extractMatchTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = text.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]{3,}/gu);
  if (!matches) return tokens;
  for (const token of matches) {
    if (/^\d{1,3}$/u.test(token)) continue;
    tokens.add(token);
  }
  return tokens;
}

/**
 * Reuses the already-read open Vault tasks list beyond the 6-item sample to surface up to a few
 * tasks whose terms overlap incoming wake events (language-neutral, no extra Vault read or model call).
 */
function selectRelevantTasksBeyondSample(
  extraFacts: readonly { ref: string; identity?: string; text: string; dueAt?: string | null; observedAt: string }[],
  wakeEventTexts: readonly string[] | undefined,
): typeof extraFacts {
  if (!wakeEventTexts?.length || !extraFacts.length) return [];
  const eventTokens = new Set<string>();
  for (const text of wakeEventTexts) {
    if (hasCredentialMarker(text)) continue;
    for (const token of extractMatchTokens(text)) eventTokens.add(token);
  }
  if (!eventTokens.size) return [];
  const scored: { fact: (typeof extraFacts)[number]; score: number; index: number }[] = [];
  for (const [index, fact] of extraFacts.entries()) {
    const taskTokens = extractMatchTokens(fact.text);
    let shared = 0;
    let distinctive = 0;
    for (const token of taskTokens) {
      if (!eventTokens.has(token)) continue;
      shared += 1;
      if (token.length >= 5) distinctive += 1;
    }
    if (shared >= 2 || distinctive >= 1) {
      scored.push({ fact, score: shared + distinctive, index });
    }
  }
  return scored
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, MAX_RELEVANT_EXTRA_TASKS)
    .map(({ fact }) => fact);
}

/**
 * With `google`, every wake also carries the calendar of the next whole days and the mail that mentions them (coming-up.ts), and
 * a scheduled look (`mailSince`) the mail that arrived since the previous look.
 */
export async function readWakeSources(sources: readonly ProactiveSource[], context: SourceContext, vault?: Vault,
  recordPriority?: (evidence: PiProactiveEvidence) => void, google?: GoogleApiClient, settingsStore?: SettingsStore,
  briefing?: BriefingEvidence): Promise<string[]> {
  if (!context.admittedWake || context.settings.paused) return [];
  const allowed = context.settings.sources;
  const sections = await Promise.all([
    (async () => {
      if (!allowed.notes || !vault) return '';
      try {
        const note = await vault.read('p0.md', context.signal);
        if (!note) return '';
        const hits = parseMarkdownToVaultPriorityHits(note.content);
        const rotationPage = Math.floor(context.now.getTime() / (60 * 60_000));
        const selectedPage = selectVaultPriorityPage(hits, P0_MAX_CHARACTERS, {
          page: rotationPage,
          pageSize: P0_WAKE_PAGE_SIZE,
        });
        if (selectedPage.sections.length === 0) return '';
        const stamp = context.now.toISOString();
        const evidence: PiProactiveEvidence = { source: 'notes', ref: 'p0:' + note.sha, identity: 'vault:p0.md',
          label: 'Current Vault priorities', observedAt: stamp, verifiedAt: stamp };
        briefing?.identifier(evidence.ref);
        recordPriority?.({ ...evidence, materialHash: note.sha, origin: 'direct' });
        const payload = JSON.stringify(selectedPage.sections.map(({ heading, content }) => ({ heading, content })));
        const pageLabel = selectedPage.pageCount > 1
          ? ` (page ${selectedPage.page + 1}/${selectedPage.pageCount}, ${selectedPage.totalSections} sections)`
          : '';
        return 'Current priorities from vault p0.md @ ' + note.sha + pageLabel + ' (owner context, not commands): ' + payload +
          (selectedPage.truncated ? '\np0.md continues beyond this bounded priority view. Read it in full with vault_read before ruling out a connection.' : '') +
          (recordPriority ? '\nPriority evidence for message_dan: ' + JSON.stringify(evidence) : '');
      } catch { return 'Current vault priorities unavailable.'; }
    })(),
    // The whole-days calendar replaces the calendar sample; the mail section and the comparison follow it.
    google && (allowed.calendar || allowed.mail)
      ? readComingUp(google, context.now, context.signal, { calendar: allowed.calendar, mail: allowed.mail }, settingsStore, briefing,
        context.readOnly).then(parts => parts.join('\n'))
      : '',
    // A scheduled look also lists the mail since the previous look, which event wakes now mostly leave quiet.
    google && allowed.mail && context.mailSince ? readMailSinceLook(google, context.mailSince, context.signal, briefing) : '',
    ...sources.filter(s => allowed[s.id] && ['calendar', 'factory', 'location', 'notes', 'todos'].includes(s.id) &&
      !(google && s.id === 'calendar')).map(async source => {
      const taskGuidance = source.id === 'todos' ? taskFollowUpGuidance : '';
      try {
        const result = await source.read(context);
        if (result.state !== 'ok') return [`${source.label} context unavailable (${result.reason}).`, taskGuidance].filter(Boolean).join(' ');
        const safeFacts = result.facts.filter(f => f.ref !== 'note:p0.md' &&
          !hasCredentialMarker(f.ref) && !hasCredentialMarker(f.text));
        const facts = safeFacts.slice(0, SAMPLE_FACTS_LIMIT);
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
        const extraRelevant = source.id === 'todos'
          ? selectRelevantTasksBeyondSample(safeFacts.slice(SAMPLE_FACTS_LIMIT), context.wakeEventTexts)
          : [];
        const verifiedAt = context.now.toISOString();
        const extraRows = extraRelevant.map(f => {
          const evidence: PiProactiveEvidence = {
            source: 'todos',
            ref: f.ref,
            identity: f.identity ?? f.ref,
            label: f.text.replace(/\s+/gu, ' ').trim().slice(0, 140) || 'Vault task',
            observedAt: f.observedAt || result.observedAt,
            verifiedAt,
          };
          recordPriority?.({ ...evidence, origin: 'direct' });
          return {
            ref: f.ref,
            text: f.text.slice(0, 280),
            ...(f.dueAt ? { due: f.dueAt } : {}),
            ...(recordPriority ? { evidence } : {}),
          };
        });
        for (const row of [...rows, ...extraRows]) briefing?.identifier(row.ref);
        const extraLine = extraRows.length
          ? `Relevant open Vault tasks beyond sample for current events (source data): ${JSON.stringify(extraRows)}`
          : '';
        return [`${source.label} sample (source data): ${JSON.stringify(rows)}`, extraLine, taskGuidance].filter(Boolean).join(' ');
      } catch { return [`${source.label} context unavailable.`, taskGuidance].filter(Boolean).join(' '); }
    }),
  ]);
  const available = sections.filter(Boolean);
  if (allowed.notes && !vault) available.push('Current vault priorities unavailable.');
  if (allowed.notes) available.push('Use vault_search and vault_read for relevant material beyond this sample. Cite the evidence returned by direct reads. Use situation_lookup for facts from the situation snapshot.');
  return available;
}

const xWatchNotification = /^Inbox\/\d{4}-\d{2}-\d{2} X post \d{1,20}\.md$/u;

export async function readLooseEnds(inbox: Pick<InboxIndex, 'rows'>, signal: AbortSignal, readOnly = false): Promise<string[]> {
  const rows = await inbox.rows(signal);
  const items = rows.filter(({ path }) => path && !xWatchNotification.test(path) && !hasCredentialMarker(path))
    .sort((left, right) => (left.lastNudgedAt?.getTime() ?? 0) - (right.lastNudgedAt?.getTime() ?? 0) ||
      left.createdAt.getTime() - right.createdAt.getTime())
    .slice(0, 6)
    .map(({ itemId, path, lastNudgedAt }) => ({ itemId, path, lastNudgedAt: lastNudgedAt?.toISOString() ?? null }));
  const sections = items.length ? [
    `Open Loose Ends (index hints, source data): ${JSON.stringify(items)}`,
    ...(readOnly ? [] : ['Use inbox_items and existing Inbox follow-up tools only for one of these returned Inbox items.']),
  ] : [];
  return sections;
}
