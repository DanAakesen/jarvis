/** The linked Apple Reminders grocery list, as `shared/groceries.mjs` accepts it from Jarvis. */
export type GroceryKind = "add" | "rename" | "complete" | "reopen";
export type GroceryLink = { id: string; name: string; status: "linked" | "needsAccess" | "missing"; syncedAt: string | null };
export type GroceryItem = { id: string; title: string; completed: boolean; revision: string };
export type GroceryChange = { requestId: string; kind: GroceryKind; status: "pending" | "confirmed" | "conflict" | "uncertain" | "failed"; itemId?: string; title?: string; afterRequestId?: string;
  /** Only on a replayed edit: a later confirmed edit of the same thing settled it. `status` is still its own outcome. */
  superseded?: boolean };
export type GroceryState = { link: GroceryLink | null; items: GroceryItem[]; changes: GroceryChange[] };
/** One of this PC's edits: not sent, on its way, sent without an answer, refused, waiting on the iPhone, or settled without being confirmed. */
export type GroceryEntry = {
  requestId: string; linkId: string; listName: string; kind: GroceryKind; itemId?: string; name?: string; title?: string; expectedRevision?: string; afterRequestId?: string;
  phase: "waiting" | "sending" | "unconfirmed" | "refused" | "accepted" | "settled"; reason?: string;
  status?: "conflict" | "uncertain" | "failed" | "moved" | "unlinked" | "unknown";
  /** `sent`: Jarvis may have it. `lookup`: ask again with the same requestId. `final`: that answer cannot change. */
  sent?: boolean; lookup?: boolean; final?: boolean;
};
export type GrocerySnapshot = {
  available: boolean; loaded: boolean; data: GroceryState | null; readAt: number; saved: boolean; reading: boolean; refreshing: boolean;
  error: string; unsupported: boolean; outbox: GroceryEntry[]; hidden: string[]; unkept: boolean;
  view: "tasks" | "groceries"; viewDraft: string | null; addText: string; addLinkId: string | null;
  edit: { itemId: string; linkId: string; text: string; title: string; after?: string } | null;
};
