import { safeLink } from "./sanitize.ts";

/**
 * Turns the service's presentation document into what the message frame draws. The service already rebuilds it from an allowlist; this is
 * the second lock: nothing that runs, submits, navigates or loads by itself survives, and the frame's own policy allows only inline styles,
 * `data:` pictures and the app's mail pictures. A remote picture keeps only its `data-jarvis-src`; the reader points it at the app.
 */
const drop = "script,noscript,iframe,frame,frameset,object,embed,applet,input,button,select,textarea,meta,link,base,svg,math,video,audio,source,track,canvas,map,area,template,dialog,portal";
const unsafe = new Set(["srcset", "ping", "action", "formaction", "srcdoc", "target", "download", "poster", "xlink:href"]);
const raster = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const policy = "default-src 'none'; img-src data: jarvis-artifact://mail-picture; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
// `:where` carries no weight, so the sender's own rules and widths win. The page never scrolls or grows by itself: the reader is the one scroller.
// A sender that forces every element visible must not show style code as text; the `:not(#…)` outweighs any rule without an id.
const base = "html{overflow:hidden!important}html,body{height:auto!important;min-height:0!important}" +
  ":root:not(#jarvis) head,:root:not(#jarvis) style{display:none!important}" +
  ":where(html){color-scheme:light;color:#1f1f1f}" +
  ":where(body){margin:0;padding:12px;display:flow-root;font:14px/1.5 \"Segoe UI\",Arial,sans-serif;overflow-wrap:break-word}" +
  ":where(img:not([width]):not([height])){max-width:100%}";
// Invisible filler. Senders hold a phone app's width with a long unbroken line of spaces, which would shrink the whole message to fit it.
const blank = /^[\s\u00ad\u034f\u200b-\u200f\u2060]*$/u;
const unbroken = /[\u00a0\u2007\u202f]/gu;
const harmless = ";white-space:normal!important;overflow:hidden!important;overflow-wrap:anywhere!important;max-width:100%!important";

export function remotePicture(value: string | null): string | null {
  if (!value || value.length > 8192) return null;
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password ? url.href : null; } catch { return null; }
}

export function frameDocument(source: string, parse: (html: string) => Document = html => new DOMParser().parseFromString(html, "text/html")): string {
  const doc = parse(source);
  doc.querySelectorAll(drop).forEach(element => element.remove());
  doc.querySelectorAll("form").forEach(form => form.replaceWith(...Array.from(form.childNodes)));
  for (const element of Array.from(doc.querySelectorAll("*"))) {
    const tag = element.tagName.toLowerCase();
    for (const name of element.getAttributeNames()) {
      const value = element.getAttribute(name)!;
      if (name.startsWith("on") || unsafe.has(name) || (name === "background" && !raster.test(value))) element.removeAttribute(name);
    }
    if (element.hasAttribute("src") && !(tag === "img" && raster.test(element.getAttribute("src")!))) element.removeAttribute("src");
    if (element.hasAttribute("data-jarvis-src")) {
      const url = tag === "img" && !element.hasAttribute("src") ? remotePicture(element.getAttribute("data-jarvis-src")) : null;
      if (url) element.setAttribute("data-jarvis-src", url); else element.removeAttribute("data-jarvis-src");
    }
    if (element.hasAttribute("href")) {
      const href = tag === "a" ? safeLink(element.getAttribute("href")) : null;
      if (href) { element.setAttribute("href", href); element.setAttribute("title", href); element.setAttribute("rel", "noopener noreferrer"); }
      else element.removeAttribute("href");
    }
  }
  for (const element of Array.from(doc.body.querySelectorAll("*"))) {
    const text = element.textContent ?? "";
    if (blank.test(text) && (text.match(unbroken)?.length ?? 0) >= 10 && !element.querySelector("img,table,hr")) element.setAttribute("style", (element.getAttribute("style") ?? "") + harmless);
  }
  const meta = (attributes: Record<string, string>) => {
    const element = doc.createElement("meta");
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    return element;
  };
  const style = doc.createElement("style");
  style.setAttribute("data-jarvis", "");
  style.textContent = base;
  doc.head.prepend(meta({ charset: "utf-8" }), meta({ "http-equiv": "Content-Security-Policy", content: policy }), meta({ name: "referrer", content: "no-referrer" }), style);
  return "<!doctype html>" + doc.documentElement.outerHTML;
}
