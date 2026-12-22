import { Fragment } from "react";
import { useControl, useControlPart } from "../control/useWorkspaceControl";
import { railItems } from "../control/workspace-control.mjs";
import { Bell, CalendarBlank, ChartBar, ChatCircle, CheckCircle, Envelope, GearSix, Graph, Kanban, Heartbeat, House, NotePencil, Pulse } from "@phosphor-icons/react";

const groups = [
  [{id:"home",label:"Home",Icon:House}, {id:"search",label:"Search",Icon:Graph}],
  [{id:"chat",label:"Chat",Icon:ChatCircle}, {id:"notes",label:"Notes",Icon:NotePencil}, {id:"tasks",label:"Tasks",Icon:CheckCircle}, {id:"calendar",label:"Calendar",Icon:CalendarBlank}, {id:"mail",label:"Mail",Icon:Envelope}, {id:"proactive",label:"Proactive",Icon:Bell}],
  [{id:"factory",label:"Factory",Icon:Kanban}, {id:"health",label:"Health",Icon:Heartbeat}, {id:"usage",label:"Usage",Icon:ChartBar}, {id:"status",label:"Service status",Icon:Pulse}],
] as const;
const settings = {id:"settings",label:"Settings",Icon:GearSix} as const;
export const destinations=[...groups.flat(),settings];
type Link = typeof groups[number][number] | typeof settings;
export type Section = "chat" | "notes" | "tasks";
export type Destination = Link["id"] | "appearance" | "knowledge";
export type DesktopPage = Exclude<Destination,Section>;
export function navigationLabel(current:Destination) {
  return current==="knowledge"?"Search":current==="appearance"?"Appearance":destinations.find(item=>item.id===current)?.label;
}

/** The navigation rail of the Jarvis design system: icons with the name as a tooltip, or expanded with the names beside them; the current page on a neutral fill. */
export function DesktopNavigation({current,onOpen,wide=false}:{current:Destination;onOpen:(id:Destination)=>void;wide?:boolean}) {
  // Voice and Chat can take the rail to Search, full Chat, Tasks or Proactive from another page: the rail's own handler, done once that page has drawn.
  useControlPart(useControl(), "rail", railItems(current, onOpen), null);
  function link({id,label,Icon}:Link) {
    const active=current==="knowledge"&&id==="search" || current===id || id==="settings" && current==="appearance";
    return <button type="button" key={id} className="jv-rail__item" aria-label={label} data-tip={wide?undefined:label} data-tip-side="right"
      aria-current={active?"page":undefined} onClick={()=>onOpen(id)}>
      <Icon aria-hidden="true" size={18} weight={active?"fill":"regular"}/>{wide&&<span>{label}</span>}
    </button>;
  }
  return <nav className={"jv jv-rail"+(wide?" jv-rail--wide":"")} aria-label="App navigation">
    {groups.map((group,index)=><Fragment key={group[0].id}>{index>0&&<span className="jv-rail__sep" aria-hidden="true"/>}{group.map(link)}</Fragment>)}
    <span className="jv-grow"/>
    {link(settings)}
  </nav>;
}
