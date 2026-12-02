// The backend creates one finding per reminder occurrence. A title is never
// a task identity. PI suggestions, snoozed items and test pushes are excluded.
export function reminder(item) {
  return item?.kind==="finding" && item.category==="todo" && item.runId===null &&
    (item.ownerRequested===true || item.urgency==="time_critical") &&
    Number.isFinite(Date.parse(item.dueAt));
}

export function trackReminders(started=Date.now()) {
  const seen=new Map();
  return (items,now=Date.now())=>{
    const fresh=[];
    for(const [id,at] of seen) if(now-at>3600000)seen.delete(id);
    for(const item of items){
      const at=Date.parse(item.createdAt);
      if(!reminder(item)||item.state!=="new"||typeof item.id!=="string"||
        !Number.isFinite(at)||at<started||at>now||now-at>3600000||seen.has(item.id))continue;
      seen.set(item.id,at);fresh.push(item.id);
    }
    return fresh;
  };
}
