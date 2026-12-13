import type { ShowTable } from "./ComparisonTable";
import { lazy, memo, Suspense } from "react";
const Markdown=lazy(()=>import("./Markdown"));

export type ReplyLink = { url: string; label: string };
export type MarkdownProps = { source: string; onNote?: (target: string) => void; openTable?: ShowTable; onLinks?: (links: ReplyLink[]) => void };
export const MarkdownText=memo(function MarkdownText(props: MarkdownProps) {
  return <Suspense fallback={<div style={{whiteSpace:"pre-wrap"}}>{props.source}</div>}><Markdown {...props}/></Suspense>;
});
