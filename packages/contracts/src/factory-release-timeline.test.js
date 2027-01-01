import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The backend's release-timeline test generates this file from the server's builder; clients decode it.
const { list, point, now } = JSON.parse(readFileSync(new URL('./factory-release-timeline.fixtures.json', import.meta.url), 'utf8'));
const rows = new Map(list.days.flatMap((day) => day.points).map((row) => [row.id, row]));
const changes = [list.now.changes, list.today.changes, ...list.days.map((day) => day.changes),
  ...[...rows.values()].map((row) => row.changes), point.changes, now.changes].filter(Boolean);

test('release timeline fixture: every change adds up and unobserved releases carry no numbers', () => {
  for (const change of changes) {
    for (const group of Object.values(change.groups)) assert.equal(group.before + group.addedCount - group.removedCount, group.after);
  }
  for (const row of rows.values()) {
    if (row.observation !== 'observed') assert.deepEqual([row.counts, row.changes, row.observedAt], [null, null, null]);
  }
});

test('release timeline fixture: items link to the releases that carried them', () => {
  const items = [...point.items, ...now.items];
  assert.ok(items.some((item) => item.builds.length > 0), 'a TestFlight build association');
  for (const item of items) {
    for (const build of item.builds) assert.equal(rows.get(build.pointId)?.kind, 'testflight');
    for (const server of item.servers) assert.equal(rows.get(server.pointId)?.kind, 'server');
  }
  assert.deepEqual(point.point.counts, rows.get(point.point.id).counts);
  assert.equal(now.now.id, list.now.id);
  assert.equal(point.now, null);
  assert.equal(now.point, null);
});
