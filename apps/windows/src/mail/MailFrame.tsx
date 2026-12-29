import { useEffect, useRef, useState } from "react";
import { safeLink } from "./sanitize.ts";
import { frameColours } from "./frame-colours.ts";
import type { Reading } from "./reading.ts";

/** Keys the reader takes as shortcuts on a message; the rest stay in the page. */
const shortcut = (event: KeyboardEvent) => !event.ctrlKey && !event.metaKey && !event.altKey && event.key !== " " && (event.key === "Escape" || event.key === "Delete" || event.key.length === 1);

/** A picture that did not load takes no more room than its alt text, or none without one. */
function compact(image: HTMLImageElement) {
  image.removeAttribute("width");
  image.removeAttribute("height");
  for (const property of ["width", "height", "min-width", "min-height"]) image.style.setProperty(property, "auto", "important");
  if (!image.alt.trim()) image.style.setProperty("display", "none", "important");
}

/**
 * One formatted message in a frame with no scripts, forms, popups or navigation. The app's own page reads it to size it to its content,
 * so the letter stays the only scroller, to open a tapped link in the browser and to point its remote pictures at the app, which fetches
 * them until the frame goes. A page wider than the frame is scaled to fit. Its colours are the sender's, black on white where it gives none.
 */
export function MailFrame({ html, reading, open, pick, shown, hidden }: {
  html: string; reading: Reading; open: (url: string) => void; pick: () => void;
  /** The page is laid out and sized: it may replace the plain view. */
  shown: () => void; hidden: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const latest = useRef({ open, pick, shown, reading });
  latest.current = { open, pick, shown, reading };
  const pictures = useRef<ReturnType<Reading["pictures"]> | null>(null);
  const [failed, setFailed] = useState(0);

  const fit = () => {
    const element = frame.current, body = element?.contentDocument?.body;
    if (!element || !body || !element.clientWidth || !element.contentDocument!.querySelector("style[data-jarvis]")) return;
    // The frame behind the page takes its colour, so a reload never shows white behind a dark mail.
    element.style.backgroundColor = frameColours(element.contentDocument!);
    body.style.zoom = "";
    const scale = Math.min(1, element.clientWidth / body.ownerDocument.documentElement.scrollWidth);
    if (scale < 1) body.style.zoom = String(scale);
    const margin = parseFloat(getComputedStyle(body).marginBottom) || 0;
    element.style.height = Math.ceil(body.getBoundingClientRect().bottom + margin * scale) + "px";
  };

  useEffect(() => {
    let width = 0;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry!.contentRect.width);
      if (next !== width) { width = next; fit(); }
    });
    observer.observe(frame.current!);
    // Folding, leaving or changing account takes the frame away: nothing of it is still fetched.
    return () => { observer.disconnect(); pictures.current?.close(); };
  }, []);

  // Runs again when the row moves and the frame loads its page anew.
  const ready = () => {
    const element = frame.current, doc = element?.contentDocument;
    if (!element || !doc?.querySelector("style[data-jarvis]")) return;
    const click = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (link) {
        event.preventDefault();
        const safe = event.type === "click" && event.button === 0 ? safeLink(link.getAttribute("href")) : null;
        if (safe) latest.current.open(safe);
      }
      if (event.type === "click") latest.current.pick();
    };
    doc.addEventListener("click", click);
    doc.addEventListener("auxclick", click);
    doc.addEventListener("keydown", event => {
      if (!shortcut(event)) return;
      const forwarded = new KeyboardEvent("keydown", { key: event.key, bubbles: true, cancelable: true });
      element.closest(".jv-mail-msg")?.dispatchEvent(forwarded);
      if (forwarded.defaultPrevented) event.preventDefault();
    });
    setFailed(0);
    for (const image of Array.from(doc.images)) {
      image.addEventListener("load", fit);
      image.addEventListener("error", () => {
        // A tracking pixel that fails is nothing Dan misses.
        if (image.hasAttribute("data-jarvis-src") && image.getAttribute("width") !== "1" && image.getAttribute("height") !== "1") setFailed(count => count + 1);
        compact(image);
        fit();
      });
    }
    const remote = Array.from(doc.querySelectorAll<HTMLImageElement>("img[data-jarvis-src]"));
    pictures.current?.close();
    pictures.current = latest.current.reading.pictures(remote.map(image => image.getAttribute("data-jarvis-src")!));
    void pictures.current.urls.then(urls => {
      if (element.isConnected && element.contentDocument === doc) urls.forEach((url, index) => remote[index]!.setAttribute("src", url));
    });
    fit();
    latest.current.shown();
  };

  return <>
    <iframe ref={frame} className={"jv-mail-frame" + (hidden ? " is-loading" : "")} title="Formatted message" sandbox="allow-same-origin" srcDoc={html} onLoad={ready} />
    {!hidden && failed > 0 && <p className="jv-mail-note" role="status" data-pictures="">{failed === 1 ? "1 picture" : failed + " pictures"} could not be loaded.</p>}
  </>;
}
