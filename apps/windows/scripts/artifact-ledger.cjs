"use strict";
// What Chromium did for each document view, kept apart from what the page was told. A "loaded" report is the manager's word that one view reached
// dom-ready; it is not a load. Only a navigation of a view's WebContents is. So the ledger keeps four things apart, each stamped on one clock: the open
// and close calls the page made, every document page that began loading (one WebContents, its navigations, dom-ready, finish and destruction, with its
// process and frame identities), every "loaded" report with the WebContents it came from, and when a held one was released.
// Used by check-html-integrated.cjs; the counting is tested in tests/workspace-display.test.mjs without a browser.
// Everything here is a stamp taken in the main process. `readBoot:false` also drops the one read the ledger makes into a document (its nonce, at dom-ready), so
// a lean run sends nothing into any view.

const tagOf=(id,token)=>String(id).slice(-4)+(token?"#"+token:"");

function createLedger({note=()=>{},clock=Date.now(),now=()=>Date.now(),readBoot=true}={}){
  const marks={asked:[],closed:[],pages:[],reports:[]};
  const origin=new Map(),done=[];
  const elapsed=()=>now()-clock;
  const forget=()=>{done.push(...spansOf());for(const list of Object.values(marks))list.length=0;};
  const pageOf=contents=>marks.pages.find(p=>p.wc===contents.id);
  // A fault in the bookkeeping must never become a fault of the document it watches.
  const guard=work=>(...args)=>{try{work(...args);}catch(error){note("ledger error",String(error?.message??error));}};

  /** Watches one WebContents. Only main-frame navigations to a stored document count, and a same-document one (a hash change) is not a load. */
  function adopt(contents){
    let page=null;
    contents.on("did-start-navigation",guard(details=>{
      if(!details.isMainFrame||details.isSameDocument||!String(details.url).startsWith("jarvis-artifact:"))return;
      const asked=origin.get(details.url);
      if(!page||!marks.pages.includes(page)){
        // The first navigation of this view, or the first since the count was cleared: a new record, whose id is the document the open request asked for.
        // `t` is when the first navigation began, committed, reached dom-ready and finished, and `pidStart`/`pidCommit`/`pid` which process the view was in at
        // each of the first three: a load that is slow before it commits is waiting on the browser side (starting the process, serving the document), one
        // that is slow after it is the document itself.
        page={seq:marks.pages.length+1,wc:contents.id,contents,id:asked?.id??null,token:asked?.token??null,navs:0,domReady:0,finished:0,failed:0,boot:null,pid:null,pidStart:null,pidCommit:null,t:{start:null,commit:null,dom:null,finish:null},at:elapsed()};
        marks.pages.push(page);
      }
      page.navs++;
      page.t.start??=elapsed();page.pidStart??=contents.getOSProcessId();
      const frame=details.frame;
      page.frame=frame?[frame.processId,frame.routingId,frame.frameTreeNodeId].join("/"):null;
      note("load requested","wc",contents.id,"nav",page.navs,"of page",page.seq,tagOf(page.id,page.token),"frame",page.frame,"pid",page.pidStart);
    }));
    contents.on("did-navigate",guard(()=>{
      if(!page)return;
      page.t.commit??=elapsed();page.pidCommit??=contents.getOSProcessId();
      note("committed","wc",contents.id,tagOf(page.id,page.token),"pid",page.pidCommit);
    }));
    contents.on("dom-ready",guard(()=>{
      if(!page)return;
      page.domReady++;page.pid=contents.getOSProcessId();page.t.dom??=elapsed();
      note("dom-ready","wc",contents.id,"x"+page.domReady,tagOf(page.id,page.token),"pid",page.pid);
      // The document's own nonce: a second load of the same document has a different one, a repeated event on one load has the same.
      if(readBoot)contents.executeJavaScript("window.__boot").then(boot=>{page.boot??=boot;},()=>{});
    }));
    contents.on("did-finish-load",guard(()=>{if(page){page.finished++;page.t.finish??=elapsed();note("finish-load","wc",contents.id,tagOf(page.id,page.token));}}));
    contents.on("did-fail-load",guard((_event,code,reason,_url,isMainFrame)=>{if(page&&isMainFrame){page.failed++;note("fail-load","wc",contents.id,code,reason);}}));
    contents.once("destroyed",guard(()=>{if(page){page.gone=elapsed();note("destroyed","wc",contents.id,tagOf(page.id,page.token));}}));
  }

  /** The page asked the manager to open a document: remembered by url, so a navigation to that url is a load of that document for that open. */
  const opened=input=>{
    marks.asked.push({id:input?.id,token:input?.token,at:elapsed()});
    if(typeof input?.url==="string")origin.set(input.url,{id:input.id,token:input.token});
  };
  const closed=input=>{marks.closed.push({id:input?.id,through:input?.through,keep:!!input?.keep,at:elapsed()});};

  /** The manager reported "loaded" for `value.id` from `contents` (the view it holds for that id, or null). `result` is what the fault did to it. */
  const reported=(value,contents,result)=>{
    const page=contents?pageOf(contents):null;
    // A load that was never matched to an open request takes the document it reports for.
    if(page)page.id??=value.id;
    const report={id:value.id,token:value.token,wc:contents?.id??null,result,at:elapsed()};
    marks.reports.push(report);
    return report;
  };

  /** What happened to one document, counted by what each thing is: open requests, WebContents created, navigations started, dom-ready events, reports
   *  made and views still alive. Two reports do not make a second load; `cause` says which it was. */
  const tally=id=>{
    const pages=marks.pages.filter(p=>p.id===id),count=field=>pages.reduce((n,p)=>n+p[field],0);
    const loads=count("navs"),reports=marks.reports.filter(r=>r.id===id).length;
    return {asked:marks.asked.filter(a=>a.id===id).length,closed:marks.closed.filter(a=>a.id===id).length,pages:pages.length,loads,domReady:count("domReady"),reports,
      alive:pages.filter(p=>!p.contents.isDestroyed()).length,boots:new Set(pages.map(p=>p.boot).filter(b=>b!=null)).size,
      cause:!loads?"no load seen":loads>1?"a second load was requested":reports>1?"one load, reported more than once":"one load, one report"};
  };

  /** Why one load took as long as it did: the open request's own phases (each in ms after the request) and, over the same stretch, what the sampled
   *  processes and the main process's loop were doing. `since` picks the first open request of `id` made at or after it. `samples` are
   *  `{at,cpu,browser,gpu,tabs}` (Electron's own CPU percentages, summed per kind) and `lag` is `{at,drift}` for each time the main loop ran late.
   *  Only the stretch up to dom-ready counts, or up to now when the page never got there. */
  const why=(id,since=0,{samples=[],lag=[]}={})=>{
    const ask=marks.asked.find(a=>a.id===id&&a.at>=since)?.at;
    if(ask==null)return null;
    const page=marks.pages.find(p=>p.id===id&&p.at>=ask)??null,end=page?.t.dom??elapsed();
    const rel=value=>value==null?null:Math.round(value-ask);
    const inside=samples.filter(s=>s.at>=ask&&s.at<=end),late=lag.filter(l=>l.at>=ask&&l.at<=end);
    const top=field=>inside.length?Math.round(Math.max(...inside.map(s=>s[field]??0))):null;
    return {waited:Math.round(end-ask),domReady:page?.t.dom!=null,
      phases:page?{start:rel(page.t.start),commit:rel(page.t.commit),dom:rel(page.t.dom),finish:rel(page.t.finish)}:null,
      pid:page?{start:page.pidStart,commit:page.pidCommit,ready:page.pid}:null,
      processes:{samples:inside.length,cpu:top("cpu"),browser:top("browser"),gpu:top("gpu"),tabs:top("tabs")},
      loop:{late:late.length,worst:late.length?Math.max(...late.map(l=>l.drift)):0}};
  };

  /** One row per load that was matched to a document, with each phase in ms after the open request that asked for it (`at` is when that request was made
   *  on the run's clock). `report` is when the manager's "loaded" report was made and `delivered` when a held one was released. Rows survive `forget`, so a
   *  case that clears the count does not lose its loads from the end-of-run timing line. */
  const spansOf=()=>marks.pages.filter(p=>p.id!=null).map(p=>{
    const ask=marks.asked.filter(a=>a.id===p.id&&a.at<=p.at).at(-1)?.at??p.at,report=marks.reports.find(r=>r.wc===p.wc);
    const rel=value=>value==null?null:Math.round(value-ask);
    return {doc:tagOf(p.id),at:Math.round(ask),start:rel(p.t.start),commit:rel(p.t.commit),dom:rel(p.t.dom),finish:rel(p.t.finish),report:rel(report?.at),delivered:rel(report?.deliveredAt)};
  });
  const spans=()=>[...done,...spansOf()];

  return {marks,elapsed,forget,adopt,opened,closed,reported,tally,why,spans};
}

module.exports={createLedger,tagOf};
