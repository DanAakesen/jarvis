// The owner-scoped, read-only lookup of one press by its own id (contract ba8fd761e, docs/ios/integration-contract.md): GET /conversation/submissions/{submissionId}.
// Portable on purpose: no Electron, no React, no network of its own. The ordinary Windows Chat and Voice path uses it today and the Live path takes the same
// matcher (`voiceExpectation`/`chatExpectation`, `lookupPath`, `decodeLookup`, `lookupSubmission`), so one rule decides what a stored press is.
//
// What a lookup is: the server's answer to "do you hold a press with this id for me?", asked with what this app already knows (the original conversation, the channel,
// the kind, the source turn) so the server can refuse a mismatch. It carries no words. A 200 proves one thing: a message is stored under that id for this owner,
// with the identity it names. `answerMessageId` only locates a stored answer in the original History: never that an action succeeded or that anything was played.
// An absent answer with an absent `dispatch` means stored with an unknown outcome. Only an explicit `dispatch:"undispatched"` (a typed Voice press whose first writer
// never handed it to the model) is evidence that it was not dispatched.
//
// What a lookup is not: every other outcome (404 also from an older backend, 409, 503, any other status, a transport error, an unreadable or contradicting body, an
// answer that arrives after the signed-in account changed) is `unknown`. It proves nothing about whether the press reached the server, so it never justifies a resend, a
// redirect or clearing anything, and no search of the History by words or a bounded scan of it ever stands in for it.
import { channelOfKind, sameSubmissionId, submissionKinds, validStoredId, validSubmissionId } from "./submission-history.mjs";

/** @typedef {{channel?:"chat"|"voice",kind?:"turn"|"steer"|"voice",sessionId?:string,sourceTurnId?:string}} LookupExpectation */
/** @typedef {{state:"stored",submissionId:string,kind:"turn"|"steer"|"voice",channel:"chat"|"voice",sessionId:string,messageId:string,sourceTurnId:string,root:boolean,outcome:"answer_located"|"undispatched"|"stored_unknown",answerMessageId?:string,dispatch?:"undispatched"}} StoredLookup */
/** @typedef {{state:"unknown",why:"not_found"|"conflict"|"unavailable"|"unreadable"|"transport"|"stale"|"invalid_request"}} UnknownLookup */

const expectKeys=Object.freeze(["sessionId","channel","kind","sourceTurnId"]);
const bodyKeys=Object.freeze(["submissionId","kind","channel","sessionId","messageId","sourceTurnId","answerMessageId","dispatch"]);
const requiredKeys=Object.freeze(["submissionId","kind","channel","sessionId","messageId","sourceTurnId"]);
const unknown=why=>({state:"unknown",why});
const plain=value=>!!value&&typeof value==="object"&&!Array.isArray(value);

/**
 * What a typed Voice press expects: its ORIGINAL Voice conversation (never the Chat that took over after the call), the `voice` channel and kind, and the exact root when it is
 * known. Null without a confirmed Voice conversation: a lookup with nothing to hold the answer against is never made.
 * @param {{sessionId?:string,root?:string}} press @returns {LookupExpectation|null}
 */
export function voiceExpectation(press){
  if(!plain(press)||!validStoredId(press.sessionId)||(press.root!==undefined&&!validStoredId(press.root)))return null;
  return {channel:"voice",kind:"voice",sessionId:press.sessionId,...(press.root!==undefined?{sourceTurnId:press.root}:{})};
}

/**
 * What a Chat Send or Steer expects: the conversation it was posted to, the `chat` channel, its kind, and for a Steer the reply it steered (a Send is its own source, so none).
 * A conversation or target that is not known (or not one) is left out, never guessed. Null for a kind that is not a Chat kind.
 * @param {{kind:"turn"|"steer",sessionId?:string,target?:string}} press @returns {LookupExpectation|null}
 */
export function chatExpectation(press){
  if(!plain(press)||(press.kind!=="turn"&&press.kind!=="steer"))return null;
  return {channel:"chat",kind:press.kind,
    ...(validStoredId(press.sessionId)?{sessionId:press.sessionId}:{}),
    ...(press.kind==="steer"&&validStoredId(press.target)?{sourceTurnId:press.target}:{})};
}

const validExpectation=expect=>{
  if(!plain(expect)||!Object.keys(expect).every(key=>expectKeys.includes(key)))return false;
  if(expect.channel!==undefined&&!["chat","voice"].includes(expect.channel))return false;
  if(expect.kind!==undefined&&!submissionKinds.includes(expect.kind))return false;
  if(expect.channel!==undefined&&expect.kind!==undefined&&channelOfKind[expect.kind]!==expect.channel)return false;
  return ["sessionId","sourceTurnId"].every(key=>expect[key]===undefined||validStoredId(expect[key]));
};

