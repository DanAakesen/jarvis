import {test} from "node:test";
import assert from "node:assert/strict";
import {dictatedText} from "../src/chat/dictated-text.ts";

test("replace a selection without moving punctuation or changing the rest of the draft",()=>{
  const range={original:"Buy eggs.",start:4,end:8};
  assert.deepEqual(dictatedText(range.original,"milk",range),{text:"Buy milk.",start:8,end:8});
  assert.deepEqual(dictatedText(range.original,"",range),{text:range.original,start:4,end:8});
  assert.equal(dictatedText("New draft","milk",range).text,"New draft milk");
  assert.equal(dictatedText("A\nB","ø",{original:"A\nB",start:2,end:2}).text,"A\nø B");
});
