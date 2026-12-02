import { test } from "node:test";
import assert from "node:assert/strict";
import { readLift, liftError } from "../src/library/gym-note.ts";
import { openMarkdown, editedMarkdown } from "../shared/vault-note.mjs";

const id = "Personal/Health/Gym log/2026-12-02-0730-push.md";
const original = "---\r\ntype: gym-log\r\nsession: push\r\n---\r\n\r\n# Gym log\r\n\r\n- Lift: Press · 45 kg × 8 × 3\r\nKeep this text.\r\n";
const parts = openMarkdown(original,id);
const note = {id,parts,body:parts.body};

test("iPhone gym field changes preserve other lines, metadata and CRLF",()=>{
  const body = readLift(note).change("weight","47.5");
  assert.equal(editedMarkdown(parts,parts.title,body),original.replace("45 kg","47.5 kg"));
  assert.equal(liftError(readLift({...note,body}).values),undefined);
});

test("an empty field stays editable and invalid lifts cannot be saved",()=>{
  for(const [key,value] of [["exercise",""],["weight",""],["weight","1001"],["reps","1.5"],["sets","101"]]){
    const body=readLift(note).change(key,value);
    assert.ok(liftError(readLift({...note,body}).values));
  }
});

test("unrelated, ambiguous and session-only notes remain ordinary Markdown",()=>{
  for(const changes of [{id:"Personal/log.md"},{parts:null},{body:note.body.repeat(2)},{body:"- Session: Push"}]){
    assert.equal(readLift({...note,...changes}),undefined);
  }
});
