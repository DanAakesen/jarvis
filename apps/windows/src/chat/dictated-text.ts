export type Insertion={original:string;start:number;end:number};
export function dictatedText(draft:string,spoken:string,range?:Insertion){
  const current=range?.original===draft&&range.start>=0&&range.end>=range.start&&range.end<=draft.length;
  const start=current?range.start:draft.length,end=current?range.end:start;
  if(!spoken.trim())return {text:draft,start,end};
  const before=draft.slice(0,start),after=draft.slice(end);
  const left=before&&!/[\s([{]$/.test(before)?" ":"";
  const right=after&&!/^[\s.,!?:;)\]}]/.test(after)?" ":"";
  const inserted=before+left+spoken.trim();
  return {text:inserted+right+after,start:inserted.length,end:inserted.length};
}
