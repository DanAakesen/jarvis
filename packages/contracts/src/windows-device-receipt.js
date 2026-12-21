import { z } from 'zod';

/**
 * What the Windows app says happened on the device, in the `result` of `POST /now/windows/browser/:id/receipt`.
 *
 * A receipt is the only proof a command reached the device (`reached_device`) and, with `success` and `acted`, took effect
 * (`applied`). The server never infers either from sending the command. The id in the URL is the command's own frame id; the
 * receipt names the session and tab it answers for, and the server accepts it once, for the call still waiting on it.
 *
 * Three identities stay apart, and none is derived from another:
 * - session, motion and stop: the receipt's `sessionId`, the frame id of the command that started the scroll (the motion) and
 *   the frame id of the stop command (the id in the URL). The server issued all three; a stop restates only the motion.
 * - source, revision and anchor: `result.stoppedPassage` names the page and the element the stop came to rest on by `tabId`, the
 *   load token, the element's own id and a digest of its text. `load` says how the page was loaded, not which revision of a
 *   document it shows: no web page states one. `source` (`documentId` and `revision`) is kept only when the server already holds
 *   the same authoritative pair, and a URL, load token, digest or scroll offset is never accepted as either half. The page address
 *   and the text stay on the device; pixels, offsets and the focused element are never identity.
 * - task and revision: the owner message a lookup answered. Not part of a device receipt.
 *
 * `stoppedPassage` is optional and never decides the stop: `success` and `acted` do, so a page without an anchor, an old app and
 * evidence the server drops all leave a confirmed stop that claims no passage. To read the passage later the server names it to the
 * original Windows session (`windowsPassageReferenceSchema`); the session answers with the text or `unavailable`
 * (`windowsPassageResolutionSchema`), rechecking share, tab, load, anchor and digest itself and never saying why it cannot.
 *
 * Fixture: `windows-device-receipt.fixtures.json`, read by this package's test and by the backend's.
 */

const loadToken = z.string().regex(/^[\u0021-\u007e]{1,64}$/u);
// eslint-disable-next-line no-control-regex
const anchorId = z.string().regex(/^[^\s\u0000-\u001f\u007f]{1,128}$/u);
const passageDigest = z.string().regex(/^[0-9a-f]{32}$/u);
const tabId = z.string().regex(/^web-[a-fA-F0-9-]{36}$/u);
const urlLike = /^[a-z][a-z0-9+.-]*:\/\//iu;

/** The most text of a passage the app reads, hashes and returns: it normalises whitespace and cuts here. */
export const WINDOWS_PASSAGE_TEXT_LIMIT = 4000;

/** The document and revision an authoritative source named, never a page address, load token, digest or offset. */
const documentSource = z.strictObject({
  // eslint-disable-next-line no-control-regex
  documentId: z.string().regex(/^[^\s\u0000-\u001f\u007f]{1,256}$/u).refine(value => !urlLike.test(value), 'a page address is not a document id'),
  revision: z.string().regex(/^[\u0021-\u007e]{1,64}$/u),
});
const noRevisionFromPage = ({ source, load, digest }) => source === undefined || (source.revision !== load && source.revision !== digest);

/** The passage a stop came to rest on, as the app states it. Absent when the page has no element id at the top edge. */
export const windowsStoppedPassageSchema = z.strictObject({
  motionId: z.uuid(),
  tabId,
  load: loadToken,
  anchor: z.strictObject({ id: anchorId }),
  digest: passageDigest,
  source: documentSource.optional(),
}).refine(noRevisionFromPage, 'a load token or digest is not a revision');

const receiptIds = {
  sessionId: z.uuid(),
  tabId,
};
const scrollResult = {
  acted: z.literal(true),
  action: z.literal('scroll'),
};
/** The continuous scroll began. The frame id of the command it answers names the motion. */
export const windowsScrollStartReceiptSchema = z.strictObject({
  ...receiptIds,
  success: z.literal(true),
  result: z.strictObject({ ...scrollResult, scrollState: z.literal('running') }),
});
/** The motion stopped. `stoppedPassage` is optional: an app that cannot say where it stopped still confirms the stop. */
export const windowsScrollStopReceiptSchema = z.strictObject({
  ...receiptIds,
  success: z.literal(true),
  result: z.strictObject({ ...scrollResult, scrollState: z.literal('stopped'), stoppedPassage: windowsStoppedPassageSchema.optional() }),
});

/**
 * What the server hands the original Windows session to read a stopped passage again. The session, stop and motion are the ones
 * the server issued; tab, load, anchor and digest are what the stop receipt said. The app rechecks all of them, and the share
 * grant, against its own record and the live page.
 */
