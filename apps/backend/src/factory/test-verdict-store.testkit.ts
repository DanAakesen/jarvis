/** In-memory TestVerdictStore with the SQL store's rules, for tests. */
import type { StoredTestVerdict, TestVerdictStore } from './test-verdict-store.js';

type Saved = StoredTestVerdict & { leasedUntil: number; completedAt: number; superseded: boolean };

export function createMemoryTestVerdictStore(now: () => number = Date.now) {
  const rows = new Map<string, Saved>();
  const pendingRow = (requestId: string) => {
    const row = rows.get(requestId);
    return row?.status === 'pending' ? row : undefined;
  };
  const latest = (projectId: string) => {
    const found = new Map<number, { row: Saved; rounds: number }>();
    for (const row of rows.values()) {
      if (row.projectId !== projectId || row.status !== 'done') continue;
      const seen = found.get(row.issue);
      found.set(row.issue, {
        row: !seen || row.completedAt >= seen.row.completedAt ? row : seen.row, rounds: (seen?.rounds ?? 0) + 1,
      });
    }
    return found;
  };
  const store: TestVerdictStore = {
    async get(requestId) { const row = rows.get(requestId); return row ? { ...row } : null; },
    async claim(record) {
      if (rows.has(record.requestId)) return 'duplicate';
      const taken = [...rows.values()].some((row) => row.status !== 'rejected' && row.projectId === record.projectId &&
        row.issue === record.issue && row.revision === record.revision);
      if (taken) return 'conflict';
      rows.set(record.requestId, {
        ...record, status: 'pending', attempts: 0, createdAt: now(), leasedUntil: 0, completedAt: 0, superseded: false,
      });
      return 'claimed';
    },
    async lease(requestId, seconds) {
      const row = pendingRow(requestId);
      if (!row || row.leasedUntil > now()) return false;
      rows.set(requestId, { ...row, leasedUntil: now() + seconds * 1000 });
      return true;
    },
    async release(requestId) {
      const row = pendingRow(requestId);
      if (row) rows.set(requestId, { ...row, leasedUntil: 0, attempts: row.attempts + 1 });
    },
    async complete(requestId) {
      const row = pendingRow(requestId);
      if (row) rows.set(requestId, { ...row, status: 'done', completedAt: now(), leasedUntil: 0 });
    },
    async discard(requestId) { if (rows.get(requestId)?.status !== 'done') rows.delete(requestId); },
    async reject(requestId) {
      const row = pendingRow(requestId);
      if (row) rows.set(requestId, { ...row, status: 'rejected', leasedUntil: 0 });
    },
    async pending(limit) {
      return [...rows.values()].filter((row) => row.status === 'pending' && row.leasedUntil <= now() && row.createdAt < now() - 30_000)
        .sort((left, right) => left.createdAt - right.createdAt).slice(0, limit);
    },
    async current(projectId) {
      return new Map([...latest(projectId)].map(([issue, { row, rounds }]) =>
        [issue, { verdict: row.superseded ? null : row.verdict, rounds, completedAt: row.completedAt, revision: row.revision }]));
    },
    async supersede(projectId, issue) {
      for (const [id, row] of rows) {
        if (row.projectId === projectId && row.issue === issue && row.status === 'done') rows.set(id, { ...row, superseded: true });
      }
    },
    async feedback(projectId, issues) {
      return new Map([...latest(projectId)]
        .filter(([issue, { row }]) => issues.includes(issue) && row.verdict === 'failed' && !row.superseded)
        .map(([issue, { row }]) => [issue, { reasons: [...row.reasons], ...(row.note ? { note: row.note } : {}) }]));
    },
  };
  return { store, rows };
}
