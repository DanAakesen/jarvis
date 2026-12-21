import type { Node } from "prosemirror-model";
import type { NodeView } from "prosemirror-view";

/**
 * A picture kept in the vault, shown in the note as the picture it is. It is fetched through the signed-in vault once it
 * is near the screen, and released when the note moves on. Until then, and when the file is missing, the note shows the
 * short label it always had. The text in the note is never touched.
 */
export class PhotoView implements NodeView {
  dom = document.createElement("span");
  private active = true;
  private observer: IntersectionObserver | null = null;
  private asset = "";

  constructor(private node: Node, notePath: string, private photo: { target: string; alt: string }) {
    const api = window.jarvisWindow;
    this.dom.className = "jv-inline-raw jv-note-photo";
    this.dom.dataset.kind = node.attrs.kind;
    this.dom.dataset.raw = node.attrs.raw;
    this.dom.title = node.attrs.raw;
    this.dom.textContent = photo.alt;
    if (!api) return;
    this.observer = new IntersectionObserver(entries => {
      if (!this.active || !entries.some(entry => entry.isIntersecting)) return;
      this.observer?.disconnect();
      this.observer = null;
      void api.workspace<{ url: string }>("noteImage", { path: notePath, target: photo.target }).then(({ url }) => {
        if (!this.active) { void api.releaseArtifact(url).catch(() => {}); return; }
        this.asset = url;
        const img = document.createElement("img");
        img.alt = photo.alt;
        img.decoding = "async";
        img.addEventListener("error", () => this.missing());
        img.src = url;
        this.dom.replaceChildren(img);
        this.dom.classList.add("is-shown");
      }).catch(() => { if (this.active) this.missing(); });
    }, { rootMargin: "400px" });
    this.observer.observe(this.dom);
  }

  private missing() {
    this.dom.classList.remove("is-shown");
    this.dom.classList.add("is-missing");
    this.dom.textContent = "Image unavailable · " + this.photo.target;
  }

  update(node: Node) { return node.type === this.node.type && node.attrs.raw === this.node.attrs.raw; }
  ignoreMutation() { return true; }
  destroy() {
    this.active = false;
    this.observer?.disconnect();
    if (this.asset) void window.jarvisWindow?.releaseArtifact(this.asset).catch(() => {});
  }
}
