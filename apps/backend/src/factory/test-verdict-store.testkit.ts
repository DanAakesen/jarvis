/** In-memory TestVerdictStore with the SQL store's rules, for tests. */
import { randomUUID } from 'node:crypto';
import type { StoredTestVerdict, TestVerdictStore } from './test-verdict-store.js';

type Saved = StoredTestVerdict & { leasedUntil: number; leaseOwner: string | null; completedAt: number; superseded: boolean };

export function createMemoryTestVerdictStore(now: () => number = Date.now) {
  const rows = new Map<string, Saved>();
  const pendingRow = (requestId: string) => {
    const row = rows.get(requestId);
    return row?.status === 'pending' ? row : undefined;
  };
  const owned = (requestId: string, owner: string) => {
    const row = pendingRow(requestId);
    return row?.leaseOwner === owner && row.leasedUntil >= now() ? row : undefined;
  };
  const free = (row: Saved) => row.leasedUntil === 0 || row.leasedUntil < now();
  const sameIssue = (mine: Saved) => [...rows.values()]
    .filter((row) => row.projectId === mine.projectId && row.issue === mine.issue && row.status !== 'rejected');
  const newer = (mine: Saved) => sameIssue(mine)
    .some((row) => row.requestId !== mine.requestId && row.createdAt >= mine.createdAt);
  const ended = { leasedUntil: 0, leaseOwner: null } as const;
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
        ...record, status: 'pending', attempts: 0, createdAt: now(), ...ended, completedAt: 0, superseded: false,
      });
      return 'claimed';
    },
    async refuse(record) {
      if (!rows.has(record.requestId)) {
        rows.set(record.requestId, {
          ...record, reasons: [], note: null, build: null, asked: null, status: 'rejected', attempts: 0, createdAt: now(), ...ended,
          completedAt: 0, superseded: false,
        });
      }
      return { ...rows.get(record.requestId)! };
    },
    async lease(requestId, seconds) {
      const row = pendingRow(requestId);
      if (!row || !free(row)) return 'busy';
      if (newer(row)) return 'superseded';
      if (sameIssue(row).some((other) => other.status === 'pending' && !free(other))) return 'busy';
      const owner = randomUUID();
      rows.set(requestId, { ...row, leaseOwner: owner, leasedUntil: now() + seconds * 1000 });
      return { owner };
    },
    async renew(requestId, owner, seconds) {
      const row = owned(requestId, owner);
      if (!row || newer(row)) return false;
      rows.set(requestId, { ...row, leasedUntil: now() + seconds * 1000 });
      return true;
    },
    async release(requestId, owner) {
      const row = pendingRow(requestId);
      if (row?.leaseOwner === owner) rows.set(requestId, { ...row, ...ended, attempts: row.attempts + 1 });
    },
    async complete(requestId, owner) {
      const row = owned(requestId, owner);
      if (!row || newer(row)) return false;
      rows.set(requestId, { ...row, ...ended, status: 'done', completedAt: now() });
      return true;
    },
    async discard(requestId, owner) {
      return Boolean(owned(requestId, owner)) && rows.delete(requestId);
    },
    async reject(requestId, owner) {
      const row = owned(requestId, owner);
      if (row) rows.set(requestId, { ...row, ...ended, status: 'rejected' });
      return Boolean(row);
    },
    async abandon(requestId) {
      const row = pendingRow(requestId);
      if (!row || !free(row)) return false;
      rows.set(requestId, { ...row, ...ended, status: 'rejected' });
      return true;
    },
    async pending(limit) {
      return [...rows.values()].filter((row) => row.status === 'pending' && free(row) && row.createdAt < now() - 30_000)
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
