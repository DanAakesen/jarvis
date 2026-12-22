// Outreach review rules: which messages still wait for the owner, what a confirmed rating is, and how delivery reads.
// The list is the latest 50 messages of the last 90 days. Every count here is a count of the rows that were loaded.
export type Rating="up"|"down";
export type Delivery={channel:string;status:string;reason?:string|null};
export type Outreach={
  id:string;createdAt:string;pushedAt?:string|null;category:string;tier:string;title:string;body:string;why:string;
  delivery:Delivery[];rating:Rating|null;ratingNote:string|null;ratedAt?:string|null;
  // A message about a finding carries itemId; one about a Chat message has none (itemId null) and its rating lives only on this row.
  itemId?:string|null;messageId?:string|null;
  // The version of this vote (its rating and note), as the server hashes it. Sent back as expectedRevision so a vote another device changed is never overwritten.
  // A server that leaves it out is ambiguous, not an older server: the vote is held and nothing is sent until a revision is read.
  revision?:string|null;
};
export type Review="review"|"reviewed";

export const noteLimit=400;
export const isRated=(row:Pick<Outreach,"rating">)=>row.rating==="up"||row.rating==="down";

export function validOutreach(data:{outreach:Outreach[]}){
  return Array.isArray(data?.outreach)&&data.outreach.every(validRow);
}
export function validRow(row:Outreach){
  return typeof row?.id==="string"&&typeof row.title==="string"&&Array.isArray(row.delivery)&&
    (row.rating===null||row.rating==="up"||row.rating==="down")&&(row.ratingNote==null||typeof row.ratingNote==="string");
}

export function counts(rows:Outreach[]){
  const reviewed=rows.filter(isRated).length;
  return {review:rows.length-reviewed,reviewed};
}
export function rowsFor(rows:Outreach[],view:Review){
  return rows.filter(row=>isRated(row)===(view==="reviewed"))
    .sort((a,b)=>(Date.parse(b.createdAt)||0)-(Date.parse(a.createdAt)||0));
}

/** A rating counts only when the server answers for the same message with the rating that was sent, and with the note that was sent when one was. */
export function confirmsRating(row:Pick<Outreach,"id">,rating:Rating,result:Outreach|undefined,note?:string){
  return !!result&&validRow(result)&&result.id===row.id&&result.rating===rating&&(note===undefined||(result.ratingNote??"")===note);
}

export type Draft={text:string;base:string};
export const serverNote=(row:Pick<Outreach,"ratingNote">)=>row.ratingNote??"";
/** What a note field shows, whether it holds work that is not saved, and whether the saved note moved on since the draft began. */
export function noteView(row:Pick<Outreach,"ratingNote">,draft?:Draft){
  const server=serverNote(row);
  if(!draft)return {text:server,dirty:false,changedElsewhere:false};
  if(draft.text.trim()===server)return {text:draft.text,dirty:false,changedElsewhere:false};
  return {text:draft.text,dirty:true,changedElsewhere:draft.base!==server};
}
/** Unsaved notes by owner and message. They outlive a refresh, a remount and leaving the page, and one owner never sees another's. */
export function createOwnerStore<T>(){
  const byOwner=new Map<string,Map<string,T>>();
  const listeners=new Set<()=>void>();
  let version=0;
  const emit=()=>{version+=1;listeners.forEach(listener=>listener());};
  return {
    get:(owner:string,id:string)=>byOwner.get(owner)?.get(id),
    ids:(owner:string)=>[...(byOwner.get(owner)?.keys()??[])],
    set(owner:string,id:string,draft:T){
      const own=byOwner.get(owner)??new Map<string,T>();
      own.set(id,draft);byOwner.set(owner,own);emit();
    },
    clear(owner:string,id:string){if(byOwner.get(owner)?.delete(id))emit();},
    keepOnly(owner:string){
      let removed=false;
      for(const key of [...byOwner.keys()])if(key!==owner){byOwner.delete(key);removed=true;}
      if(removed)emit();
    },
    subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};},
    version:()=>version
  };
}
export const createDraftStore=()=>createOwnerStore<Draft>();
export const noteDrafts=createDraftStore();

