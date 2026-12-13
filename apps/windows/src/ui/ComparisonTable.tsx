import { Children, isValidElement, useId, useState, type ReactElement, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowsDownUp, ArrowsOutSimple } from "@phosphor-icons/react";
import type { GeneratedView } from "@jarvis/contracts";
import { IconButton } from "../design/Buttons";
import { CopyAction } from "./CopyAction";
import { tabular } from "./tabular.mjs";

export type ShowTable = (id: string, view: GeneratedView) => void;
type Part = ReactElement<{ children?: ReactNode; style?: React.CSSProperties }>;
const parts = (node: ReactNode) => Children.toArray(node).filter(isValidElement) as Part[];
const text = (node: ReactNode): string => Children.toArray(node).map(child =>
  isValidElement<Part["props"]>(child) ? text(child.props.children) : String(child)).join("");
const cells = (row?: Part) => parts(row?.props.children).map(cell => text(cell.props.children));
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// Preserve the actual Markdown nodes (including links) when sorting. Export in the order on screen.
export function ComparisonTable({ children, open }: { children: ReactNode; open: ShowTable }) {
  const id = useId();
  const [sort, setSort] = useState<{ index: number; ascending: boolean }>();
  const [error, setError] = useState("");
  const [head, body] = parts(children);
  const header = parts(head?.props.children)[0];
  const columns = cells(header);
  const rows = parts(body?.props.children).map(row => ({ row, values: cells(row) }));
  if (sort) rows.sort((a, b) => collator.compare(a.values[sort.index], b.values[sort.index]) * (sort.ascending ? 1 : -1));
  function expand() {
    try {
      open("comparison_" + id.replace(/[^\w-]/g, ""), { version: 1, title: columns.filter(Boolean).slice(0, 3).join(" · ").slice(0, 100) || "Comparison",
        renderer: "table", source: { id: "now", status: "complete", updatedAt: new Date().toISOString() },
        data: { columns, rows: rows.map(r => r.values) } });
      setError("");
    } catch { setError("Close a panel tab to open this comparison."); }
  }
  return <div className="jv-comparison">
    <div className="jv-row">
      <span className="jv-sub">{rows.length} {rows.length === 1 ? "row" : "rows"}</span><span className="jv-grow" />
      <CopyAction label="comparison" value={() => tabular([columns, ...rows.map(r => r.values)])} />
      <IconButton label="Open comparison in panel" onClick={expand}><ArrowsOutSimple size={15}/></IconButton>
    </div>
    <div className="markdown-table" role="region" aria-label="Sortable comparison" tabIndex={0}>
      <table><thead><tr>{parts(header?.props.children).map((cell, index) => {
        const active = sort?.index === index, Icon = active ? sort.ascending ? ArrowUp : ArrowDown : ArrowsDownUp;
        return <th key={index} scope="col" style={cell.props.style} aria-sort={active ? sort.ascending ? "ascending" : "descending" : "none"}>
          {cell.props.children}
          <button type="button" aria-label={"Sort by " + (columns[index] || "column " + (index + 1))}
            title={active && !sort.ascending ? "Restore original order" : active ? "Sort descending" : "Sort ascending"}
            onClick={() => setSort(active && !sort.ascending ? undefined : { index, ascending: !active })}><Icon size={13}/></button>
        </th>;
      })}</tr></thead><tbody>{rows.map(item => item.row)}</tbody></table>
    </div>{error && <span role="alert">{error}</span>}
  </div>;
}
