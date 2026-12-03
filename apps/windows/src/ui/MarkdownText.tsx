import { lazy, memo, Suspense } from "react";
const Markdown=lazy(()=>import("./Markdown"));

export const MarkdownText=memo(function MarkdownText({source,onNote}:{source:string;onNote?:(target:string)=>void}) {
  return <Suspense fallback={<div style={{whiteSpace:"pre-wrap"}}>{source}</div>}><Markdown source={source} onNote={onNote}/></Suspense>;
});
