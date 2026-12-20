import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as contracts from './index.js';

const fixture = JSON.parse(readFileSync(new URL('./windows-device-receipt.fixtures.json', import.meta.url), 'utf8'));
const { device, source, task, receipts, resolve, handoff, expected } = fixture;
const { M1 } = device.motions;
const sha = text => createHash('sha256').update(text).digest('hex').slice(0, 32);
const bodyOf = result => ({ sessionId: device.workspaceSessionId, tabId: M1.tabId, success: true, result });
// What the server itself holds when a stop receipt arrives for M1: it issued the session, the stop and the motion.
const known = { sessionId: device.workspaceSessionId, stopId: M1.stopId, tabId: M1.tabId, motionId: M1.motionId };
const readerFor = ({ authoritativeSource }) => ({ ...known, ...(authoritativeSource ? { source: source.D.authoritative } : {}) });

test('the fixture keeps session, motion and stop, source and anchor, and task and revision apart', () => {
  const { M2 } = device.motions;
  assert.notEqual(M1.motionId, M2.motionId);
  assert.notEqual(M1.tabId, M2.tabId);
  assert.notEqual(M1.motionId, M1.stopId, 'a motion is the start command, not its stop');
  assert.notEqual(device.workspaceSessionId, device.staleWorkspaceSessionId);
  // The page side never carries the device ids, and none of them is a load token, digest or revision.
  const pageSide = JSON.stringify(source);
  for (const id of [device.workspaceSessionId, M1.motionId, M1.stopId, M1.tabId]) assert.equal(pageSide.includes(id), false);
  // A document revision, a load token and a digest are three different things, and none is a task revision.
  const revisions = [source.D.authoritative.revision, source.D.load, source.P120.digest, ...task.lookup.arrivals.map(({ revision }) => revision)];
  assert.equal(new Set(revisions).size, revisions.length);
  // The digest is the one the Windows app computes over the normalised text, which stays in `device.local`.
  assert.equal(sha(device.local.P120.text), source.P120.digest);
});

test('the page address and the passage text stay local: only rejected sender cases carry them', () => {
  const secrets = [device.local.D.url, device.local.M2Page.url, device.local.P120.text];
  const onTheWire = ({ result }) => secrets.some(secret => JSON.stringify(result).includes(secret));
  assert.deepEqual(receipts.stopM1.filter(onTheWire).map(({ name }) => name), ['document_id_is_the_page_address', 'page_address_and_text_on_the_wire']);
  assert.equal(JSON.stringify(receipts.start).includes('example.test'), false);
  assert.equal(JSON.stringify(expected).includes('example.test'), false);
  for (const { name, wire } of receipts.stopM1.filter(onTheWire)) assert.equal(wire, 'invalid', name);
  // Text appears only in the answers of the Windows session itself.
  assert.deepEqual(resolve.cases.filter(({ resolution }) => 'text' in resolution).map(({ name }) => name), ['resolved', 'text_of_another_passage', 'resolved_without_text']);
  assert.equal(JSON.stringify(expected).includes(device.local.P120.text), false);
});

test('start and stop receipts of the shared scenario match the wire schemas', () => {
  for (const { frameId, body } of Object.values(receipts.start)) {
    contracts.windowsScrollStartReceiptSchema.parse(body);
    assert.ok(Object.values(device.motions).some(({ motionId }) => motionId === frameId), 'a start receipt answers the command that began the motion');
  }
  for (const { name, wire, result } of receipts.stopM1) {
    assert.equal(contracts.windowsScrollStopReceiptSchema.safeParse(bodyOf(result)).success, wire === 'valid', name);
  }
  // The wire body of a stop is the same four keys it always was, and the evidence is inside `result`.
  assert.deepEqual(Object.keys(receipts.start.M1.body).sort(), ['result', 'sessionId', 'success', 'tabId']);
});

