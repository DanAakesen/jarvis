export type FlowNode = { column: number; name: string; value: number; y: number; height: number; rank: number };
export type FlowLink = { from: FlowNode; to: FlowNode; value: number; y0: number; y1: number; height: number; lead: FlowNode };

/** Lays out a flow of values through columns of names: one node per name in each column, one band per pair of
 *  neighbouring names and starting name, every height in proportion to its value. Names past `limit` in a column fold into "Other". */
export function layoutFlow(paths: { keys: string[]; value: number }[], height: number, gap = 8, limit = 7) {
  const used = paths.filter(path => path.value > 0);
  const total = used.reduce((sum, path) => sum + path.value, 0);
  const columns = used[0]?.keys.length ?? 0;
  if (!total || !columns) return { nodes: [] as FlowNode[], links: [] as FlowLink[], total: 0 };
  const sums = Array.from({ length: columns }, (_, column) => {
    const sum = new Map<string, number>();
    for (const path of used) sum.set(path.keys[column], (sum.get(path.keys[column]) ?? 0) + path.value);
    return [...sum].sort((a, b) => b[1] - a[1]);
  });
  const kept = sums.map(sum => new Set(sum.slice(0, sum.length > limit ? limit - 1 : limit).map(([name]) => name)));
  const name = (path: { keys: string[] }, column: number) => kept[column].has(path.keys[column]) ? path.keys[column] : "Other";
  const most = Math.max(...kept.map((set, column) => set.size + (sums[column].length > set.size ? 1 : 0)));
  const scale = Math.max(0, height - gap * (most - 1)) / total;
  const nodes: FlowNode[] = [], byName = new Map<string, FlowNode>();
  for (let column = 0; column < columns; column++) {
    const sum = new Map<string, number>();
    for (const path of used) sum.set(name(path, column), (sum.get(name(path, column)) ?? 0) + path.value);
    // "Other" stays last whatever its size, so the named rows keep their order.
    const order = [...sum].sort((a, b) => +(a[0] === "Other") - +(b[0] === "Other") || b[1] - a[1]);
    let y = 0;
    order.forEach(([label, value], rank) => {
      const node = { column, name: label, value, y, height: value * scale, rank };
      nodes.push(node); byName.set(column + "\n" + label, node);
      y += node.height + gap;
    });
  }
  const links: FlowLink[] = [];
  for (let column = 0; column + 1 < columns; column++) {
    const pairs = new Map<string, FlowLink>();
    for (const path of used) {
      const from = byName.get(column + "\n" + name(path, column))!, to = byName.get(column + 1 + "\n" + name(path, column + 1))!;
      // A band keeps the first column it started in, so its colour can be followed across the flow.
      const lead = byName.get("0\n" + name(path, 0))!, id = lead.rank + "\n" + from.rank + "\n" + to.rank;
      const link = pairs.get(id) ?? { from, to, value: 0, y0: 0, y1: 0, height: 0, lead };
      link.value += path.value; link.height = link.value * scale;
      pairs.set(id, link);
    }
    const out = new Map<FlowNode, number>(), into = new Map<FlowNode, number>();
    const all = [...pairs.values()];
    for (const link of [...all].sort((a, b) => a.from.rank - b.from.rank || a.to.rank - b.to.rank || a.lead.rank - b.lead.rank)) {
      link.y0 = link.from.y + (out.get(link.from) ?? 0); out.set(link.from, (out.get(link.from) ?? 0) + link.height);
    }
    for (const link of [...all].sort((a, b) => a.to.rank - b.to.rank || a.from.rank - b.from.rank || a.lead.rank - b.lead.rank)) {
      link.y1 = link.to.y + (into.get(link.to) ?? 0); into.set(link.to, (into.get(link.to) ?? 0) + link.height);
    }
    links.push(...all);
  }
  return { nodes, links, total };
}
