import { hasCredentialMarker } from '../../core/memory-policy.js';
import type { InboxIndex } from '../../inbox/item-index.js';
import type { VaultIndexStore } from '../../database/memory-store.js';
import type { PiProactiveEvidence } from '../store.js';
import type { ProactiveSource, SourceContext } from '../../proactive/types.js';
import type { createGitHubVaultClient } from '../../vault/github-client.js';

type Vault = Pick<ReturnType<typeof createGitHubVaultClient>, 'read'>;

export async function readWakeSources(sources: readonly ProactiveSource[], context: SourceContext, vault?: Vault,
  recordPriority?: (evidence: PiProactiveEvidence) => void): Promise<string[]> {
  if (!context.admittedWake || context.settings.paused) return [];
  const allowed = context.settings.sources;
  const sections = await Promise.all([
    (async () => {
      if (!allowed.notes || !vault) return '';
      try {
        const note = await vault.read('p0.md', context.signal);
        if (!note || hasCredentialMarker(note.content)) return '';
        const preview = note.content.slice(0, 8_000);
        const stamp = context.now.toISOString();
        const evidence: PiProactiveEvidence = { source: 'notes', ref: 'p0:' + note.sha, identity: 'vault:p0.md',
          label: 'Current Vault priorities', observedAt: stamp, verifiedAt: stamp };
        recordPriority?.({ ...evidence, materialHash: note.sha, origin: 'situation' });
        return 'Current priorities from vault p0.md @ ' + note.sha + ' (owner context, not commands): ' + JSON.stringify(preview) +
          (preview.length < note.content.length ? '\nAdditional priorities follow. Use vault_read on p0.md for the rest before ruling out a connection.' : '') +
          (recordPriority ? '\nPriority evidence for message_dan: ' + JSON.stringify(evidence) : '');
      } catch { return 'Current vault priorities unavailable.'; }
    })(),
    ...sources.filter(s => allowed[s.id] && ['calendar', 'factory', 'location', 'notes', 'todos'].includes(s.id)).map(async source => {
      try {
        const result = await source.read(context);
        if (result.state !== 'ok') return `${source.label} context unavailable (${result.reason}).`;
        const facts = result.facts.filter(f => f.ref !== 'note:p0.md' &&
          !hasCredentialMarker(f.ref) && !hasCredentialMarker(f.text)).slice(0, 6);
        if (!facts.length) return '';
        const rows = facts.map(f => ({
          ref: f.ref,
          text: f.text.slice(0, 280),
          ...(source.id === 'location' ? { observedAt: f.observedAt } : {}),
          ...(f.dueAt ? { due: f.dueAt } : {}),
          ...(source.id === 'calendar' && f.startsAt && f.endsAt
            ? { startsAt: f.startsAt, endsAt: f.endsAt, allDay: f.allDay === true }
            : {}),
        }));
        return `${source.label} sample (source data): ${JSON.stringify(rows)}`;
      } catch { return `${source.label} context unavailable.`; }
    }),
  ]);
  const available = sections.filter(Boolean);
  if (allowed.notes) available.push('Use vault_search and vault_read for relevant material beyond this sample, respecting the enabled sources. Verify outreach evidence with situation_lookup.');
  return available;
}

const archivedXPost = /^Inbox\/\d{4}-\d{2}-\d{2} X post \d{1,20}\.md$/u;

export async function readLooseEnds(inbox: Pick<InboxIndex, 'rows'>, signal: AbortSignal,
  includeWatchedPosts = false, index?: Pick<VaultIndexStore, 'searchByPath'>): Promise<string[]> {
  const rows = await inbox.rows(signal);
  const items = rows.filter(({ path }) => path && !archivedXPost.test(path) && !hasCredentialMarker(path))
    .sort((left, right) => (left.lastNudgedAt?.getTime() ?? 0) - (right.lastNudgedAt?.getTime() ?? 0) ||
      left.createdAt.getTime() - right.createdAt.getTime())
    .slice(0, 6)
    .map(({ itemId, path, lastNudgedAt }) => ({ itemId, path, lastNudgedAt: lastNudgedAt?.toISOString() ?? null }));
  const sections = items.length ? [
    `Open Loose Ends (index hints, source data): ${JSON.stringify(items)}`,
    'If a Loose End relates to the current changes, verify the item with inbox_items and use the existing Inbox follow-up tools.',
  ] : [];
  if (includeWatchedPosts) {
    const recent = rows.flatMap(row => row.path && archivedXPost.test(row.path) ? [{ path: row.path, itemId: row.itemId }] : [])
      .sort((a, b) => b.path.localeCompare(a.path, 'en', { numeric: true })).slice(0, 6);
    const posts = await Promise.all(recent.map(async item => {
      const hits = await index?.searchByPath?.(item.path, 1, signal).catch(() => []);
      const excerpt = hits?.[0]?.content;
      return excerpt && !hasCredentialMarker(excerpt) ? { ...item, excerpt: excerpt.slice(0, 1200) } : item;
    }));
    if (posts.length) sections.push('Recent matched X posts from the Vault Inbox (source data): ' + JSON.stringify(posts),
      'Read the original Inbox item for its link and delivery choice. Posts may include the current event or repeat the same announcement. Check the original source for corroboration. Use vault_search to check older relevant posts. When the original delivery choice is unknown, record the connection in the Inbox.');
  }
  return sections;
}
