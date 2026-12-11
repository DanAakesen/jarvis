// The layout of the second brain on Search: where each folder, note and task sits, and where the view flies to.
// Pure functions, computed once per vault snapshot, so the picture is the same every time and can be tested.

/**
 * @typedef {{id:string,path:string,title:string,folder:string,directory:string,degree:number}} NoteIn
 * @typedef {{id:string,title:string,noteId:string}} TaskIn
 * @typedef {{id:string,kind:"note"|"task",title:string,detail:string,path:string,directory:string,folder:number,x:number,y:number,r:number,hub:boolean,links:number[]}} BrainNode
 * @typedef {{name:string,x:number,y:number,r:number,count:number}} BrainFolder
 * @typedef {{a:number,b:number,kind:string}} BrainLink
 * @typedef {{nodes:BrainNode[],folders:BrainFolder[],links:BrainLink[],index:Map<string,number>,bounds:{x:number,y:number,w:number,h:number},counts:{notes:number,tasks:number,links:number}}} Brain
 */

const golden = 2.399963229728653;

/** @param {NoteIn[]} notes @param {{source:string,target:string,type:string}[]} edges @param {TaskIn[]} tasks @returns {Brain} */
export function layoutBrain(notes, edges, tasks) {
  /** @type {Map<string,NoteIn[]>} */
  const groups = new Map();
  for (const note of notes) {
    const name = note.folder || "Vault";
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(note);
  }
  const names = [...groups.keys()].sort((a, b) => groups.get(b).length - groups.get(a).length || a.localeCompare(b));
  /** @type {BrainFolder[]} */
  const folders = [];
  // Each folder is first laid out around its own origin, in a disc sized by its note count.
  for (const name of names) {
    const count = groups.get(name).length;
    folders.push({ name, x: 0, y: 0, r: 30 + 13 * Math.sqrt(count), count });
  }
  /** @type {BrainNode[]} */
  const nodes = [];
  /** @type {Map<string,number>} */
  const index = new Map();
  folders.forEach((folder, f) => {
    const group = groups.get(folder.name).slice().sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id));
    group.forEach((note, k) => {
      const reach = (folder.r - 12) * Math.sqrt(k / Math.max(1, group.length)), angle = k * golden + f;
      index.set(note.id, nodes.length);
      nodes.push({ id: note.id, kind: "note", title: note.title, detail: note.directory || "Vault", path: note.path, directory: note.directory, folder: f,
        x: folder.x + Math.cos(angle) * reach, y: folder.y + Math.sin(angle) * reach,
        r: k === 0 && group.length > 3 ? 5.5 : 2 + Math.min(3, Math.sqrt(Math.max(0, note.degree)) * 0.55), hub: k === 0 && group.length > 3, links: [] });
    });
  });
  /** @type {BrainLink[]} */
  const links = [];
  const seen = new Set();
  for (const edge of edges) {
    const a = index.get(edge.source), b = index.get(edge.target);
    if (a === undefined || b === undefined || a === b) continue;
    const key = a < b ? a + ":" + b : b + ":" + a;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ a, b, kind: edge.type });
    nodes[a].links.push(b); nodes[b].links.push(a);
  }
  // A force layout inside each folder, run once: every pair of notes pushes apart, a link pulls its two notes together,
  // and all lean towards the middle. The step shrinks each round, so it settles; the start is fixed, so the result is too.
  let from = 0;
  for (const folder of folders) {
    const to = from + folder.count, n = folder.count, ideal = 26;
    const inside = links.filter(link => link.a >= from && link.a < to && link.b >= from && link.b < to);
    const rounds = Math.max(24, Math.min(320, Math.floor(4e6 / (n * n + 1))));
    const mx = new Float64Array(n), my = new Float64Array(n);
    for (let round = 0; round < rounds && n > 1; round++) {
      const heat = ideal * 1.5 * (1 - round / rounds) + 0.3;
      mx.fill(0); my.fill(0);
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const a = nodes[from + i], b = nodes[from + j], dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy || 0.01, push = ideal * ideal / d2;
        mx[i] += dx * push; my[i] += dy * push; mx[j] -= dx * push; my[j] -= dy * push;
      }
      for (const link of inside) {
        const a = nodes[link.a], b = nodes[link.b], dx = a.x - b.x, dy = a.y - b.y, pull = Math.hypot(dx, dy) / ideal * 0.42 / Math.sqrt(Math.max(1, Math.min(a.links.length, b.links.length)));
        mx[link.a - from] -= dx * pull; my[link.a - from] -= dy * pull; mx[link.b - from] += dx * pull; my[link.b - from] += dy * pull;
      }
      for (let i = 0; i < n; i++) {
        const node = nodes[from + i];
        mx[i] -= node.x * 0.75; my[i] -= node.y * 0.75;
        const length = Math.hypot(mx[i], my[i]) || 1, step = Math.min(length, heat);
        node.x += mx[i] / length * step; node.y += my[i] / length * step;
      }
    }
    // No two notes overlap.
    for (let pass = 0; pass < 12; pass++) for (let i = from; i < to; i++) for (let j = i + 1; j < to; j++) {
      const a = nodes[i], b = nodes[j], dx = b.x - a.x, dy = b.y - a.y, gap = a.r + b.r + 5, distance = Math.hypot(dx, dy) || 0.01;
      if (distance >= gap) continue;
      const push = (gap - distance) / distance / 2;
      a.x -= dx * push; a.y -= dy * push; b.x += dx * push; b.y += dy * push;
    }
    from = to;
  }
  // Each folder disc then shrinks to the notes it holds, and the discs are packed outward from the largest along a spiral.
  let first = 0;
  /** @type {BrainFolder[]} */
  const placed = [];
  for (const folder of folders) {
    const group = nodes.slice(first, first + folder.count);
    first += folder.count;
    const cx = group.reduce((sum, node) => sum + node.x, 0) / group.length, cy = group.reduce((sum, node) => sum + node.y, 0) / group.length;
    const r = Math.max(34, ...group.map(node => Math.hypot(node.x - cx, node.y - cy) + node.r + 26));
    let x = 0, y = 0;
    for (let step = 0; placed.length && step < 4000; step++) {
      const angle = step * 0.31, reach = 6 + step * 2.2;
      x = Math.cos(angle) * reach * 1.25; y = Math.sin(angle) * reach;
      if (placed.every(other => Math.hypot(other.x - x, other.y - y) > other.r + r + 30)) break;
    }
    for (const node of group) { node.x += x - cx; node.y += y - cy; }
    folder.x = x; folder.y = y; folder.r = r;
    placed.push(folder);
  }
  // A task sits beside the note it lives in.
  const perNote = new Map();
  let taskCount = 0;
  for (const task of tasks) {
    const home = index.get(task.noteId);
    if (home === undefined || index.has("task:" + task.id)) continue;
    const k = perNote.get(home) ?? 0, note = nodes[home];
    perNote.set(home, k + 1);
    const angle = k * golden + home, reach = note.r + 7 + Math.floor(k / 6) * 5;
    index.set("task:" + task.id, nodes.length);
    links.push({ a: home, b: nodes.length, kind: "task" });
    note.links.push(nodes.length);
    nodes.push({ id: "task:" + task.id, kind: "task", title: task.title, detail: "in " + note.title, path: task.noteId, directory: note.directory, folder: note.folder,
      x: note.x + Math.cos(angle) * reach, y: note.y + Math.sin(angle) * reach, r: 2.2, hub: false, links: [home] });
    taskCount++;
  }
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const folder of folders) {
    left = Math.min(left, folder.x - folder.r); right = Math.max(right, folder.x + folder.r);
    top = Math.min(top, folder.y - folder.r - 18); bottom = Math.max(bottom, folder.y + folder.r);
  }
  if (!folders.length) { left = top = -100; right = bottom = 100; }
  return { nodes, folders, links, index, bounds: { x: left, y: top, w: right - left, h: bottom - top }, counts: { notes: notes.length, tasks: taskCount, links: links.length - taskCount } };
}

