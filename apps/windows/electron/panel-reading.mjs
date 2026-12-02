import { randomUUID } from "node:crypto";
import { externalWebUrl } from "../shared/markdown-links.mjs";

const worldId = 1001;

// This function runs in the isolated guest world. Its input is a closed set of operations.
// The result describes visible reading content and links without serializing forms or page HTML.
function readPage(operation, snapshotId, index) {
  function visible(element) {
    if (!element.isConnected || element.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  }
  if (operation === "inspect") {
    const targets = [];
    const elements = [];
    const candidates = document.querySelectorAll("h1,h2,h3,h4,p,li,a[href]");
    for (const element of candidates) {
      if (elements.length >= 100) break;
      if (!visible(element) || element.closest("form,[contenteditable=true]")) continue;
      const isLink = element instanceof HTMLAnchorElement;
      const name = (element.innerText || (isLink ? element.getAttribute("aria-label") : "") || "").trim().replace(/\s+/g," ").slice(0,320);
      if (!name) continue;
      elements.push({ index: elements.length, role: isLink ? "link" : /^H\d$/.test(element.tagName) ? "heading" : "text", name, value: "" });
      targets.push(isLink ? { element, href: element.href } : null);
    }
    globalThis.jarvisReadingSnapshot = { snapshotId, url: location.href, targets };
    return { snapshotId, title: document.title.slice(0,200), url: location.href, elements };
  }
  const state = globalThis.jarvisReadingSnapshot;
  if (!state || state.snapshotId !== snapshotId || state.url !== location.href) return null;
  // A receipt can be consumed only once. The next step starts with a fresh observation.
  delete globalThis.jarvisReadingSnapshot;
  if (operation === "link") {
    const target = state.targets[index];
    return target && visible(target.element) && target.element.href === target.href ? target.href : null;
  }
  if (operation === "up" || operation === "down") {
    window.scrollBy({top: (operation === "up" ? -1 : 1) * Math.max(1, innerHeight * .8), behavior:"instant"});
    return true;
  }
  return operation === "wait";
}

export async function inspectOrFollow(tabId, contents, command, signal) {
  const url = externalWebUrl(contents.getURL());
  if (signal.aborted || !url || contents.isDestroyed()) throw Error("The requested page is unavailable.");
  const invoke = (operation, id, index = -1) => contents.executeJavaScriptInIsolatedWorld(worldId, [{
    code: "(" + readPage.toString() + ")(..." + JSON.stringify([operation, id, index]) + ")",
  }]);
  if (command.kind === "inspect") {
    const result = await invoke("inspect", randomUUID());
    if (!result || !externalWebUrl(result.url)) throw Error("The page changed while reading.");
    return { ...result, tabId };
  }
  const input = command.input;
  if (command.kind !== "act" || !input || input.tabId !== tabId || typeof input.snapshotId !== "string" ||
      !/^[a-f0-9-]{36}$/i.test(input.snapshotId)) throw Error("Invalid page action.");
  if (input.action === "click" && Number.isInteger(input.elementIndex) && input.elementIndex >= 0 && input.elementIndex < 100) {
    const link = externalWebUrl(await invoke("link", input.snapshotId, input.elementIndex));
    if (signal.aborted || !link || contents.getURL() !== url || Date.now() >= command.expiresAt) throw Error("The link changed.");
    await contents.loadURL(link);
  } else if (input.action === "scroll" && ["up","down"].includes(input.direction)) {
    if (!await invoke(input.direction, input.snapshotId)) throw Error("The page changed.");
  } else if (input.action === "wait" && Number.isFinite(input.waitMs) && input.waitMs >= 0 && input.waitMs <= 2000) {
    if (!await invoke("wait", input.snapshotId)) throw Error("The page changed.");
    await new Promise(resolve => setTimeout(resolve, input.waitMs));
  } else throw Error("This action is unavailable in the Jarvis reading pane.");
  return { acted:true, action:input.action };
}
