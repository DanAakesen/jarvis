import { Button, IconButton } from "../design/Buttons";
import { JarvisLogo } from "../ui/JarvisLogo";
import { useEffect, useRef, useState } from "react";
import { ArrowsInSimple, ArrowCircleUp, Minus, Square, CopySimple, X } from "@phosphor-icons/react";

export function WindowTitleBar({
  maximized,
  commands,
  onMaximized,
  onReturn,
}: {
  commands: React.ReactNode;
  maximized: boolean;
  onMaximized: (value: boolean) => void;
  onReturn: () => void;
}) {
  const [menu, setMenu] = useState<string | null>(null);
  const [error, setError] = useState("");
  const bar = useRef<HTMLElement>(null);
  const pointer=useRef<{x:number;y:number;dragged:boolean}|null>(null);
  const lastClick=useRef(-Infinity);
  const about = useRef<HTMLDialogElement>(null);
  const native = Boolean(window.jarvisWindow);
  useEffect(() => window.jarvisWindow?.onMaximized(onMaximized), [onMaximized]);
  // A newer build installed on this computer while Jarvis runs. Taking it restarts Jarvis.
  const [update, setUpdate] = useState<"" | "ready" | "starting">("");
  useEffect(() => {
    const api = window.jarvisWindow;
    void api?.updateState?.().then(ready => { if (ready) setUpdate("ready"); }).catch(() => {});
    return api?.onUpdate?.(ready => setUpdate(ready ? "ready" : ""));
  }, []);
  async function applyUpdate() {
    setUpdate("starting");
    try { if (!await window.jarvisWindow?.applyUpdate?.()) { setUpdate(""); setError("The update could not be started. Close Jarvis and open it again."); } }
    catch { setUpdate("ready"); setError("The update could not be started. Close Jarvis and open it again."); }
  }
  useEffect(() => {
    if (!menu) return;
    const close = (event: PointerEvent) => {
      if (!bar.current?.contains(event.target as Node)) setMenu(null);
    };
    window.addEventListener("pointerdown", close);
    bar.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    return () => window.removeEventListener("pointerdown", close);
  }, [menu]);
  const action = async (name: "minimize" | "maximize" | "close") => {
    setMenu(null);
    try {
      if (window.jarvisWindow)
        onMaximized(await window.jarvisWindow.windowAction(name));
      else if (name === "maximize") onMaximized(!maximized);
      else onReturn();
    } catch {
      setError("Window control unavailable. Please try again.");
    }
  };
  return (
    <>
      <header
        className="jv window-titlebar"
        ref={bar}
        onPointerDown={event=>{
          if(!event.isPrimary || event.button!==0 || (event.target as HTMLElement).closest("nav,button,input,.desktop-commands,.window-caption-controls"))return;
          pointer.current={x:event.screenX,y:event.screenY,dragged:false};
          event.currentTarget.setPointerCapture(event.pointerId);
          window.jarvisWindow?.titleDrag("start");
        }}
        onPointerMove={event=>{
          const p=pointer.current;
          if(!p||!event.isPrimary)return;
          if(Math.hypot(event.screenX-p.x,event.screenY-p.y)>4)p.dragged=true;
          if(p.dragged)window.jarvisWindow?.titleDrag("move");
        }}
        onPointerUp={event=>{
          const p=pointer.current;
          if(!p||!event.isPrimary)return;
          // A double click fills the screen or restores the window, as on any Windows title bar. One click does nothing.
          if(p.dragged){lastClick.current=-Infinity;return;}
          if(performance.now()-lastClick.current>450){lastClick.current=performance.now();return;}
          {
            lastClick.current=-Infinity;
            void action("maximize");
          }
        }}
        onLostPointerCapture={()=>{
          pointer.current=null;
          window.jarvisWindow?.titleDrag("end");
        }}
      >
        <span className="window-app-title">
          <JarvisLogo size={20} />
          Jarvis
        </span>
        {commands}
        <nav
          className="window-menu-bar"
          aria-label="Application menu"
          onKeyDown={(event) => {
            if (event.key === "Escape" && menu) {
              event.preventDefault();
              event.stopPropagation();
              setMenu(null);
              bar.current
                ?.querySelector<HTMLButtonElement>(`[data-menu="${menu}"]`)
                ?.focus();
            }
            if (
              ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) &&
              menu
            ) {
              event.preventDefault();
              const items = Array.from(
                bar.current?.querySelectorAll<HTMLButtonElement>(
                  '[role="menuitem"]',
                ) ?? [],
              );
              const i = items.indexOf(
                document.activeElement as HTMLButtonElement,
              );
              items[
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? items.length - 1
                    : (i +
                        (event.key === "ArrowDown" ? 1 : -1) +
                        items.length) %
                      items.length
              ]?.focus();
            }
          }}
        >
          {(["File", "Edit", "View", "Help"] as const).map((name) => (
            <div className="window-menu-anchor" key={name}>
              <button
                data-menu={name}
                aria-haspopup="menu"
                aria-expanded={menu === name}
                disabled={name === "Edit" && !native}
                title={
                  name === "Edit" && !native
                    ? "Native edit menu in Electron; browser preview supports normal text keyboard shortcuts"
                    : name
                }
                onMouseDown={(event) => {
                  if (native) event.preventDefault();
                }}
                onClick={() => {
                  if (window.jarvisWindow) window.jarvisWindow.appMenu(name);
                  else setMenu(menu === name ? null : name);
                }}
              >
                {name}
              </button>
              {menu === name && (
                <div className="window-menu" role="menu" aria-label={name}>
                  {name === "File" && (
                    <>
                      <button role="menuitem" onClick={onReturn}>
                        Back to widget
                      </button>
                      <button
                        role="menuitem"
                        onClick={() => void action("close")}
                      >
                        Close window
                      </button>
                    </>
                  )}
                  {name === "View" && (
                    <button
                      role="menuitem"
                      onClick={() => void action("maximize")}
                    >
                      {maximized ? "Restore window" : "Maximize window"}
                    </button>
                  )}
                  {name === "Help" && (
                    <button
                      role="menuitem"
                      onClick={() => {
                        setMenu(null);
                        about.current?.showModal();
                      }}
                    >
                      About Jarvis preview
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </nav>
        {update && <button type="button" className="jv-btn jv-btn--sm jv-btn--primary window-update" disabled={update === "starting"}
          title="A newer build is installed. Jarvis restarts to use it." onClick={() => void applyUpdate()}>
          <ArrowCircleUp size={14} aria-hidden="true" />{update === "starting" ? "Restarting…" : "Update"}</button>}
        <div className="window-caption-controls">
          <IconButton label="Return to widget" title="Return to widget" onClick={onReturn}>
            <ArrowsInSimple size={17}/>
          </IconButton>
          <IconButton
            label="Minimize window"
            title={
              native ? "Minimize" : "Minimize to widget in browser preview"
            }
            onClick={() => void action("minimize")}
          >
            <Minus size={15} />
          </IconButton>
          <IconButton
            label={maximized ? "Restore window" : "Maximize window"}
            title={maximized ? "Restore" : "Maximize"}
            onClick={() => void action("maximize")}
          >
            {maximized ? <CopySimple size={14} /> : <Square size={13} />}
          </IconButton>
          <IconButton
            className="window-close"
            label="Close window"
            title={native ? "Close" : "Close full view in browser preview"}
            onClick={() => void action("close")}
          >
            <X size={17} />
          </IconButton>
        </div>
      </header>
      {error && (
        <div className="window-error" role="alert">
          {error}
          <button
            onClick={() => setError("")}
            aria-label="Dismiss window error"
          >
            <X size={16} />
          </button>
        </div>
      )}
      <dialog
        ref={about}
        className="preview-about"
        aria-labelledby="about-heading"
        onKeyDown={(event) => event.stopPropagation()}
      >
        <h2 id="about-heading">Jarvis for Windows</h2>
        <p>
          A local UI preview. Replies, dictation and voice are simulated. The
          microphone and audio are off.
        </p>
        <form method="dialog">
          <Button type="submit">Close</Button>
        </form>
      </dialog>
    </>
  );
}
