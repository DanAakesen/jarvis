import test from "node:test";
import assert from "node:assert/strict";
import {openMarkdown,editedMarkdown,createNotePath} from "../shared/vault-note.mjs";
for(const content of ["---\r\nproject: Desk\r\n---\r\n\r\n# My title\r\n\r\nTable | body\r\n", "# Title only","text without heading\n\n# A later heading\n","---\nkey: value\n---\nbody\n"]) {
  test("note round trip preserves markdown "+content.length,()=>{
    const parts=openMarkdown(content,"Personal/my-note.md");
    assert.equal(editedMarkdown(parts,parts.title,parts.body),content);
  });
}
test("a title change on an untitled note preserves front matter and body",()=>{
  const parts=openMarkdown("---\r\na: 1\r\n---\r\nhello","test.md");
  assert.equal(editedMarkdown(parts,"New title",parts.body),"---\r\na: 1\r\n---\r\n# New title\r\nhello");
});
test("new paths follow phone slug rules",()=>{
  assert.equal(createNotePath("Personal","Résumé (draft)"),"Personal/resume-draft.md");
  assert.throws(()=>createNotePath("","???"));
});
