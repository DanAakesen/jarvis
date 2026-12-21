import test from "node:test";
import assert from "node:assert/strict";
import { isWorkspaceSnapshot } from "@jarvis/contracts";
import { panelSnapshot } from "../src/chat/panel-snapshot.mjs";

const web = Array.from({length:16}, () => ({viewId:"web-"+crypto.randomUUID(),title:"Same title",state:"open"}));
const results = Array.from({length:32}, (_,i) => ({viewId:"report-"+i,title:"Report",state:"open"}));
const selected = web.at(-1).viewId;

test("hidden browser preserves the last selected tab without granting focus or changing tab order", () => {
  const windows = panelSnapshot(results, web, null, selected);
  assert.equal(windows.length,32);
  assert.equal(windows.find(w=>w.viewId.startsWith("web-")).viewId,selected);
  assert(!windows.some(w=>w.front));
  assert.equal(web.at(-1).viewId,selected);
  assert(isWorkspaceSnapshot({contextPanelOpen:false,windows}));
});

test("a full snapshot keeps the focused visual and preferred browser, and a focused web tab keeps strip order", () => {
  const visual = results.at(-1).viewId;
  for (const focused of [visual,selected]) {
    const windows = panelSnapshot(results,web,focused,selected);
    assert.deepEqual(windows.filter(w=>w.front).map(w=>w.viewId),[focused]);
    const ids = windows.filter(w=>w.viewId.startsWith("web-")).map(w=>w.viewId);
    assert.equal(ids.length,16);
    if (focused===visual) assert.equal(ids[0],selected);
    else assert.deepEqual(ids,web.map(w=>w.viewId));
    assert(isWorkspaceSnapshot({contextPanelOpen:true,windows,view:{page:"home",focusedViewId:focused}}));
  }
  assert.deepEqual(panelSnapshot([],[],null,selected),[]);
});
