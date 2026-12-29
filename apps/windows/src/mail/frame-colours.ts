/**
 * The frame gives a mail no background of its own, so the sender's `bgcolor` or body colour fills the page, margins included.
 * A mail that darkens its page and colours no text would then be dark on dark (the iPhone turns that text white too): two
 * marker colours find the text nothing colours, which turns white on the dark, links included, and keeps the reader's ink on
 * a light card. Only a darkened page is walked, once per width. Returns the page's colour for the frame behind it.
 */
const light = [255, 255, 255];

export function frameColours(doc: Document): string {
  const view = doc.defaultView!, root = doc.documentElement, body = doc.body, base = doc.querySelector("style[data-jarvis]")!;
  const painted = (element: Element) => {
    const c = view.getComputedStyle(element).backgroundColor.match(/[\d.]+/g);
    return c && !(Number(c[3]) < 0.5) ? c.slice(0, 3).map(Number) : null;
  };
  const known = new Map<Element, boolean>();
  const dark = (element: Element): boolean => {
    let answer = known.get(element);
    if (answer === undefined) {
      const c = painted(element);
      answer = c ? c.reduce((sum, v, i) => sum + (v / 255) ** 2.2 * [0.2126, 0.7152, 0.0722][i]!, 0) < 0.18 : !!element.parentElement && dark(element.parentElement);
      known.set(element, answer);
    }
    return answer;
  };

  // Media queries may darken or lighten the page at another width.
  const width = String(root.clientWidth);
  if (body.dataset.jarvisInk !== width) {
    body.dataset.jarvisInk = width;
    const ink = doc.querySelector<HTMLStyleElement>("style[data-jarvis-ink]") ?? doc.createElement("style");
    ink.setAttribute("data-jarvis-ink", "");
    ink.textContent = "";
    for (const element of Array.from(doc.querySelectorAll("[data-jarvis-text]"))) element.removeAttribute("data-jarvis-text");
    if (dark(body)) {
      base.after(ink);
      ink.textContent = ":where(html){color:#010203}:where(a:link){color:#010204}";
      const unset = (element: Element) => ["rgb(1, 2, 3)", "rgb(1, 2, 4)"].includes(view.getComputedStyle(element).color);
      if (unset(body)) for (const element of [body, ...Array.from(body.getElementsByTagName("*"))]) {
        if (!unset(element)) continue;
        const onDark = dark(element);
        if (onDark || !element.matches("a:link")) element.setAttribute("data-jarvis-text", onDark ? "light" : "dark");
      }
      ink.textContent = ":where([data-jarvis-text=light]){color:#fff}:where([data-jarvis-text=dark]){color:#1f1f1f}";
    }
  }
  return "rgb(" + (painted(root) ?? painted(body) ?? light).join(", ") + ")";
}
