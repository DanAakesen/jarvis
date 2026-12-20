import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as contracts from './index.js';

const fixture = JSON.parse(readFileSync(new URL('./windows-device-receipt.fixtures.json', import.meta.url), 'utf8'));
const { device, source, task, receipts, expected } = fixture;

test('the fixture keeps session and motion, source and anchor, and task and revision apart', () => {
  const { M1, M2 } = device.motions;
  assert.notEqual(M1.motionId, M2.motionId);
  assert.notEqual(M1.tabId, M2.tabId);
  assert.notEqual(M1.motionId, M1.stopId, 'a motion is the start command, not its stop');
  assert.notEqual(device.workspaceSessionId, device.staleWorkspaceSessionId);
  // Session and motion ids never carry the page, and the page never carries them.
  const pageSide = JSON.stringify(source);
  for (const id of [device.workspaceSessionId, M1.motionId, M1.stopId, M1.tabId]) assert.equal(pageSide.includes(id), false);
  // The only text is the local-only passage text; its digest is the one the Windows app computes.
  assert.equal(createHash('sha256').update(source.P120.localOnlyText).digest('hex').slice(0, 32), source.P120.digest);
  assert.equal(JSON.stringify(receipts).includes(source.P120.localOnlyText), true, 'the one wire case that carries it is the rejected one');
  assert.equal(
    receipts.stopM1.filter(({ result }) => JSON.stringify(result).includes(source.P120.localOnlyText)).map(({ name }) => name).join(),
    'passage_text_on_the_wire',
  );
});

test('start and stop receipts of the shared scenario match the wire schemas', () => {
  for (const { frameId, body } of Object.values(receipts.start)) {
    contracts.windowsScrollStartReceiptSchema.parse(body);
    assert.ok(Object.values(device.motions).some(({ motionId }) => motionId === frameId), 'a start receipt answers the command that began the motion');
  }
  for (const { name, wire, result } of receipts.stopM1) {
    const body = { sessionId: device.workspaceSessionId, tabId: device.motions.M1.tabId, success: true, result };
    assert.equal(contracts.windowsScrollStopReceiptSchema.safeParse(body).success, wire === 'valid', name);
  }
  // The wire body of a stop is the same four keys it always was.
  assert.deepEqual(Object.keys(receipts.start.M1.body).sort(), ['result', 'sessionId', 'success', 'tabId']);
});

test('the server keeps a stop witness only for the page it stopped, and never a passage it cannot trust or its text', () => {
  for (const { name, result, evidence } of receipts.stopM1) {
    assert.deepEqual(contracts.readWindowsStopWitness(result.stopped, source.D.url), evidence ?? undefined, name);
  }
  // Another page's address, a spoofed look-alike and a non-address are dropped whole.
  for (const url of [source.D.url, 'https://minutes.example.test/q2-planning/', 'https://minutes.example.test.evil.test/q2-planning', 'not a url', '']) {
    const witness = { url, load: source.D.load, passage: { anchor: { id: 'P120' }, digest: source.P120.digest } };
    assert.equal(contracts.readWindowsStopWitness(witness, source.D.url)?.url === new URL(source.D.url).href, url === source.D.url, url);
  }
  // A malformed value of any kind is a stop without a witness, never an exception.
  for (const value of [undefined, null, 'x', 7, [], {}, { url: source.D.url }, { url: source.D.url, load: 'a b' }, { url: source.D.url, load: 'x'.repeat(65) }]) {
    assert.equal(contracts.readWindowsStopWitness(value, source.D.url), undefined);
  }
  for (const id of ['', 'a b', 'x'.repeat(129), 'line\n1']) {
    const witness = { url: source.D.url, load: source.D.load, passage: { anchor: { id }, digest: source.P120.digest } };
    assert.equal(contracts.readWindowsStopWitness(witness, source.D.url)?.passage, undefined, JSON.stringify(id));
  }
});

test('the lookup arrives newest first, the obsolete answer last, and the draft names the corrected organizer and the passage', () => {
  const { arrivals } = task.lookup;
  assert.deepEqual(arrivals.map(({ order }) => order), [1, 2]);
  for (const { revision } of arrivals) assert.match(revision, /^[1-9]\d{0,18}$/u);
  const [first, second] = arrivals;
  assert.ok(BigInt(first.revision) > BigInt(second.revision), 'the obsolete revision settles last');
  assert.deepEqual([first.state, second.state], ['current', 'late']);
  assert.equal(expected.draft.organizer, first.organizer);
  assert.deepEqual(expected.draft.mustNotReference, [second.organizer]);
  assert.equal(expected.draft.state, 'unsent');
  assert.deepEqual(expected.draft.passage, receipts.stopM1.find(({ name }) => name === 'with_passage').evidence.passage);
  assert.equal(expected.draft.withoutAnchor.claimsPassage, false);
  assert.equal(contracts.readWindowsStopWitness(receipts.stopM1.find(({ name }) => name === 'no_anchor').result.stopped, source.D.url)?.passage, undefined);
});
