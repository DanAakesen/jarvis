import { open } from "node:fs/promises";
import { join } from "node:path";
import { externalWebUrl } from "../shared/markdown-links.mjs";
import { findDanProfile } from "./sign-in-browser.mjs";

const maxFileSize = 8 * 1024 * 1024;

async function readBookmarkFile(path) {
  const file = await open(path, "r").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return null;
  try {
    const {size} = await file.stat();
    if (size > maxFileSize) throw Error("The bookmarks file is too large.");
    const buffer = Buffer.alloc(size);
    const {bytesRead} = await file.read(buffer);
    return JSON.parse(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await file.close();
  }
}

export function bookmarkTree(roots) {
  let remaining = 5000;
  function collect(nodes, depth) {
    if (!Array.isArray(nodes) || depth > 24) return [];
    const items = [];
    for (const node of nodes) {
      if (remaining-- <= 0) break;
      const title = typeof node?.name === "string" ? node.name.slice(0, 300) : "";
      if (node?.type === "folder") {
        const children = collect(node.children, depth + 1);
        if (children.length) items.push({title: title || "Folder", children});
      } else if (node?.type === "url") {
        const url = externalWebUrl(node.url);
        if (url) items.push({title: title || new URL(url).hostname, url});
      }
    }
    return items;
  }
  return collect(roots, 0);
}

export async function readDanBookmarks() {
  const {root, directory} = await findDanProfile();
  const sources = await Promise.all(["Bookmarks", "AccountBookmarks"].map(
    filename => readBookmarkFile(join(root, directory, filename))
  ));
  if (sources.every(source => !source)) throw Error("Chrome has no readable bookmarks file for Dan.");
  const bar = sources.flatMap(source => bookmarkTree(source?.roots?.bookmark_bar?.children));
  const all = sources.flatMap(source => bookmarkTree(Object.values(source?.roots ?? {})));
  return {bar, all};
}
