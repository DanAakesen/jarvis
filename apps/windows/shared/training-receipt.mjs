export function confirmedTraining(entry, fields, id){
  if(typeof entry?.id!=="string"||!entry.id||id&&entry.id!==id)return false;
  if(fields===null)return typeof entry.deletedAt==="string"&&Number.isFinite(Date.parse(entry.deletedAt));
  if(entry.deletedAt!=null)return false;
  return Object.entries(fields).every(([key,value])=>{
    if(key==="idempotencyKey")return true; // Not returned by the training API.
    if(key==="startedAt"||key==="performedAt")return Date.parse(entry[key])===Date.parse(value);
    // Muscle groups come back in the server's own order.
    if(Array.isArray(value))return Array.isArray(entry[key])&&entry[key].length===value.length&&value.every(item=>entry[key].includes(item));
    return entry[key]===value;
  });
}
