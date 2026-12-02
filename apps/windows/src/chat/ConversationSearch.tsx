import { useEffect, useState } from "react";
import type { ConversationSearchHit, ConversationSearchPage } from "@jarvis/contracts";
import { CaretDown, CaretRight, ChatCircleText, Microphone, Phone } from "@phosphor-icons/react";
import { Button, SelectField } from "../ui/Controls";
import { MarkdownText } from "../ui/MarkdownText";
import type { PreviewChat } from "./usePreviewChat";

type Line = {id:string;role:string;text:string};
export function Context({hit}:{hit:ConversationSearchHit}) {
  const [lines,setLines]=useState<Line[]>();
  const [error,setError]=useState("");
  useEffect(()=>{
    const api=window.jarvisWindow;
    if(!api){setLines([{id:hit.messageId,role:hit.role,text:hit.snippet}]);return;}
    let active=true;
    async function load() {
      // Use ordinary owner history, which excludes runtime-test sessions.
      const before=String(BigInt(hit.messageId)+1n);
      const page=await api!.workspace<{messages:Line[]}>("history",{before,limit:3});
      if(!active)return;
      if(!page.messages.some(m=>m.id===hit.messageId))throw Error("The original message is unavailable.");
      setLines(page.messages);
    }
    void load().catch(e=>{if(active)setError(e.message);});
    return ()=>{active=false;};
  },[hit]);
  if(error)return <p role="alert">{error}</p>;
  return <div className="search-context">
    {lines?lines.map(line=><article key={line.id} data-hit={line.id===hit.messageId}>
      <small>{line.role==="dan"?"You":"Jarvis"}</small><MarkdownText source={line.text}/>
    </article>):<p role="status">Loading context…</p>}
  </div>;
}
const sources={chat:"Chat",voice:"Voice",phone:"Phone"};
const icons={chat:ChatCircleText,voice:Microphone,phone:Phone};
export function ConversationSearch({query,chat,account,onHit}:{onHit?:(hit:ConversationSearchHit)=>void;query:string;chat:PreviewChat;account:string|null}) {
  const [source,setSource]=useState("");
  const [range,setRange]=useState("");
  const [expanded,setExpanded]=useState("");
  const [limit,setLimit]=useState(5);
  const [report,setReport]=useState<ConversationSearchPage>();
  const [error,setError]=useState("");
  const [retry,setRetry]=useState(0);
  const preview=window.jarvisWindow?null:chat.state.messages;
  useEffect(()=>{
    setReport(undefined);setError("");setExpanded("");setLimit(5);
    const q=query.trim();
    if(!q)return;
    let active=true;
    async function load(){
      const api=window.jarvisWindow;
      if(!api){
        const lines:Line[]=preview??[];
        const matches=lines.filter(m=>m.text.toLowerCase().includes(q.toLowerCase()));
        const results:ConversationSearchHit[]=matches.map(m=>({
          role:m.role==="user"?"dan":"jarvis",snippet:m.text,messageId:m.id,sessionId:"preview",at:"",source:"chat"
        }));
        setReport({hasMore:false,results:source&&source!=="chat"?[]:results.reverse()});
        return;
      }
      if(!account)throw Error("Sign in to search the conversation.");
      const from=range?new Date(Date.now()-Number(range)*86400000).toISOString().slice(0,10):undefined;
      const data=await api.workspace<ConversationSearchPage>("conversationSearch",{q,source:source||undefined,from,limit:50});
      if(!active)return;
      if(!Array.isArray(data.results))throw Error("Conversation search unavailable.");
      setReport(data);
    }
    const timer=setTimeout(()=>void load().catch(e=>{if(active)setError(e.message);}),320);
    return ()=>{active=false;clearTimeout(timer);};
  },[query,source,range,account,retry,preview]);
  if(!query.trim())return null;
  return <section className="conversation-search">
    <header><h2>Conversation</h2>
      <SelectField label="Source" value={source} onChange={setSource}>
        <option value="">All sources</option>
        {Object.entries(sources).map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </SelectField>
      <SelectField label="Date" value={range} onChange={setRange}>
        <option value="">Any time</option><option value="7">Past week</option>
        <option value="30">Past month</option><option value="365">Past year</option>
      </SelectField>
    </header>
    {error?<p role="alert">{error} <Button variant="quiet" onClick={()=>setRetry(n=>n+1)}>Retry</Button></p>
      :!report?<p role="status">Searching the conversation…</p>
      :!report.results.length?<p>No matching messages.</p>
      :report.results.slice(0,limit).map(hit=>{
        const open=expanded===hit.messageId;
        const Icon=icons[hit.source]??ChatCircleText;
        const stamp=hit.at?new Date(hit.at).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"}):"";
        return <div key={hit.messageId}>
          <Button variant="row" aria-expanded={open} onClick={()=>onHit?onHit(hit):setExpanded(open?"":hit.messageId)}>
            <Icon size={20}/>
            <span className="library-row-text"><strong>{hit.snippet}</strong><small>{[hit.role==="dan"?"You":"Jarvis",sources[hit.source],stamp].filter(Boolean).join(" · ")}</small></span>
            {open?<CaretDown size={15}/>:<CaretRight size={15}/>}
          </Button>
          {open&&<Context hit={hit}/>}
        </div>;
      })}
    {report&&report.results.length>limit?<Button variant="quiet" onClick={()=>setLimit(n=>n+10)}>More messages</Button>
      :report?.hasMore&&<small>Refine your search for more matches.</small>}
  </section>;
}
