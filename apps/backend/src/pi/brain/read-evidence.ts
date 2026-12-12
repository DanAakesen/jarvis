import { createHash } from 'node:crypto';
import { activationEvidence } from './wake.js';
import type { PiBrainRun } from '../turns.js';
import type { PiProactiveEvidence } from '../store.js';

const maxReadsPerRecord = 4;

/** Issue citations for records read directly during a wake, including mail outside the recent situation sample. */
export function withWakeReadEvidence(brain: PiBrainRun, tool: string, value: unknown, now: Date): unknown {
  // This hook runs only after a successful read through MCP. Discovery or an attempted call grants no citations.
  if (tool === 'pi_waiting_releases' && brain.waitingReleases && !brain.returnedReleaseIds) {
    const rows = (value as { releases?: unknown } | null)?.releases;
    if (Array.isArray(rows)) {
      const shown = brain.waitingReleases.filter(event => rows.some(row => row?.id === event.id));
      (brain.evidence ??= []).push(...activationEvidence(shown));
      brain.returnedReleaseIds = shown.map(event => event.id);
    }
    return value;
  }
  if (!['mail_search', 'calendar_list_events', 'vault_read', 'search_web'].includes(tool) || !value || typeof value !== 'object') return value;
  const result = value as Record<string, unknown>;
  const verifiedAt = now.toISOString();
  function cite(row: Record<string, unknown>, source: string, ref: string, label: string, observedAt: string) {
    const receipt: PiProactiveEvidence = { source, ref, identity: ref, label, observedAt, verifiedAt };
    const existing = (brain.evidence ??= []);
    const evidence = { ...receipt, origin: 'direct' as const };
    // A later read of the same record must not void the tuple an earlier read handed the model: keep both, up to a few per record.
    const reads = existing.filter(entry => entry.origin === 'direct' && entry.source === source && entry.ref === ref);
    const repeat = reads.some(entry => entry.verifiedAt === verifiedAt && entry.observedAt === observedAt);
    if (!repeat) {
      existing.push(evidence);
      for (const stale of reads.slice(0, Math.max(0, reads.length + 1 - maxReadsPerRecord))) existing.splice(existing.indexOf(stale), 1);
    }
    return { ...row, evidence: receipt };
  }
  if (tool === 'vault_read') {
    if (typeof result.sha !== 'string' || typeof result.path !== 'string' || typeof result.content !== 'string') return value;
    const ref = 'vault-revision:' + createHash('sha256').update(result.path + '\n' + result.sha).digest('hex');
    return cite(result, 'notes', ref, 'Vault note revision', verifiedAt);
  }
  if (tool === 'search_web') {
    if (!Array.isArray(result.results)) return value;
    return { ...result, results: result.results.map((row: Record<string, unknown>) => {
      if (typeof row?.url !== 'string' || !/^https?:\/\//iu.test(row.url)) return row;
      const ref = 'web-source:' + createHash('sha256').update(row.url).digest('hex');
      return cite(row, 'news', ref, 'Web search result', verifiedAt);
    }) };
  }
  const mail = tool === 'mail_search';
  const attach = (item: unknown) => {
    if (!item || typeof item !== 'object') return item;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || !row.id || row.id.length > 1024) return item;
    const id = /^[\w-]{1,120}$/u.test(row.id) ? row.id : createHash('sha256').update(row.id).digest('hex');
    if (!mail) return cite(row, 'calendar', 'calendar-event:' + id, 'Primary calendar event', verifiedAt);
    if (typeof row.receivedDateTime !== 'string' || !Number.isFinite(Date.parse(row.receivedDateTime))) return item;
    return cite(row, 'mail', 'gmail-message:' + id, 'Gmail message', row.receivedDateTime);
  };
  if (!mail && result.event) return { ...result, event: attach(result.event) };
  const key = mail ? 'messages' : 'events';
  return Array.isArray(result[key]) ? { ...result, [key]: result[key].map(attach) } : value;
}
