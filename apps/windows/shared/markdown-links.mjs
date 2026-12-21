export function externalWebUrl(value) {
  if (typeof value !== "string" || value.length > 8192 || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function resolveNoteLink(raw, sourcePath, notes) {
  if (typeof raw !== "string") return null;
  let path;
  try { path = decodeURIComponent(raw).split(/[|#?]/)[0].trim(); } catch { return null; }
  if (!path || path.startsWith("//") || path.includes("\\") || /^[a-z][a-z0-9+.-]*:/i.test(path)) return null;
  const fromRoot = path.startsWith("/");
  path = path.replace(/^\/+/, "");
  const withExt = /\.md$/i.test(path) ? path : path + ".md";
  const relative = sourcePath.split("/").slice(0, -1).concat(withExt.split("/"));
  const parts = [];
  for (const part of relative) {
    if (part === "." || part === "") continue;
    if (part === "..") { if (!parts.length) return null; parts.pop(); } else parts.push(part);
  }
  const normalized = value => value.normalize("NFC").toLowerCase();
  const candidates = fromRoot ? [withExt] : [parts.join("/"), withExt];
  for (const candidate of candidates) {
    const match = notes.find(n => normalized(n.id) === normalized(candidate));
    if (match) return match.id;
  }
  if (fromRoot || path.includes("/")) return null;
  const matches = notes.filter(n => normalized(n.id.split("/").at(-1)) === normalized(withExt)
    || (!n.id.endsWith(".md") && normalized(n.title + ".md") === normalized(withExt)));
  return matches.length === 1 ? matches[0].id : null;
}

export function vaultImageTarget(value) {
  if(typeof value!=="string"||value.length>180||!/\.(?:png|jpe?g|gif|webp)$/i.test(value)||
    /[:\\?#\x00-\x1f\x7f]/.test(value)||value.split("/").some(part=>!part||part===".."||part==="."))return null;
  return value;
}

// Transform only parsed text nodes. Code, existing links and raw HTML stay untouched.
export function wikiLinks() {
  function walk(node) {
    if (!Array.isArray(node.children) || ["link","linkReference"].includes(node.type)) return;
    node.children = node.children.flatMap(child => {
      if (child.type !== "text") { walk(child); return [child]; }
      const result = [];
      let end = 0;
      for (const match of child.value.matchAll(/\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g)) {
        const image=child.value[match.index-1]==="!"&&vaultImageTarget(match[1]);
        const start=image?match.index-1:match.index;
        if (start > end) result.push({type:"text",value:child.value.slice(end,start)});
        const url="jarvis-note:"+encodeURIComponent(match[1]);
        if(image)result.push({type:"image",url,alt:match[2]||match[1]});
        else result.push({type:"link",url,children:[{type:"text",value:match[2] || match[1]}]});
        end = match.index + match[0].length;
      }
      if (!end) return [child];
      if (end < child.value.length) result.push({type:"text",value:child.value.slice(end)});
      return result;
    });
  }
  return walk;
}