/** The answer for a thumb that was saved on one side while the linked write failed (see linkedFeedbackRefusal). */
export function isLinkedPartial(result:unknown){
  return refusal(result)?.message==="linked_feedback_unavailable"&&refusal(result)?.status===503;
}
const refusal=(result:unknown)=>(result as {refused?:{status?:number;message?:string;current?:unknown}}|null)?.refused;
/** 503 feedback_write_unavailable: the server rolled both sides back, so nothing was saved anywhere. This is never a partial save. */
export const isWriteUnavailable=(result:unknown)=>refusal(result)?.status===503&&refusal(result)?.message==="feedback_write_unavailable";
/** 409 outreach_rating_changed: another device voted first. Nothing was saved; the answer carries the linked message as it is now, or nothing usable. */
export function ratingChanged(result:unknown):Outreach|undefined{
  const refused=refusal(result);
  const current=refused?.status===409&&refused.message==="outreach_rating_changed"?refused.current as Outreach|undefined:undefined;
  return current&&validRow(current)?current:undefined;
}
const revisionPattern=/^[0-9a-f]{64}$/;
/** The revision a row carries, or nothing when the server sent none or sent something else. */
export const revisionOf=(row:Pick<Outreach,"revision">|null|undefined)=>typeof row?.revision==="string"&&revisionPattern.test(row.revision)?row.revision:undefined;
export type LinkedState={vote:string|null;at:string|null};
/**
 * A thumb that is not finished. Kept by owner and id so it outlives a refresh, a remount and leaving the page; one owner never sees another's.
 * `kind` says how far it got: "partial" is saved on one side only (an older server's 503 linked_feedback_unavailable), "changed" is refused
 * because another device voted first (nothing saved), "unsent" is not confirmed saved anywhere (503 feedback_write_unavailable, or no answer).
 * `revision` is the linked message's revision at the tap; it is sent again, unchanged, on every retry and never replaced by a later read. A string guards a
 * linked message, a literal null guards "no message was linked when it was read". There is no unguarded vote: a missing revision is never evidence of an older
 * server, so a vote without a guard is not sent. `unconfirmed` is an unsent vote whose link could not be checked (or carried no usable revision): it has no guard
 * yet, so a retry checks again (there never was a captured state to rebase) and nothing is sent in between.
 * `base.linked` is the linked side as it stood BEFORE the first request, in finding terms: the linked message for a finding thumb (vote and time),
 * the linked suggestion for a message thumb (vote only). Absent means it could not be read then.
 */
export type PendingKind="partial"|"changed"|"unsent";
export type PendingRating={vote:string;note:string;kind?:PendingKind;revision?:string|null;unconfirmed?:true;base:{vote:string|null;note:string;linked?:LinkedState}};
export const pendingKind=(pending:PendingRating):PendingKind=>pending.kind??"partial";
export const outreachPending=createOwnerStore<PendingRating>();
export const findingPending=createOwnerStore<PendingRating>();

/** A retry that carried a revision needs the server to still show one. A server that stopped sending it was rolled back or answered something else; the vote is then never sent again without the guard. */
export const lostRevision=(latest:Pick<Outreach,"revision">|null|undefined,pending:PendingRating)=>typeof pending.revision==="string"&&revisionOf(latest)===undefined;
/** 409 outreach_rating_changed on a suggestion thumb, with or without the linked message as it is now (a link that disappeared has none). Nothing was saved. */
export const isRatingConflict=(result:unknown)=>refusal(result)?.status===409&&refusal(result)?.message==="outreach_rating_changed";

