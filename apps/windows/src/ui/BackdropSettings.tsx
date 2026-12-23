import { useRef, useState, type CSSProperties } from "react";
import { Trash, WarningCircle } from "@phosphor-icons/react";
import { backdropImageLimits, isBackdropRevision } from "@jarvis/contracts";
import { adjustedBackdropColor, pictureLook } from "../design/backdrop.mjs";
import { Row, Section } from "../settings/parts";
import { useBackdropVeil } from "./backdropVeil";
import { Backdrop, useBackdrop } from "./useBackdrop";

const choices = [["dots", "Dots"], ["color", "Colour"], ["image", "Picture"]] as const;
// Starting colours when nothing was chosen before: a warm neutral for each display mode, close to the page.
const start = { dark: "#2A2523", light: "#EAE4DF" };
const hex6 = /^#[0-9a-f]{6}$/i;
// The page may load images only from itself and from data: URLs (index.html), so a picked file is shown as a data URL. A blob: URL would be refused.
const dataUrl = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Not readable."));
  reader.onerror = () => reject(reader.error ?? new Error("Not readable."));
  reader.readAsDataURL(file);
});
let candidates = 0;

/** What the Backdrop section shows while the server does not offer it: the same choices, unavailable, with the reason. The page stays
 *  dots, and nothing is sent to the server. A picture already kept on this PC is left alone and is shown again once the server offers the Backdrop. */
export function BackdropUnavailable() {
  const reason = "This Jarvis server does not offer a backdrop yet. Colour and Picture work once it is updated.";
  return <Section title="Backdrop">
    <Row plain label="Page backdrop" help={reason}>
      <div className="jv-seg" role="group" aria-label="Backdrop">
        {choices.map(([id, name]) => <button type="button" key={id} aria-pressed={id === "dots"} disabled title={reason}>{name}</button>)}
      </div>
    </Row>
  </Section>;
}

/** The page backdrop: the dotted page of the design, a colour or a private picture. It is saved to the account like any other
 *  Appearance value, so the same backdrop is there on the iPhone. `values` carries the display mode that is on the page now.
 *  A picture is shown in the sample first, on this PC only; it is uploaded when it is used, and the account changes when Appearance is saved. */
