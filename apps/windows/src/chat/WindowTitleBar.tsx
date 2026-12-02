import { Button, IconButton } from "../ui/Controls";
import { useEffect, useRef, useState } from "react";
import { Minus, Square, CopySimple, X } from "@phosphor-icons/react";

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
  const about = useRef<HTMLDialogElement>(null);
  const native = Boolean(window.jarvisWindow);
  useEffect(() => window.jarvisWindow?.onMaximized(onMaximized), [onMaximized]);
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
        className="window-titlebar"
        ref={bar}
        onDoubleClick={(event) => {
          // Native drag regions do not emit DOM clicks. The main-process
          // caption-message handler uses the same toggle as the square button.
          if (!native && !(event.target as HTMLElement).closest("button"))
            void action("maximize");
        }}
      >
        <span className="window-app-title">
          <img src="./jarvis-orb.png" alt="" width="20" height="20" />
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
        <div className="window-caption-controls">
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
