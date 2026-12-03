// Keep Vault file identity and metadata separate from the editable title and body.
export function openMarkdown(content, path) {
  const metadata = /^(?:\uFEFF)?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(content)?.[0] ?? "";
  const rest = content.slice(metadata.length);
  const match = /^((?:[ \t]*\r?\n)*)# ([^\r\n]+)(\r?\n|$)/.exec(rest);
  const fallback = path.split("/").at(-1).replace(/\.md$/i,"").replace(/[-_]/g," ");
  return { head:metadata + (match?.[1] ?? ""), originalTitle:match?.[2] ?? null,
    title:match?.[2] ?? fallback.charAt(0).toUpperCase()+fallback.slice(1), ending:match?.[3] ?? "",
    body:match ? rest.slice(match[0].length) : rest };
}
export function editedMarkdown(parts, title, body) {
  if(parts.originalTitle === null && title === parts.title) return parts.head + body;
  const ending = parts.ending || (body ? (parts.head.includes("\r\n") ? "\r\n" : "\n") : "");
  return parts.head + "# " + title.trim() + ending + body;
}
export function createNotePath(folder,title) {
  const slug=title.normalize("NFD").replace(/\p{M}/gu,"").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join("-");
  if(!slug) throw new Error("Give the note a title containing a letter or number.");
  const path = [folder,slug+".md"].filter(Boolean).join("/");
  if(path.length>180) throw new Error("Choose a shorter title or folder path.");
  return path;
}
