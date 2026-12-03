// The backend creates one finding per reminder occurrence. A title is never
// a task identity. PI suggestions, snoozed items and test pushes are excluded.
export function reminder(item) {
  return item?.kind==="finding" && item.category==="todo" && item.runId===null &&
    (item.ownerRequested===true || item.urgency==="time_critical") &&
    Number.isFinite(Date.parse(item.dueAt));
}
