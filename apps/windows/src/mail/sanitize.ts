/**
 * Mail HTML is untrusted. This rebuilds it from an allowlist in a fresh, inert document: nothing from the source node
 * is carried over except text, the few attributes named below and checked URLs. No `style`, no event handlers, no forms,
 * no scripts or frames, and no request to a remote host (remote images are counted, not loaded). It runs in the page,
 * because it needs a DOM parser; `tests/mail.test.mjs` cannot reach it, `scripts/check-mail.cjs` does.
 */

export type Clean = { html: string; blocked: number; links: number; truncated: boolean };

const keep = new Set(["p", "br", "div", "span", "b", "strong", "i", "em", "u", "s", "strike", "del", "ins", "sub", "sup", "small", "blockquote", "ul", "ol", "li", "pre", "code", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "a", "hr", "img", "dl", "dt", "dd", "center", "font"]);
const drop = new Set(["script", "style", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "input", "button", "select", "textarea", "option", "link", "meta", "base", "svg", "math", "template", "noscript", "head", "title", "video", "audio", "source", "track", "canvas", "map", "area", "dialog", "portal"]);
const linkSchemes = new Set(["http:", "https:", "mailto:", "tel:"]);
const dataImage = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const limit = 1_500_000, deepest = 48;

export function safeLink(href: string | null | undefined) {
  if (!href) return null;
  try { const url = new URL(href.trim()); return linkSchemes.has(url.protocol) ? url.href : null; } catch { return null; }
}

export function sanitizeHtml(source: string, parse: (html: string) => Document = html => new DOMParser().parseFromString(html, "text/html")): Clean {
  const truncated = source.length > limit;
  const input = parse(truncated ? source.slice(0, limit) : source);
  const out = parse("<!doctype html><body></body>");
  let blocked = 0, links = 0;

  const copy = (node: Node, into: Node, depth: number) => {
    if (depth > deepest) return;
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) { into.appendChild(out.createTextNode(child.textContent ?? "")); continue; }
      if (child.nodeType !== 1) continue;
      const el = child as Element, tag = el.tagName.toLowerCase();
      if (drop.has(tag)) { if (tag === "video" || tag === "audio" || tag === "svg") blocked++; continue; }
      if (!keep.has(tag)) { copy(el, into, depth + 1); continue; }
      if (tag === "img") {
        const src = el.getAttribute("src") ?? "";
        if (dataImage.test(src)) {
          const img = out.createElement("img");
          img.setAttribute("src", src.replace(/\s+/g, ""));
          img.setAttribute("alt", (el.getAttribute("alt") ?? "").slice(0, 200));
          into.appendChild(img);
        } else blocked++;
        continue;
      }
      const clean = out.createElement(tag === "font" || tag === "center" ? "span" : tag);
      if (tag === "a") {
        const href = safeLink(el.getAttribute("href"));
        if (href) { clean.setAttribute("href", href); clean.setAttribute("rel", "noopener noreferrer nofollow"); clean.setAttribute("title", href); links++; }
      }
      if (tag === "td" || tag === "th") for (const name of ["colspan", "rowspan"]) {
        const n = Number(el.getAttribute(name));
        if (Number.isInteger(n) && n > 1 && n <= 50) clean.setAttribute(name, String(n));
      }
      if (tag === "ol") { const start = Number(el.getAttribute("start")); if (Number.isInteger(start) && start > 0 && start < 10000) clean.setAttribute("start", String(start)); }
      copy(el, clean, depth + 1);
      into.appendChild(clean);
    }
  };
  copy(input.body ?? input.documentElement, out.body, 0);
  return { html: out.body.innerHTML, blocked, links, truncated };
}
