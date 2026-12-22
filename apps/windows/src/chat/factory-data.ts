export type Project={id:string;name:string;repo:string;default_branch:string;default_agent:string;policy:string};
export type Job={id:string;projectId:string;title:string;request:string;state:string;agent:string;activity?:string;branch?:string;attemptCount:number;createdAt:string;startedAt?:string|null;finishedAt?:string|null;issueNumber?:number;issueLabels?:string[];latestSessionEndReason?:string;checks?:string|null;checkConclusion?:string|null;pullRequest?:{number:number;url?:string;state?:string|null}|null;usageSummary?:{inputTokens:number|null;outputTokens:number|null;costDkk:number|null}|null};
export type JobDetail=Job&{events:{id:string;type:string;at:string;summary?:string;source:string}[];usage:{id?:string;at:string;source:string;metric:string;quantity:number;costDkk?:number;estimated:boolean}[]};
export type BoardCard={issue:{number:number;title:string;labels:string[];state:string;updatedAt:string;blockedBy:number[];worker?:string};pr?:{number:number;draft:boolean;checks:string}|null;task?:{id:string;agent:string;state:string;activity?:string}|null};
export type Board={project:{id:string;repo:string};fetchedAt:string;stale:boolean;columns:{id:string;cards:BoardCard[]}[]};
export type Releases={project:{id:string};releases:{id:string;version:string;sha:string;status:string;createdAt:string}[];pullRequests:{id:string;number:number;branch:string;headSha:string;state:string;checks:string;taskId?:string}[];workflowRuns:{id:string;workflow:string;headSha:string;startedAt?:string;completedAt?:string;status:string;conclusion?:string;releaseId?:string;pullRequestNumber?:number;taskId?:string}[];deployments:{id:string;releaseId:string;environment:string;status:string;at:string}[];graph?:{truncated:boolean;commits:{sha:string;message:string;author:string;committedAt:string;parents?:string[]}[]}};
export const columns:Record<string,string>={backlog:"Backlog",needs_dan:"Needs you",in_progress:"In progress",in_review:"In review",ready:"Ready",done:"Done"};
export const states=["Ready","Running","PauseRequested","Paused","NeedsAttention","Done","Cancelled"];
export const validProjects=(p:Project[])=>Array.isArray(p)&&p.every(row=>row.id&&row.name&&row.repo);
export const validTasks=(p:{tasks:Job[]})=>Array.isArray(p?.tasks)&&p.tasks.every(row=>row.id&&row.title);
export const validReleases=(p:Releases)=>!!p?.project&&[p.releases,p.workflowRuns,p.pullRequests,p.deployments].every(Array.isArray);
export const titleCase=(v:string)=>v.replaceAll("_"," ").replace(/([a-z])([A-Z])/g,"$1 $2").replace(/^./,c=>c.toUpperCase());
const iso=new Date().toISOString();
const projects:Project[]=[{id:"1",name:"Jarvis",repo:"example/jarvis",default_branch:"main",default_agent:"codex",policy:"deliver_pr"}];
const ago=(minutes:number)=>new Date(Date.now()-minutes*60000).toISOString();
// Each sample pull request number matches the delivery preview of the same task.
const pulls:Record<string,{number:number;state:string;checks:string}>={"31":{number:37,state:"open",checks:"pending"},"32":{number:42,state:"open",checks:"failed"},"33":{number:29,state:"merged",checks:"passed"}};
const jobs:Job[]=[
  ["31","37","Restore keyboard focus","Running","codex"],
  ["32","42","Polish the calendar transition","NeedsAttention","copilot"],
  ["33","29","Align the compact header","Done","codex"],
  ["34","51","Remember the side panel width","Running","codex"],
  ["35","53","Group notifications by project","Ready","copilot"],
].map(([id,issue,title,state,agent],i)=>({id,projectId:"1",issueNumber:Number(issue),title,request:title+". Verify the change in the desktop app.",state,agent,attemptCount:state==="Ready"?0:1,createdAt:iso,
  ...(state!=="Ready"&&{startedAt:ago(50-i*9),branch:"factory/"+issue+"-"+title.toLowerCase().split(" ").slice(0,3).join("-")}),
  ...(state==="Done"&&{finishedAt:ago(12)}),
  ...(id==="34"&&{activity:"Reading the panel layout"}),
  ...(pulls[id]&&{pullRequest:{number:pulls[id].number,state:pulls[id].state},checks:pulls[id].checks})}));
