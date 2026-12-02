import { lazy, Suspense } from "react";
const Markdown=lazy(()=>import("./Markdown"));

export function MarkdownText({source,onNote}:{source:string;onNote?:(target:string)=>void}) {
  return <Suspense fallback={<div style={{whiteSpace:"pre-wrap"}}>{source}</div>}><Markdown source={source} onNote={onNote}/></Suspense>;
}
