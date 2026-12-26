// Which embeds are pictures kept in the vault. The Read view of earlier versions drew exactly these and no others.
import { vaultImageTarget } from "../../../shared/markdown-links.mjs";

const embed = /^!\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]$/;
const image = /^!\[([^\]]*)\]\((?:<([^>\n]*)>|([^\s()]*))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)$/;

/** The vault file and the caption of an embed or image written as `raw`, or null when it is not a picture of this vault. */
export function photoOf(raw, kind) {
  if (kind === "embed") {
    const match = embed.exec(raw);
    const target = match && vaultImageTarget(match[1]);
    return target ? { target, alt: match[2] || target } : null;
  }
  if (kind !== "image") return null;
  const match = image.exec(raw);
  const url = match && (match[2] ?? match[3]);
  if (!url || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(url)) return null;
  let path;
  try { path = decodeURIComponent(url); } catch { return null; }
  const target = vaultImageTarget(path);
  return target ? { target, alt: match[1] || target } : null;
}
