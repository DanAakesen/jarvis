import {callEnds} from "./call-end.ts";
// Short-lived presentation copies only. Never satisfy a fresh read from a snapshot.
const reports=new Set(["calendar","usage","azureBill","status","factoryProjects","factoryBoard","factoryOverview","factoryTasks","factoryReleases",
  "homeBrief","workoutLog","healthQuery","nutritionBudget","trainingTargets","healthProgress","sleepTarget","graph"]);
// A call books its usage when it ends, so a Usage estimate read before the end is not an answer afterwards. Azure charges post on their own schedule and are not per call, so they stay cached.
const callBound=new Set(["usage"]);
/** True when a read of this operation must be repeated after a call ends. */
export const endsWithCall=(operation:string)=>callBound.has(operation);
type Entry={data?:unknown;at:number;flight?:Promise<unknown>;calls:number};
export class PageReads {
  private entries=new Map<string,Entry>();
  private owner:string|null;
  private now:()=>number;
  private calls:()=>number;
  constructor(owner:string|null,now=()=>performance.now(),calls=callEnds){
    this.owner=owner;
    this.now=now;
    this.calls=calls;
  }
  key(account:string|null,operation:string,params:string){
    return account&&account===this.owner&&reports.has(operation)?operation+":"+params:"";
  }
  // A row started before the latest call ended is neither shown nor joined, whatever it later receives.
  private current(key:string){
    const row=this.entries.get(key);
    return row&&(!endsWithCall(key.slice(0,key.indexOf(":")))||row.calls===this.calls())?row:undefined;
  }
  peek<T>(key:string,valid:(v:T)=>boolean,maxAge=60000){
    const row=this.current(key);
    if(!row||row.data===undefined||this.now()-row.at>maxAge)return;
    const value=row.data as T;
    return valid(value)?value:undefined;
  }
  read<T>(key:string,load:()=>Promise<T>,valid:(v:T)=>boolean,force=false):Promise<T>{
    if(!key)return load();
    const previous=this.current(key);
    if(previous?.flight&&!force)return previous.flight as Promise<T>;
    const row:Entry={data:previous?.data,at:previous?.at??0,calls:this.calls()};
    this.entries.delete(key);
    if(this.entries.size>=48)this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key,row);
    const flight=load().then(value=>{
      if(valid(value)){row.data=value;row.at=this.now();}
      else row.data=undefined;
      return value;
    }).catch(error=>{row.data=undefined;throw error;}).finally(()=>{row.flight=undefined;});
    row.flight=flight;
    return flight;
  }
}
