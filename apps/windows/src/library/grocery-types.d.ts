/** The linked Apple Reminders grocery list, as `shared/groceries.mjs` accepts it from Jarvis. */
export type GroceryKind = "add" | "rename" | "complete" | "reopen";
export type GroceryLink = { id: string; name: string; status: "linked" | "needsAccess" | "missing"; syncedAt: string | null };
export type GroceryItem = { id: string; title: string; completed: boolean; revision: string };
export type GroceryChange = { requestId: string; kind: GroceryKind; status: "pending" | "confirmed" | "conflict" | "uncertain" | "failed"; itemId?: string; title?: string; afterRequestId?: string };
export type GroceryState = { link: GroceryLink | null; items: GroceryItem[]; changes: GroceryChange[] };
/** An edit this PC still holds: not sent, on its way, sent without an answer, or refused. */
export type GroceryEntry = {
  requestId: string; linkId: string; listName: string; kind: GroceryKind; itemId?: string; title?: string; expectedRevision?: string; afterRequestId?: string;
  phase: "waiting" | "sending" | "unconfirmed" | "refused"; reason?: string;
};
export type GrocerySnapshot = {
  available: boolean; loaded: boolean; data: GroceryState | null; readAt: number; saved: boolean; reading: boolean; refreshing: boolean;
  error: string; unsupported: boolean; outbox: GroceryEntry[]; hidden: string[]; unkept: boolean;
  view: "tasks" | "groceries"; viewDraft: string | null; addText: string; addLinkId: string | null;
  edit: { itemId: string; linkId: string; text: string; title: string; after?: string } | null;
};