/** The view that shows the whole brain inside a free area of the canvas.
 *  @param {Brain} brain @param {{w:number,h:number,left?:number,right?:number,top?:number,bottom?:number}} view */
export function fitView(brain, view) {
  const left = view.left ?? 0, right = view.right ?? 0, top = view.top ?? 0, bottom = view.bottom ?? 0;
  const w = Math.max(80, view.w - left - right), h = Math.max(80, view.h - top - bottom), b = brain.bounds;
  const zoom = Math.max(0.05, Math.min(w / (b.w + 40), h / (b.h + 40), 3));
  return { x: b.x + b.w / 2 - (left - right) / 2 / zoom, y: b.y + b.h / 2 - (top - bottom) / 2 / zoom, zoom };
}

/** Where the view flies for a set of matches: to the best match and the matches near it, about 2.4 times closer.
 *  No node moves; a match left outside gets an edge pointer.
 *  @param {Brain} brain @param {number[]} matches node indexes, best first @param {{w:number,h:number,left?:number,right?:number,top?:number,bottom?:number}} view */
export function flyTarget(brain, matches, view) {
  const whole = fitView(brain, view);
  if (!matches.length) return whole;
  const best = brain.nodes[matches[0]], reach = Math.max(90, Math.min(brain.bounds.w, brain.bounds.h) * 0.22);
  let left = best.x, right = best.x, top = best.y, bottom = best.y;
  for (const i of matches) {
    const node = brain.nodes[i];
    if (Math.hypot(node.x - best.x, node.y - best.y) > reach) continue;
    left = Math.min(left, node.x); right = Math.max(right, node.x); top = Math.min(top, node.y); bottom = Math.max(bottom, node.y);
  }
  const free = { w: Math.max(80, view.w - (view.left ?? 0) - (view.right ?? 0)), h: Math.max(80, view.h - (view.top ?? 0) - (view.bottom ?? 0)) };
  const zoom = Math.max(whole.zoom, Math.min(whole.zoom * 2.4, free.w / (right - left + 150), free.h / (bottom - top + 130), 6));
  return { x: (left + right) / 2 - ((view.left ?? 0) - (view.right ?? 0)) / 2 / zoom, y: (top + bottom) / 2 - ((view.top ?? 0) - (view.bottom ?? 0)) / 2 / zoom, zoom };
}

/** Orders matches so the best comes first: a title that starts with the query, then one that contains it, then the most linked.
 *  @param {Brain} brain @param {string[]} ids @param {string} query */
export function rankMatches(brain, ids, query) {
  const q = query.trim().toLocaleLowerCase();
  const score = (/** @type {BrainNode} */ node) => {
    const title = node.title.toLocaleLowerCase();
    return (title === q ? 400 : title.startsWith(q) ? 300 : q && title.includes(q) ? 200 : 0) + (node.kind === "note" ? 50 : 0) + Math.min(40, node.links.length);
  };
  return [...new Set(ids)].map(id => brain.index.get(id)).filter(i => i !== undefined)
    .sort((a, b) => score(brain.nodes[b]) - score(brain.nodes[a]) || brain.nodes[a].id.localeCompare(brain.nodes[b].id));
}
