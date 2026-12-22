import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isWorkspaceCommand, isWorkspaceSnapshot } from "@jarvis/contracts";

// npm install-links materialises a separate package. Never ship cached
// validators from a different checkout, even when both report version 0.0.0.
const source = new URL("../../../packages/contracts/src/", import.meta.url);
const installed = new URL("./", import.meta.resolve("@jarvis/contracts"));
const snapshot = {
  windows: [], device: { kind: "desktop" }, contextPanelOpen: false,
  controlContext: { version: 2, revision: "probe", surface: "home", targets: [], recent: [],
    showData: [{topic:"steps", periods:["today","week","month"]}] }
};
const command = { commandId:"11111111-1111-4111-8111-111111111111", operation:"show-data", topic:"steps", period:"today" };
if (!isWorkspaceSnapshot(snapshot) || !isWorkspaceCommand(command))
  throw Error("Windows requires workspace controls v2. The installed @jarvis/contracts is stale. Use the paired Windows source and refresh dependencies.");
const files = root => readdirSync(root,{recursive:true}).filter(f=>/\.(?:js|d\.ts)$/.test(f)&&!f.endsWith(".test.js")).sort();
const content = (root,file) => readFileSync(new URL(file,root),"utf8").replaceAll("\r\n","\n");
const expected = files(source);
if (expected.join("\n") !== files(installed).join("\n") || expected.some(f=>content(source,f)!==content(installed,f)))
  throw Error("Windows contract mismatch. Checked-in packages/contracts and installed @jarvis/contracts differ. Do not package this tree. Use the paired v2 source described in the Windows README.");
console.log("Verified workspace controls v2 and matching contract sources at",fileURLToPath(source));