/**
 * How a suggestion and its linked message relate, from the list as it was displayed (`rows`, undefined when it never loaded) and one exact read of the
 * suggestion (`record`, undefined when it was not read or failed). The list is the latest 50 of the last 90 days, so a message missing from it is never
 * taken to be unlinked: only the exact read can say so.
 * - "row": the displayed list carries the linked message and a revision for it (a present but unreadable revision is still "row", and guardOf holds it).
 * - "unlinked": the exact read says outreachRevision null and the list shows no such message, so no message is linked.
 * - "unread": linked, but not shown with a revision (older than 90 days, beyond 50, or a row that carries none); the exact read carries its revision.
 * - "unknown": a failed or incomplete read, another record, outreachRevisionUnavailable, an omitted or malformed value, or a null that contradicts a displayed row.
 * A missing revision on every row and on the exact read is never evidence of an older server: the contract has no explicit signal for that, so it is
 * "unknown" and nothing is sent.
 */
export type LinkView={state:"row";row:Outreach}|{state:"unlinked"}|{state:"unread";revision:string}|{state:"unknown"};
export function linkView(rows:Outreach[]|undefined,record:unknown,id:string):LinkView{
  const row=rows?linkedRow(rows,id):undefined;
  if(row&&row.revision!==undefined)return {state:"row",row};
  const item=record as {id?:unknown;outreachRevision?:unknown;outreachRevisionUnavailable?:unknown}|null|undefined;
  if(!item||typeof item!=="object"||typeof item.id!=="string"||item.id.toLowerCase()!==id.toLowerCase()||item.outreachRevisionUnavailable===true)return {state:"unknown"};
  const said=item.outreachRevision;
  if(said===null&&!row)return {state:"unlinked"};
  if(typeof said==="string"&&revisionPattern.test(said))return {state:"unread",revision:said};
  return {state:"unknown"};
}
/** What a first send may carry. `hold` means the link could not be checked, so nothing is sent. Every sent request carries a string or a literal null guard. */
export type Guard={hold:true}|{hold?:false;revision:string|null;linked?:LinkedState};
export function guardOf(view:LinkView):Guard{
  switch(view.state){
    case "row":return revisionOf(view.row)?{revision:view.row.revision as string,linked:linkedStateOf(view.row)!}:{hold:true};
    case "unlinked":return {revision:null};
    case "unread":return {revision:view.revision};
    default:return {hold:true};
  }
}
/** The linked message for a reread: undefined when it cannot be said (so nothing is claimed), null when no message is linked, otherwise the row. */
export function linkedMessageOf(view:LinkView):Outreach|null|undefined{
  return view.state==="row"?view.row:view.state==="unlinked"?null:undefined;
}

/**
 * Whether the message and its linked suggestion hold the same vote. "unavailable" when either side could not be read, so nothing is claimed;
 * "agree" when they match or nothing is linked. A message whose suggestion has no vote, or the other way round, is a disagreement:
 * a vote that is saved on one side only has no recoverable order, so nothing here decides which one is newer or repairs it.
 * `message` null means no message is linked (the suggestion stands alone), `suggestion` null means there is no suggestion (a Chat-only message).
 */
export function agreementOf(message:Pick<Outreach,"rating">|null|undefined,suggestion:{vote:string|null}|null|undefined):"agree"|"disagree"|"unavailable"{
  if(message===undefined||suggestion===undefined)return "unavailable";
  if(message===null||suggestion===null)return "agree";
  return findingVote(message.rating)===suggestion.vote?"agree":"disagree";
}
const voteName=(vote:string|null)=>vote==="useful"?"Useful":vote==="wrong"?"Not useful":"no vote";
/** The honest sentence for a message and suggestion that do not agree or could not both be read. Empty when they agree. */
export function agreementText(state:"agree"|"disagree"|"unavailable",message:Pick<Outreach,"rating">|null|undefined,suggestion:{vote:string|null}|null|undefined){
  if(state==="unavailable")return "Could not read both the message and its linked suggestion, so they may not match. Nothing was sent.";
  if(state==="agree"||!message||!suggestion)return "";
  return "The message shows "+voteName(findingVote(message.rating))+" and the linked suggestion shows "+voteName(suggestion.vote)+". Nothing was sent and nothing is repaired automatically. Vote again to set both.";
}
/**
 * What an explicit retry may do once the canonical state is read again. A 503 means this side is saved, so the same write goes again only
 * when a fresh read still shows exactly the intended vote and, where the row has one, the intended note. The state from before the attempt
 * never qualifies on its own: anything else is a newer change from another device and is never overwritten.
 */