test('the server keeps a passage only for the tab and motion it stopped, and never an address, text or revision it cannot trust', () => {
  for (const entry of receipts.stopM1) {
    const reference = contracts.readWindowsStoppedPassage(entry.result.stoppedPassage, readerFor(entry));
    assert.deepEqual(reference, entry.reads === null ? undefined : expected.references[entry.reads], entry.name);
    // Whatever was read, neither the address nor the text is in it.
    for (const secret of [device.local.D.url, device.local.P120.text]) assert.equal(JSON.stringify(reference ?? {}).includes(secret), false, entry.name);
  }
  // A server that does not know its motion cannot tie the passage to the stop: the passage is dropped, not the stop.
  const withPassage = receipts.stopM1.find(({ name }) => name === 'with_passage');
  assert.equal(contracts.readWindowsStoppedPassage(withPassage.result.stoppedPassage, { ...known, motionId: undefined }), undefined);
  assert.equal(contracts.readWindowsStoppedPassage(withPassage.result.stoppedPassage, { ...known, tabId: device.motions.M2.tabId }), undefined);
  // A malformed value of any kind is a stop without a passage, never an exception.
  const good = withPassage.result.stoppedPassage;
  for (const value of [undefined, null, 'x', 7, [], {}, { ...good, load: 'a b' }, { ...good, load: 'x'.repeat(65) }, { ...good, motionId: 'not-a-uuid' }, { ...good, tabId: 'tab-1' }]) {
    assert.equal(contracts.readWindowsStoppedPassage(value, known), undefined, JSON.stringify(value));
  }
  for (const id of ['', 'a b', 'x'.repeat(129), 'line\n1']) {
    assert.equal(contracts.readWindowsStoppedPassage({ ...good, anchor: { id } }, known), undefined, JSON.stringify(id));
  }
  // The server's own authority is checked too: a stop for another session or stop id cannot become a reference.
  assert.equal(contracts.readWindowsStoppedPassage(good, { ...known, sessionId: 'not-a-uuid' }), undefined);
});

test('a resolution is the verified text or unavailable with no reason, and its answers match the wire schema', () => {
  assert.deepEqual(expected.references[resolve.reference].digest, source.P120.digest);
  contracts.windowsPassageReferenceSchema.parse(expected.references.page);
  contracts.windowsPassageReferenceSchema.parse(expected.references.document);
  for (const { name, wire, resolution } of resolve.cases) {
    assert.equal(contracts.windowsPassageResolutionSchema.safeParse(resolution).success, wire === 'valid', name);
  }
  assert.equal(contracts.windowsPassageResolutionSchema.safeParse({ status: 'resolved', text: 'x'.repeat(contracts.WINDOWS_PASSAGE_TEXT_LIMIT + 1) }).success, false);
  // A reference carries no address and no text, and a load token or digest is no revision.
  const { document } = expected.references;
  assert.equal(contracts.windowsPassageReferenceSchema.safeParse({ ...document, url: device.local.D.url }).success, false);
  assert.equal(contracts.windowsPassageReferenceSchema.safeParse({ ...document, source: { ...document.source, revision: document.load } }).success, false);
});

test('a handoff delivers once or not at all, a revoked share gives no text, and the draft survives it', () => {
  const { cases, afterRevocation } = handoff;
  const { digest } = expected.references[handoff.reference];
  assert.deepEqual(cases.map(({ revokedAt }) => revokedAt), [null, 'before_request', 'during_read', 'after_read_before_transfer', 'after_transfer']);
  for (const { name, windowsAnswer, delivered, passage, offerReshare, laterWindowsAnswer } of cases) {
    assert.equal(contracts.windowsPassageResolutionSchema.safeParse(windowsAnswer).success, true, name);
    // Delivered only when the app handed back the text of the passage that was stopped on.
    assert.equal(delivered, windowsAnswer.status === 'resolved' && sha(windowsAnswer.text) === digest, name);
    assert.equal(passage, delivered ? 'verified' : 'unavailable', name);
    assert.equal(offerReshare, !delivered, name);
    // Whatever happens to the share afterwards, the old share is never read again.
    if (laterWindowsAnswer) assert.deepEqual(laterWindowsAnswer, { status: 'unavailable' }, name);
  }
  // Only a revocation after the transfer leaves text behind; every earlier one delivers nothing.
  assert.deepEqual(cases.filter(({ delivered }) => delivered).map(({ revokedAt }) => revokedAt), [null, 'after_transfer']);
  const { revoked, revokedWithSource } = expected.draft;
  for (const state of [revoked, revokedWithSource]) {
    assert.deepEqual([state.state, state.organizer, state.readsOldShare], [expected.draft.state, expected.draft.organizer, false]);
  }
  assert.equal(revoked.passage, 'unavailable');
  assert.equal(revoked.offerReshare, true);
  // A source can stand in only for a reference that already carries an authoritative document and revision.
  assert.deepEqual(afterRevocation.order, ['conversation', 'source', 'unavailable']);
  assert.ok(expected.references[revokedWithSource.passage].source);
  assert.equal(revokedWithSource.offerReshare, false);
  assert.equal('source' in expected.references[afterRevocation.source.withoutAuthoritativeSource.reference], false);
  for (const { name, wire, answer } of afterRevocation.source.cases) {
    assert.equal(contracts.windowsSourcePassageSchema.safeParse(answer).success, wire === 'valid', name);
  }
  assert.deepEqual(afterRevocation.source.cases.filter(({ accepted }) => accepted).map(({ name }) => name), ['same_document_revision_and_anchor']);
});

