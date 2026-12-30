import { z } from 'zod';

export const mailIdSchema = z.string().regex(/^[\w-]{1,1024}$/u);
const id = mailIdSchema;
/** Gmail draft ids are opaque: most look like other ids, some are `s:<number>` or `s:-<number>`. Only draft ids may; encode them in a path. */
export const mailDraftIdSchema = z.string().regex(/^(?:[\w-]{1,1024}|s:-?\d{1,40})$/u);
const draftId = mailDraftIdSchema;
const stamp = z.iso.datetime();
const header = z.string().regex(/^[^\p{Cc}]*$/u);
const name = header.trim().min(1).max(255);
const mimeType = z.string().max(127).regex(/^[\w.+-]+\/[\w.+-]+$/u);
export const mailAddressSchema = z.strictObject({ email: z.email().max(254), name: name.optional() });
/**
 * A sender that cannot be turned into a verified address (no From header, or one that is not a valid address such as
 * root@localhost). `email` is the empty string on purpose: clients installed before this shape read `from.email` as a
 * string and must not throw, and an empty value is never a deliverable address. A client shows "Unknown sender" (or `name`,
 * display text from the header) and never builds a Reply recipient from it.
 */
export const mailUnknownSenderSchema = z.strictObject({ email: z.literal(''), unknown: z.literal(true), name: name.optional() });
export const mailSenderSchema = z.union([mailAddressSchema, mailUnknownSenderSchema]);
const addresses = z.array(mailAddressSchema);
const contacts = { to: addresses, cc: addresses };
const flags = { unread: z.boolean(), starred: z.boolean(), important: z.boolean() };
const identity = { threadId: id, messageId: id, revision: id };
export const mailSelectionSchema = z.strictObject({ accountId: id, ...identity });
export const mailStatusSchema = z.strictObject({
  accountId: id.nullable(), state: z.enum(['ready','reconnect','unavailable','not_connected']),
  capabilities: z.strictObject({ read: z.boolean(), modify: z.boolean(), labels: z.boolean(), drafts: z.boolean(),
    send: z.boolean(), attachments: z.boolean(), assist: z.boolean() }),
  undoSeconds: z.int().nonnegative(), syncCursor: id.nullable(),
});
export const mailLabelInputSchema = z.strictObject({ name });
export const mailLabelSchema = z.strictObject({ id, name: header.min(1), type: z.enum(['system','user']),
  unread: z.int().nonnegative().nullable(), revision: id });
export const mailAttachmentSchema = z.strictObject({ id, name, mimeType, size: z.int().nonnegative() });
export const mailUploadSchema = z.strictObject({ name: name.regex(/^[^/\\]+$/u), mimeType, base64: z.base64() });
const message = { ...identity, subject: z.string(), from: mailSenderSchema, at: stamp, labelIds: z.array(id) };
export const mailThreadSchema = z.strictObject({ ...message, ...flags, snippet: z.string(),
  hasAttachments: z.boolean(), count: z.int().positive(), draftId: draftId.optional() });
const content = { ...contacts, text: z.string(), html: z.string().optional(), attachments: z.array(mailAttachmentSchema) };
/**
 * Present only when a body part of this message could not be proven complete. Absent means the text is whole.
 * `alternative`: the same message's other format is whole and shown, only the failed format is missing.
 * `partial`: some verified body is shown, the rest is missing. `unavailable`: no verified body, header and attachments remain.
 */
