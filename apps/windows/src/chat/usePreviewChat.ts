import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  chatTransition,
  sampleConversation,
  initialChat,
  isBusy,
  sampleTranscript,
} from "../../shared/chat.mjs";
import type { JarvisOrbState } from "../orb/orb-state";

import { localDate, type Task } from "../library/useLibrary";

import { mergeActivity, type ToolCall } from "./ToolActivity";
import { belongsToQuestion, observeLiveRows, observeStep, settleSteps, type Step, type StepData } from "./synapse-model";
import { mailToolFinished, mailTurnSubmitted } from "../mail/useMailBackground";
import { getMailDraft, getMailSelection, type DraftTarget, type MailAsk } from "../mail/assist";
import { followUpRef, followUpSelection, forgetFollowUp, forgetFollowUpOf, outdateBriefing } from "../home/briefing-store.mjs";
import { briefingStreamRefusal, isBriefingCallLoss, isBriefingChatRefusal } from "../../shared/home-briefing-wire.mjs";
import {
  completeInsightTurn,
  emptyInsightsStore,
  recordPublicUpdate,
  recordToolInsight,
  startInsightTurn,
  voiceWorkInsights,
  type InsightsStore,
} from "./chat-insights";
import { devicePreferences } from "../ui/device-preferences";
import { callEnded } from "../ui/call-end";
import { useDesktopVoice, type LateReceipt, type ReplyUnavailable } from "./useDesktopVoice";
import { useLiveTrialVoice, type Look } from "./useLiveTrialVoice";
import { maxText, refusals, rejectionText, unconfirmedNotice } from "../../shared/voice-text-wire.mjs";
import { useAttachments } from "./useAttachments";
import { useSharedDraft } from "./useSharedDraft";
import { voiceKeeper, type VoicePress } from "../../shared/voice-presses.mjs";
// A stored owner message with the press identity the server keeps on /conversation/history (contract 0b574edb4, voice presses 337a36814).
type OwnerMessage={id:string;role:string;text:string;at:string;blocks?:unknown[];nativeResults?:unknown[];toolCalls?:unknown[];sessionId?:string;channel?:string;submissionId?:string;submissionKind?:string;submissionDispatch?:string;sourceTurnId?:string};
type MailSelection={accountId:string;threadId:string;messageId:string;revision:string};
// The revision moves when the email is read, so it does not make a question about that email a different message.
const sameEmail=(a?:MailSelection,b?:MailSelection)=>a?.accountId===b?.accountId&&a?.threadId===b?.threadId&&a?.messageId===b?.messageId;
type Guard={id:string;keys:string[];selection:number;same?:{text:string;mail?:MailSelection}};
type VisualFrame={source:"screen"|"camera";frame:string};
/** One Send or Steer exactly as it was made, so an explicit retry can post the same press again. `raw` is the words as typed (the box is
 *  compared with them), `text` the trimmed words. `keys` are the attachment items and `ids` their uploads, `selection` the Home message
 *  the press named (0: none). A press is minted new for every ordinary Send and Steer, also for identical words. `ticket` names this press to the
 *  draft hook (which tracks one message at a time and knows no ids); `box` and `edits` count how often the box changed and how often Dan typed into it
 *  when the press was made (its composer claim, never its words); `revision` is the draft revision it consumes, if any. */
type Press={kind:"turn"|"steer";id:string;text:string;raw:string;ids:string[];keys:string[];names?:string[];selection:number;ticket:number;box:number;edits:number;revision?:number;brief?:{id:string;revision:string};mail?:MailSelection;mailDraft?:DraftTarget|null;visual?:VisualFrame;target?:string;apart?:boolean;refused?:string};
// `apart`: the server refused this press, so it is never sent again or looked for by id, and it is listed apart from the draft rather than assumed sent or unsent. Either the text is a composite
// whose earlier revisions were sent across more than one revision (draft_already_sent, superseded_composite): nothing was stored, but which of its words the earlier message holds is not known.
// Or the server refused the press id (submission_conflict) while its words were not in the box; `refused` says so in the list.
/** One unconfirmed Send or Steer as the composer lists it, oldest first: enough to tell it apart from the others (its words, its files, the Home or Mail message it named), and whether it can be sent again right now or why not. */
export type KeptRequest={id:string;kind:"turn"|"steer";text:string;files:string[];context:string|null;canRetry:boolean;why:string};
const keptExcerpt=(raw:string)=>{const flat=raw.replace(/\s+/g," ").trim();return flat.length>90?flat.slice(0,89).trimEnd()+"…":flat;};
/** A held message is never posted into a reply that runs now; it waits for that reply to finish. Naming a device would claim more than the transport knows. */
export const busyNotice="A reply is still running. Your text is still here and was not sent. Send it again when the reply has finished.";
export const staleReply="That reply changed or finished. Your text is still here and was not sent.";
const shareSteerRefusal="Wait for this reply to finish or stop sharing before steering.";
/** The server already holds this draft revision, so nothing was posted again: either it is this very message (also after a lost
 *  answer), or a newer version of the draft was sent and this text was never stored. */
export const alreadySentNotice="Jarvis already received this message, so nothing was sent again.";
export const alreadySentElsewhereNotice="Jarvis already received this message in another conversation, so nothing was sent again.";
export const newerSentNotice="Jarvis already received a newer version of this draft, so this text was not sent again.";
/** The first part of this text was sent earlier and what was added after it is still unsent. The composite was not stored and is not sent again; the part that remains, and anything typed since, is kept. */
export const supersededNotice="The first part of this text was already sent in an earlier message, so this text was not sent again. What was added after it is kept here, and nothing was sent again.";
/** Several revisions lie between what was sent and this text: the earlier message holds some of these words, and which ones is not known from here. The text was not stored and is not sent again; it is kept in the list as it was, apart from the draft that remains. */
export const supersededGapNotice="Part of this text was already sent in an earlier message, and which part is not known from here, so this text was not sent again. It is kept in the list as it was, and what was added after it stays in the draft. Nothing was sent again.";
export const supersededGapWhy="Part of it is already in an earlier message, so it cannot be sent again as it was.";
/** The owner removed a held request from the list. It is not sent and not looked for again; it may still be stored, so the conversation is where to check. */
export const dismissedNotice="Removed from the list. Jarvis may still have received that message, so check the conversation before you write it again.";
/** The History says this typed Voice message was saved but never handed to Jarvis (the call ended or reconnected, or Dan stopped it first). It was never answered; nothing was sent again and the words stay in the box. */
export const voiceUndispatchedNotice="This typed message is saved, but Jarvis never received it, so it was not answered. Your text is still here and nothing was sent again. Send it yourself when you want an answer.";
/** The answer to a Send or Steer never came, so the server may or may not hold it. Nothing is sent again by itself and nothing is
 *  assumed: the words, files and Home message stay where they are until the owner checks the conversation and decides. */
export const unconfirmedSendNotice="Jarvis did not confirm this message and may already have it. Your text, files and Home message are kept and nothing was sent again. Check the conversation before you send it again.";
export const unconfirmedSteerNotice="Jarvis did not confirm this follow-up and may already have added it to that reply. Your text is kept and nothing was sent again. Check the conversation before you send it again.";
/** The failure came before anything was posted (the draft or a file could not be confirmed), so the message cannot be on the server. */
export const notSentNotice="Nothing was sent: Jarvis could not confirm the draft or the files first. Your text, files and Home message are kept.";
export const keptAttachedNotice=" Anything attached was not sent again and stays attached.";
/** The server holds this very press (same submission id, same words and files) and said so, in its answer to the Send or on the owner-scoped lookup of that press. That proves the message is stored; when a stored answer is located (`answered`) it is
 *  said to be saved in the conversation, never that anything succeeded. The conversation shows it. */
export const receivedNotice=(received:{kind:"turn"|"steer";inThisConversation:boolean;answered?:boolean})=>
  "Jarvis already received this "+(received.kind==="steer"?"follow-up":"message")+(received.inThisConversation?"":" in another conversation")+", so nothing was sent again. It is saved there; "+(received.answered?"an answer to it is saved there too.":"Jarvis may not have answered it yet.");
/** The server refuses this press id: it holds it for different content, or an older record cannot show it was this message (one without the
 *  Mail selection). So nothing is claimed about storage. The box, files and Home message are left as they are and nothing is sent again by itself. */
