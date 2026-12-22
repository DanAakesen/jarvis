import test from "node:test";
import assert from "node:assert/strict";
import { callBegan, callOver, captureHeld, captureState, currentCall, holdCapture, publishFeed, watchCallEnd } from "../src/chat/live-video.ts";

const feed = source => ({ source, label: source, stream: { getVideoTracks: () => [] }, stop() {} });

test("A choice carries the number of the call it was made in, so a permission that answers after End or in the next call is another call's", () => {
  const ended = [];
  const off = watchCallEnd(call => ended.push(call));
  try {
    assert.equal(currentCall(), 0);
    const owner = {};
    assert.equal(holdCapture(owner), 0, "a Chat choice belongs to no call");
    publishFeed(owner, null);

    callBegan();
    const first = currentCall();
    assert.ok(first > 0);
    assert.equal(holdCapture(owner), first);
    callOver();
    assert.equal(currentCall(), 0);
    assert.deepEqual(ended, [first]);

    callBegan();
    assert.notEqual(currentCall(), first, "the next call is not the one the late choice was made in");
    callOver();
    assert.deepEqual(ended, [first, first + 1]);
    publishFeed(owner, null);

    callOver();
    assert.equal(ended.length, 2, "a call that is not on has nothing to end");
  } finally { off(); }
});

test("A call that begins while another is still on ends the older one first", () => {
  const ended = [];
  const off = watchCallEnd(call => ended.push(call));
  try {
    callBegan();
    const first = currentCall();
    callBegan();
    assert.deepEqual(ended, [first]);
    assert.equal(currentCall(), first + 1);
  } finally { callOver(); off(); }
});

test("A Live call has one capture at a time, and a Chat choice outside a call is never refused", () => {
  const composer = {};
  const stage = {};
  assert.equal(captureHeld(), false);
  assert.equal(captureState(), 0);
  holdCapture(composer);
  assert.equal(captureHeld(), false, "no call: a new Chat choice replaces the old one");
  publishFeed(composer, null);

  callBegan();
  try {
    assert.equal(captureState(), 1);
    assert.equal(captureHeld(), false);
    holdCapture(composer);
    assert.equal(captureHeld(), true, "a choice being asked for holds the call's capture");
    assert.equal(captureState(), 2);
    publishFeed(composer, feed("camera"));
    assert.equal(captureHeld(), true, "a capture that runs holds it");
    holdCapture(stage);
    publishFeed(stage, null);
    assert.equal(captureHeld(), true, "another owner giving up its own choice leaves the running capture held");
    publishFeed(composer, null);
    assert.equal(captureHeld(), false, "Stop frees the call for the next choice");
    assert.equal(captureState(), 1);
  } finally { callOver(); publishFeed(composer, null); publishFeed(stage, null); }
  assert.equal(captureState(), 0);
});
