import { useState, type ReactNode } from "react";
import { Archive, DotsThree, File, PaperPlaneTilt, Plus, Prohibit, Star, Tag, Trash, Tray, Clock, ArrowBendUpLeft, PencilSimple } from "@phosphor-icons/react";
import { Menu, MenuRow } from "../design/Menu";
import { IconButton } from "../design/Buttons";
import { folderNames, type ActionKind, type FolderId, type Label, type Place } from "./mail-types.ts";
import type { MailState } from "./mail-store.ts";

const folderIcon: Record<FolderId, ReactNode> = {
  inbox: <Tray size={16} aria-hidden="true" />, starred: <Star size={16} aria-hidden="true" />, sent: <PaperPlaneTilt size={16} aria-hidden="true" />,
  drafts: <File size={16} aria-hidden="true" />, archive: <Archive size={16} aria-hidden="true" />, spam: <Prohibit size={16} aria-hidden="true" />, trash: <Trash size={16} aria-hidden="true" />,
  needs_reply: <ArrowBendUpLeft size={16} aria-hidden="true" />, waiting: <Clock size={16} aria-hidden="true" />,
};
const systemLabel: Partial<Record<FolderId, string>> = { inbox: "INBOX", starred: "STARRED", spam: "SPAM" };
export const dragType = "application/x-jarvis-mail";

/** What dropping conversations on a folder does. Sent, Drafts and the suggestions are not places to move into. */
export const dropAction: Partial<Record<FolderId, ActionKind>> = { inbox: "inbox", archive: "archive", trash: "trash", spam: "spam", starred: "star" };

export function MailSidebar({ state, place, go, drop, newLabel, renameLabel, removeLabel }: {
  state: MailState; place: Place; go: (place: Place) => void;
  drop: (target: { folder: FolderId } | { label: Label }, ids: string[]) => void;
  newLabel: () => void; renameLabel: (label: Label) => void; removeLabel: (label: Label) => void;
}) {
  const [over, setOver] = useState("");
  const [menu, setMenu] = useState<{ anchor: HTMLElement; label: Label } | null>(null);
  const unread = (id: FolderId) => { const found = state.labels.find(l => l.id === systemLabel[id]); return found?.unread && found.unread > 0 ? found.unread : null; };
  const active = (p: Place) => p.kind === place.kind && p.id === place.id;
  const user = state.labels.filter(l => l.type === "user");

  const target = (key: string, accepts: boolean, run: (ids: string[]) => void) => accepts ? {
    onDragOver: (event: React.DragEvent) => { if (event.dataTransfer.types.includes(dragType)) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; if (over !== key) setOver(key); } },
    onDragLeave: () => setOver(current => current === key ? "" : current),
    onDrop: (event: React.DragEvent) => {
      setOver("");
      const raw = event.dataTransfer.getData(dragType);
      if (!raw) return;
      event.preventDefault();
      try { const ids = JSON.parse(raw); if (Array.isArray(ids) && ids.every(id => typeof id === "string")) run(ids); } catch { /* not ours */ }
    },
  } : {};

  const row = (id: FolderId) => {
    const count = unread(id);
    const can = !!dropAction[id];
    return <button key={id} type="button" className={"jv-menu-row" + (active({ kind: "folder", id }) ? " is-active" : "")} aria-current={active({ kind: "folder", id }) ? "page" : undefined}
      data-drop={over === id ? "" : undefined} onClick={() => go({ kind: "folder", id })} {...target(id, can, ids => drop({ folder: id }, ids))}>
      {folderIcon[id]}<span className="jv-grow jv-trunc">{folderNames[id]}</span>{count !== null && <span className="jv-faint" aria-label={count + " unread"}>{count}</span>}
    </button>;
  };

  return <section className="jv-panel jv-mail-side" aria-label="Mail folders">
    <div className="jv-panel__body jv-panel__body--flush jv-scroll">
      <nav>
        <div className="jv-menu-head">Folders</div>
        {(["inbox", "starred", "sent", "drafts", "archive", "spam", "trash"] as FolderId[]).map(row)}
        <div className="jv-menu-head">Suggestions</div>
        {row("needs_reply")}{row("waiting")}
        <div className="jv-menu-head"><span className="jv-grow">Labels</span>
          <IconButton label="New label" onClick={newLabel}><Plus size={14} /></IconButton></div>
        {user.map(label => <div className="jv-mail-labelrow" key={label.id}>
          <button type="button" className={"jv-menu-row" + (active({ kind: "label", id: label.id }) ? " is-active" : "")} aria-current={active({ kind: "label", id: label.id }) ? "page" : undefined}
            data-drop={over === label.id ? "" : undefined} onClick={() => go({ kind: "label", id: label.id })} {...target(label.id, true, ids => drop({ label }, ids))}>
            <Tag size={16} aria-hidden="true" /><span className="jv-grow jv-trunc">{label.name}</span>{label.unread ? <span className="jv-faint">{label.unread}</span> : null}
          </button>
          <IconButton label={"Options for " + label.name} onClick={event => setMenu({ anchor: event.currentTarget, label })}><DotsThree size={16} /></IconButton>
        </div>)}
        {!user.length && <p className="jv-mail-hint">No labels yet.</p>}
      </nav>
    </div>
    {menu && <Menu anchor={menu.anchor} label={"Options for " + menu.label.name} onClose={() => setMenu(null)}>
      <MenuRow icon={<PencilSimple size={16} />} onSelect={() => { const label = menu.label; setMenu(null); renameLabel(label); }}>Rename</MenuRow>
      <MenuRow icon={<Trash size={16} />} onSelect={() => { const label = menu.label; setMenu(null); removeLabel(label); }}>Delete label</MenuRow>
    </Menu>}
  </section>;
}