export const conflictNotice="Jarvis could not confirm this message and may already have it. Nothing was sent again, and your draft, files and Home message are unchanged. Check the conversation before sending again.";
/** A Mail selection is never carried into a later message. */
export const conflictMailNote=" To ask about that email again, open it first.";
export const conflictWhy="Jarvis could not confirm it, so it cannot be sent again from here.";
/** The server said it may hold this press, but its answer did not match what this app sent (other conversation, other message, no proof). It is an unconfirmed send: nothing is released or replayed. */
export const unprovenNotice="Jarvis said it may already hold this message, but that answer did not match what was sent, so nothing was changed. Your text, files and Home message are kept and nothing was sent again. Check the conversation before you send it again.";
/** Files or a Home message that belonged to a message that was not confirmed are never carried silently into a different one. */
export const heldAttachmentsNotice="Files or a Home message from your earlier message are still attached, and that message may already have been sent. Remove them to send something else, or send that message again.";
export const removedContextNotice="Nothing was sent: a file or Home message from a request you removed is still attached, and Jarvis may already have it. Remove it, then add it again if you want it sent.";
/** The files an unconfirmed message carried were removed, so it cannot be posted again as it was (the server compares the files too). */
export const retryFilesGoneNotice="The files of that message were removed, so it cannot be sent again as it was. Your text is still here.";
const stoppingRefusal=/is being stopped/;
const unconfirmedWrite="server could not confirm the change";
function message(row:OwnerMessage,historical=false){
  return {...row,role:row.role==="dan"?"user":"assistant",historical};
}
import {dictatedText,type Insertion} from "./dictated-text";
export function usePreviewChat(tasks: Task[],owner:string|null) {
  const api=window.jarvisWindow;
  const [error,setError]=useState(""), [historyError,setHistoryError]=useState("");
  const [recovery,setRecovery]=useState("");
  const reconnect=useRef<()=>void>(()=>{});
  const [next,setNext]=useState<string|null>(null);
  const [cursorBusy,setCursorBusy]=useState(false);
  const activeOwner=useRef(owner);activeOwner.current=owner;
  const turn=useRef<string|null>(null);
  // A reply that was told to stop and is still unwinding. Steer is not offered on it: the server refuses it (turn_stopping).
  const [stopping,setStopping]=useState(false);
  // The reply running now, as the composer shows it: its id, and whether this app started it (`own`) or only follows it.
  // Send while it runs adds to this exact reply, whichever device started it.
  const runningRef=useRef<{id:string;own:boolean}|null>(null);
  const [running,setRunning]=useState<{id:string;own:boolean}|null>(null);
  const markActive=(id:string|null,own?:boolean)=>{
    const next=id===null?null:{id,own:own??(runningRef.current?.id===id?runningRef.current.own:true)};
    const was=runningRef.current;
    if(was?.id===next?.id&&was?.own===next?.own)return;
    if(was?.id!==next?.id)setStopping(false);
    runningRef.current=next;setRunning(next);
  };
  const sending=useRef(false),pending=useRef<string|null>(null),acceptedTurn=useRef<{id:string;text:string}|null>(null);
  const [activity,setActivity]=useState<string>("");
  const [tools,setTools]=useState<ToolCall[]>([]);
  // Every tool step seen on this device, timed as it arrived, for the full Chat's sources and actions.
  const [steps,setSteps]=useState<readonly Step[]>([]);
  // Account activity whose message is not loaded yet; it is taken when that message arrives.
  const earlySteps=useRef<StepData[]>([]);
  const [insights,setInsights]=useState<InsightsStore>(emptyInsightsStore);
  const [insightPulse,setInsightPulse]=useState(0);
  const agenda = useRef(tasks);
  useEffect(() => {
    agenda.current = tasks;
  }, [tasks]);
  const [state, reduce] = useReducer(chatTransition, api?initialChat:sampleConversation);
  // What the message box holds now, kept in step with every render of it (the hook renders synchronously, React state lags); how often that text changed
  // for any reason; and how often Dan typed or dictated into it. A press stamps both when it is made. A draft revision it consumed is only posted again while the
  // box has not changed, and its files and Home message are only released with it while Dan has not typed since: a draft read that empties the box is not an
  // edit by Dan. This is the composer claim of a press, like a composer's edit count. The words never decide.
  const boxText=useRef(""),boxChanges=useRef(0),typedEdits=useRef(0);
  const renderDraft=useCallback((draft:string)=>{
    if(boxText.current!==draft){boxText.current=draft;boxChanges.current++;}
    reduce({type:"native-patch",patch:{draft}});
  },[]);
  const attachments=useAttachments(owner);
  const attachmentBatch=useRef<string[]>([]);
  // Files and a Home message that Jarvis may already hold with an earlier message (already sent, conflicted, proven or dismissed) never go
  // into another one. Only references are kept (attachment keys and the Home selection number, neither of which ever comes back), one entry
  // per press, dropped once nothing it names is attached. `same` is the one message that may still take them, sent again on purpose.
  const guards=useRef<Guard[]>([]);
  const attachedKeys=useRef<string[]>([]);attachedKeys.current=attachments.items.map(item=>item.key);
  const guard=(id:string,keys:string[],selection:number,same?:Guard["same"])=>{
    const home=followUpRef(owner)?followUpSelection():0,before=guards.current.find(old=>old.id===id);
    guards.current=[...guards.current.filter(old=>old!==before),{id,keys:[...new Set([...before?.keys??[],...keys])],selection:selection||before?.selection||0,same}]
      .map(old=>({...old,keys:old.keys.filter(key=>attachedKeys.current.includes(key)),selection:old.selection===home?home:0}))
      .filter(old=>old.keys.length||old.selection);
  };
  // The press this app has posted and is waiting to see on the stream (`pending` holds its words), and the presses whose outcome is unknown:
  // a lost answer, a mismatched echo, an answer that proved nothing, a stream that ended before the echo. A held press keeps its id, words,
  // files, Home message and share exactly as they were. Only the owner's explicit retry posts one again (same id); every ordinary Send and
  // Steer is a new press with a new id, also for identical words, and never settles, replaces or clears a held one. A held press is released
  // only by proof that the server stores it, by its refusal, by the echo of its own retry, or by the owner's explicit dismiss. Every distinct press is
  // kept, oldest first, with no cap: a new one is appended and a retry of a press keeps its place in line. In memory only.
  const live=useRef<Press|null>(null),held=useRef<Press[]>([]);
  const [heldCount,setHeldCount]=useState(0);
  const hold=(mine:Press|null)=>{
    if(!mine)return;
    const at=held.current.findIndex(old=>old.id===mine.id);
    held.current=at<0?[...held.current,mine]:held.current.map((old,i)=>i===at?mine:old);setHeldCount(held.current.length);
  };
  const release=(id:string)=>{
    const rest=held.current.filter(old=>old.id!==id);
    if(rest.length===held.current.length)return;
    held.current=rest;setHeldCount(rest.length);
  };
  // The draft hook tracks one message at a time and knows no ids, so every Send and Steer takes a ticket and the hook is only told about the ticket it is
  // tracking (`record`, the press that last started it). A settlement for any other press never reaches the hook, so a late answer to an older press
  // cannot take, release or clear the newer message in the box. The words decide nothing.
  const tickets=useRef(0),record=useRef(0),latest=useRef(0),chatSends=useRef(0);
  const mint=(kind:Press["kind"],text:string,ids:string[],keys:string[],selection:number,more:Partial<Press>&Pick<Press,"ticket"|"box"|"edits">):Press=>
    ({kind,id:crypto.randomUUID(),text:text.trim(),raw:text,ids,keys,names:keys.map(key=>attachments.items.find(item=>item.key===key)?.file.name??"file"),selection,...more});
  /** The server took this press (`taken`) or it was refused, failed or left unknown (`released`). Only the press the draft hook is tracking
   *  reaches it; for any other, a taken answer just reads the draft again (the box and the files are not touched). */
  const settle=(ticket:number,how:"taken"|"released",from:string|null)=>{
    if(record.current===ticket){
      if(how==="taken")sharedRef.current.accepted(undefined,from);else sharedRef.current.released();
    }else if(how==="taken")sharedRef.current.refresh();
  };
  /** A press owns the composer's files while it is the newest press made, Dan has typed nothing since and the files are as it left them. The words never decide. */
  const ownsComposer=(mine:Press)=>
    latest.current===mine.ticket&&typedEdits.current===mine.edits
    &&attachments.items.length===mine.keys.length&&attachments.items.every((item,at)=>item.key===mine.keys[at]);
  const proving=useRef(false),proveRef=useRef<()=>void>(()=>{});
  // The words of the latest press, and a follow-up pressed before it could be posted (see `followUp`).
  const lastPress=useRef(""),queued=useRef<{text:string;target:string|null}|null>(null);
  // A queued follow-up is posted after the next render, so it reads the composer's files as they are then.
  const [drainTick,setDrainTick]=useState(0),drain=()=>{if(queued.current)setDrainTick(tick=>tick+1);};
  const shared=useSharedDraft(owner,renderDraft);
  const sharedRef=useRef(shared);sharedRef.current=shared;
  const loaded=useRef(false), reading=useRef(false), again=useRef(false);
  // Replies too large to stream arrive as words only. Their ids wait here, with their conversation, until the saved rows are read.
  const omitted=useRef(new Map<string,string>());
  useEffect(()=>()=>omitted.current.clear(),[owner]);
  const checkpoint=useRef<string|null>(null);
  const conversation=useRef(state);
  conversation.current=state;
  // The account's activity feed also carries other chats and devices, so only work of this call or of a loaded message is kept.
  const takeStep=(data:StepData)=>{
    const current=conversation.current;
    const known=belongsToQuestion(data,current.messages);
    if(known || data.type==="failed" && !data.messageId)setSteps(prev=>observeStep(prev,data,"feed",Date.now()));
    else if(typeof data.messageId==="string"){
      earlySteps.current=[...earlySteps.current,data].slice(-60);
      return true;
    }
    return false;
  };
  useEffect(()=>{
    if(!earlySteps.current.length)return;
    const ready=earlySteps.current.filter(data=>belongsToQuestion(data,state.messages));
    if(!ready.length)return;
    earlySteps.current=earlySteps.current.filter(data=>!ready.includes(data));
    setSteps(prev=>ready.reduce((next,data)=>observeStep(next,data,"feed",Date.now()),prev));
  },[state.messages]);
  useEffect(()=>{setSteps(prev=>observeLiveRows(prev,state.liveWork,Date.now()));},[state.liveWork]);
  async function history(before?:string){
    if(!api||!owner)return;
    const generation=owner;
    if(reading.current){again.current ||= !before;return;}
    reading.current=true;
    if(before)setCursorBusy(true);
    try{
      const sync=!before&&loaded.current;
      const previous=checkpoint.current;
      const rows:OwnerMessage[]=[];
      let cursor=before, newest:string|null=null;
      // SSE may already have supplied the newest row. Only a complete
      // persisted page proves we have all intervening messages.
      for(;;){
        const data=await api.workspace<{messages:OwnerMessage[];nextCursor:string|null}>("history",{limit:50,before:cursor});
        if(activeOwner.current!==generation)return;
        newest ??= data.messages.at(-1)?.id ?? null;
        rows.push(...data.messages);
        if(!sync || !data.nextCursor){
          setNext(data.nextCursor);
          break;
        }
        if(previous && BigInt(data.nextCursor)<=BigInt(previous))break;
        if(cursor && BigInt(data.nextCursor)>=BigInt(cursor))throw Error("Chat history did not advance. Try reconnecting.");
        cursor=data.nextCursor;
      }
      if(!before)checkpoint.current=newest;
      setHistoryError("");
      reduce({type:"native-history",sync,checkpoint:previous,messages:rows.map(m=>message(m,true))});
      loaded.current=true;
      // A press whose answer was lost may be stored by now; look for it by its own id once the conversation has been read again.
      if(!before){proveRef.current();proveVoice(rows,generation);void lookVoice(generation);}
      // A later message can fill the latest page, so each omitted reply not among these rows is read by its id. It stays
      // listed until its saved detail is in hand: a read that cannot see it yet answers with nothing or the message before it.
      let failed:unknown;
      for(const [id,sessionId] of omitted.current){
        let found=rows.find(row=>row.id===id);
        if(!found)try{
          const saved=await api.workspace<{messages:OwnerMessage[]}>("history",{sessionId,limit:1,before:String(BigInt(id)+1n)});
          if(activeOwner.current!==generation)return;
          found=saved.messages.find(row=>row.id===id);
          if(found)reduce({type:"native-history",sync:false,messages:[message(found,true)]});
        }catch(e){
          if(activeOwner.current!==generation)return;
          failed??=e;
        }
        if(found?.blocks||found?.nativeResults)omitted.current.delete(id);
      }
      if(failed)throw failed;
    }catch(e){if(activeOwner.current===generation)setHistoryError(e instanceof Error?e.message:"Could not load history.");}
    finally{if(activeOwner.current===generation){reading.current=false;setCursorBusy(false);
      if(again.current){again.current=false;void history();}}}
  }
  useEffect(()=>{
    if(!api)return;
    again.current=loaded.current=reading.current=false;turn.current=null;markActive(null);checkpoint.current=null;
    queued.current=null;lastPress.current="";
    reduce({type:"native-reset",owner});forgetFollowUp();acceptedTurn.current=null;presses.clear();askedAt.current.clear();guards.current=[];live.current=null;held.current=[];record.current=0;latest.current=0;setHeldCount(0);setStopping(false);voiceSending.current=false;setTools([]);setSteps([]);earlySteps.current=[];setInsights(emptyInsightsStore());setActivity("");setError("");setHistoryError("");setNext(null);pending.current=null;setRecovery("");
    if(!owner)return;
    let active=true;
    let lost=false, retryTimer=0, attempts=0, recovering=false;
    const recover=()=>{
      clearTimeout(retryTimer);
      if(!active||sending.current||recovering)return;
      recovering=true;
      const checking=lost;
      void api.resumeChat().then(found=>{
        if(active&&!found&&checking){
          lost=false;attempts=0;
          setRecovery("");
          if(conversation.current.messages.some((m:{id:string})=>m.id==="streaming")){
            reduce({type:"native-clear-partial"});
            setError("Live reply ended. Check the saved conversation before retrying.");
          }
          void history();
          sharedRef.current.refresh();
        }
        if(active)proveRef.current();
      }).catch(()=>{
        if(active){
          lost=true;
          setRecovery("Could not reconnect. Check Chat before sending again.");
        }
      }).finally(()=>{recovering=false;});
    };
    reconnect.current=recover;
    const unsub=api.onChatEvent(({name,data,turnId,own,echo})=>{
      if(!active)return;
      if(turnId){turn.current=turnId;markActive(turnId,own);}
      if(["done","error","superseded","disconnected"].includes(name)){turn.current=null;markActive(null);}
      if(name==="disconnected"){
        // A Send whose stream ended before its own echo may be stored: it is held with its id, and the reads that follow look for it.
        if(pending.current!==null){hold(live.current);if(live.current)settle(live.current.ticket,"released",owner);}
        lost=true;pending.current=null;live.current=null;setActivity("");
        setInsights(prev=>completeInsightTurn(prev,{error:"The reply was interrupted. Reconnect to check its status."}));
        reduce({type:"native-patch",patch:{phase:"idle"}});
        setRecovery("The reply was interrupted. Reconnect to check its status.");
        if(attempts++===0)retryTimer=window.setTimeout(recover,900);
        return;
      }
      if(lost){lost=false;setRecovery("");clearTimeout(retryTimer);}
      if(["done","error","superseded"].includes(name))attempts=0;
      if(name==="user"||name==="continued"||name==="interrupted"||name==="done"){
        if(typeof data?.id!=="string"||typeof data.text!=="string")return;
        if(data.detailOmitted===true&&typeof data.sessionId==="string"&&!conversation.current.messages.some((m:{id:string;blocks?:unknown[];nativeResults?:unknown[]})=>m.id===data.id&&(m.blocks||m.nativeResults)))omitted.current.set(data.id,data.sessionId);
        reduce({type:"native-message",message:message(data as OwnerMessage),continuing:name==="interrupted"||name==="continued"});
        if(name==="continued"||name==="interrupted"||name==="done")void history();
        if(name==="user"){
          acceptedTurn.current={id:data.id as string,text:data.text as string};
          setInsights(prev=>startInsightTurn(prev,data.id as string));
          // Only this app's own turn can be the answer to this Send, and the words must match. A same-worded message that another
          // device started, or one this app only follows, never clears this draft, its files or its Home message.
          // An unconfirmed Send or Steer stays explained until Dan acts: a user message on this stream, which may be another device's, proves nothing about it.
          // A press this app made is also named by the server's echo when it kept it. An echo that names another press proves nothing, so the draft, files and Home message stay and the loss is explained.
          const mismatched=echo==="mismatch"&&pending.current!==null;
          setError(current=>mismatched?unconfirmedSendNotice:current===unconfirmedSendNotice||current===unconfirmedSteerNotice?current:"");
          if(mismatched){
            // Held with its Home message and files: nothing here proves this press, so none of it is released.
            hold(live.current);if(live.current)settle(live.current.ticket,"released",owner);pending.current=null;live.current=null;
          }else if(pending.current!==null && own!==false && pending.current.trim()===data.text.trim()){
            // The correlated echo of the press in flight: its words, its files and the Home message it carried are released, nothing else.
            // Only its own id leaves the held list, so an explicit retry settles its original and a deliberate repeat never settles an older one.
            // The box is emptied by the draft hook only if it has not been edited since this press was saved.
            const mine=live.current;
            if(mine)settle(mine.ticket,"taken",owner);
            attachments.clear(attachmentBatch.current);attachmentBatch.current=[];pending.current=null;live.current=null;
            if(mine){release(mine.id);if(mine.selection!==0)forgetFollowUp(mine.selection);}
          }
        }
        if(name==="done"){
          setInsights(prev=>completeInsightTurn(prev,{replyId:data.id as string}));
          setActivity("");
        }
        if(name==="interrupted"){
          setInsights(prev=>completeInsightTurn(prev,{replyId:data.id as string,stopped:true}));
          setActivity("");
        }
      }else if(name==="delta" && typeof data?.text==="string"){reduce({type:"native-delta",text:data.text,at:new Date().toISOString()});}
      else if(name==="tool_activity" && data){
        setTools(prev=>mergeActivity(prev,data));
        setSteps(prev=>observeStep(prev,data,"stream",Date.now()));
        mailToolFinished(data);
        setInsights(prev=>recordToolInsight(prev,data));
        setInsightPulse(n=>n+1);
        reduce({type:"native-patch",patch:{phase:"working"}});
      }
      else if(["commentary","acknowledgment","progress"].includes(name) && typeof data?.text==="string"){
        reduce({type:"native-progress",text:data.text});
        setInsights(prev=>recordPublicUpdate(prev,name as "commentary"|"acknowledgment"|"progress",data.text as string));
        setInsightPulse(n=>n+1);
        setActivity(data.text);
      }
      else if(["error","superseded"].includes(name)){
        // A Home message that went stale or unavailable after the turn began: this turn alone is refused. The owner's words
        // go back into an empty message box, nothing is sent again and the next turn is an ordinary one.
        const refusal=name==="error"?briefingStreamRefusal(data):null;
        const errText=refusal??(typeof data?.error==="string"?data.error:"The turn ended. Check conversation history.");
        if(refusal){
          const sent=acceptedTurn.current;
          if(sent&&turnId&&sent.id===turnId)sharedRef.current.restore(sent.text);
          pending.current=null;outdateBriefing();
        }
        setInsights(prev=>completeInsightTurn(prev,{error:errText}));
        setError(errText);
        queued.current=null;
        reduce({type:"native-patch",patch:{phase:"idle"}});
      }
      drain();
    });
    void history();
    recover();
    let timer=0, attach=false, failures=0, poll=0;
    const sync=()=>{
      if(timer)return;
      timer=window.setTimeout(()=>{
        timer=0;
        if(!active)return;
        if(sending.current){sync();return;}
        if(lost || attach && !conversation.current.voice && !isBusy(conversation.current.phase))recover();
        attach=false;
        void history();
        sharedRef.current.refresh();
      },180);
    };
    const off=api.onWorkspaceEvent(event=>{
      if(event.type==="disconnected"){
        // Losing the feed cannot settle an action. Leave stream-owned work to its own transport.
        setSteps(prev=>prev.map(step=>step.via==="feed"&&step.state==="running"?{...step,state:"unknown"}:step));
        earlySteps.current=[];
        return;
      }
      if(event.type==="tool_step"){
        if(takeStep({...event,type:event.step}))sync();
        return;
      }
      if(event.type==="conversation"||event.type==="ready"||event.type==="now"){
        attach ||= !!event.started || event.type==="ready";
        sync();
      }
    });
    // Steering, notifications and short completed turns may have no start
    // event. Probe one persisted row, then merge only when it is unknown.
    const probe=async()=>{
      try{
        if(!reading.current&&!sending.current){
          if(lost)recover();
          const data=await api.workspace<{messages:OwnerMessage[]}>("history",{limit:1});
          if(!active)return;
          const newest=data.messages[0];
          if(!loaded.current||failures||newest&&checkpoint.current!==newest.id){
            attach ||= newest?.role==="dan";
            sync();
          }
          failures=0;
        }
      }catch{failures=Math.min(3,failures+1);if(active&&failures===1)sync();}
      finally{
        if(active)poll=window.setTimeout(probe,document.hidden?30000:Math.min(30000,(isBusy(conversation.current.phase)?2000:6000)*2**failures));
      }
    };
    const visible=()=>{if(!document.hidden){attach=true;sync();}};
    window.addEventListener("focus",sync);window.addEventListener("online",visible);
    document.addEventListener("visibilitychange",visible);
    poll=window.setTimeout(probe,2000);
    return ()=>{
      active=false;clearTimeout(retryTimer);reconnect.current=()=>{};
      unsub();off();clearTimeout(timer);clearTimeout(poll);
      window.removeEventListener("focus",sync);window.removeEventListener("online",visible);
      document.removeEventListener("visibilitychange",visible);
    };
  },[api,owner]);
  const selection=useRef<Insertion|undefined>(undefined);
  const dictationResult=useRef<ReturnType<typeof dictatedText>|undefined>(undefined);
  const dictation=useRef<string|null>(null), finishingDictation=useRef(false);
  // Send pressed during dictation: the final transcript is submitted once, by the composer that asked, if this dictation and owner are still current.
  const submitDictation=useRef<{id:string;owner:typeof owner;run:(text:string)=>void}|null>(null);
  const draftNow=useRef(state.draft);draftNow.current=state.draft;
  useEffect(()=>{
    if(!api||!owner)return;
    const stop=api.onMediaStop(()=>{
      if(!dictation.current)return;
      dictation.current=null;finishingDictation.current=false;submitDictation.current=null;
      reduce({type:"cancel-capture"});
    });
    const off=api.onDictationEvent(({id,type,text})=>{
      if(id!==dictation.current)return;
      if(type==="partial")reduce({type:"transcript",text});
      if(type==="final"||type==="error"){
        const submit=submitDictation.current;
        dictation.current=null;finishingDictation.current=false;submitDictation.current=null;
        reduce({type:"cancel-capture"});
        if(type==="final"){
          const result=dictatedText(draftNow.current,text,selection.current);
          dictationResult.current=result;
          if(result.text.length<=20000){
            typedEdits.current++;sharedRef.current.edit(result.text);
            if(submit&&submit.id===id&&submit.owner===activeOwner.current){
              if(text.trim())submit.run(result.text);
              else setError("No speech was heard, so nothing was sent.");
            }
          }
          else setError("Dictation exceeds the message limit. Shorten your draft and try again.");
        }
        else setError(text||"Windows could not finish dictation.");
      }
    });
    return ()=>{stop();off();if(dictation.current)void api.stopDictation(dictation.current,false).catch(()=>{});dictation.current=null;finishingDictation.current=false;submitDictation.current=null;};
  },[api,owner]);
  // The typed Voice messages whose outcome is unknown, one entry per press (shared/voice-presses.mjs). They are kept apart from the Chat presses above and from the shared draft: each is bound to the
  // signed-in owner, the conversation the call confirmed, its own id and the box as it left it, so a receipt or a stored row settles that press only and never another press with the same words.
  const voiceSending=useRef(false),[presses]=useState(()=>voiceKeeper());
  // The Home message the open call named. A changed or unusable message, told at the offer, at the first question or on a call that is already bound, ends its selection once: it is never carried by a later turn or call.
  const callBrief=useRef<string|null>(null);
  const voiceError=(text:string)=>{setError(text);if(text&&isBriefingCallLoss(text)&&callBrief.current){forgetFollowUpOf(callBrief.current);callBrief.current=null;}};
  const voiceCallbacks={
    patch:(patch:Record<string,unknown>)=>reduce({type:"native-patch",patch}),
    status:setActivity, error:voiceError, ended:()=>{callEnded();void history();},
    late:(receipt:LateReceipt)=>lateVoiceText(receipt),
    unavailable:(notice:ReplyUnavailable)=>reduce({type:"native-unavailable",...notice}),
    began:()=>reduce({type:"native-unavailable-clear"}),
    // The Live lookup located the answer's id: the notice clears only when that exact row shows in the original conversation, so History is read for it.
    answered:(found:{messageId:string;answerMessageId:string;sessionId:string})=>{reduce({type:"native-answer",...found});void history();}
  };
  const realtimeVoice=useDesktopVoice(owner,voiceCallbacks);
  // Only a Live press can be in doubt about a reply (shared/chat.mjs): its notices are marked, the Realtime ones above are not.
  const liveCallbacks={...voiceCallbacks,unavailable:(notice:ReplyUnavailable)=>reduce({type:"native-unavailable",...notice,live:true})};
  // The shipped Realtime controls. Where the Live host is present (window.jarvisLive) the one Voice press starts the chosen Voice model, Realtime 2.1 or Live 1.2 (`useLiveTrialVoice`).
  const voice=useLiveTrialVoice(owner,liveCallbacks,realtimeVoice);
  /** What the call shows for typed messages: one is on its way, or some are still unconfirmed, or none. */
  const voiceState=(sending:boolean)=>reduce({type:"native-patch",patch:{voiceSend:sending?"sending":presses.count?"unconfirmed":null}});
  /** A typed message the server took (its receipt, or its own id on History): that press only is settled and the shared history shows the row once. The box is cleared only if it is still as that press left it
   *  (nothing typed, no other device's draft, no Chat Send since); another press, its notice and its state stay. */
  function voiceTaken(press:VoicePress){
    presses.drop(press.id);
    voiceState(voiceSending.current);
    if(!presses.count&&!voiceSending.current)setError("");
    if(presses.owns(press,{edits:typedEdits.current,box:boxChanges.current,chat:chatSends.current}))sharedRef.current.edit("");
    void history();window.setTimeout(()=>{if(conversation.current.voice)void history();},1500);
  }
  /** The owner's History says this typed message was saved but never handed to Jarvis (`submissionDispatch:"undispatched"`, read only for this press). That is what it is:
   *  stored, never answered. The press is settled so it is not looked for again, but the words stay in the box (nothing is cleared, nothing is sent again, no call is
   *  asked to take it) and the owner decides. A row without that mark is only `voiceTaken`: storage proves neither that it was dispatched nor that it was not. */
  function voiceUndispatched(press:VoicePress){
    presses.drop(press.id);
    voiceState(voiceSending.current);
    setError(voiceUndispatchedNotice);
    void history();
  }
  function lateVoiceText(receipt:LateReceipt){
    const press=owner?presses.find(receipt.clientMessageId,owner):undefined;
    if(!press)return;
    if(receipt.dispatch==="undispatched")voiceUndispatched(press);
    else if(receipt.status==="accepted")voiceTaken(press);
    else{presses.drop(press.id);voiceState(voiceSending.current);setError(rejectionText(receipt.reason));}
  }
  // A typed message whose answer never came is recognised on the owner's own History by its press, nothing else: the row is Dan's, names
  // `voice`, carries the id this call sent, sits in the conversation the call confirmed when it sent it and is its own source (a standalone press).
  // Never by words or times, so another device's identical words, another conversation, a Chat press with the same id, a kind from a newer server
  // or a row without a press prove nothing, and a failed read proves nothing either. A call that never confirmed its conversation (an older server)
  // cannot be settled this way. Each press settles alone, also after the call ended and Chat took over; storage only, nothing is sent again or taken as spoken.
  function proveVoice(rows:OwnerMessage[],generation:string){
    for(const press of presses.proven(rows,generation)){if(press.dispatch==="undispatched")voiceUndispatched(press);else voiceTaken(press);}
  }
  // What the History pages did not show (the bounded read may never reach an old press) is asked for exactly: one owner-scoped, read-only lookup per unconfirmed typed press, by its own id, over
  // the original Voice conversation it was typed in (never the Chat that took over), after the call has ended. It sends no words, posts nothing and clears nothing. Only a stored answer
  // that names exactly this press settles it (`proved`), and only an explicit `undispatched` says it was never dispatched; absent, a mismatch, an older server, unavailable, stale or unreadable all prove
  // nothing and change nothing. Each press is asked at most every few seconds and one pass runs at a time; an answer for another owner or a press settled meanwhile is dropped.
  const looking=useRef(false),askedAt=useRef(new Map<string,number>());
  async function lookVoice(generation:string){
    if(!api||typeof api.lookupVoice!=="function"||looking.current||conversation.current.voice)return;
    const asks=presses.askable(generation);
    if(!asks.length)return;
    looking.current=true;
    try{
      for(const {id,expect} of asks){
        if(activeOwner.current!==generation||conversation.current.voice)return;
        if(!expect.sessionId)continue;
        const last=askedAt.current.get(id)??0;
        if(Date.now()-last<4000)continue;
        askedAt.current.set(id,Date.now());
        let result:VoiceLookup;
        try{result=await api.lookupVoice(id,{sessionId:expect.sessionId,...(expect.sourceTurnId!==undefined?{root:expect.sourceTurnId}:{})});}catch{continue;}
        if(activeOwner.current!==generation)return;
        const press=presses.proved(result,id,generation);
        if(!press)continue;
        askedAt.current.delete(id);
        if(press.dispatch==="undispatched")voiceUndispatched(press);else voiceTaken(press);
      }
    }finally{looking.current=false;}
  }
  // Typing in a live call is a message to that call, over its own session. It is never a Chat turn and never a steer, and
  // nothing falls back to Chat: a call that cannot take it leaves the draft where it is and says why.
  const sendVoice=async(text:string,look?:Look,mail?:MailSelection)=>{
    if(!api||!owner||voiceSending.current)return;
    const generation=owner;
    if(!text.trim()||text.length>maxText){setError(refusals.invalid);return;}
    if(attachments.items.length){setError(refusals.attachments);return;}
    if(followUpRef(owner)){setError(refusals.followup);return;}
    // An untouched retry (the box not typed into since, the same words) reuses its press's id, so the server can answer with the original receipt and never acts twice. A Live press keeps that id
    // across calls and main repeats it as first sent; a Realtime one only in the same conversation on a connection that still holds it. Anything else, also identical words typed again, is a
    // new press with its own id.
    // A Mail button has its own identity and never owns or empties the typing box.
    const edits=mail ? -1 : typedEdits.current;
    const {id,retry}=mail?{id:crypto.randomUUID(),retry:false}:presses.claim({owner:generation,text,edits,session:voice.session()});
    const mine:VoicePress={id,text,owner:generation,edits,box:boxChanges.current,chat:chatSends.current,...(state.liveCall?{live:true}:{})};
    voiceSending.current=true;setError("");
    voiceState(true);
    try{
      mailTurnSubmitted("voice");
      // A retry keeps the view its first send carried; only a new press reads the preview.
      const result=await voice.sendText(id,text,retry?undefined:look,mail);
      if(activeOwner.current!==generation)return;
      voiceSending.current=false;
      if(result.stale&&result.status!=="accepted"&&result.status!=="rejected"){
        // The call ended while the message waited. It may be stored and only its own id can show that. A Live press is kept for Dan's next Send; a Realtime one is kept as lost
        // (that id is never sent again) when its conversation is known.
        if(result.status==="unconfirmed"){
          if(mine.live)presses.keep(mine);
          else if(result.sessionId)presses.keep({...mine,sessionId:result.sessionId,lost:true});
        }
        voiceState(false);setError(result.status==="unconfirmed"?unconfirmedNotice:result.message??refusals.changed);return;
      }
      if(result.status==="accepted")voiceTaken(mine);
      else if(result.status==="rejected"){presses.drop(id);voiceState(false);setError(rejectionText(result.reason));}
      else if(result.status==="unconfirmed"){presses.keep({...mine,sessionId:result.sessionId});voiceState(false);setError(unconfirmedNotice);void history();}
      else{
        // Nothing was sent. A Realtime press whose connection is gone stays unknown: History may still show it, and only Dan's next press sends the text again, under a new id.
        // A Live press keeps its id, so the other provider goes on refusing it until Dan edits the words.
        if(retry&&result.message===refusals.unknown)presses.lose(id);
        voiceState(false);setError(result.message??refusals.connecting);
      }
    }finally{voiceSending.current=false;}
  };
  // The call ended: the connection that carried these presses is gone. Each stays findable on History (also from Chat) until the owner changes; only a Live id may be sent again.
  useEffect(()=>{if(!state.voice)presses.lose();},[state.voice,presses]);
  // The server refused a draft revision it already holds. The authoritative conversation and draft are read again; the history
  // shows the accepted message, and the box keeps whatever is newer than the revision that was refused. No reply is attached to
  // here (a steered message has no turn), and nothing is posted again. A Send keeps its files and Home message attached: whether they
  // went with the message that was accepted is not known, so they stay visible and are never carried into a different message.
  // `draftSuperseded` is the stricter case: the draft's earlier part was sent and this text, that part plus later passages, was never stored. Its `sentMessageId` holds the earlier part
  // only, so it is never this text's receipt. The draft is read again (the passages and anything typed since stay in it, the recipient is untouched) and nothing is posted again.
  // Only the single cut (`gap` 1: sent r, this text r+1, the draft that remains r+2) proves the earlier part is exactly the draft before the last passage, so only then is the press released.
  // Any longer span from `sentRevision` to `currentRevision` (stale @3 and stale @4 both span 2 to 5) leaves it unknown which words the earlier message holds, which is never read from `sentMessageId`:
  // the press stays in the list as it was, apart (no files, no Home message, never sent again or looked for by id), until Dan dismisses it. The reread ignores any draft older than `currentRevision`.
  const alreadySent=(answer:DraftAlreadySent|DraftSuperseded,ticket:number,from:string|null,keys?:string[],mine?:Press)=>{
    if("currentRevision" in answer){
      if(answer.gap!==1&&mine){
        // Nothing was stored for this press, so it holds no files or Home message apart; only the words, the kind and the reply a Steer meant are kept.
        hold({...mine,apart:true,ids:[],keys:[],names:[],selection:0,brief:undefined,mail:undefined,visual:undefined,revision:undefined});
        settle(ticket,"released",from);shared.refresh(answer.currentRevision);setError(supersededGapNotice+(keys?.length?keptAttachedNotice:""));
        void history();return;
      }
      // Nothing was stored for this press, so it holds no files or Home message apart (the earlier part's own press still does); only the files it carried are said to stay.
      if(mine)release(mine.id);
      settle(ticket,"released",from);shared.refresh(answer.currentRevision);setError(supersededNotice+(keys?.length?keptAttachedNotice:""));
      void history();return;
    }
    const attached=keys!==undefined&&(keys.length>0||!!followUpRef(owner));
    if(attached&&mine)guard(mine.id,keys,followUpRef(owner)?followUpSelection():0,{text:mine.text,mail:mine.mail});
    const kept=attached?keptAttachedNotice:"";
    if(answer.exact){settle(ticket,"taken",from);setError((answer.inThisConversation===false?alreadySentElsewhereNotice:alreadySentNotice)+kept);}
    else{settle(ticket,"released",from);shared.refresh();setError(newerSentNotice+kept);}
    void history();
  };
  // The server holds this very press. That settles storage only: the press leaves the held list and the draft hook is told it was taken (it empties the
  // box only if Dan has not edited it since, and reads the draft by revision, never by words). The files the compared payload covered are released only
  // while this press still owns the composer (it is the newest press and Dan has typed nothing and changed no file since); once he has, they belong to
  // what he is writing now and stay, with only what the proven press itself carried kept apart so an unrelated Send is still stopped. A Home message
  // is released only when it is the one this press named, and only while the composer is owned. A later recipient is never overwritten.
  // No reply is opened or invented.
  const alreadyReceived=(proof:SubmissionReceived,mine:Press,keys?:string[])=>{
    release(mine.id);
    let kept=false;
    if(keys!==undefined){
      const chip=!!followUpRef(owner);
      const carried=chip&&mine.selection!==0&&mine.selection===followUpSelection();
      if(ownsComposer(mine)){
        attachments.clear(keys);
        if(carried)forgetFollowUp(mine.selection);
        kept=chip&&!carried;
        if(kept)guard(mine.id,[],followUpSelection(),{text:mine.text,mail:mine.mail});
      }else{
        const carriedKeys=keys.filter(key=>attachments.items.some(item=>item.key===key));
        kept=carriedKeys.length>0||chip;
        guard(mine.id,carriedKeys,carried?mine.selection:0,{text:mine.text,mail:mine.mail});
      }
    }
    settle(mine.ticket,"taken",owner);
    // The earlier part of a refused composite is found stored right after the composite was refused: its explanation already says so and says what stays, so a receipt for that part never replaces it.
    setError(current=>current.startsWith(supersededNotice)||current.startsWith(supersededGapNotice)?current:receivedNotice(proof)+(kept?keptAttachedNotice:""));
    void history();
  };
  // The server refuses this press id (`conflictNotice`), and it is never posted again (a deliberate new press gets a fresh one). The box, files and
  // Home message stay. Words that are not in the box (a Mail button's question, or a box edited since) stay listed, to be dismissed only.
  const conflicted=(mine:Press)=>{
    guard(mine.id,mine.keys,mine.selection,{text:mine.text,mail:mine.mail});
    if(boxText.current.trim()===mine.text)release(mine.id);
    else hold({...mine,apart:true,refused:conflictWhy,keys:[],ids:[],selection:0,visual:undefined});
    settle(mine.ticket,"released",owner);setError(conflictNotice+(mine.mail?conflictMailNote:""));
  };
  // A held press whose answer never came is looked for by its own id on the owner's reads: the active turn it opened, or the stored
  // message that names it, also after its reply finished or another device started a later one. Storage only. Nothing is posted, no reply
  // is attached and no Stop or Steer target moves. A message without this id (an older server, another device's identical words, a press still
  // before its commit) proves nothing, so the words, files and Home message stay and the explicit retry reuses the held id.
  // The words are released only while they are still in the box, so a newer edit, file or Home message is never lost.
  // An `apart` press is not looked for: the server refused that text, so no message of that id exists to find.
  proveRef.current=()=>{void(async()=>{
    if(!api||!owner||!held.current.some(old=>!old.apart)||sending.current||pending.current!==null||proving.current||typeof api.findChat!=="function")return;
    const generation=owner;
    proving.current=true;
    try{
      for(const mine of [...held.current]){
        if(mine.apart)continue;
        let proof:SubmissionReceived|undefined;
        try{proof=(await api.findChat(mine.id))?.submissionReceived;}catch{return;}
        if(!proof||activeOwner.current!==generation||sending.current||pending.current!==null||!held.current.includes(mine)||proof.submissionId.toLowerCase()!==mine.id.toLowerCase())continue;
        if(proof.kind==="steer"||(mine.keys.length===0&&mine.selection===0))alreadyReceived(proof,mine);
        else alreadyReceived(proof,mine,mine.keys);
      }
    }finally{proving.current=false;}
  })();};
  // `replay` is the owner's explicit retry of a held press: it posts that press again, same id and exactly as it was made (its words, its
  // uploads, its Home message and share), so the server can answer with the original it already stores. The box, the files and the Home message as
  // they are now are neither read nor changed by it, and only the held press's own words leave the box on success (a newer edit stays).
  const sendLive=async(text:string,steer=false,visual?:VisualFrame,mailSelection?:MailSelection,explicitTarget?:string,replay?:Press)=>{
    if(!api||!owner||sending.current)return;
    const generation=owner;
    const mailDraft=mailSelection?getMailDraft():null;
    if(recovery){reconnect.current();return;}
    sending.current=true;setError("");chatSends.current++;let selected=0,posted=false,mine:Press|null=null;
    if(!replay)lastPress.current=text;
    const ticket=replay?replay.ticket:++tickets.current;
    try{
      const words=replay?replay.raw:text;
      // The files and Home message of a message that may already be stored never go into a different one (other words, or another email), and
      // those of a dismissed request into none. Checked before anything is saved, so a stopped press never takes over the draft's tracking.
      if(!replay&&!steer){
        const carries=(old:{keys:string[];selection:number})=>old.keys.some(key=>attachments.items.some(item=>item.key===key))||(old.selection!==0&&!!followUpRef(owner)&&followUpSelection()===old.selection);
        const mail=followUpRef(owner)?undefined:mailSelection;
        const another=(same?:Guard["same"])=>!same||same.text!==text.trim()||!sameEmail(same.mail,mail);
        if(guards.current.some(old=>!old.same&&carries(old)))throw new Error(removedContextNotice);
        if(held.current.some(old=>another(old)&&carries(old))||guards.current.some(old=>another(old.same)&&carries(old)))throw new Error(heldAttachmentsNotice);
      }
      // An explicit retry never saves the box: it posts the press as it was made. A new press saves the box first when it is what is being sent, so the server
      // can consume that draft revision, and starts the draft hook's tracking of this message. The hook then knows this press only by `ticket`: if the box
      // changed before the hook began, it tracks nothing for it and no settlement of this press can touch the hook.
      const saved=replay?undefined:await shared.flush(words);
      if(activeOwner.current!==generation)return;
      const stamp={box:boxChanges.current,edits:typedEdits.current};
      if(!replay)record.current=saved&&boxText.current===words?ticket:0;
      // Read after the draft was saved, so a reply that changed meanwhile is the one compared with the choice.
      const expectedTurn=turn.current;
      // The revision a retry names is the one its press consumed, and only while the box has not changed since the press was made. The server answers a press it already stores by its id first.
      const revision=replay?(boxChanges.current===replay.box?replay.revision:undefined):saved?.text===words?saved.revision:undefined;
      if(steer&&visual)throw Error(shareSteerRefusal);
      // A follow-up only goes to the exact reply it was pressed for, if that one is still running.
      if(steer&&explicitTarget!==expectedTurn)throw new Error(staleReply);
      // A follow-up carries words only; files and a Home message wait for the next message.
      if(steer&&!replay&&(attachments.items.length||followUpRef(owner)))throw new Error("Send attachments after the active reply finishes.");
      if(steer){
        posted=true;
        mine=replay??mint("steer",text,[],[],0,{target:explicitTarget,ticket,...stamp,revision});
        if(!replay)latest.current=ticket;
        const row=await api.steerChat(mine.raw,revision,expectedTurn,explicitTarget,mine.id);
        if(activeOwner.current!==generation)return;
        if("draftAlreadySent" in row){alreadySent(row.draftAlreadySent,ticket,generation);return;}
        if("draftSuperseded" in row){alreadySent(row.draftSuperseded,ticket,generation,undefined,mine);return;}
        if("submissionReceived" in row){alreadyReceived(row.submissionReceived,mine);return;}
        if("submissionConflict" in row){conflicted(mine);return;}
        if("submissionUnproven" in row){hold(mine);settle(ticket,"released",generation);setError(unprovenNotice);return;}
        release(mine.id);
        setInsights(prev=>startInsightTurn(prev,row.id));
        reduce({type:"native-steer",message:{...row,role:"user"}});
        settle(ticket,"taken",generation);
      }else{
        if(replay&&replay.keys.some(key=>!attachments.items.some(item=>item.key===key)))throw new Error(retryFilesGoneNotice);
        const batch=replay?null:await attachments.prepare();
        if(activeOwner.current!==generation)return;
        const keys=replay?replay.keys:batch!.map(item=>item.key);
        attachmentBatch.current=keys;
        pending.current=words;reduce({type:"native-patch",patch:{phase:"thinking"}});
        // A Home follow-up rides on this one turn, without any Mail selection; the Home message is released at this press's own echo.
        const brief=replay?replay.brief??null:followUpRef(owner);selected=replay?replay.selection:followUpSelection();
        mine=live.current=replay??mint("turn",text,batch!.map(item=>item.id),keys,brief?selected:0,{brief:brief??undefined,mail:brief?undefined:mailSelection,mailDraft,visual,ticket,...stamp,revision});
        if(!replay)latest.current=ticket;
        posted=true;
        if(mine.mail)mailTurnSubmitted("chat",mine.mailDraft);
        const sent=await api.sendChat(mine.raw,revision,mine.ids,mine.visual,mine.brief?undefined:mine.mail,mine.brief,mine.id);
        if(activeOwner.current!==generation)return;
        const clearPending=()=>{pending.current=null;live.current=null;queued.current=null;attachmentBatch.current=[];reduce({type:"native-patch",patch:{phase:"idle"}});};
        if(sent&&"draftAlreadySent" in sent){clearPending();alreadySent(sent.draftAlreadySent,ticket,generation,keys,mine);return;}
        if(sent&&"draftSuperseded" in sent){clearPending();alreadySent(sent.draftSuperseded,ticket,generation,keys,mine);return;}
        if(sent&&"submissionReceived" in sent){clearPending();alreadyReceived(sent.submissionReceived,mine,keys);return;}
        if(sent&&"submissionConflict" in sent){clearPending();conflicted(mine);return;}
        if(sent&&"submissionUnproven" in sent){
          // Same hold as an unconfirmed Send: the files and the Home message stay with these words, and an unrelated Send is stopped.
          clearPending();hold(mine);settle(ticket,"released",generation);setError(unprovenNotice);return;
        }
      }
    }catch(e){if(activeOwner.current===generation){
      const raw=e instanceof Error?e.message:"Could not send this message.";
      // A write that got no answer is the only failure that leaves the outcome unknown. Before the post it cannot be on the server.
      const unconfirmed=raw.includes(unconfirmedWrite);
      const reason=!unconfirmed?raw:!posted?notSentNotice:steer?unconfirmedSteerNotice:unconfirmedSendNotice;
      if(unconfirmed&&posted)hold(mine);
      settle(ticket,"released",generation);
      if(stoppingRefusal.test(raw))setStopping(true);
      queued.current=null;
      setError(reason);if(isBriefingChatRefusal(raw)){forgetFollowUp(selected);outdateBriefing();}if(!steer)reduce({type:"native-patch",patch:{phase:"idle"}});pending.current=null;live.current=null;}}
    finally{sending.current=false;drain();}
  };
  // The one way words reach a running reply, this app's own or one it follows. It names that reply and is refused if another one is
  // running by then. Voice never reaches it.
  const steerReply=(target:string,text=conversation.current.draft,visual?:VisualFrame)=>{
    void sendLive(text,true,visual,undefined,target);
  };
  // Send while a reply runs adds the words to it. A press that cannot be posted yet (the reply has no id yet, or an earlier press is still on
  // its way) waits, and goes only if the box still holds exactly those words.
  const followUp=(text:string,visual?:VisualFrame)=>{
    if(!api||!owner||!text.trim())return;
    if(visual){setError(shareSteerRefusal);return;}
    const target=runningRef.current?.id??null,busySending=sending.current||pending.current!==null;
    if(busySending||!target){
      // The box still holding the message that is on its way is a second press of it, not a second message.
      if(!(busySending&&text===lastPress.current))queued.current={text,target};
      return;
    }
    steerReply(target,text);
  };
  useEffect(()=>{
    const next=queued.current,target=runningRef.current?.id;
    if(!next||!target||sending.current||pending.current!==null)return;
    queued.current=null;
    // Typed on since the press: the words stay in the box for the next Send.
    if(boxText.current!==next.text)return;
    // A follow-up is never moved to another reply than the one it was pressed for.
    if(next.target&&next.target!==target){setError(staleReply);return;}
    steerReply(target,next.text);
  },[drainTick]);
  const dispatch=(event:{type:string;text?:string;[key:string]:unknown})=>{
    if(event.type==="capture"&&event.input==="dictation"&&!dictation.current){
      selection.current=event.selection as Insertion|undefined;
      dictationResult.current=dictatedText(state.draft,"",selection.current);
    }
    if(!api&&event.type==="finish-dictation"){
      const result=dictatedText(state.draft,state.transcript,selection.current);
      dictationResult.current=result;
      reduce({type:"cancel-capture"});reduce({type:"draft",text:result.text.slice(0,4000)});
      if(typeof event.submit==="function"&&state.transcript.trim())(event.submit as (text:string)=>void)(result.text.slice(0,4000));
      return;
    }
    if(!api){
      if(event.type==="send"&&!isBusy(state.phase)&&String(event.text??state.draft).trim()){
        reduce({...event,attachments:attachments.items.map(i=>({id:i.key,name:i.file.name,size:i.file.size}))});attachments.clear(attachments.items.map(i=>i.key));
      } else reduce(event);
      return;
    }
    if(event.type==="draft"){typedEdits.current++;shared.edit(String(event.text??""));return;}
    if(event.type==="send"){
      if(state.voice){void sendVoice(String(event.text??state.draft),event.look as Look|undefined);return;}
      if(isBusy(state.phase)){followUp(String(event.text??state.draft),event.visual as VisualFrame|undefined);return;}
      void sendLive(String(event.text??state.draft),false,event.visual as Parameters<typeof sendLive>[2],(event.mailSelection??getMailSelection()??undefined) as Parameters<typeof sendLive>[3]);return;
    }
    // Stop belongs to a typed Chat turn. Voice has its own End control and is never stopped from here. Once the server took the stop, that reply is
    // unwinding, and the server refuses a follow-up to it.
    if(event.type==="stop"){
      if(!isBusy(state.phase))return;
      queued.current=null;
      const stopped=runningRef.current?.id;
      void api.stopChat().then(()=>{if(runningRef.current?.id===stopped)setStopping(true);}).catch(e=>setError(e.message));return;
    }
    if(event.type==="retry"){void api.resumeChat().then(found=>{if(!found)void history();}).catch(e=>setError(e.message));return;}
    if(event.type==="voice"){const named=event.active?event.homeBriefingRef as {id:string;revision:string}|undefined:undefined;callBrief.current=named?.id??null;if(event.active)void voice.start(named);else voice.stop();return;}
    if(event.type==="capture"&&event.input==="voice")return;
    if(event.type==="mute"&&state.voice){voice.mute(!state.muted);return;}
    if(event.type==="capture"&&event.input==="dictation"){
      if(dictation.current||!owner||state.voice)return;
      const id=crypto.randomUUID();dictation.current=id;finishingDictation.current=false;
      setError("");reduce(event);
      void api.startDictation(id,devicePreferences().language).catch(e=>{if(dictation.current===id){dictation.current=null;reduce({type:"cancel-capture"});setError(e.message);}});return;
    }
    if(dictation.current&&(event.type==="finish-dictation"||event.type==="cancel-capture")){
      const accept=event.type==="finish-dictation",id=dictation.current;
      // The latest press decides: Send asks for a submit, Stop and Cancel never do.
      submitDictation.current=accept&&typeof event.submit==="function"?{id,owner:activeOwner.current,run:event.submit as (text:string)=>void}:null;
      if(accept&&finishingDictation.current)return;
      finishingDictation.current=accept;
      if(!accept){dictation.current=null;reduce(event);}
      void api.stopDictation(id,accept).catch(e=>{if(dictation.current===id)submitDictation.current=null;setError(e.message);finishingDictation.current=false;});return;
    }
    reduce(event);
  };
  // Mail buttons submit a complete press. They never steer, flush the shared box,
  // pick up files or wait in the queue whose lifetime depends on the box's text.
  const sendMail:MailAsk=(text,mail)=>{
    if(isBusy(state.phase)||sending.current||pending.current!==null||runningRef.current||
       voiceSending.current||followUpRef(owner)||recovery||(state.liveCall&&!state.voice))return false;
    if(!api){dispatch({type:"send",text,mailSelection:mail});return true;}
    if(!owner||owner!==activeOwner.current)return false;
    if(state.voice){
      if(state.voiceText!=="ready"||isBusy(state.voicePhase)||attachments.items.length)return false;
      void sendVoice(text,undefined,mail);
    }else{
      const press=mint("turn",text,[],[],0,{mail,mailDraft:getMailDraft(),ticket:++tickets.current,box:boxChanges.current,edits:typedEdits.current});
      void sendLive(text,false,undefined,undefined,undefined,press);
    }
    return true;
  };
  // The one way to post an unconfirmed Send or Steer again: the held press the owner chose, same id, exactly as it was made. It is never the result of
  // Send or Enter, which always make a new message, so identical words sent on purpose stay a second message. A held Send waits for the running
  // reply to finish, a held Steer only goes to the reply it was meant for, and a press that was posted in another conversation is refused by the
  // transport. Only the held press's own words leave the box; the other held presses, the box, the files and the Home message are not touched.
  const retryHeld=(id:string)=>{
    const mine=held.current.find(old=>old.id===id);
    if(!api||!owner||!mine||mine.apart||state.voice||sending.current)return;
    if(mine.kind==="turn"&&isBusy(state.phase)){setError(busyNotice);return;}
    void sendLive(mine.raw,mine.kind==="steer",undefined,undefined,mine.target,mine);
  };
  // The owner's explicit decision to stop tracking one held press. Nothing is posted and nothing else changes: another held press stays, and the box, the
  // files and the Home message the owner has now are neither read nor cleared. The press may still be stored; the notice says so.
  const dismissHeld=(id:string)=>{
    const mine=held.current.find(old=>old.id===id);
    if(!owner||sending.current||!mine)return;
    release(id);
    // Of a dismissed request only the file and Home references stay, and no later message takes those along.
    guard(id,mine.keys,mine.selection);
    setError(dismissedNotice);
  };
  useEffect(() => {
    if (api || state.phase !== "thinking") return;
    const request = state.request;
    const timer = window.setTimeout(
      () => dispatch({ type: "working", request }),
      1600,
    );
    return () => clearTimeout(timer);
  }, [state.phase, state.request]);
  useEffect(() => {
    if (api || state.phase !== "working") return;
    const request = state.request;
    const timer = window.setTimeout(
      () =>
        dispatch({
          type: "reply",
          request,
          agenda: agenda.current
            .filter((task) => !task.done && task.due === localDate())
            .map((task) => task.title + (task.time ? " at " + task.time : "")),
        }),
      2000,
    );
    return () => clearTimeout(timer);
  }, [state.phase, state.request]);
  useEffect(() => {
    if (api || state.phase !== "speaking") return;
    const request = state.request;
    const timer = window.setTimeout(
      () => dispatch({ type: "settle", request }),
      4200,
    );
    return () => clearTimeout(timer);
  }, [state.phase, state.request]);
  useEffect(() => {
    if (api || state.input === "typing") return;
    let count = 0;
    const words = sampleTranscript.split(" ");
    const timer = window.setInterval(() => {
      count += 1;
      const text = words.slice(0, count).join(" ");
      dispatch({ type: "transcript", text });
      if (count >= words.length) {
        clearInterval(timer);
        dispatch(
          state.input === "dictation"
            ? { type: "finish-dictation" }
            : { type: "send", text },
        );
      }
    }, 270);
    return () => clearInterval(timer);
  }, [state.input]);
  // A typed Chat turn and a Voice call are separate. Only `phase` (the typed turn) may be steered or stopped.
  const turnBusy = isBusy(state.phase);
  // The refusal to send during a reply describes that reply only; once it has finished the words can simply be sent. A follow-up still waiting
  // for a reply that ended is never turned into a new message: it stays in the box and Dan sends it himself.
  useEffect(()=>{
    if(turnBusy)return;
    const waiting=queued.current;queued.current=null;
    if(waiting&&boxText.current===waiting.text)setError(staleReply);
    else setError(current=>current===busyNotice?"":current);
  },[turnBusy]);
  const voicePhase = api ? state.voicePhase : state.phase;
  const voiceBusy = state.voice && isBusy(voicePhase);
  const busy = turnBusy || voiceBusy;
  useEffect(()=>{setSteps(prev=>settleSteps(prev,{busy:turnBusy,inCall:state.voice},Date.now()));},[turnBusy,state.voice,steps]);
  const orbState: JarvisOrbState =
    state.messages.at(-1)?.id==="streaming" && !state.voice ? "speaking" : state.voice && voicePhase==="speaking" ? "speaking" : state.voice && voicePhase==="thinking" ? "thinking" : state.input !== "typing" && !state.muted
      ? "listening"
      : state.phase === "working"
        ? "tool"
        : state.phase === "thinking"
          ? "thinking"
          : state.phase === "speaking"
            ? "speaking"
            : "idle";
  const status =
    api && state.voice
      ? state.muted ? "Microphone muted" : voicePhase === "speaking" ? "Speaking" : voicePhase === "thinking" ? "Thinking" : "Listening"
      : state.input !== "typing"
      ? "Listening"
      : state.phase === "thinking"
        ? "Thinking"
        : state.phase === "working"
          ? "Working on your reply"
          : state.phase === "speaking"
            ? "Speaking"
            : state.phase === "stopped"
              ? "Reply stopped"
              : state.voice && state.muted
                ? "Voice paused"
                : "Ready when you are";
  const reason=(error || shared.error || historyError).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,"");
  const offline=/could not reach the server/i.test(reason);
  const retrySync=recovery?reconnect.current:offline?()=>{
    if(error)setError("");
    shared.refresh();void history();
  }:undefined;
  const statusError=offline
    ? error?"Connection lost. Check Chat before sending again."
      : shared.error?"Draft sync paused. Your text stays here.":"Chat could not refresh. Retrying automatically."
    : reason;
  // When the current call started, for the timer of the bar a minimised call shows in the composer's place.
  const [voiceSince,setVoiceSince]=useState<number|null>(null);
  useEffect(()=>{setVoiceSince(state.voice?Date.now():null);},[state.voice]);
  // "Wake up Jarvis" heard by the PC host starts a voice session here.
  const wake=useRef(()=>{});
  wake.current=()=>{if(owner&&!state.voice)void voice.start();};
  useEffect(()=>window.jarvisWindow?.onPcWake?.(()=>wake.current()),[]);
  const voiceWork=useMemo(()=>state.voice?voiceWorkInsights(state.voiceWork):{items:[],active:false},[state.voice,state.voiceWork]);
  // Every unconfirmed Send and Steer, oldest first, each told apart by its own words, files and Home message, with whether it can be posted again right now
  // and, if not, why. Each is retried or dismissed on its own; nothing here acts by itself.
  const kept:KeptRequest[]=heldCount?held.current.map(mine=>{
    const files=mine.keys.every(key=>attachments.items.some(item=>item.key===key));
    const why=mine.apart?mine.refused??supersededGapWhy
      :state.voice?"End the call first."
      :mine.kind==="steer"?(running?.id!==mine.target?"The reply it was meant for is not running any more.":stopping?"That reply is stopping.":"")
      :turnBusy?"A reply is still running."
      :!files?"Its files are no longer attached here.":"";
    return {id:mine.id,kind:mine.kind,text:keptExcerpt(mine.raw),files:mine.names??[],context:mine.brief?"Home message":mine.mail?"Mail message":null,canRetry:!!api&&!why,why};
  }):[];
  return { state, dispatch, sendMail, voiceStarting:voice.starting, voiceSince, dictationText:dictatedText(state.draft,state.transcript,selection.current).text,dictationResult, attachments, busy, turnBusy, foreignTurn:turnBusy&&running&&!running.own?running.id:null, runningTurn:turnBusy?running:null, stopping, steerReply, retryHeld, dismissHeld, kept, held:heldCount, voiceWork, retrySync, levels:voice.levels, sharedTab:voice.sharedTab, stopSharing:voice.stopSharing, lookups:voice.lookups, stopLookup:voice.stopLookup, liveControls:state.liveCall?voice.controls:null, orbState, status:activity || status, error:recovery||statusError, errorIsNotice:!recovery&&[conflictNotice,heldAttachmentsNotice,removedContextNotice,dismissedNotice].some(notice=>statusError.startsWith(notice)), conflict:shared.conflict, chooseDraft:shared.choose, tools, steps, insights, insightPulse, live:!!api, more:next&&!cursorBusy?()=>void history(next):null };
}
export type PreviewChat = ReturnType<typeof usePreviewChat>;
