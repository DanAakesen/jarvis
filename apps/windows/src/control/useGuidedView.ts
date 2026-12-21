import type { WorkspaceCalendarAvailability } from "@jarvis/contracts";
import { useLayoutEffect, useRef } from "react";
import { useControl, type WorkspaceControl } from "./useWorkspaceControl";
import { documentScreen, overlayOpen } from "./screen-controls.mjs";
import "./guided-view.css";
import { stepsDestination } from "./steps-destination.mjs";

const routes = { steps:"home", sleep:"health", training:"health", tasks:"tasks", calendar:"calendar", usage:"usage", note:"notes" } as const;
type Topic = keyof typeof routes;
export type GuideRequest = {
  topic:Topic; period?:"today"|"tomorrow"|"week"|"month"|"last_month"; muscle?:string;
  scope?:"work"|"personal"|"all"; filter?:"overdue"|"free"; notePath?:string;
  availability?:WorkspaceCalendarAvailability;
};
type Handler = (request:GuideRequest)=>HTMLElement|null;
export function capabilities(steps = stepsDestination(localStorage)) {
  return [
    ...(steps?[{topic:"steps", periods:["today","week","month"]}]:[]),
    {topic:"sleep",periods:["week","month","last_month"]},
    {topic:"training",periods:["week","month","last_month"],muscle:true},
    {topic:"tasks",periods:["today","tomorrow"],scopes:["work","personal","all"],filters:["overdue"]},
    {topic:"calendar",filters:["free"],periods:["today","tomorrow","week","month","last_month"]},
    {topic:"usage",periods:["week","month","last_month"]},{topic:"note"},
  ];
}
const views = new WeakMap<WorkspaceControl, Map<Topic, Set<Handler>>>();

// Bind only while a view is mounted. A command never picks between two matching widgets.
export function useGuidedView(topic:Topic, resolve:Handler) {
  const control = useControl(), latest = useRef(resolve);
  useLayoutEffect(()=>{latest.current=resolve;});
  useLayoutEffect(()=>{
    if(!control)return;
    const table = views.get(control) ?? new Map<Topic,Set<Handler>>();
    views.set(control,table);
    const entries = table.get(topic) ?? new Set<Handler>();
    table.set(topic,entries);
    const handle:Handler = request=>latest.current(request);
    entries.add(handle);
    return ()=>{ entries.delete(handle); };
  },[topic,control]);
}

let clearMark: (()=>void)|undefined;
function mark(target:HTMLElement, reduced:boolean) {
  clearMark?.();
  const ring=document.createElement("div");
  ring.className="jv-guide-ring";
  ring.setAttribute("aria-hidden","true");
  ring.dataset.motion=reduced?"off":"on";
  ring.style.setProperty("--guide-color",getComputedStyle(target).getPropertyValue("--accent"));
  const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
  const rect=document.createElementNS(svg.namespaceURI,"rect");
  rect.setAttribute("pathLength","1");
  rect.setAttribute("rx","10");
  svg.append(rect);ring.append(svg);
  let frame=0;
  const clear=()=>{ cancelAnimationFrame(frame);clearTimeout(timer);ring.remove();if(clearMark===clear)clearMark=undefined; };
  const timer=window.setTimeout(clear,4000);
  clearMark=clear;
  const position=()=>{
    const r=target.getBoundingClientRect();
    if(!target.isConnected||!r.height||!r.width||document.hidden){clear();return;}
    Object.assign(ring.style,{left:r.left+"px",top:r.top+"px",width:r.width+"px",height:r.height+"px"});
    frame=requestAnimationFrame(position);
  };
  document.body.append(ring);
  position();
  return ring.isConnected;
}

export async function showData(control:WorkspaceControl, request:GuideRequest, navigate:(page:typeof routes[Topic])=>void,
  valid:()=>boolean, dirty:()=>boolean, reduced:boolean) {
  const steps=stepsDestination(localStorage);
  const destination=request.topic==="steps"?steps:routes[request.topic];
  if(request.availability && (request.topic!=="calendar"||request.filter!=="free"))
    throw Error("Unexpected availability data.");
  if(request.filter==="free" && (!request.availability || !["today","tomorrow"].includes(request.period??"")))
    throw Error("Verified calendar availability is required.");
  const advertised=capabilities(steps).find(c=>c.topic===request.topic);
  if(!advertised || (request.period && !advertised.periods?.includes(request.period)) ||
     (request.muscle && !advertised.muscle) || (request.scope&&!advertised.scopes?.includes(request.scope)) ||
     (request.filter&&!advertised.filters?.includes(request.filter)))throw Error("That data view is unavailable.");
  const initial=control.context().surface;
  if(!destination||initial==="widget")throw Error("Open the desktop app to show this view.");
  const screen=documentScreen(document);
  const guard=()=>{
    if(!valid())throw Error("The view request expired.");
    if(overlayOpen(screen)||dirty()||document.querySelector(".jv-home-page.is-editing"))throw Error("Finish the current edit or dialog first.");
  };
  guard();
  clearMark?.();
  if(initial!==destination)navigate(destination);
  let arrived=false,scrolled:HTMLElement|null=null;
  for(let i=0;i<80;i++){
    guard();
    const surface=control.context().surface;
    if(surface===destination){
      arrived=true;
      const entries=views.get(control)?.get(request.topic);
      if(entries && entries.size>1)throw Error("More than one view matches.");
      const handler=entries?.values().next().value;
      if(handler){
        const el=handler(request);
        if(el?.isConnected){
          if(scrolled!==el){
            el.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});
            scrolled=el;
          }else{
            const r=el.getBoundingClientRect();
            const x=(Math.max(0,r.left)+Math.min(innerWidth,r.right))/2;
            const y=(Math.max(0,r.top)+Math.min(innerHeight,r.bottom))/2;
            if(r.width&&r.height&&el.contains(document.elementFromPoint(x,y))&&mark(el,reduced))return;
          }
        }
      }else if(i>12)throw Error("The requested view is not available on this page.");
    }else if(arrived||surface!==initial)throw Error("The page changed before the result appeared.");
    await new Promise(resolve=>setTimeout(resolve,80));
  }
  throw Error("The requested data did not appear.");
}