const referenceFields = {
  sessionId: z.uuid(),
  stopId: z.uuid(),
  motionId: z.uuid(),
  tabId,
  load: loadToken,
  anchor: z.strictObject({ id: anchorId }),
  digest: passageDigest,
};
export const windowsPassageReferenceSchema = z.strictObject({
  ...referenceFields,
  source: documentSource.optional(),
}).refine(noRevisionFromPage, 'a load token or digest is not a revision');

/** The app's answer: the verified text, or `unavailable` for any mismatch or lost access, without saying which. */
export const windowsPassageResolutionSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('resolved'), text: z.string().min(1).max(WINDOWS_PASSAGE_TEXT_LIMIT) }),
  z.strictObject({ status: z.literal('unavailable') }),
]);

/**
 * The owner's request to carry one stopped passage out of Windows: a frame on the existing `windows-browser` event, answered
 * by one receipt on `POST /now/windows/browser/:id/receipt`. It is sent only for an explicit request, never by a stop, to the
 * Windows session that made the stop, and only while the share the stop was made under has not been revoked; a revocation
 * cancels it at once with the existing `windows-browser-cancel`. `id` and `expiresAt` are the frame's own (the receipt is
 * accepted once, before `expiresAt` and the server's 10 s limit). `grant` is the share grant the stop was made under; the app
 * answers only while its own record of the stop and the live share carry that same grant. `reference` is what the server read
 * from the stop receipt, without a `source`: the app checks the stop, tab, load, anchor and digest against its own record and
 * the live page. It never carries an address or text.
 */
export const windowsPassageRequestSchema = z.strictObject({
  id: z.uuid(),
  kind: z.literal('passage'),
  tabId,
  expiresAt: z.number().int().positive(),
  grant: z.uuid(),
  reference: z.strictObject(referenceFields),
}).refine(frame => frame.reference.tabId === frame.tabId, 'the passage is on the tab of the frame');

/**
 * The receipt that answers a passage request: `result` is the verified text or `unavailable`, never a reason. Any other
 * receipt for the command (`success: false` with a fixed reason, a late or repeated one) is the same as `unavailable`.
 */
export const windowsPassageReceiptSchema = z.strictObject({
  ...receiptIds,
  success: z.literal(true),
  result: windowsPassageResolutionSchema,
});

/**
 * A passage a document source returned on its own authority once the share it was read under has ended. The old share is never
 * used for it. It names the document, revision and anchor it answers for, and counts only when all three are the reference's
 * authoritative `source` and anchor; a page address, digest, load token or pixel offset never stands in for any of them.
 */
export const windowsSourcePassageSchema = z.strictObject({
  status: z.literal('resolved'),
  source: documentSource,
  anchor: z.strictObject({ id: anchorId }),
  text: z.string().min(1).max(WINDOWS_PASSAGE_TEXT_LIMIT),
});

const readablePassage = z.object({ motionId: z.uuid(), tabId, load: loadToken, anchor: z.object({ id: anchorId }), digest: passageDigest });

/**
 * The server's reading of `result.stoppedPassage` of an accepted stop receipt, as a reference it can later hand back to the app.
 * `expected` is what the server itself holds: the session, the stop command (the receipt's URL id), the tab it stopped, the
 * motion it started (the id of the start command, from the scroll state it recorded) and, only when authoritative, the document
 * source. Unknown keys are ignored and never kept. Evidence for another tab or motion, or for a server that does not know its
 * motion, is dropped whole. A `source` is kept only when it is exactly the authoritative one. A missing or malformed passage is
 * dropped without repair, so the stop stays confirmed and claims no passage. Never throws.
 *
 * @param {unknown} value
 * @param {{ sessionId: string; stopId: string; tabId: string; motionId?: string; source?: { documentId: string; revision: string } }} expected
 */
export function readWindowsStoppedPassage(value, expected) {
  const passage = readablePassage.safeParse(value);
  if (!passage.success || passage.data.tabId !== expected.tabId || passage.data.motionId !== expected.motionId) return undefined;
  const { motionId, tabId: stoppedTab, load, anchor, digest } = passage.data;
  const base = { sessionId: expected.sessionId, stopId: expected.stopId, motionId, tabId: stoppedTab, load, anchor: { id: anchor.id }, digest };
  const claimed = documentSource.safeParse(value.source);
  const authoritative = documentSource.safeParse(expected.source);
  const sourceMatches = claimed.success && authoritative.success
    && claimed.data.documentId === authoritative.data.documentId && claimed.data.revision === authoritative.data.revision;
  // A source whose revision is the load token or digest is not a revision: the passage stays, the source goes.
  const withSource = sourceMatches ? windowsPassageReferenceSchema.safeParse({ ...base, source: authoritative.data }) : undefined;
  const reference = withSource?.success ? withSource : windowsPassageReferenceSchema.safeParse(base);
  return reference.success ? reference.data : undefined;
}
