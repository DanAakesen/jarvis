import { useEffect, useMemo, useRef } from "react";
import { Crosshair, Minus, Plus } from "@phosphor-icons/react";
import { IconButton } from "../design/Buttons";
import type { Graph } from "./DesktopGraph";

type Note = Graph["nodes"][number];
type Point = { x: number; y: number; z: number };
const origin = { x: 0, y: 0, z: 0 };
const home = { ...origin, yaw: 0.35, pitch: 0.18, zoom: 1 };

// Space folders along a Fibonacci sphere, as on iPhone. Keep each note's
// radius stable when a change to its title or degree reorders the list.
function sphere(index: number, count: number, radius: number): Point {
  if (count === 1) return origin;
  const y = 1 - 2 * (index + 0.5) / count;
  const angle = index * 2.399963;
  const ring = radius * Math.sqrt(1 - y * y);
  return { x: ring * Math.cos(angle), y: radius * y, z: ring * Math.sin(angle) };
}

function arrange(notes: Note[]) {
  const groups = new Map<string, Note[]>();
  for (const note of notes) {
    if (!groups.has(note.folder)) groups.set(note.folder, []);
    groups.get(note.folder)!.push(note);
  }
  const points = new Map<string, Point & { note: Note }>();
  const folders = [...groups.keys()].sort().map((folder, index) => {
    const group = groups.get(folder)!.sort((a,b) => a.id.localeCompare(b.id));
    const angle = (index + 0.5) * 2 * Math.PI / groups.size;
    const center = groups.size > 1 && groups.size < 9
      ? {x:Math.cos(angle)*0.72, y:Math.sin(angle)*0.68, z:Math.cos(angle*2+0.6)*0.25}
      : sphere(index, groups.size, 0.7);
    const radius = groups.size === 1 ? 0.9 : Math.min(0.42, 0.95 / Math.sqrt(groups.size));
    group.forEach((note, i) => {
      const depth = Math.cbrt((0.5 + i * 0.754877) % 1);
      const offset = sphere(i, group.length, radius * depth);
      points.set(note.id, {note, x:center.x + offset.x, y:center.y + offset.y, z:center.z + offset.z});
    });
    return {center, title:folder || "Vault", count:group.length};
  });
  return {points, folders};
}

