import { validAttachmentId } from "../shared/attachments.mjs";
import { validMailSelection } from "../shared/mail-routes.mjs";
import { briefingChatRefusals, validRef } from "../shared/home-briefing-wire.mjs";
import { decodeStoredPress, sameSubmissionId, validSubmissionId } from "../shared/submission-history.mjs";
import { chatExpectation, lookupSubmission } from "../shared/submission-lookup.mjs";
// A saved reply arrives whole in one `done` or `interrupted` event, and again when the reply is reattached. The server keeps up to 4 Mi characters of its
// blocks and native results (8 MiB as NVARCHAR, migration 0175) and streams at most 1 Mi of its words (recoverable-chat.ts).
const chatEventLimit=6*1024*1024;
export async function* readEvents(body, maxLength=2_000_000) {
  if(!body) throw new Error("The chat stream did not open.");
  const decoder=new TextDecoder();
  let pieces=[],length=0,tail="";
  for await (const chunk of body) {
    const text=decoder.decode(chunk,{stream:true});
    pieces.push(text);length+=text.length;
    // Only new text can end an event. Rescanning a large unfinished one on every chunk would stall the app.
    const probe=tail+text;tail=probe.slice(-3);
    if(/\r?\n\r?\n/.test(probe)){
      let buffer=pieces.join(""),boundary;
      while ((boundary=buffer.match(/\r?\n\r?\n/))) {
        if(boundary.index>maxLength)throw new Error("The event exceeded the supported size.");
        const entry=buffer.slice(0,boundary.index);
        buffer=buffer.slice(boundary.index+boundary[0].length);
        let name="message";const lines=[];
        for(const line of entry.split(/\r?\n/)){
          if(line.startsWith("event:")) name=line.slice(6).trim();
          else if(line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /,""));
        }
        if(lines.length)yield {name,data:JSON.parse(lines.join("\n"))};
      }
      pieces=[buffer];length=buffer.length;tail=buffer.slice(-3);
    }
    // A separator that has only partly arrived is not part of the event, so chunking cannot change what fits.
    const arriving=tail.match(/(?:\r?\n\r?|\r)$/)?.[0].length??0;
    if(length-arriving>maxLength) throw new Error("A chat event exceeded the supported size.");
  }
}
export function createChatTransport(request, emit, origins){
  let sessionId=null, active=null, detached=null, generation=0, opening=false;
  const valid=id=>typeof id==="string"&&/^[1-9]\d{0,18}$/.test(id);
  // The press identity of the server contract: a canonical UUID in either case, compared case-insensitively, never another form.
  const validSubmission=validSubmissionId,sameSubmission=sameSubmissionId;
  // Where each press was posted from this app (lowercased id -> sessions, kinds, steered turns). A receipt is believed only when it
  // names one of these; nothing here is persisted, so after a restart or sign-out a press has no proof to compare with.
  const posted=new Map();
  function notePost(id,kind,session,target){
    const key=id.toLowerCase();
    const entry=posted.get(key)??{sessions:new Set(),kinds:new Set(),targets:new Set()};
    entry.sessions.add(session);entry.kinds.add(kind);if(target)entry.targets.add(target);
    posted.delete(key);posted.set(key,entry);
    if(posted.size>64)posted.delete(posted.keys().next().value);
  }
  // A press is posted again only into the conversation it was first posted to. After the app followed a reply into another conversation (`resume`) the
  // press is not sent into that one, before any file, frame or request leaves: the id would be a second message there, not the first one's retry.
  function inOriginalConversation(submissionId){
    const own=submissionId?posted.get(submissionId.toLowerCase()):undefined;
    if(own&&!own.sessions.has(sessionId))throw new Error("That message was sent in another conversation, so it was not sent into this one. Your text, files and Home message are kept and nothing was sent again.");
  }
  const base=()=>"/conversation/sessions/"+sessionId;
  const echoState=(got,ours)=>got===undefined?"absent":sameSubmission(got,ours)?"matched":"mismatch";
  async function pump(res,turn){
    let finished=false;
    try{
      for await(const event of readEvents(res.body,chatEventLimit)){
        if(active!==turn)break;
        // Only the first user message of a turn this app started can echo its press; any other turn carries no echo at this contract.
        let echo;
        if(event.name==="user" && !turn.messageId && valid(event.data?.id)){
          turn.messageId=event.data.id;
          if(turn.submissionId)echo=echoState(event.data.submissionId,turn.submissionId);
        }
        if(["done","error","superseded"].includes(event.name))finished=true;
        else if(["continued","user","delta","tool_activity"].includes(event.name))finished=false;
        emit({...event,turnId:turn.messageId,own:turn.own,...(echo?{echo}:{})});
      }
      if(active===turn&&!finished)emit({name:"disconnected",data:{error:"The connection ended before a final response. Reconnect to check the turn."}});
    }catch{if(active===turn&&!finished)emit({name:"disconnected",data:{error:"The response stream was interrupted."}});}
    finally{
      if(active===turn){
        detached=!finished&&turn.messageId?{sessionId,messageId:turn.messageId,own:turn.own}:null;
        active=null;
      }
    }
  }
  const readJson=async response=>{
    try{const raw=await response.text();return raw.length<=8000?JSON.parse(raw):null;}catch{return null;}
  };
  // What a 409 from Send or Steer means, read only from a body that validates. Returns the typed "already sent" answer, throws a
  // plain refusal that says why nothing was sent, or returns null when the body does not prove either (the caller words that as uncertain).
  // Nothing here sends again: a refusal never retries, and the words stay with the owner.
  function classifyConflict(said,revision,route){
    if(!said||typeof said!=="object"||Array.isArray(said)||typeof said.code!=="string")return null;
    const ids=["sessionId","turnId","messageId"].every(key=>said[key]===undefined||valid(said[key]));
    if(!ids)return null;
    if(said.code==="draft_already_sent"){
      const {draftRevision,sentRevision}=said;
      // A refusal by identity (contracts ccdabd0e4, bdb52126b, e4ce2b75b): the text was a composite (a draft plus the passages written after it) and an earlier revision of it was already
      // sent. Nothing was stored for this request, so no id names a message; `sentMessageId` is the message that holds the earlier revision `sentRevision` only, never this text, and
      // `currentRevision` is the draft that remains (the wire is unchanged: A@1, A+P@2, A+P+Q@3, A+P+Q+R@4, a late A+P accepted at @2 leaves Q+R at @5). `gap` is how many revisions lie
      // between what was sent and what remains, measured from `sentRevision` to `currentRevision`, not from the text's own revision: the single cut (a Send of r that commits against the
      // composite r+1 and leaves only the passage at r+2) is the only shape that proves the earlier part is exactly the draft before the last passage, and it is `gap` 1. Every other span
      // (stale @3 and stale @4 both span 2 to 5, and one passage plus an edit saved after the cut has the same wire shape) leaves it unknown which words the earlier message holds, so that is never
      // read from `sentMessageId` or from a one-revision marker. Believed only in this exact shape; any other `reason`, shape or id leaves the outcome unproven.
      if(said.reason!==undefined){
        const {currentRevision,sentMessageId,sentSessionId}=said;
        if(said.reason!=="superseded_composite"||!Number.isInteger(revision)||draftRevision!==revision||!Number.isInteger(sentRevision)||sentRevision<0||sentRevision>=draftRevision)return null;
        if(!Number.isInteger(currentRevision)||currentRevision<=draftRevision||!valid(sentMessageId)||(sentSessionId!==undefined&&!valid(sentSessionId)))return null;
        if(said.messageId!==undefined||said.sessionId!==undefined||said.turnId!==undefined)return null;
        return {draftSuperseded:{draftRevision,sentRevision,currentRevision,gap:currentRevision-sentRevision-1,sentMessageId,...(sentSessionId!==undefined?{sentSessionId}:{})}};
      }
      if(!Number.isInteger(revision)||draftRevision!==revision||!Number.isInteger(sentRevision)||sentRevision<draftRevision)return null;
      const exact=sentRevision===draftRevision;
      // Only the exact revision names the accepted message; a newer sent revision is somebody else's text, so a `sentMessageId` on an older refusal is never read as this
      // text's receipt (it may hold a composite, or unrelated work). A steered message has no turn.
      if(said.messageId!==undefined&&!exact)return null;
      if(said.turnId!==undefined&&said.turnId!==said.messageId)return null;
      return {draftAlreadySent:{draftRevision,sentRevision,exact,
        ...(said.messageId!==undefined?{messageId:said.messageId}:{}),
        ...(said.sessionId!==undefined?{sessionId:said.sessionId}:{}),
        ...(said.turnId!==undefined?{turnId:said.turnId}:{}),
        ...(said.sessionId!==undefined&&sessionId!==null?{inThisConversation:said.sessionId===sessionId}:{})}};
    }
    if(said.draftRevision!==undefined&&said.draftRevision!==revision)return null;
    // `stopping` comes only from the server and only as a boolean; anything else does not prove why the reply is still there.
    if(said.stopping!==undefined&&typeof said.stopping!=="boolean")return null;
    if(route==="send"&&said.code==="chat_turn_active"){
      if(said.stopping===true)throw new Error("Another reply is being stopped in this conversation, so this message was not started. Your text is still here and was not sent. Send it again when that reply has stopped.");
      throw new Error("Another reply is still running in this conversation, so this message was not started. Your text is still here and was not sent. Send it again to add it to that reply.");
    }
    if(route==="steer"){
      if(said.code==="no_active_turn")throw new Error("That reply has already finished, so the follow-up was not added to it. Your text is still here and was not sent.");
      if(said.code==="turn_stopping")throw new Error("That reply is being stopped, so the follow-up was not added to it. Your text is still here and was not sent.");
      if(said.code==="turn_finishing")throw new Error("That reply is just finishing, so the follow-up was not added to it. Your text is still here and was not sent.");
      if(said.code==="turn_mismatch")throw new Error("A different reply is running now, so the follow-up was not added to the one you chose. Your text is still here and was not sent.");
    }
    return null;
  }
  // The server's answer to a press it already holds (contract: submission_received / submission_conflict). It is believed only when
  // it names this very press, this app's session, a kind this app posted and ids that fit that kind; anything else proves nothing and
  // returns null, so the caller treats it as an unproven refusal. Receipt means stored, never answered, and nothing is sent again.
  function classifyReceipt(said,submissionId){
    if(!submissionId||!said||typeof said!=="object"||Array.isArray(said))return null;
    if(said.code!=="submission_received"&&said.code!=="submission_conflict")return null;
    const own=posted.get(submissionId.toLowerCase());
    if(!own||!sameSubmission(said.submissionId,submissionId))return null;
    const id=submissionId.toLowerCase();
    if(said.code==="submission_conflict")return {submissionConflict:{submissionId:id}};
    // The attachable turn, when present, is the source.
    if(said.turnId!==undefined&&(!valid(said.turnId)||said.turnId!==said.sourceTurnId))return null;
    const stored=storedPress(own,id,said);
    return stored?{submissionReceived:{...stored,...(said.turnId!==undefined?{turnId:said.turnId}:{})}}:null;
  }
  // One stored message that names this press, read from an answer or from the owner's reads, against what this app posted: a kind it
  // posted, a session it posted to, ids that fit the kind. A turn is its own source; a steered message belongs to a reply this app steered with this press.
  function storedPress(own,id,said){
    if(!["turn","steer"].includes(said.kind)||!own.kinds.has(said.kind))return null;
    if(!["sessionId","messageId","sourceTurnId"].every(key=>valid(said[key]))||!own.sessions.has(said.sessionId))return null;
    if(said.kind==="turn"&&said.sourceTurnId!==said.messageId)return null;
    if(said.kind==="steer"&&!own.targets.has(said.sourceTurnId))return null;
    return {submissionId:id,kind:said.kind,sessionId:said.sessionId,messageId:said.messageId,sourceTurnId:said.sourceTurnId,inThisConversation:said.sessionId===sessionId};
  }
  // A submission answer that does not match this press is neither a receipt nor a refusal: the message may or may not be stored, so the caller keeps everything and says so.
  const unprovenReceipt=said=>said?.code==="submission_received"||said?.code==="submission_conflict"?{submissionUnproven:true}:null;
  async function submit(text, revision, attachmentIds, visual, mailSelection, homeBriefingRef, submissionId) {
    if(typeof text!=="string"||!text.trim()||text.length>20000)throw new Error("Enter a message of up to 20,000 characters.");
    if(submissionId!==undefined&&submissionId!==null&&!validSubmission(submissionId))throw new Error("Invalid submission id.");
    if(submissionId===null)submissionId=undefined;
    if(mailSelection!==undefined&&mailSelection!==null&&!validMailSelection(mailSelection))throw new Error("Invalid mail selection.");
    if(homeBriefingRef!==undefined&&homeBriefingRef!==null){
      if(!validRef(homeBriefingRef))throw new Error("Invalid Home message.");
      if(mailSelection)throw new Error("A Home message and a Mail message cannot be sent together.");
    }
    if(attachmentIds!==undefined && (!Array.isArray(attachmentIds)||attachmentIds.length>5||!attachmentIds.every(validAttachmentId)||new Set(attachmentIds).size!==attachmentIds.length))throw new Error("Invalid attachments for this message.");
    inOriginalConversation(submissionId);
    if(active||opening)throw new Error("Jarvis is already responding.");
    const captured=origins?.captureOrigin();
    const start=generation;opening=true;
    try {
      if(!sessionId){
        const created=await (await request("POST","/conversation/sessions",{channel:"chat"})).json();
        if(start!==generation)return;
        if(!valid(created.id))throw new Error("The server returned an invalid session.");
        sessionId=created.id;
      }
      const windowsOrigin=await origins?.resolveOrigin(captured);
      if(start!==generation)return;
      // Bound to the page the owner is on, so the model can open another one for them; without a binding it only talks.
      const uiBinding=await origins?.uiHeaders?.(captured);
      if(start!==generation)return;
      let visualContext;
      if(visual!==undefined){
        if(!["camera","screen"].includes(visual?.source)||typeof visual.frame!=="string"||
          visual.frame.length>1400000||!/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(visual.frame)){
          throw Error("Invalid visual frame. Check the preview and try again.");
        }
        const turnId=crypto.randomUUID();
        const result=await (await request("POST","/screen/frames",{
          sessionId,frame:visual.frame,mode:"handle",turnId,
        })).json();
        if(start!==generation)return;
        if(result.turnId!==turnId||typeof result.frameId!=="string"||
          !/^[A-Za-z0-9_-]{1,128}$/.test(result.frameId)||!Number.isFinite(Date.parse(result.capturedAt))){
          throw Error("Jarvis could not confirm this frame.");
        }
        visualContext={source:visual.source,turnId,frameId:result.frameId,capturedAt:result.capturedAt};
      }
      origins?.confirmShare?.(captured);
      const briefed=homeBriefingRef?{homeBriefingRef:{id:homeBriefingRef.id,revision:homeBriefingRef.revision}}:{};
      const payload={text,...(visualContext?{visualContext}:{}),engine:"pi",...(windowsOrigin?{windowsOrigin}:{}),...briefed,...(captured?.share?{sharedScreenContext:captured.share}:{}),...(Number.isInteger(revision)?{draftRevision:revision}:{}),...(attachmentIds?.length?{attachmentIds}:{}),...(mailSelection?{mailSelection:{accountId:mailSelection.accountId,threadId:mailSelection.threadId,messageId:mailSelection.messageId,revision:mailSelection.revision}}:{}),...(submissionId?{submissionId}:{})};
      if(submissionId)notePost(submissionId,"turn",sessionId);
      // Only a turn that names a Home message may be refused for it, and only with the two answers the contract defines.
      const response=await request("POST",base()+"/turns",payload,{Accept:"text/event-stream",...uiBinding},homeBriefingRef?[409,503]:[409],true);
      // The server refused to start a second turn here, usually because another device's reply is still running. Nothing was
      // sent, nothing is sent again, and the words stay with the owner; steering that reply is a separate, explicit action.
      if(response.status===409||(homeBriefingRef&&response.status===503)){
        const said=await readJson(response);
        if(homeBriefingRef){
          if(response.status===409&&said?.error==="stale_briefing")throw new Error(briefingChatRefusals.stale);
          if(response.status===503&&said?.error==="briefing_unavailable")throw new Error(briefingChatRefusals.unavailable);
        }
        const typed=response.status===409?(classifyReceipt(said,submissionId)??classifyConflict(said,revision,"send")):null;
        if(typed)return typed;
        const unproven=response.status===409?unprovenReceipt(said):null;
        if(unproven)return unproven;
        if(homeBriefingRef)throw new Error("Jarvis returned HTTP "+response.status+".");
        throw new Error("Jarvis refused to start this message (HTTP 409), and that does not show why. Your text is still here and was not sent. Check the conversation, then send it again yourself.");
      }
      if(start!==generation){await response.body?.cancel();return;}
      detached=null;active={messageId:null,own:true,...(submissionId?{submissionId}:{})};void pump(response,active);
    }finally{if(start===generation)opening=false;}
  }
  return {
    send:submit,
    async resume(){
      if(active||opening)return !!active;
      const start=generation;opening=true;
      try{
        let turn=detached;
        if(!turn){
          const {turns}=await(await request("GET","/conversation/turns/active")).json();
          turn=turns.find(t=>t.sessionId===sessionId)??(turns.length===1?turns[0]:null);
        }
        if(start!==generation||!turn||!valid(turn.sessionId)||!valid(turn.messageId))return false;
        const response=await request("GET","/conversation/sessions/"+turn.sessionId+"/turns/"+turn.messageId+"/events",undefined,{Accept:"text/event-stream"},[404],true);
        if(start!==generation){await response.body?.cancel();return false;}
        if(response.status===404){detached=null;await response.body?.cancel();return false;}
        // A turn this transport started stays its own after a reconnect; any other turn was started elsewhere.
        sessionId=turn.sessionId; active={messageId:turn.messageId,own:turn.own===true};void pump(response,active);return true;
      }finally{if(start===generation)opening=false;}
    },
    async stop(){
      if(!active?.messageId)throw new Error("Waiting for the server to acknowledge this turn.");
      await request("POST",base()+"/turns/"+active.messageId+"/cancel");
    },
    // Looks for a press whose answer was lost by its own id, never by its words or its `own` flag. First the owner-scoped lookup of that one press (contract ba8fd761e),
    // asked with what this app posted (its conversation, its kind and, for a Steer, the reply it steered): a 200 that names exactly that press is positive proof whatever the
    // History holds, so it reaches past the bounded scan below. Then, as before, /turns/active names the press that opened a running turn (a Send, never a Steer) and history names
    // a stored message with its kind and the turn it belongs to. Only a press this app posted, in a session it posted to, can match, and `storedPress` keeps a Send's own source
    // apart from a Steer's target; a message without this id (an older server, another device's identical words, a press still before its commit) proves nothing either way, and
    // neither does a 404, 409, 503, a failed or unreadable lookup or a scan that finds nothing, so none of them refuses, redirects or clears anything. It proves storage only: nothing
    // is sent, no stream is opened, and neither the active reply nor Stop and Steer move, so a later reply is never taken for the press.
    async find(submissionId){
      if(!validSubmission(submissionId))return null;
      const id=submissionId.toLowerCase(),own=posted.get(id);
      if(!own)return null;
      const start=generation;
      const only=set=>set.size===1?[...set][0]:undefined;
      const expect=chatExpectation({kind:only(own.kinds),sessionId:only(own.sessions),target:only(own.targets)});
      if(expect){
        const answer=await lookupSubmission({read:path=>request("GET",path,undefined,undefined,[404,409,503]),epoch:()=>generation},id,expect);
        if(start!==generation)return null;
        const looked=answer.state==="stored"?storedPress(own,id,answer):null;
        if(looked)return {submissionReceived:{...looked,...(answer.answerMessageId!==undefined?{answered:true}:{})}};
      }
      const listed=await(await request("GET","/conversation/turns/active")).json();
      if(start!==generation)return null;
      const running=Array.isArray(listed?.turns)?listed.turns.find(turn=>turn&&typeof turn==="object"&&sameSubmission(turn.submissionId,id)):undefined;
      if(running){
        const stored=storedPress(own,id,{kind:"turn",sessionId:running.sessionId,messageId:running.messageId,sourceTurnId:running.messageId});
        if(stored)return {submissionReceived:stored};
      }
      let before;
      for(let page=0;page<3;page++){
        const read=await(await request("GET","/conversation/history?limit=50"+(before?"&before="+before:""))).json();
        if(start!==generation)return null;
        const row=Array.isArray(read?.messages)?read.messages.find(message=>message&&typeof message==="object"&&message.role==="dan"&&sameSubmission(message.submissionId,id)):undefined;
        if(row){
          // A kind this app does not know (a newer server), a voice press and a field that does not fit all prove nothing here.
          const decoded=decodeStoredPress(row);
          const stored=decoded.state==="press"?storedPress(own,id,decoded):null;
          return stored?{submissionReceived:stored}:null;
        }
        if(!valid(read?.nextCursor))break;
        before=read.nextCursor;
      }
      return null;
    },
    // A reply started on another device is steered only when the owner chose that exact reply (`explicitTarget` is its id).
    // Matching the conversation is never enough.
    async steer(text,revision,expectedTurn,explicitTarget,submissionId){
      if(submissionId===null)submissionId=undefined;
      if(submissionId!==undefined&&!validSubmission(submissionId))throw new Error("Invalid submission id.");
      if(!valid(expectedTurn)||active?.messageId!==expectedTurn)
        throw new Error("That reply is no longer active. Your follow-up is still in the composer.");
      if(!active.own&&explicitTarget!==expectedTurn)
        throw new Error("That reply was not started in this app, so the follow-up was not added to it. Your text is still here.");
      if(!active || typeof text!=="string" || !text.trim() || text.length>20000)throw new Error("Enter a follow-up to the active reply.");
      inOriginalConversation(submissionId);
      if(submissionId)notePost(submissionId,"steer",sessionId,expectedTurn);
      const result=await request("POST",base()+"/steer",{text,...(Number.isInteger(revision)?{draftRevision:revision}:{}),...(submissionId?{submissionId}:{})},{"x-jarvis-turn-id":expectedTurn},[409]);
      if(result.status===409){
        const said=await readJson(result);
        const typed=classifyReceipt(said,submissionId)??classifyConflict(said,revision,"steer");
        if(typed)return typed;
        const unproven=unprovenReceipt(said);
        if(unproven)return unproven;
        throw new Error("Jarvis did not accept the follow-up (HTTP 409), and that does not show whether it was added. Your text is still here; check the conversation before sending it again.");
      }
      const accepted=await result.json();
      // The acceptance names this press when the server kept it; an echo that names another press or another reply is not an answer to this follow-up.
      if(submissionId&&accepted&&typeof accepted==="object"&&(accepted.submissionId!==undefined&&!sameSubmission(accepted.submissionId,submissionId)||accepted.sourceTurnId!==undefined&&accepted.sourceTurnId!==expectedTurn))
        throw new Error("The server could not confirm the change: its answer did not match this follow-up.");
      return accepted;
    },
    reset(){generation++;active=null;detached=null;sessionId=null;opening=false;posted.clear();},
  };
}