/**
 * The read-only request for one press, carrying only what is known as query values the server compares with the stored press. Null for an invalid id or expectation (nothing is asked).
 * @param {string} submissionId @param {LookupExpectation} [expect] @returns {string|null}
 */
export function lookupPath(submissionId,expect={}){
  if(!validSubmissionId(submissionId)||!validExpectation(expect))return null;
  const query=new URLSearchParams();
  for(const key of expectKeys)if(expect[key]!==undefined)query.set(key,expect[key]);
  const text=query.toString();
  return "/conversation/submissions/"+submissionId.toLowerCase()+(text?"?"+text:"");
}

/**
 * Reads one answer. A 200 is believed only when every field fits the contract AND names the press, the conversation, the channel, the kind and the source this app asked about:
 * a root Voice press names itself, a correction joins another root and has no answer of its own, a Send is its own source and a Steer is not. Anything else is `unknown`.
 * @param {{status:number,body?:unknown}} reply @param {string} submissionId @param {LookupExpectation} [expect]
 * @returns {StoredLookup|UnknownLookup}
 */
export function decodeLookup(reply,submissionId,expect={}){
  if(!lookupPath(submissionId,expect))return unknown("invalid_request");
  const status=reply?.status;
  if(status===404)return unknown("not_found");
  if(status===409)return unknown("conflict");
  if(status!==200)return unknown("unavailable");
  const body=reply.body;
  if(!plain(body)||!Object.keys(body).every(key=>bodyKeys.includes(key))||!requiredKeys.every(key=>body[key]!==undefined))return unknown("unreadable");
  const {kind,channel,sessionId,messageId,sourceTurnId,answerMessageId,dispatch}=body;
  if(!sameSubmissionId(body.submissionId,submissionId)||!submissionKinds.includes(kind)||channel!==channelOfKind[kind])return unknown("unreadable");
  if(![sessionId,messageId,sourceTurnId].every(validStoredId))return unknown("unreadable");
  if(expect.channel!==undefined&&expect.channel!==channel||expect.kind!==undefined&&expect.kind!==kind||expect.sessionId!==undefined&&expect.sessionId!==sessionId||expect.sourceTurnId!==undefined&&expect.sourceTurnId!==sourceTurnId)return unknown("unreadable");
  const root=sourceTurnId===messageId;
  // A Send and a standalone Voice press name themselves; a Steer joins the reply it steered; a Voice correction (a known other root) names that root.
  if(kind==="turn"&&!root||kind==="steer"&&root||kind==="voice"&&expect.sourceTurnId===undefined&&!root)return unknown("unreadable");
  if(answerMessageId!==undefined&&(!validStoredId(answerMessageId)||answerMessageId===messageId||kind==="voice"&&!root))return unknown("unreadable");
  if(dispatch!==undefined&&dispatch!=="undispatched")return unknown("unreadable");
  // A press with a stored answer was handed on: a body that also says it was not is contradicting itself and is not trusted at all.
  if(dispatch!==undefined&&answerMessageId!==undefined)return unknown("unreadable");
  // `dispatch` means something only on a typed Voice press; on any other kind it is dropped, as the stored-row decoder drops it.
  const undispatched=kind==="voice"&&dispatch==="undispatched";
  return {state:"stored",submissionId:submissionId.toLowerCase(),kind,channel,sessionId,messageId,sourceTurnId,root,
    outcome:answerMessageId!==undefined?"answer_located":undispatched?"undispatched":"stored_unknown",
    ...(answerMessageId!==undefined?{answerMessageId}:{}),...(undispatched?{dispatch:"undispatched"}:{})};
}

const readBody=async response=>{
  try{const raw=await response.text();return raw.length<=8000?JSON.parse(raw):undefined;}catch{return undefined;}
};

/**
 * Asks once and returns the decoded answer. `read(path)` is the caller's authenticated GET (it must hand back a response for 404, 409 and 503 rather than throw) and `epoch()`
 * names the signed-in account and connection the question was asked for: an answer that comes back after it changed is `stale` and is never applied, so a late reply to another
 * account's press can never settle this one. A thrown read is `transport`. Nothing here retries, resends, redirects or clears anything.
 * @param {{read:(path:string)=>Promise<{status:number,text:()=>Promise<string>}>,epoch:()=>unknown}} how
 * @param {string} submissionId @param {LookupExpectation} [expect] @returns {Promise<StoredLookup|UnknownLookup>}
 */
export async function lookupSubmission({read,epoch},submissionId,expect={}){
  const path=lookupPath(submissionId,expect);
  if(!path)return unknown("invalid_request");
  const taken=epoch();
  if(taken===undefined||taken===null)return unknown("stale");
  let reply;
  try{const response=await read(path);reply={status:response.status,body:response.status===200?await readBody(response):undefined};}
  catch{return unknown("transport");}
  if(epoch()!==taken)return unknown("stale");
  return decodeLookup(reply,submissionId,expect);
}
