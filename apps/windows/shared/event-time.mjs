export function dayKey(d){return [d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");}
export function fieldTime(d){return dayKey(d)+"T"+[d.getHours(),d.getMinutes()].map(n=>String(n).padStart(2,"0")).join(":");}

function instant(value,original) {
  // A title change must retain seconds and the original occurrence of a repeated hour.
  if (original && fieldTime(new Date(original))===value) return new Date(original).toISOString();
  const date=new Date(value);
  if (fieldTime(date)!==value) throw Error("That time does not exist in your local time zone. Choose another time.");
  return date.toISOString();
}

export function eventFields(draft) {
  // The calendar read leaves `allDay` out of a timed event, and the server requires it: absent means timed.
  const subject=draft.subject.trim(), allDay=draft.allDay===true;
  if (!subject || !draft.start || !draft.end) throw Error("Enter a title, start and end.");
  const original=draft.original?.allDay ? undefined : draft.original;
  const start=allDay?draft.start:instant(draft.start,original?.start);
  const end=allDay?draft.end:instant(draft.end,original?.end);
  if (start>=end) throw Error("Choose an end after the start.");
  return {subject,allDay,start,end};
}
