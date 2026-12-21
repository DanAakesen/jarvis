// The delivery identity of one Voice HTML document: the server names it (`{id, artifactVersion}`) beside a create or update command, and names the same id on the
// archived `voice-window` block. It is how the app knows that the live view it shows and the history row it would draw are one answer. Nothing here trusts a
// title, a window id or an artifact id alone: the id, the artifact and the revision must all be known and equal.
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export const exactVersion=value=>Number.isSafeInteger(value)&&value>=1&&value<=2147483647?value:undefined;

/** The exact `{id, artifactVersion}` shape, id lower-cased, or undefined. Any other key, type or range is not an identity. */
export function validDelivery(value){
  if(value===null||typeof value!=="object"||Array.isArray(value))return undefined;
  const keys=Object.keys(value);
  if(keys.length!==2||!keys.includes("id")||!keys.includes("artifactVersion"))return undefined;
  const version=exactVersion(value.artifactVersion);
  if(typeof value.id!=="string"||!uuid.test(value.id)||version===undefined)return undefined;
  return {id:value.id.toLowerCase(),artifactVersion:version};
}

/** The identity a command may carry: only a create or update of an HTML document, and only when the connection negotiated delivery. */
export function commandDelivery(command,delivery,negotiated){
  if(!negotiated||delivery===undefined)return undefined;
  if(command?.operation!=="create"&&command?.operation!=="update")return undefined;
  if(command.view?.renderer!=="html-app")return undefined;
  return validDelivery(delivery);
}

/** True when this archived block is the very answer a live view already shows. `claims` maps a delivery id to the `{artifactId, version}` of a live view
 *  that is loaded and visible right now. The block id, its artifact and its top-level `artifactVersion` must all match. A block with no `artifactVersion`
 *  (an older server) never matches, and the schema `block.version` is never read. */
export function hidesBlock(block,claims){
  if(block?.type!=="voice-window"||typeof block.id!=="string")return false;
  const view=block.data?.view;
  if(view?.renderer!=="html-app"||typeof view.data?.artifactId!=="string")return false;
  const claim=claims.get(block.id.toLowerCase());
  const version=exactVersion(block.artifactVersion);
  return !!claim&&version!==undefined&&claim.version===version&&claim.artifactId.toLowerCase()===view.data.artifactId.toLowerCase();
}
