import {CopyAction} from "../ui/CopyAction";
import {tabular} from "../ui/tabular.mjs";
import { useState } from "react";
import type { ChatBlockChartPanel } from "@jarvis/contracts";
import "./inline-results.css";

type Chart=Pick<ChatBlockChartPanel,"kind"|"series">;
type Point=Chart["series"][number]["points"][number];
const palette=["var(--amber)","var(--secondary,#76cfea)","#a594dc","#69ac84","#db8597"];
const color=(index:number)=>palette[index%palette.length];
const format=new Intl.NumberFormat(undefined,{maximumSignificantDigits:5});

function segments(points:Point[]){
  const runs:Point[][]=[];
  let current:Point[]=[];
  for(const point of points){
    if(point.y===null){current=[];continue;}
    if(!current.length)runs.push(current);
    current.push(point);
  }
  return runs;
}

export function ResultChart({data,unit="",xLabel="Point"}:{data:Chart;unit?:string;xLabel?:string}){
  const [style,choose]=useState<Chart["kind"]>();
  data={...data,kind:style??data.kind};
  const [cursor,setCursor]=useState<number|null>(null);
  const values=data.series.flatMap(s=>s.points.flatMap(p=>p.y===null?[]:[p.y]));
  const keys=[...new Set(data.series.flatMap(s=>s.points.map(p=>p.x)))];
  const numeric=keys.every(k=>typeof k==="number");
  if(numeric)keys.sort((a,b)=>Number(a)-Number(b));
  if(!values.length)return <p>No readings available.</p>;
  if(data.kind==="bar"||data.kind==="area")values.push(0);
  const low=Math.min(...values),high=Math.max(...values);
  const y=(v:number)=>high===low?76:136-(v-low)/(high-low)*120;
  const indices=new Map(keys.map((k,i)=>[k,i]));
  const x=(k:Point["x"])=>keys.length===1?240:20+440*(numeric
    ?(Number(k)-Number(keys[0]))/(Number(keys.at(-1))-Number(keys[0])):indices.get(k)!/(keys.length-1));
  const width=Math.min(26,390/keys.length)/data.series.length;
  const key=keys[cursor??-1];
  const reading=(v?:number|null)=>v==null?"—":format.format(v)+(unit?" "+unit:"");
  return <div className="inline-chart">
    <div className="jv-seg chart-kind" role="group" aria-label="Chart type" data-control="choice">{(["line","bar","area"] as const).map(kind=><button type="button" key={kind} aria-pressed={kind===data.kind} onClick={()=>choose(kind)}>{kind}</button>)}</div>
    <div className="chart-legend">{data.series.map((s,i)=><span key={i}><i style={{background:color(i)}}/>{s.name}</span>)}</div>
    <div className="inline-chart-plot">
      <div><span>{format.format(high)}</span><span>{format.format(low)}</span></div>
      <svg viewBox="0 0 480 152" role="img" aria-label={data.kind+" chart. "+reading(low)+" to "+reading(high)} tabIndex={0}
        onPointerMove={e=>{
          const r=e.currentTarget.getBoundingClientRect(),target=480*(e.clientX-r.left)/r.width;
          const closest=keys.reduce<number>((best,k,i)=>Math.abs(x(k)-target)<Math.abs(x(keys[best])-target)?i:best,0);
          setCursor(closest);
        }}
        onPointerLeave={()=>setCursor(null)} onBlur={()=>setCursor(null)} onFocus={()=>setCursor(0)}
        onKeyDown={e=>{
          if(e.key==="ArrowLeft"||e.key==="ArrowRight"){
            e.preventDefault();setCursor(i=>Math.min(keys.length-1,Math.max(0,(i??0)+(e.key==="ArrowRight"?1:-1))));
          }
        }}>
        {[16,76,136].map(v=><line key={v} x1={0} x2={480} y1={v} y2={v} stroke="var(--control-line)" strokeDasharray="4 5"/>)}
        {data.series.map((s,i)=><g key={i} fill={color(i)}>
          {segments(s.points).map((run,j)=>{
            if(data.kind==="bar")return <g key={j}>{run.map((p,n)=><rect key={n} rx={1.5}
              x={x(p.x)+(i-data.series.length/2)*width} width={width*.88}
              y={Math.min(y(0),y(p.y!))} height={Math.max(1,Math.abs(y(0)-y(p.y!)))}/>)}</g>;
            const path=run.map(p=>x(p.x)+","+y(p.y!)).join(" ");
            return <g key={j}>
              {data.kind==="area"&&<polygon points={x(run[0].x)+","+y(0)+" "+path+" "+x(run.at(-1)!.x)+","+y(0)} opacity=".14"/>}
              <polyline points={path} fill="none" stroke={color(i)} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke"/>
              {run.map((p,n)=>(run.length<24||key===p.x)&&<circle key={n} cx={x(p.x)} cy={y(p.y!)} r={key===p.x?5:2.5}/>)}
            </g>;
          })}
        </g>)}
        {key!==undefined&&<line x1={x(key)} x2={x(key)} y1={5} y2={147} stroke="var(--muted)" strokeDasharray="3 4"/>}
      </svg>
    </div>
    <div className="chart-reading" aria-live="polite">{key===undefined?<><span>{keys[0]}</span><span>{keys.at(-1)}</span></>
      :<><span>{key}</span><strong>{data.series.map(s=>reading(s.points.find(p=>p.x===key)?.y)).join(" · ")}</strong></>}</div>
    <details><summary>View data</summary>
      <CopyAction label="chart data" value={()=>tabular([["Series",xLabel,unit||"Value"],
        ...data.series.flatMap(s=>s.points.map(p=>[s.name,p.x,p.y]))])}/>
      <table><thead><tr><th>Series</th><th>{xLabel}</th><th>Value</th></tr></thead>
      <tbody>{data.series.flatMap((s,i)=>s.points.map((p,j)=><tr key={i+"-"+j}><td>{s.name}</td><td>{p.x}</td><td>{reading(p.y)}</td></tr>))}</tbody>
    </table></details>
  </div>;
}
