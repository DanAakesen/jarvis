import {useState,type ReactNode} from "react";
import {ArrowClockwise} from "@phosphor-icons/react";
import {Pane,Row} from "../settings/parts";
import {OwnerNotice,useEpochRefresh,useOwnerSection} from "./ProactiveOwner";
import {derivedLines,incomplete,parseWatches,standingLines,stoppedLine,watchNotices,type Line,type Tone,type Watches} from "./proactive-watches";

const dotClass:Record<Tone,string>={ok:"",warn:" is-caution",bad:" is-critical",accent:" is-accent",neutral:" is-neutral"};
/** One short line with a dot for its tone. The words carry the meaning; the dot only helps scanning. */
export function ToneLine({line}:{line:Line}){
  return <span className="jv-status jv-watch-line"><i className={"jv-dot"+dotClass[line.tone]} aria-hidden="true"/>{line.text}</span>;
}
const lines=(items:Line[]):ReactNode=><>{items.map((line,i)=><ToneLine key={i} line={line}/>)}</>;

const firstCount=5;
/** What Jarvis watches for Dan, as it works that out itself. Read-only: nothing here adds, edits or stops a watch, and X watches stay in their own view. */
export function ProactiveWatches({account}:{account:string|null}){
  const read=useOwnerSection(account,"piWatches",parseWatches);
  useEpochRefresh(read.refresh);
  const [all,setAll]=useState(false);
  const [stopped,setStopped]=useState(false);
  const watches:Watches|undefined=read.data;
  const footer=<><span className="jv-grow"/><button type="button" className="jv-btn" onClick={read.refresh}><ArrowClockwise/>Refresh</button></>;
  if(!watches)return <Pane footer={footer}><div className="jv-watch-head"><h2>Watches</h2></div>
    <OwnerNotice read={read} what="Watches" retry={read.refresh}/></Pane>;
  const notices=watchNotices(watches);
  const shown=all?watches.derived:watches.derived.slice(0,firstCount);
  const empty=!watches.derived.length&&!watches.standing.length&&!incomplete(watches);
  return <Pane footer={footer}>
    <div className="jv-watch-head"><div className="jv-grow"><h2>Watches</h2>
      <span className="jv-sub">{watches.derived.length+watches.standing.length} watched</span></div></div>
    <OwnerNotice read={read} what="Watches" retry={read.refresh}/>
    {notices.length>0&&<div className="jv-watch-notices" role="status">{notices.map((notice,i)=><ToneLine key={i} line={notice}/>)}</div>}
    <section className="jv-setlist" aria-label="Watches Jarvis keeps">
      {shown.map(watch=><Row plain stack key={watch.id} label={watch.title} help={lines(derivedLines(watch))}/>)}
      {!all&&watches.derived.length>firstCount&&<Row plain label={(watches.derived.length-firstCount)+" more watches"}>
        <button type="button" className="jv-btn jv-btn--sm" onClick={()=>setAll(true)}>Show all</button></Row>}
      {watches.standing.map(watch=><Row plain stack key={watch.name} label={watch.title} help={lines(standingLines(watch))}/>)}
      {empty&&<div className="jv-empty"><strong>Nothing watched yet</strong>Jarvis adds watches itself as it learns what matters.</div>}
      {watches.stopped.length>0&&<Row plain label={watches.stopped.length+" stopped"}>
        <button type="button" className="jv-btn jv-btn--sm" aria-expanded={stopped} onClick={()=>setStopped(!stopped)}>{stopped?"Hide":"Show"}</button></Row>}
      {stopped&&watches.stopped.map(watch=><Row plain stack key={watch.id} label={watch.title} help={stoppedLine(watch)}/>)}
    </section>
  </Pane>;
}