export const mailContentGapSchema = z.strictObject({
  status: z.enum(['alternative','partial','unavailable']),
  parts: z.array(z.strictObject({ part: z.enum(['text','html']),
    reason: z.enum(['incomplete','invalid','unsupported_encoding','too_large','missing']) })).min(1).max(8),
});
export const mailMessageSchema = z.strictObject({ ...message, ...content, replyTo: addresses, contentGap: mailContentGapSchema.optional() });
export const mailDetailSchema = z.strictObject({ thread: mailThreadSchema, messages: z.array(mailMessageSchema).min(1) });
const paging = { cursor: id.optional(), limit: z.coerce.number().int().min(1).max(100).default(30) };
export const mailThreadsQuerySchema = z.strictObject({ ...paging,
  folder: z.enum(['inbox','starred','sent','drafts','archive','spam','trash','label','needs_reply','waiting']).default('inbox'),
  labelId: id.optional(), q: header.max(1024).optional(),
}).refine(q => (q.folder === 'label') === !!q.labelId);
export const mailHomeQuerySchema = z.strictObject({ ...paging, filter: z.enum(['needs_reply','all','unread','waiting']).default('needs_reply') });
export const mailPageSchema = z.strictObject({ items: z.array(mailThreadSchema), nextCursor: id.nullable(),
  syncCursor: id.nullable(), stale: z.boolean(), fetchedAt: stamp });
export const mailChangesSchema = z.strictObject({ changedThreadIds: z.array(id), removedThreadIds: z.array(id),
  syncCursor: id, resetRequired: z.boolean() });
const target = { threadId: id, messageId: id.optional() };
export const mailActionsSchema = z.strictObject({
  items: z.array(z.strictObject({ ...target, expectedRevision: id })).min(1).max(100),
  action: z.enum(['read','unread','star','unstar','important','unimportant','archive','inbox','spam','unspam',
    'trash','restore','add_label','remove_label']), labelId: id.optional(),
}).refine(a => a.action.endsWith('_label') === !!a.labelId);
export const mailActionResultsSchema = z.strictObject({ results: z.array(z.strictObject({ ...target,
  status: z.enum(['applied','unchanged','conflict','failed','uncertain']), error: z.string().optional(), revision: id.optional() })) });
const source = { mode: z.enum(['compose','reply','reply_all','forward']), threadId: id.optional(), messageId: id.optional() };
const recipients = addresses.max(100).optional();
const editable = { to: recipients, cc: recipients, bcc: recipients, subject: header.max(500).optional(),
  text: z.string().max(500000).optional(), html: z.string().max(500000).optional(),
  attachments: z.array(z.union([z.strictObject({ uploadId: id }), z.strictObject({ attachmentId: id })])).max(100).optional() };
export const mailDraftCreateSchema = z.strictObject({ ...source, ...editable })
  .refine(d => d.mode === 'compose' ? !d.threadId && !d.messageId : !!d.messageId);
export const mailDraftPatchSchema = z.strictObject({ ...editable, html: editable.html.nullable() })
  .refine(d => Object.keys(d).length > 0);
export const mailDraftSchema = z.strictObject({ ...source, ...content, draftId, revision: id, bcc: addresses,
  subject: header, recipientReviewRequired: z.literal(true).optional(), mailSelection: mailSelectionSchema.optional() });
export const mailReceiptSchema = z.strictObject({ sendId: id, status: z.enum(['queued','cancelled','sending','sent','failed','uncertain']),
  cancelUntil: stamp, messageId: id.optional() });
export const mailReplySuggestionRequestSchema = z.strictObject({ threadId: id, messageId: id, expectedRevision: id });
export const mailReplySuggestionSchema = z.strictObject({ text: z.string().max(20000) });
export const mailDeletedSchema = z.strictObject({ id, deleted: z.literal(true) });
export const mailDraftDeletedSchema = mailDeletedSchema.extend({ id: draftId });
export const mailErrorSchema = z.strictObject({ error: z.string(), message: z.string(),
  retryAfterSeconds: z.int().nonnegative().optional(), outcomeUnknown: z.boolean().optional(),
  // false: the same request fails the same way (damaged or unreadable content). Never retry it.
  retryable: z.literal(false).optional() });
export const mailSendEventSchema = z.strictObject({ accountId: id, receipt: mailReceiptSchema });
export const mailQueuedSchema = z.strictObject({ receipts: z.array(mailReceiptSchema) });
export const mailSendLookupSchema = z.strictObject({ receipt: mailReceiptSchema.nullable() });
