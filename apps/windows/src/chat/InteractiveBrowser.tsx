import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { ArrowLeft, Broadcast, Columns, Globe, Plus, SpinnerGap, Square, Stack, X } from "@phosphor-icons/react";
import { BrowserPane } from "./BrowserPane";
import { GeneratedResult } from "./GeneratedResult";
import type { PanelTabs } from "./usePanelTabs";
import type { WorkspaceDisplay } from "./useWorkspaceDisplay";
import "./chat-side-panel.css";

const OVERLAY_SELECTOR = ".jv-chatsearch__layer, .activity-panel, .jv-dock__menu, [role='dialog'], .jv-cmd-backdrop";

function rectsIntersect(a: DOMRect, b: DOMRect): boolean {
  return a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * Interactive Chat's wide "Read together" and side-by-side "Compare" native WebView2 browser surface.
 * Reuses the real native WebView2 tab host (`BrowserPane`) and preserves the Decision API DOM contract
 * (`#chat-side-panel`, `.context-tiles[data-layout]`, `[data-visible-tab]`). Never paints DOM overlays
 * beneath native HWNDs: intersecting popovers/search layers cleanly hide native hosts until dismissed.
 */
export function InteractiveBrowser({
  tabs,
  workspace,
  account,
  onNote,
}: {
  tabs: PanelTabs;
  workspace: WorkspaceDisplay;
  account: string | null;
  onNote: (path: string, directory: string) => void;
}) {
  const { proportions, setProportions } = tabs;
  const hostRef = useRef<HTMLElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [obscured, setObscured] = useState(false);

  useLayoutEffect(() => {
    const node = pagesRef.current;
    if (!node) return;
    const measure = () => setWidth((prev) => (prev === node.clientWidth ? prev : node.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Hide native WebView2 HWNDs while any floating DOM popover/search layer overlaps the browser area.
  useEffect(() => {
    const root = hostRef.current?.closest<HTMLElement>(".full-chat-app") ?? document.body;
    const check = () => {
      const pages = pagesRef.current;
      if (!pages) {
        setObscured(false);
        return;
      }
      const box = pages.getBoundingClientRect();
      const overlays = root.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR);
      let hits = false;
      for (const overlay of overlays) {
        if (rectsIntersect(box, overlay.getBoundingClientRect())) {
          hits = true;
          break;
        }
      }
      setObscured((prev) => (prev === hits ? prev : hits));
    };
    check();
    const observer = new MutationObserver(check);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden"] });
    window.addEventListener("resize", check);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", check);
    };
  }, []);

  const active = tabs.selection.active === 1 ? tabs.second : tabs.first;
  useLayoutEffect(() => {
    hostRef.current?.querySelector("[role=tab][aria-selected=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, tabs.items.length, width]);

  const minPane = 344;
  const canColumns = width === 0 || width >= 2 * minPane + 10;
  const orientation: "columns" | "stack" = canColumns ? "columns" : "stack";
  const columns = orientation === "columns";
  const min = columns && width > 8 ? Math.max(25, Math.ceil((100 * minPane) / (width - 8))) : 25;
  const ratio = Math.max(min, Math.min(100 - min, proportions[orientation]));

  const resizeSplit = (value: number) => {
    const next = Math.max(min, Math.min(100 - min, Math.round(value)));
    setProportions((previous) => (previous[orientation] === next ? previous : { ...previous, [orientation]: next }));
  };

  function tile(id: string | null, index: 0 | 1) {
    const item = tabs.items.find((t) => t.id === id);
    return (
      <section
        className="context-tile jv-ic-browser__tile"
        key={index}
        data-visible-tab={id ?? undefined}
        aria-label={index === 0 ? "First browser pane" : "Second browser pane"}
        data-current={tabs.selection.active === index}
        onFocusCapture={() => tabs.setActive(index)}
        onPointerDownCapture={() => tabs.setActive(index)}
      >
        {item ? (
          "web" in item ? (
            <BrowserPane
              key={item.id}
              tab={item.web}
              obscured={obscured}
              navigate={tabs.navigate}
              editAddress={tabs.editAddress}
              focusAddress={tabs.focusAddress}
            />
          ) : (
            <GeneratedResult key={item.id} account={account} onNote={onNote} result={item.result} onShown={workspace.reportShown} />
          )
        ) : (
          <div className="side-empty">
            <Globe size={28} weight="light" />
            <p>Open a page to read together with Jarvis.</p>
            <button type="button" onClick={() => tabs.newTab()}>
              Open a browser tab
            </button>
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      ref={hostRef}
      id="chat-side-panel"
      aria-label="Read together browser"
      className="jv-ic-browser"
      data-obscured={obscured || undefined}
    >
      <div className="jv-ic-browser__bar">
        <button
          type="button"
          className="jv-btn jv-btn--sm jv-btn--ghost jv-ic-browser__back"
          aria-label="Back to Chat"
          onClick={() => workspace.setPanel(false)}
          title="Return to full Chat (keeps open tabs)"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Chat</span>
        </button>

        <div
          className="jv-tabs jv-ic-browser__tabs"
          role="tablist"
          aria-label="Browser tabs"
          onWheel={(event) => {
            if (!event.deltaX && !event.ctrlKey) event.currentTarget.scrollLeft += event.deltaY;
          }}
        >
          {tabs.items.map((t, index) => {
            const selected = t.id === active;
            const web = "web" in t ? t.web : undefined;
            const state = web?.operation
              ? "Jarvis · " + web.operation
              : web?.loading && !web.error
                ? "Loading"
                : web?.shared
                  ? "Shared with Jarvis"
                  : "";
            const title = [t.title, state].filter(Boolean).join(" · ");
            const icon =
              web?.operation || (web?.loading && !web.error) ? (
                <SpinnerGap className="jv-browser-working" size={14} aria-hidden="true" />
              ) : web?.shared ? (
                <Broadcast size={14} weight="fill" aria-hidden="true" />
              ) : web?.favicon ? (
                <img src={"data:image/png;base64," + web.favicon} width={15} height={15} alt="" />
              ) : web ? (
                <Globe size={14} aria-hidden="true" />
              ) : (
                <Stack size={14} aria-hidden="true" />
              );

            return (
              <span key={t.id} data-selected={selected} data-shared={web?.shared || undefined} title={title}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-label={title}
                  onClick={() => tabs.select(t.id)}
                  onAuxClick={(event) => {
                    if (event.button === 1) tabs.close(t.id);
                  }}
                  onKeyDown={(event) => {
                    const count = tabs.items.length;
                    const next =
                      event.key === "ArrowRight"
                        ? (index + 1) % count
                        : event.key === "ArrowLeft"
                          ? (index + count - 1) % count
                          : event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? count - 1
                              : null;
                    if (next === null) return;
                    event.preventDefault();
                    tabs.select(tabs.items[next].id);
                    hostRef.current?.querySelectorAll<HTMLButtonElement>(".jv-ic-browser__tabs [role=tab]")[next]?.focus();
                  }}
                >
                  {icon}
                  <span>{t.title}</span>
                </button>
                <button
                  type="button"
                  className="jv-ctx__x"
                  aria-label={"Close tab " + t.title}
                  onClick={() => tabs.close(t.id)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            );
          })}
        </div>

        <button
          type="button"
          className="jv-icon-btn jv-icon-btn--sm"
          aria-label="New browser tab"
          title="New browser tab"
          disabled={tabs.items.filter((t) => "web" in t).length >= 16}
          onClick={() => tabs.newTab()}
        >
          <Plus size={15} aria-hidden="true" />
        </button>

        <span className="jv-grow" />

        <button
          type="button"
          className={"jv-btn jv-btn--sm jv-ic-browser__compare" + (tabs.selection.split ? " is-on" : "")}
          aria-pressed={tabs.selection.split}
          title={
            tabs.selection.split
              ? "Return to one tab"
              : canColumns
                ? "Compare two live tabs side by side"
                : "Show two tabs stacked (widen window for side by side)"
          }
          onClick={tabs.split}
        >
          {tabs.selection.split ? <Square size={14} aria-hidden="true" /> : <Columns size={14} aria-hidden="true" />}
          <span>{tabs.selection.split ? "One tab" : "Compare"}</span>
        </button>
      </div>

      <div
        ref={pagesRef}
        className="context-tiles jv-ic-browser__pages"
        data-layout={tabs.selection.split ? orientation : "single"}
        style={{ "--first-pane": ratio + "fr", "--second-pane": 100 - ratio + "fr" } as CSSProperties}
      >
        {tile(tabs.first, 0)}
        {tabs.selection.split && (
          <>
            <div
              role="separator"
              aria-label="Resize compared tabs"
              tabIndex={0}
              className="split-divider"
              aria-orientation={columns ? "vertical" : "horizontal"}
              aria-valuenow={ratio}
              aria-valuemin={min}
              aria-valuemax={100 - min}
              aria-valuetext={ratio + " percent for the first pane"}
              onPointerDown={(event) => {
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const rect = event.currentTarget.parentElement!.getBoundingClientRect();
                resizeSplit(
                  100 * (columns ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height),
                );
              }}
              onDoubleClick={() => resizeSplit(50)}
              onKeyDown={(event) => {
                const less = columns ? "ArrowLeft" : "ArrowUp";
                const more = columns ? "ArrowRight" : "ArrowDown";
                if (event.key === less || event.key === more) {
                  event.preventDefault();
                  resizeSplit(ratio + (event.key === less ? -5 : 5));
                } else if (event.key === "Home" || event.key === "End") {
                  event.preventDefault();
                  resizeSplit(event.key === "Home" ? min : 100 - min);
                }
              }}
            />
            {tile(tabs.second, 1)}
          </>
        )}
      </div>
    </section>
  );
}
