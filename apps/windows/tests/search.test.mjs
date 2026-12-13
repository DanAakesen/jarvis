import test from "node:test";
import assert from "node:assert/strict";
import { fitView, flyTarget, layoutBrain, rankMatches } from "../src/search/brain-layout.mjs";

const notes = [];
for (const [folder, count] of [["Work", 40], ["Personal", 22], ["", 5], ["Health", 1]]) for (let i = 0; i < count; i++) {
  notes.push({ id: folder + "-" + i, path: (folder || "root") + "/" + i + ".md", title: (folder || "Loose") + " note " + i, folder, directory: folder, degree: i % 7 });
}
const edges = notes.slice(1).map((note, i) => ({ source: notes[i].id, target: note.id, type: "link" })).concat([{ source: "Work-0", target: "Work-1", type: "link" }, { source: "Work-0", target: "missing", type: "link" }]);
const tasks = [{ id: "a", title: "Book the van", noteId: "Work-3" }, { id: "b", title: "Order boxes", noteId: "Work-3" }, { id: "c", title: "No home", noteId: "nowhere" }];
const brain = layoutBrain(notes, edges, tasks);

test("Search layout keeps every note inside its folder and folders apart", () => {
  assert.equal(brain.folders.length, 4);
  assert.equal(brain.folders[0].name, "Work");
  assert.equal(brain.folders.find(folder => folder.count === 5).name, "Vault");
  for (const node of brain.nodes.filter(node => node.kind === "note")) {
    const folder = brain.folders[node.folder];
    assert.ok(Math.hypot(node.x - folder.x, node.y - folder.y) <= folder.r, node.id);
  }
  brain.folders.forEach((a, i) => brain.folders.slice(i + 1).forEach(b => assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > a.r + b.r)));
});

test("Search layout is the same every time and drops duplicate and dangling links", () => {
  const again = layoutBrain(notes, edges, tasks);
  assert.deepEqual(again.nodes.map(node => [node.id, node.x, node.y]), brain.nodes.map(node => [node.id, node.x, node.y]));
  assert.equal(brain.counts.links, notes.length - 1);
  assert.deepEqual(brain.counts, { notes: 68, tasks: 2, links: 67 });
});

test("Search places a task beside its note and leaves out a task without one", () => {
  const home = brain.nodes[brain.index.get("Work-3")], task = brain.nodes[brain.index.get("task:a")];
  assert.equal(task.kind, "task");
  assert.ok(Math.hypot(task.x - home.x, task.y - home.y) < home.r + 14);
  assert.equal(brain.index.has("task:c"), false);
  assert.ok(home.links.includes(brain.index.get("task:b")));
});

test("Search flies to the best match, closer than the whole view, and keeps it clear of the side panels", () => {
  const view = { w: 1200, h: 700, left: 310, right: 310 };
  const ranked = rankMatches(brain, ["Personal-4", "task:a", "Work-3", "Work-3", "gone"], "work note 3");
  assert.equal(brain.nodes[ranked[0]].id, "Work-3");
  assert.equal(ranked.length, 3);
  const whole = fitView(brain, view), target = flyTarget(brain, ranked, view), best = brain.nodes[ranked[0]];
  assert.ok(target.zoom > whole.zoom && target.zoom <= whole.zoom * 2.4 + 1e-9);
  const screenX = (best.x - target.x) * target.zoom + view.w / 2;
  assert.ok(screenX > view.left && screenX < view.w - view.right);
  assert.deepEqual(flyTarget(brain, [], view), whole);
});
