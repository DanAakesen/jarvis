// The linked Apple Reminders grocery list as the Jarvis API serves it (/groceries). Main builds requests with it and the page reads answers with it.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const kinds = ["add", "rename", "complete", "reopen"];
const changeStatuses = ["pending", "confirmed", "conflict", "uncertain", "failed"];
const linkStatuses = ["linked", "needsAccess", "missing"];

const isId = value => typeof value === "string" && uuid.test(value);
// UUIDs are lowercase on the wire, so the same key never compares unequal.
const lower = value => value.toLowerCase();
// Lengths are the server's rule: Windows never cuts a title short or refuses a row the iPhone could read.
const isRevision = value => typeof value === "string" && value.length > 0;
const isTitle = value => typeof value === "string" && value.trim().length > 0;
const isObject = value => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * The exact POST /groceries/changes body, or null when the change is not one the contract allows.
 * `afterRequestId` names the pending change to the same item that Dan saw when he made this one.
 */
export function groceryChangeBody(input) {
  if (!isObject(input)) return null;
  const { linkId, requestId, kind, itemId, title, expectedRevision, afterRequestId, ...rest } = input;
  if (Object.keys(rest).length || !isId(linkId) || !isId(requestId) || !kinds.includes(kind)) return null;
  const head = { linkId: lower(linkId), requestId: lower(requestId), kind };
  if (kind === "add") return itemId === undefined && expectedRevision === undefined && afterRequestId === undefined && isTitle(title) ? { ...head, title } : null;
  if (!isId(itemId) || !isRevision(expectedRevision) || afterRequestId !== undefined && (!isId(afterRequestId) || lower(afterRequestId) === head.requestId)) return null;
  const edit = { ...head, itemId: lower(itemId), expectedRevision, ...(afterRequestId ? { afterRequestId: lower(afterRequestId) } : {}) };
  if (kind === "rename") return isTitle(title) ? { ...edit, title } : null;
  return title === undefined ? edit : null;
}

/** The full grocery state, or null when the answer is not complete enough to show. One bad row refuses the whole answer rather than dropping it. */
export function parseGroceries(value) {
  if (!isObject(value) || !Array.isArray(value.items) || !Array.isArray(value.changes)) return null;
  const { link } = value;
  if (link !== null && !(isObject(link) && isId(link.id) && typeof link.name === "string" && linkStatuses.includes(link.status) &&
    (link.syncedAt == null || typeof link.syncedAt === "string" && Number.isFinite(Date.parse(link.syncedAt))))) return null;
  if (!value.items.every(item => isObject(item) && isId(item.id) && typeof item.title === "string" && typeof item.completed === "boolean" && isRevision(item.revision))) return null;
  if (!value.changes.every(change => isObject(change) && isId(change.requestId) && kinds.includes(change.kind) && changeStatuses.includes(change.status) &&
    (change.itemId == null || isId(change.itemId)) && (change.afterRequestId == null || isId(change.afterRequestId)) && (change.title == null || typeof change.title === "string") &&
    (change.superseded === undefined || typeof change.superseded === "boolean"))) return null;
  return {
    link: link === null ? null : { id: lower(link.id), name: link.name, status: link.status, syncedAt: link.syncedAt ?? null },
    items: value.items.map(({ id, title, completed, revision }) => ({ id: lower(id), title, completed, revision })),
    changes: value.changes.map(({ requestId, kind, status, itemId, title, afterRequestId, superseded }) => ({ requestId: lower(requestId), kind, status,
      ...(itemId ? { itemId: lower(itemId) } : {}), ...(typeof title === "string" ? { title } : {}), ...(afterRequestId ? { afterRequestId: lower(afterRequestId) } : {}),
      ...(superseded ? { superseded: true } : {}) })),
  };
}