export function retryDecision(latest:{vote:string|null;note:string}|null,pending:PendingRating,withNote=true):"replay"|"newer"|"missing"{
  if(!latest)return "missing";
  return latest.vote===pending.vote&&(!withNote||latest.note===pending.note)?"replay":"newer";
}
/**
 * The other side of a finding thumb: the linked message is the one whose write failed, so it still holds what it held before the tap.
 * That earlier state is the linked message's own (vote and time), never the finding's earlier vote: the two can differ after a past partial save.
 * It may hold that state or the intended vote. Any other rating, a later time on the same rating, or a prior state that was never read is a
 * change from another device that this thumb must not overwrite.
 */
export function linkedDecision(linked:LinkedState|null,pending:PendingRating):"replay"|"newer"{
  if(!linked||linked.vote===null||linked.vote===pending.vote)return "replay";
  const before=pending.base.linked;
  return before&&linked.vote===before.vote&&linked.at===before.at?"replay":"newer";
}
/**
 * The reverse guard, for a thumb on a message whose mirror onto its linked suggestion failed: the message is saved, so the suggestion still holds
 * what it held before the tap. It may hold that vote or the vote meant. A suggestion that was never voted on has nothing to lose. Any other vote
 * is a change made on another device after the tap (for example a finding thumb whose own mirror failed) and is never overwritten. A prior state
 * that was never read does not qualify a different vote either. A suggestion carries no vote time, so a repeat of the same vote is not visible.
 */
export function findingDecision(finding:LinkedState,pending:PendingRating):"replay"|"newer"{
  if(finding.vote===null||finding.vote===findingVote(pending.vote as Rating))return "replay";
  const before=pending.base.linked;
  return before&&finding.vote===before.vote?"replay":"newer";
}
/** A finding as read for its exact id; undefined when the answer is not that finding, so an ambiguous read never counts as unchanged. */
export function findingStateOf(finding:unknown,itemId:string):LinkedState|undefined{
  const record=finding as {id?:unknown;feedback?:unknown}|null|undefined;
  if(typeof record?.id!=="string"||record.id.toLowerCase()!==itemId.toLowerCase())return undefined;
  const vote=record.feedback;
  if(vote!==null&&vote!==undefined&&typeof vote!=="string")return undefined;
  return {vote:vote??null,at:null};
}
/** The linked message of a finding: the outreach row that carries its id. */
export const linkedRow=(rows:Outreach[],id:string)=>rows.find(row=>typeof row.itemId==="string"&&row.itemId.toLowerCase()===id.toLowerCase());
/** The linked message of a finding as a finding thumb reads it: the vote in finding terms and when it was rated. */
export const linkedStateOf=(row:Pick<Outreach,"rating"|"ratedAt">|null|undefined):LinkedState|null=>row?{vote:findingVote(row.rating),at:row.ratedAt??null}:null;
/** What a verdict sends as its note. A thumb that changes the verdict does not carry the old verdict's note; only a note typed since counts. */
export function noteForVote(row:Pick<Outreach,"rating"|"ratingNote">,rating:Rating,draft:Draft|undefined,saveNote:boolean):{note:string;keepServer:boolean}|{blocked:string}{
  const view=noteView(row,draft);
  if(row.rating===rating){
    const keepServer=view.changedElsewhere&&!saveNote;
    return {note:(keepServer?serverNote(row):view.text).trim(),keepServer};
  }
  if(!view.dirty)return {note:"",keepServer:false};
  if(view.changedElsewhere&&!saveNote)return {blocked:"This note changed on another device. Use the latest note or save yours first, then change the vote."};
  return {note:view.text.trim(),keepServer:false};
}
/** The message as the server holds it after a 503: the vote and note are saved, no server time is known, and nothing else is invented. */
export const savedRow=(row:Outreach,rating:Rating,note:string):Outreach=>({...row,rating,ratingNote:note||null,ratedAt:null});
export const outreachState=(row:Pick<Outreach,"rating"|"ratingNote">)=>({vote:row.rating,note:serverNote(row)});
/** The thumb on a finding as its own record names it, so it can be set beside the one on the linked message. */
export const findingVote=(rating:Rating|null|undefined)=>rating==="up"?"useful":rating==="down"?"wrong":null;
export function withRow(rows:Outreach[],result:Outreach){
  return rows.map(row=>row.id===result.id?result:row);
}
/** A read that began before a confirmed rating can come back without it. Put the confirmed rows back on top of such a read. */
export function overlay(fresh:Outreach[],confirmed:Map<string,Outreach>){
  return fresh.map(row=>confirmed.get(row.id)??row);
}

