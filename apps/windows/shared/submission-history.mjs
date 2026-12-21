// The press identity a stored owner message carries on /conversation/history (contract 0b574edb4, voice presses 337a36814): one decoder
// for every reader, whichever transport stored the message (Chat, the Realtime relay or the Live broker store through the same receipt),
// so a Chat Send or Steer and a typed Voice press are recognised by the same rules. It decodes; it never settles anything by itself.
//
// Storage only. A row that names a press proves the words were stored under that id, never that they were dispatched, answered or spoken,
// and a row that names none (an older server, a message sent without an id, another device's identical words) proves nothing either way.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID=/^[1-9]\d{0,18}$/;
export const submissionKinds=Object.freeze(["turn","steer","voice"]);
export const validSubmissionId=id=>typeof id==="string"&&UUID.test(id);
export const validStoredId=id=>typeof id==="string"&&ID.test(id);
// Canonical UUIDs compare case-insensitively; anything else never equals anything.
export const sameSubmissionId=(got,ours)=>validSubmissionId(got)&&validSubmissionId(ours)&&got.toLowerCase()===ours.toLowerCase();

// The channel a press of each kind is stored under: a Chat Send and Steer on `chat`, a typed Voice press on `voice`.
export const channelOfKind=Object.freeze({turn:"chat",steer:"chat",voice:"voice"});
const channelOf=channelOfKind;

/**
 * @returns {{state:"absent"}|{state:"unknown"}|{state:"invalid"}|{state:"press",id:string,kind:"turn"|"steer"|"voice",sessionId:string,messageId:string,sourceTurnId:string,dispatch?:"undispatched"}}
 * `absent`: no press id on the row. `unknown`: an id with a kind this app does not know (a newer server), which settles nothing and
 * is never read as one of the known kinds. `invalid`: a field that does not fit the contract (never trusted), also a channel that is not the
 * one this kind is stored under (a row may omit `channel`, as an older server does; one that names another is contradicted by its own kind).
 * `dispatch` is present only on a typed Voice press whose first writer recorded it as never handed to the model (`submissionDispatch:"undispatched"`,
 * contract f158eb135). Absent, any other value, and the field on any other kind all mean unknown, never "sent", and are dropped.
 */
export function decodeStoredPress(row){
  if(!row||typeof row!=="object"||Array.isArray(row))return {state:"invalid"};
  if(row.submissionId===undefined&&row.submissionKind===undefined&&row.sourceTurnId===undefined)return {state:"absent"};
  if(!validSubmissionId(row.submissionId))return {state:"invalid"};
  if(typeof row.submissionKind!=="string")return {state:"invalid"};
  if(!submissionKinds.includes(row.submissionKind))return {state:"unknown"};
  if(![row.sessionId,row.id,row.sourceTurnId].every(validStoredId))return {state:"invalid"};
  if(row.channel!==undefined&&row.channel!==channelOf[row.submissionKind])return {state:"invalid"};
  return {state:"press",id:row.submissionId.toLowerCase(),kind:row.submissionKind,sessionId:row.sessionId,messageId:row.id,sourceTurnId:row.sourceTurnId,
    ...(row.submissionKind==="voice"&&row.submissionDispatch==="undispatched"?{dispatch:"undispatched"}:{})};
}

/**
 * Whether `row` is the stored message of one typed Voice press this app sent. All of these must hold: it is a Dan message on the
 * owner's own read (the caller reads with the signed-in owner's token, so another account's rows are never offered here); the press
 * id equals the original client message id, in either case; its kind is `voice` (never a Chat Send or Steer, never an unknown kind);
 * it is in the conversation the call confirmed when the press was sent and on the `voice` channel when the row names one; and its source is the
 * press's own message, or the exact root the caller knows the press joined. Never inferred from words or times, and never evidence that anything
 * was spoken. `dispatch:"undispatched"` rides along only when the stored row says its first writer never handed the press to the model; it says
 * nothing else, and its absence means unknown.
 * @param {{id:string,sessionId:string,root?:string}} held
 */
export function matchVoicePress(row,held){
  if(!row||row.role!=="dan"||!validSubmissionId(held?.id)||!validStoredId(held?.sessionId))return null;
  const stored=decodeStoredPress(row);
  if(stored.state!=="press"||stored.kind!=="voice"||!sameSubmissionId(stored.id,held.id))return null;
  if(stored.sessionId!==held.sessionId)return null;
  if(held.root!==undefined?stored.sourceTurnId!==held.root:stored.sourceTurnId!==stored.messageId)return null;
  return {submissionId:stored.id,sessionId:stored.sessionId,messageId:stored.messageId,sourceTurnId:stored.sourceTurnId,...(stored.dispatch?{dispatch:stored.dispatch}:{})};
}