type Props = Pick<Graph,"nodes"|"edges"> & {
  onOpen?:(id:string)=>void; search?:string; selected: string; highlight: string[]; onSelect: (id: string) => void;
};
export function NoteCloud({nodes, edges, selected, highlight, onSelect, onOpen, search}: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const cloud = useMemo(() => arrange(nodes), [nodes]);
  const activate=useRef(onOpen);activate.current=onOpen;
  const lastSearch=useRef("");
  const camera = useRef({...home});
  const goal = useRef({...home});
  const redraw = useRef(() => {});
  function zoom(factor: number) {
    goal.current.zoom = Math.min(12, Math.max(0.5, goal.current.zoom * factor));
    redraw.current();
  }
  function reset() {
    onSelect("");
    Object.assign(goal.current, home);
    redraw.current();
  }

  useEffect(() => {
    const c = canvas.current!;
    const ctx = c.getContext("2d")!;
    const view = camera.current;
    const target = goal.current;
    const {points, folders} = cloud;
    const focal = points.get(selected);
    const {x,y,z} = focal ?? origin;
    Object.assign(target,{x,y,z, zoom:focal ? 2.1 : 1});
    const marked = new Set(highlight);
    const previous=lastSearch.current;
    const key=search?JSON.stringify([search,highlight]):"";
    const turning=!!key&&!selected&&key!==previous;
    if(!selected) lastSearch.current=key;
    if(!key&&previous)Object.assign(target,home);
    const byPath=new Map([...points.values()].map(p=>[p.note.path,p]));
    if(turning){
      const first=highlight.map(path=>byPath.get(path)).find(Boolean);
      // Turn the first matching note toward the viewer, using the short arc.
      const angle=first?Math.atan2(-first.x,first.z):view.yaw+.52;
      const arc=Math.atan2(Math.sin(angle-view.yaw),Math.cos(angle-view.yaw));
      target.yaw=view.yaw+arc;
      target.pitch=first?Math.atan2(first.y,Math.hypot(first.x,first.z)):home.pitch;
    }
    const animations:Animation[]=[];
    const flights:HTMLElement[]=[];
    let launched=false, driftTimer=0;
    let start:number|undefined;
    const screen = new Map<string, Point>();
    let hover = "";
    let frame = 0;
    let last = 0;

    function draw(now: number) {
      frame = 0;
      const elapsed = Math.min(34, now - last);
      last = now;
      const reduced = document.documentElement.dataset.motion === "reduced";
      start??=now;
      const progress=turning&&!reduced?Math.min(1,(now-start)/440):1;
      if(progress<1)request();
      const ease = reduced ? 1 : 1 - Math.exp(-elapsed / 96);
      for (const key of Object.keys(home) as (keyof typeof home)[]) {
        const delta = target[key] - view[key];
        if (Math.abs(delta) < 0.001) view[key] = target[key];
        else { view[key] += delta * ease; request(); }
      }
      const w = c.clientWidth, h = c.clientHeight;
      const pixel = devicePixelRatio;
      if (c.width !== Math.round(w*pixel) || c.height !== Math.round(h*pixel)) {
        c.width = Math.round(w*pixel);
        c.height = Math.round(h*pixel);
      }
      ctx.setTransform(pixel,0,0,pixel,0,0);
      ctx.clearRect(0,0,w,h);
      const style = getComputedStyle(c);
      const primary = style.getPropertyValue("--amber").trim();
      const secondary = style.getPropertyValue("--secondary").trim() || "#52dcfa";
      const active = hover || selected;
      const adjacent = new Set<string>();
      const ambient=search!==undefined&&!search&&!selected&&!reduced&&
        document.documentElement.dataset.backgroundMotion!=="false";
      if(ambient&&!document.hidden&&!driftTimer)
        driftTimer=window.setTimeout(()=>{driftTimer=0;request();},nodes.length>800?80:40);
      const yaw=view.yaw + Math.sin(progress*Math.PI)*.49 + (ambient ? .26*Math.sin(now/4500) : 0);
      const cy = Math.cos(yaw), sy = Math.sin(yaw);
      const cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
      function project(p: Point) {
        const x=p.x-view.x, y=p.y-view.y, z=p.z-view.z;
        const aspect = Math.max(1, Math.min(search===undefined?1.86:2.7, w / h));
        const depth = z*cy-x*sy;
        const perspective = 4 / (4 - depth*cp - y*sp);
        const scale = Math.min(w*0.4,(h-42)*0.41)*view.zoom*perspective;
        return {x:w/2+(x*cy+z*sy)*scale*aspect, y:(h-28)/2-(y*cp-depth*sp)*scale, z:perspective};
      }
      for (const [id,p] of points) screen.set(id,project(p));
      if(turning && !reduced && !launched && progress>=.66){
        launched=true;
        const root=c.closest<HTMLElement>(".desktop-columns")??c.closest<HTMLElement>(".search-space");
        if(root){
          const bounds=c.getBoundingClientRect(), origin=root.getBoundingClientRect();
          const rows=[...root.querySelectorAll<HTMLElement>("[data-node-path]")]
            .sort((a,b)=>a.offsetTop-b.offsetTop);
          let index=0;
          for(const row of rows){
            const path=row.dataset.nodePath!, point=byPath.get(path);
            const p=point&&screen.get(point.note.id);
            const rect=row.getBoundingClientRect(), rail=(row.closest(".pane-list")??row.closest(".search-matches"))?.getBoundingClientRect();
            if(!p||!marked.has(path)||!rail||rect.top>=rail.bottom||rect.bottom<=rail.top)continue;
            const x=bounds.left+p.x-origin.left, y=bounds.top+p.y-origin.top;
            const dx=rect.left+10-origin.left-x, dy=rect.top+rect.height/2-origin.top-y;
            const spark=document.createElement("i");
            spark.className="search-flight";
            spark.style.left=x-3.5+"px"; spark.style.top=y-3.5+"px";
            root.appendChild(spark);flights.push(spark);
            const delay=index*42;
            const flight=spark.animate([
              {opacity:0,transform:"scale(.3)"},
              {opacity:.98,offset:.18},
              {transform:"translate("+dx*.55+"px,"+(dy*.55-22)+"px) scale(1)",offset:.55},
              {opacity:0,transform:"translate("+dx+"px,"+dy+"px) scale(.45)"}
            ],{duration:360,delay,fill:"both",easing:"ease-in-out"});
            flight.onfinish=()=>spark.remove();
            animations.push(flight,row.animate([
              {transform:"translateX(-16px) scale(.97)",opacity:0},
              {transform:"none",opacity:1}
            ],{duration:300,delay:delay+205,fill:"backwards",easing:"cubic-bezier(.18,.72,.25,1)"}));
            if(++index===8)break;
          }
        }
      }
      for (const e of edges) {
        const a=screen.get(e.source), b=screen.get(e.target);
        if (!a || !b) continue;
        const lit = e.source===active || e.target===active;
        if (lit) { adjacent.add(e.target); adjacent.add(e.source); }
        ctx.globalAlpha = lit ? 0.76 : active ? 0.07 : 0.25;
        ctx.strokeStyle = lit ? primary : secondary;
        ctx.lineWidth = lit ? 1.3 : 0.8;
        ctx.setLineDash(e.type==="similar" ? [3,4] : []);
        ctx.beginPath();
        ctx.moveTo(a.x,a.y);
        ctx.lineTo(b.x,b.y);
        ctx.stroke();
      }
      if(ambient&&!active&&edges.length){
        ctx.fillStyle=primary;
        ctx.shadowColor=primary;
        ctx.shadowBlur=8;
        const count=Math.min(12,edges.length);
        for(let i=0;i<count;i++){
          const phase=now/2600+i*.618;
          const edge=edges[(Math.floor(i*edges.length/count)+Math.floor(phase))%edges.length];
          const a=screen.get(edge.source), b=screen.get(edge.target);
          if(!a||!b)continue;
          const t=phase%1;
          ctx.globalAlpha=.85*Math.sin(t*Math.PI);
          ctx.beginPath();
          ctx.arc(a.x+(b.x-a.x)*t,a.y+(b.y-a.y)*t,1.8,0,Math.PI*2);
          ctx.fill();
        }
      }
      if (active && !reduced) {
        const start = screen.get(active);
        if (start) {
          ctx.fillStyle = primary;
          ctx.shadowColor = primary;
          ctx.shadowBlur = 7;
          let phase = now / 1750;
          for (const id of adjacent) {
            const end = screen.get(id)!;
            const progress = (phase += 0.18) % 1;
            ctx.globalAlpha = Math.sin(Math.PI * progress);
            ctx.beginPath();
            ctx.arc(start.x+(end.x-start.x)*progress, start.y+(end.y-start.y)*progress, 1.8, 0, 2*Math.PI);
            ctx.fill();
          }
          if (adjacent.size && !document.hidden) request();
        }
      }
      ctx.setLineDash([]);
      for (const [id,p] of screen) {
        const note = points.get(id)!.note;
        const lit = id===active || id===selected || marked.has(note.path);
        const r = lit ? 5+Math.sin(Math.PI*progress)*3 : Math.min(5,(nodes.length>300?1.6:2.6)+Math.sqrt(note.degree)*0.4)*p.z;
        ctx.globalAlpha = lit || adjacent.has(id) ? 1 : active || search && marked.size ? 0.25 : Math.min(1,p.z*0.88);
        ctx.fillStyle = lit ? primary : secondary;
        ctx.shadowColor = ctx.fillStyle;
        ctx.shadowBlur = lit ? 18 : nodes.length<180 ? 8 : 0;
        ctx.beginPath();
        ctx.arc(p.x,p.y,r,0,2*Math.PI);
        ctx.fill();
        if (lit) {
          ctx.strokeStyle = primary;
          ctx.beginPath();
          ctx.arc(p.x,p.y,r+4,0,2*Math.PI);
          ctx.stroke();
        }
      }
      ctx.shadowBlur=0;
      ctx.globalAlpha=1;
      ctx.font="600 13px Segoe UI";
      ctx.textAlign="center";
      const labels: {x:number;y:number;width:number}[]=[];
      function label(p:Point, text:string) {
        if (p.x<0 || p.y<0 || p.x>w || p.y>h) return;
        const width = Math.min(w-16,ctx.measureText(text).width+16);
        const x = Math.max(width/2,Math.min(w-width/2,p.x));
        const y = p.y<34 ? p.y+27 : p.y-16;
        if(labels.some(l=>Math.abs(l.x-x)<(l.width+width)/2 && Math.abs(l.y-y)<24)) return;
        labels.push({x,y,width});
        ctx.fillStyle=style.getPropertyValue("--surface").trim();
        ctx.beginPath();
        ctx.roundRect(x-width/2,y-16,width,22,9);
        ctx.fill();
        ctx.fillStyle=style.color;
        ctx.fillText(text,x,y,width-12);
      }
      const named = new Set([active,selected,...adjacent]);
      if(search) for(const path of highlight.slice(0,12)){
        const point=byPath.get(path);
        if(point) named.add(point.note.id);
      }
      if (screen.size<=12) for(const id of screen.keys()) named.add(id);
      for(const id of named) {
        const p=screen.get(id);
        if(p) label(p,points.get(id)!.note.title);
      }
      if (!active && screen.size>12) {
        for(const f of folders) label(project(f.center), f.title+" · "+f.count);
      }
    }
    function request() {
      if (!frame) frame=requestAnimationFrame(draw);
    }
    function pick(e: PointerEvent) {
      let closest="", distance=13;
      for(const [id,p] of screen) {
        const d=Math.hypot(e.offsetX-p.x,e.offsetY-p.y);
        if(d<distance){closest=id;distance=d;}
      }
      return closest;
    }
    let drag: {x:number;y:number;yaw:number;pitch:number;moved:boolean} | undefined;
    c.onpointerdown=e=>{
      if(e.button || !e.isPrimary) return;
      drag={x:e.clientX,y:e.clientY,yaw:view.yaw,pitch:view.pitch,moved:false};
      c.setPointerCapture(e.pointerId);
    };
    c.onpointermove=e=>{
      if(!e.isPrimary) return;
      if(drag){
        const dx=e.clientX-drag.x, dy=e.clientY-drag.y;
        drag.moved ||= Math.hypot(dx,dy)>4;
        if(!drag.moved) return;
        target.yaw=drag.yaw+dx*0.009;
        target.pitch=drag.pitch+dy*0.009;
        hover="";
      }else hover=pick(e);
      c.style.cursor=drag?"grabbing":hover?"pointer":"grab";
      request();
    };
    c.onpointerup=e=>{
      if(e.isPrimary && drag && !drag.moved){
        const id=pick(e);
        onSelect(id);
        if(id)activate.current?.(id);
      }
    };
    c.onlostpointercapture=()=>{drag=undefined;c.style.cursor="grab";};
    c.onpointerleave=()=>{hover="";request();};
    c.onwheel=e=>{e.preventDefault();zoom(Math.exp(-Math.sign(e.deltaY)*Math.min(0.18,Math.abs(e.deltaY)*0.005)));};
    const resize=new ResizeObserver(request);
    resize.observe(c);
    const theme=new MutationObserver(request);
    theme.observe(document.documentElement,{attributes:true});
    redraw.current=request;
    request();
    return ()=>{
      clearTimeout(driftTimer);
      flights.forEach(dot=>dot.remove());
      animations.forEach(a=>a.cancel());
      cancelAnimationFrame(frame);
      resize.disconnect();
      theme.disconnect();
      c.onpointerdown=c.onpointermove=c.onpointerup=c.onlostpointercapture=c.onpointerleave=c.onwheel=null;
    };
  },[cloud,edges,highlight,nodes.length,onSelect,selected,search]);

  return <div className="graph-stage">
    <canvas ref={canvas} role="group" tabIndex={0}
      aria-label={"3D connections between "+nodes.length+" notes. Left and right arrows select notes. Home fits the graph."}
      onKeyDown={e=>{
        if(e.key==="Enter"&&selected&&onOpen) onOpen(selected);
        else if(e.key==="Home") reset();
        else if(e.key==="ArrowLeft" || e.key==="ArrowRight"){
          const index=nodes.findIndex(n=>n.id===selected);
          const step=e.key==="ArrowRight"?1:-1;
          const next=index<0?(step>0?0:nodes.length-1):(index+step+nodes.length)%nodes.length;
          onSelect(nodes[next].id);
        }else return;
        e.preventDefault();
      }}/>
    <small className="graph-hint">Drag to rotate · Scroll to zoom</small>
    <div className="graph-controls">
      <IconButton label="Zoom out" onClick={()=>zoom(0.8)}><Minus size={17}/></IconButton>
      <IconButton label="Fit all notes" onClick={reset}><Crosshair size={18}/></IconButton>
      <IconButton label="Zoom in" onClick={()=>zoom(1.25)}><Plus size={17}/></IconButton>
    </div>
  </div>;
}
