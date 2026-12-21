import type { SourcePriority } from "@jarvis/contracts";

const choices:{id:SourcePriority;name:string}[]=[{id:"critical",name:"Critical"},{id:"high",name:"High"},{id:"normal",name:"Normal"}];

/** One ranking for every source: X watches and news feeds share this control and its meaning. */
export function PrioritySelect({value,label,disabled,onChange}:{value:SourcePriority;label:string;disabled?:boolean;onChange:(priority:SourcePriority)=>void}){
  return <span className="jv-seg" role="group" aria-label={label}>
    {choices.map(choice=><button type="button" key={choice.id} disabled={disabled} aria-pressed={value===choice.id} onClick={()=>onChange(choice.id)}>{choice.name}</button>)}
  </span>;
}

export const priorityHelp="Priority guides how much attention Jarvis gives a source. It does not change how updates are delivered.";