export function BackdropSettings({values, saved, changes, edit}: {values: AppearanceValues; saved: AppearanceValues; changes: AppearanceValues; edit: (changed: AppearanceValues) => void}) {
  const native = window.jarvisWindow;
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [candidate, setCandidate] = useState<{file: File; url: string; id: string} | null>(null);
  const chosen = values.backdrop === "color" || values.backdrop === "image" ? values.backdrop : "dots";
  const colour = typeof values["backdrop-color"] === "string" && hex6.test(values["backdrop-color"]) ? values["backdrop-color"].toUpperCase() : null;
  const revision = isBackdropRevision(values["backdrop-image"]) ? values["backdrop-image"] : null;
  const savedRevision = isBackdropRevision(saved["backdrop-image"]) ? saved["backdrop-image"] : null;
  const preview = useBackdrop(values, savedRevision);
  const trial = useBackdropVeil(candidate?.id ?? null, candidate?.url ?? null, preview.mode);
  const unreadable = candidate !== null && trial.state === "failed";
  const adjusted = colour ? adjustedBackdropColor(colour, preview.mode) : null;
  const dirty = Object.keys(changes).some(key => key.startsWith("backdrop"));
  // The saved choice is unset until it is first changed, so choosing the default again is no change.
  const toDots = saved.backdrop == null ? null : "dots";

  function choose(kind: "dots" | "color" | "image") {
    setProblem("");
    setCandidate(null);
    if (kind === "dots") edit({backdrop: toDots});
    else if (kind === "color") edit({backdrop: "color", ...(colour ? {} : {"backdrop-color": start[preview.mode]})});
    else if (revision) edit({backdrop: "image"});
    else picker.current?.click();
  }
  async function pick(file: File) {
    setProblem("");
    if (file.size > backdropImageLimits.uploadBytes) { setProblem("That picture is over 10 MB. Choose a smaller one."); return; }
    try { setCandidate({file, url: await dataUrl(file), id: "file:" + ++candidates}); }
    catch { setProblem("That file could not be read. Choose another one."); }
  }
  async function use() {
    if (!native || !candidate) return;
    setProblem("");
    setBusy(true);
    try {
      const sent = await native.uploadBackdrop(candidate.file.name, new Uint8Array(await candidate.file.arrayBuffer()));
      edit({"backdrop-image": sent.revision, backdrop: "image"});
      setCandidate(null);
    } catch (e) {
      // The saved backdrop and the edits so far stay as they were, and the picture stays in the sample to try again.
      setProblem(e instanceof Error ? e.message : "Could not upload the picture.");
    } finally { setBusy(false); }
  }
  const noPictures = !native ? "Pictures need the Jarvis app." : undefined;
  const showing = candidate ? {kind: "image" as const, look: pictureLook(preview.mode), picture: candidate.url, veil: trial} : {kind: preview.kind, look: preview.look, picture: preview.picture.url, veil: preview.veil};

  return <Section title="Backdrop" note="Dots is the designed page. A colour or a picture is saved to your account and is the page behind everything on your other devices too.">
    <Row plain label="Page backdrop" dirty={dirty}>
      <div className="jv-seg" role="group" aria-label="Backdrop">
        {choices.map(([id, name]) => <button type="button" key={id} aria-pressed={candidate ? id === "image" : chosen === id} disabled={id === "image" && (!native || busy)} title={id === "image" ? noPictures : undefined} onClick={() => choose(id)}>{name}</button>)}
      </div>
    </Row>
    <input ref={picker} hidden type="file" accept="image/png,image/jpeg,image/webp" aria-label="Choose a backdrop picture"
      onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void pick(file); }}/>
    {chosen === "color" && !candidate && <Row plain label="Colour" help={adjusted ? `Shown as ${adjusted} so text stays readable.` : "Text stays readable on it. A colour that is too strong is softened."} dirty={"backdrop-color" in changes}>
      <span className="jv-sub jv-mono">{colour ?? start[preview.mode]}</span>
      <span className="jv-colour" style={{"--swatch": adjusted ?? colour ?? start[preview.mode]} as CSSProperties}>
        <input aria-label="Backdrop colour" type="color" value={colour ?? start[preview.mode]} onChange={e => edit({"backdrop-color": e.target.value.toUpperCase()})}/></span>
    </Row>}
    {candidate && <Row plain label="New picture" help={busy ? "Uploading…" : "Only shown here so far. Use it to add it to your changes, then save Appearance."}>
      <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" disabled={busy || !native || unreadable} title={noPictures} onClick={() => void use()}>Use this picture</button>
      <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={() => { setProblem(""); setCandidate(null); }}>Cancel</button>
    </Row>}
    {chosen === "image" && !candidate && <Row plain label="Picture" dirty={"backdrop-image" in changes}
      help="PNG, JPEG or WebP up to 10 MB. It is kept private, made smaller and cropped to fill the page.">
      <button type="button" className="jv-btn jv-btn--sm" disabled={busy || !native} title={noPictures} onClick={() => picker.current?.click()}>{revision ? "Replace picture" : "Choose picture"}</button>
      {revision && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Remove picture" title="Remove picture" disabled={busy}
        onClick={() => edit({"backdrop-image": null, ...(chosen === "image" ? {backdrop: toDots} : {})})}><Trash/></button>}
    </Row>}
    {problem && <p className="jv-setalert" role="alert"><WarningCircle/>{problem}</p>}
    {unreadable && <p className="jv-setalert" role="alert"><WarningCircle/>That file could not be read as a picture. Choose another one.</p>}
    {!candidate && preview.failed && <p className="jv-setalert" role="alert"><WarningCircle/>The picture could not be loaded, so the page shows the dotted backdrop. Your choice is kept and is tried again when you come back to this window.</p>}
    {(candidate || chosen !== "dots") && <Row plain stack label="Sample" help={showing.veil.state === "pending" ? "Getting the picture." : "Text as it looks on the backdrop. A picture is covered by the page colour only where it needs to be."}>
      <div className="jv-backdropsample" aria-hidden="true">
        <Backdrop {...showing}/>
        <b>Heading</b><span>Secondary text</span><small>Quiet text</small>
      </div>
    </Row>}
  </Section>;
}
