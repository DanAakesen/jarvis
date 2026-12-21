import {stamp} from "./proactive-data";

export {WakeLog} from "./ProactiveActivity";
export {OutreachLog} from "./ProactiveOutreach";

export type Source={id:string;label:string;state:string;reason?:string;observedAt?:string;verifiedAt?:string};
export function Sources({items}:{items?:Source[]}){
  return <div className="pi-log">{Array.isArray(items)&&items.length?items.map(s=>
    <article key={s.id}><strong>{s.label}</strong> · {s.state.replaceAll("_"," ")}
      {s.reason&&<div>{s.reason.replaceAll("_"," ")}</div>}
      <div className="pi-meta">{[s.observedAt&&"Observed "+stamp(s.observedAt),s.verifiedAt&&"Verified "+stamp(s.verifiedAt)].filter(Boolean).join(" · ")}</div>
    </article>):<p className="jv-sub">No source status available.</p>}</div>;
}
