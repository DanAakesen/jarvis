import { z } from 'zod';

/**
 * What the Windows app says happened on the device, in the `result` of `POST /now/windows/browser/:id/receipt`.
 *
 * A receipt is the only proof a command reached the device (`reached_device`) and, with `success` and `acted`, took effect
 * (`applied`). The server never infers either from sending the command. The id in the URL is the command's own frame id; the
 * receipt names the session and tab it answers for, and the server accepts it once, for the call still waiting on it.
 *
 * Three identities stay apart, and none is derived from another:
 * - session and motion: `sessionId` and `tabId` in the body, and the frame id in the URL. A continuous scroll is named by the
 *   frame id of the command that started it. The server knows these; the app is never asked to restate them.
 * - source, revision and anchor: `stopped.url`, `stopped.load` and `stopped.passage` (the id of the page's own element at the top
 *   edge, plus a digest of its text). `load` says how the page was loaded: no web page states a document revision, so a reload
 *   is the only revision the app can honestly report. Pixels, scroll offsets, the focused element and the passage text are never
 *   identity and never on the wire.
 * - task and revision: the owner message a lookup answered. Not part of a device receipt.
 *
 * Fixture: `windows-device-receipt.fixtures.json`, read by this package's test and by the backend's.
 */

const loadToken = z.string().regex(/^[\u0021-\u007e]{1,64}$/u);
// eslint-disable-next-line no-control-regex
const anchorId = z.string().regex(/^[^\s\u0000-\u001f\u007f]{1,128}$/u);
const passageDigest = z.string().regex(/^[0-9a-f]{32}$/u);
const pageAddress = z.string().min(1).max(2048);

/** The passage a stop came to rest on. The app sends `passage: null` when the page has no element id at the top edge. */
export const windowsStoppedPassageSchema = z.strictObject({
  anchor: z.strictObject({ id: anchorId }),
  digest: passageDigest,
});
export const windowsStopWitnessSchema = z.strictObject({
  url: pageAddress,
  load: loadToken,
  passage: windowsStoppedPassageSchema.nullable().optional(),
});

const receiptIds = {
  sessionId: z.uuid(),
  tabId: z.string().regex(/^web-[a-fA-F0-9-]{36}$/u),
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
/** The motion stopped. `stopped` is optional: an app that cannot say where it stopped still confirms the stop. */
export const windowsScrollStopReceiptSchema = z.strictObject({
  ...receiptIds,
  success: z.literal(true),
  result: z.strictObject({ ...scrollResult, scrollState: z.literal('stopped'), stopped: windowsStopWitnessSchema.optional() }),
});

const readablePassage = z.object({ anchor: z.object({ id: anchorId }), digest: passageDigest });
const readableHead = z.object({ url: pageAddress, load: loadToken });

function sameAddress(left, right) {
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return false;
  }
}

/**
 * The server's reading of `result.stopped`, checked against the page it believes was stopped (`expectedUrl`). Unknown keys are
 * ignored and never kept. Evidence about another address, or without a load token, is dropped whole. A missing or malformed
 * passage is dropped without repair, so the stop stays confirmed and claims no passage. Never throws.
 *
 * @param {unknown} value
 * @param {string} expectedUrl
 */
export function readWindowsStopWitness(value, expectedUrl) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const head = readableHead.safeParse(value);
  if (!head.success || !sameAddress(head.data.url, expectedUrl)) return undefined;
  const passage = readablePassage.safeParse(value.passage);
  return {
    url: new URL(head.data.url).href,
    load: head.data.load,
    ...(passage.success ? { passage: { anchorId: passage.data.anchor.id, digest: passage.data.digest } } : {}),
  };
}