// The control characters the server rejects in a note. A pasted zero-width character would fail the whole save.
export function noteProblem(note:string){
  if(Array.from(note).length>noteLimit)return "Notes can have up to "+noteLimit+" characters.";
  if(/[\p{Cc}\p{Cf}]/u.test(note))return "This note has a hidden character. Remove it to save.";
  return "";
}

const generic=new Set(["sent by pi after its own review of what matters now."]);
/** The rationale, or nothing when it only repeats the title or the body or is the stock sentence PI writes when it has none. */
export function reasonFor(row:Pick<Outreach,"why"|"title"|"body">){
  const why=typeof row.why==="string"?row.why.trim():"";
  const norm=(text:string)=>text.trim().toLowerCase();
  if(!why||generic.has(norm(why))||norm(why)===norm(row.title)||norm(row.body).includes(norm(why)))return "";
  return why;
}

export const label=(value:unknown)=>{
  if(typeof value!=="string"||!value.trim())return "";
  const text=value.trim().replace(/[_.-]+/g," ");
  return text.charAt(0).toUpperCase()+text.slice(1);
};

const clock=(date:Date)=>date.toLocaleTimeString(undefined,{hour:"2-digit",minute:"2-digit"});
const sameDay=(a:Date,b:Date)=>a.getFullYear()===b.getFullYear()&&a.getMonth()===b.getMonth()&&a.getDate()===b.getDate();
/** A time on the row's own day, or the day and time when it is another day. */
export function moment(value:unknown,reference:Date|null){
  if(typeof value!=="string")return "";
  const date=new Date(value);
  if(!Number.isFinite(date.getTime()))return "";
  return reference&&sameDay(date,reference)?clock(date):date.toLocaleString(undefined,{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"});
}

/** Delivery, said once: each channel and what happened, the real push time, and the reason for a failure or a skip. */
export function deliveryOf(row:Pick<Outreach,"delivery"|"pushedAt"|"createdAt">):{state:"sent"|"failed"|"none";text:string}{
  const created=new Date(row.createdAt);
  const day=Number.isFinite(created.getTime())?created:null;
  const entries=Array.isArray(row.delivery)?row.delivery:[];
  const pushed=moment(row.pushedAt,day);
  const parts=entries.map(entry=>{
    const channel=label(entry?.channel)||"Delivery";
    const reason=typeof entry?.reason==="string"&&entry.reason.trim()?label(entry.reason).toLowerCase():"";
    if(entry?.status==="sent")return channel+" sent"+(pushed&&/^push/i.test(channel)?" at "+pushed:"");
    if(entry?.status==="failed")return channel+" failed"+(reason?": "+reason:"");
    if(entry?.status==="skipped")return channel+" skipped"+(reason?": "+reason:"");
    return channel+(entry?.status?" "+String(entry.status):"");
  });
  const failed=entries.some(entry=>entry?.status==="failed");
  const sent=entries.some(entry=>entry?.status==="sent");
  if(!entries.length)return pushed?{state:"sent",text:"Sent at "+pushed}:{state:"none",text:"No delivery was recorded."};
  const unplaced=pushed&&!entries.some(entry=>/^push/i.test(String(entry?.channel))&&entry.status==="sent");
  return {state:failed?"failed":sent?"sent":"none",text:parts.join(" · ")+(unplaced&&sent?" · Pushed at "+pushed:"")};
}