const events=new Map<string,JobDetail["events"]>();
export const sampleProjects=()=>projects.map(p=>({...p}));
export const sampleJobs=()=>({tasks:jobs.map(j=>({...j})),limit:50,offset:0});
export const sampleDetail=(id:string):JobDetail=>({...jobs.find(j=>j.id===id)!,events:events.get(id)??[{id:"1",type:"task_created",source:"backend",at:iso,summary:"Task created"}],usage:[]});
export function sampleBoard():Board{
  const result:Board={project:{id:"1",repo:projects[0].repo},stale:false,fetchedAt:iso,columns:Object.keys(columns).map(id=>({id,cards:[]}))};
  const labels:Record<number,string[]>={37:["bug","desktop"],42:["enhancement"],51:["feature"]};
  for(const j of jobs.filter(j=>j.issueNumber)){
    const col=j.state==="Running"?"in_progress":j.state==="NeedsAttention"?"needs_dan":j.state==="Done"?"done":"ready";
    result.columns.find(c=>c.id===col)!.cards.push({issue:{number:j.issueNumber!,title:j.title,labels:labels[j.issueNumber!]??[],state:"open",updatedAt:iso,blockedBy:[]},task:j});
  }
  result.columns.find(c=>c.id==="needs_dan")!.cards.push({issue:{number:57,title:"Show what changed after an update",labels:["awaiting-test"],state:"open",updatedAt:iso,blockedBy:[]},pr:{number:58,draft:false,checks:"passing"}});
  result.columns.find(c=>c.id==="in_review")!.cards.push({issue:{number:45,title:"Refine the navigation rail",labels:["desktop"],state:"open",updatedAt:iso,blockedBy:[]},pr:{number:48,draft:false,checks:"passing"}});
  return result;
}
export function sampleCreate(body:Record<string,string>):Job{
  const existing=jobs.find(j=>j.id===body.submissionId);if(existing)return existing;
  const job={id:body.submissionId,projectId:body.projectId,title:body.title,request:body.request,state:"Ready",agent:body.agent,attemptCount:0,createdAt:new Date().toISOString()};jobs.unshift(job);return job;
}
export function sampleControl(id:string,action:string,message?:string):Job{
  const j=jobs.find(row=>row.id===id)!;
  j.state=({pause:"Paused",resume:"Running",recover:"Ready",retry:"Ready",cancel:"Cancelled"} as Record<string,string>)[action]??j.state;
  const prior=sampleDetail(id).events;
  events.set(id,[{id:crypto.randomUUID(),source:"dan",type:action,summary:message||titleCase(action),at:new Date().toISOString()},...prior]);
  return {...j};
}
export function samplePolicy(id:string,policy:string){const project=projects.find(p=>p.id===id)!;project.policy=policy;return {...project};}
export const sampleReleases=():Releases=>({project:{id:"1"},releases:[{id:"r1",version:"0.1.0",sha:"712ef47",status:"released",createdAt:iso}],pullRequests:[{id:"p1",number:28,branch:"compact-header",headSha:"712ef47",state:"merged",checks:"passing",taskId:"33"}],workflowRuns:[{id:"w1",workflow:"Build desktop",headSha:"712ef47",status:"completed",conclusion:"success",releaseId:"r1",pullRequestNumber:28}],deployments:[{id:"d1",environment:"Preview",releaseId:"r1",status:"succeeded",at:iso}],graph:{truncated:false,commits:[{sha:"712ef47",message:"Align the compact header",author:"Preview contributor",committedAt:iso}]}});