test('the request frame names the stop, the share it was made under and the tab, and carries no address, text or source', () => {
  const { frame } = handoff;
  const { request, receipt } = frame;
  const withChange = ({ set = {}, remove = [] }, base) => {
    const { reference, ...rest } = set;
    const merged = { ...base, ...rest, ...(reference ? { reference: { ...base.reference, ...reference } } : {}) };
    for (const key of remove) delete merged[key];
    return merged;
  };
  assert.deepEqual(contracts.windowsPassageRequestSchema.parse(request), request);
  // The reference is the one the server read from the stop receipt, without the document source, which stays on the server.
  const { source: documentSource, ...withoutSource } = expected.references.document;
  assert.ok(documentSource);
  assert.deepEqual(request.reference, withoutSource);
  assert.equal(request.expiresAt, frame.now + 10_000);
  assert.deepEqual(Object.keys(request).sort(), ['expiresAt', 'grant', 'id', 'kind', 'reference', 'tabId']);
  for (const secret of [device.local.D.url, device.local.P120.text]) assert.equal(JSON.stringify(request).includes(secret), false);
  // Five identities stay apart: the frame, the share, the session, the motion and the stop.
  const ids = [request.id, request.grant, device.grants.G2, request.reference.sessionId, request.reference.motionId, request.reference.stopId];
  assert.equal(new Set(ids).size, ids.length);
  for (const entry of frame.invalid) assert.equal(contracts.windowsPassageRequestSchema.safeParse(withChange(entry, request)).success, false, entry.name);
  // The answer is the ordinary receipt: the verified text, or unavailable with no reason.
  assert.deepEqual(contracts.windowsPassageReceiptSchema.parse(receipt), receipt);
  assert.equal(contracts.windowsPassageReceiptSchema.safeParse({ ...receipt, result: { status: 'unavailable' } }).success, true);
  for (const entry of frame.invalidReceipts) {
    const body = 'textLength' in entry ? { ...receipt, result: { status: 'resolved', text: 'x'.repeat(entry.textLength) } } : withChange(entry, receipt);
    assert.equal(contracts.windowsPassageReceiptSchema.safeParse(body).success, false, entry.name);
  }
  assert.equal(sha(receipt.result.text), request.reference.digest);
});

test('the lookup arrives newest first, the obsolete answer last, and the draft names the corrected organizer and the passage', () => {
  const { arrivals } = task.lookup;
  assert.deepEqual(arrivals.map(({ order }) => order), [1, 2]);
  for (const { revision } of arrivals) assert.match(revision, /^[1-9]\d{0,18}$/u);
  const [first, second] = arrivals;
  assert.ok(BigInt(first.revision) > BigInt(second.revision), 'the obsolete revision settles last');
  assert.deepEqual([first.state, second.state], ['current', 'late']);
  const { draft } = expected;
  assert.equal(draft.organizer, first.organizer);
  assert.deepEqual(draft.mustNotReference, [second.organizer]);
  assert.equal(draft.state, 'unsent');
  // The draft names the passage by the reference the stop receipt produced, with D at R1 when the source is authoritative.
  assert.deepEqual(expected.references[draft.passage], contracts.readWindowsStoppedPassage(
    receipts.stopM1.find(({ name }) => name === 'with_passage_and_source').result.stoppedPassage, readerFor({ authoritativeSource: true }),
  ));
  assert.deepEqual(expected.references[draft.withoutSource.passage], contracts.readWindowsStoppedPassage(
    receipts.stopM1.find(({ name }) => name === 'with_passage').result.stoppedPassage, readerFor({}),
  ));
  assert.equal(draft.withoutAnchor.claimsPassage, false);
  assert.equal(contracts.readWindowsStoppedPassage(receipts.stopM1.find(({ name }) => name === 'no_anchor').result.stoppedPassage, known), undefined);
});

