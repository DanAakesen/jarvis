import { backdropImageLimits } from "@jarvis/contracts";
export const photoTypes={png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",webp:"image/webp",gif:"image/gif"};
export const fileTypes={...photoTypes,pdf:"application/pdf",txt:"text/plain",md:"text/markdown",csv:"text/csv",log:"text/plain",json:"application/json",docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"};
export const validAttachmentId=id=>typeof id==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
export function attachmentType(name,size){
  if(typeof name!=="string"||name.length>255||/[\\/\x00-\x1f\x7f]/.test(name))throw new Error("Choose a file with a valid name.");
  const extension=name.includes(".")?name.split(".").at(-1).toLowerCase():"";
  if(!Object.hasOwn(fileTypes,extension))throw new Error("This file type is not supported.");
  const limit=Object.hasOwn(photoTypes,extension)?10:20;
  if(!Number.isSafeInteger(size)||size<=0||size>limit*1024*1024)throw new Error("Choose a nonempty file under "+limit+" MB.");
  return fileTypes[extension];
}
const backdropTypes={png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",webp:"image/webp"};
/** The one-part upload of a Backdrop picture. The server scales it down and keeps no animation, so a gif is refused here. */
export function backdropForm(name,bytes){
  if(!(bytes instanceof Uint8Array))throw new Error("Invalid picture content.");
  if(typeof name!=="string"||name.length>255||/[\\/\x00-\x1f\x7f]/.test(name))throw new Error("Choose a picture with a valid name.");
  const extension=name.includes(".")?name.split(".").at(-1).toLowerCase():"";
  if(!Object.hasOwn(backdropTypes,extension))throw new Error("Choose a PNG, JPEG or WebP picture.");
  if(bytes.byteLength<=0||bytes.byteLength>backdropImageLimits.uploadBytes)throw new Error("Choose a picture under "+backdropImageLimits.uploadBytes/1024/1024+" MB.");
  const form=new FormData();
  form.set("file",new Blob([bytes],{type:backdropTypes[extension]}),name);
  return form;
}
export function attachmentForm(name,bytes){
  if(!(bytes instanceof Uint8Array))throw new Error("Invalid attachment content.");
  const type=attachmentType(name,bytes.byteLength);
  const form=new FormData();
  form.set("file",new Blob([bytes],{type}),name);
  return form;
}
