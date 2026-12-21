/** A shared Chat draft as the server holds it. */
export interface Draft { text: string; revision: number }
/** The marker the backend may add to a draft read, a save answer or a 409 body for the one revision a stopped Windows passage created. */
export interface Handoff { id: string; baseRevision: number; digest: string }
/** A passage whose marker was checked against the text Dan last saw. */
export interface Passage { id: string; passage: string }

const draftLimit = 20000;
const digestPattern = /^[0-9a-f]{64}$/;

export function handoffOf(value: unknown): Handoff | null {
  if (!value || typeof value !== "object") return null;
  const { id, baseRevision, digest } = value as Record<string, unknown>;
  if (typeof id !== "string" || !id || id.length > 200 || !Number.isSafeInteger(baseRevision) || (baseRevision as number) < 0 || typeof digest !== "string" || !digestPattern.test(digest)) return null;
  return { id, baseRevision: baseRevision as number, digest };
}

async function sha256(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The passage the backend added, only when every part of the marker proves it: it was made on top of exactly the draft Dan last saw,
 * it is the very next revision, the text is that draft plus a blank line plus the passage, and the passage matches its UTF-8 digest.
 * Anything else, including a missing marker, returns null so the draft stays a conflict for Dan to resolve.
 */
export async function verifiedPassage(base: Draft | null, remote: Draft, marker: unknown): Promise<Passage | null> {
  const handoff = handoffOf(marker);
  if (!base || !handoff) return null;
  if (handoff.baseRevision !== base.revision || remote.revision !== base.revision + 1) return null;
  // A blank draft takes the passage alone, as the backend writes it.
  const passage = base.text.trim() ? (remote.text.startsWith(`${base.text}\n\n`) ? remote.text.slice(base.text.length + 2) : null) : remote.text;
  if (!passage) return null;
  // Without a digest to compare, the marker proves nothing and the draft stays a conflict.
  const digest = await sha256(passage).catch(() => "");
  return digest === handoff.digest ? { id: handoff.id, passage } : null;
}

const wordCharacter = /[\p{L}\p{N}_]/u;

/**
 * Whether Dan's text already holds the passage whole: on lines of its own, or, for a passage of several words, between characters
 * that are not part of a word. One short word inside another word or inside a sentence proves nothing about this stop.
 */
function holds(local: string, passage: string): boolean {
  const several = /\s/.test(passage);
  for (let at = local.indexOf(passage); at >= 0; at = local.indexOf(passage, at + 1)) {
    const end = at + passage.length;
    const before = local.slice(at === 0 ? 0 : local.lastIndexOf("\n", at - 1) + 1, at);
    const lineEnd = local.indexOf("\n", end);
    const after = local.slice(end, lineEnd < 0 ? local.length : lineEnd);
    if (!before.trim() && !after.trim()) return true;
    if (several && !wordCharacter.test(local[at - 1] ?? "") && !wordCharacter.test(local[end] ?? "")) return true;
  }
  return false;
}

/**
 * Whether Dan's edit still continues the text the passage was added to: that text stays its start, up to a whole character, so an
 * accent or emoji modifier typed after the last letter counts as an edit of it. Equivalent spellings of a letter match, as on iPhone.
 */
function continues(local: string, base: string): boolean {
  const text = local.normalize("NFC");
  const start = base.normalize("NFC");
  if (!text.startsWith(start)) return false;
  for (const { index } of new Intl.Segmenter().segment(text)) if (index >= start.length) return index === start.length;
  return text.length === start.length;
}

/**
 * Dan's unsent edit followed by the passage, joined the way the backend joins a passage onto a draft. Null when it would not be a safe
 * join, so both drafts stay for Dan to choose: the edit no longer continues the text the passage was added to (another recipient, a
 * deleted line, an edit inside it or a cleared box would put the passage into a different message), this stop was already joined (by
 * its id, never by its words), the edit already holds the passage whole, or a draft choice is already open (it stays until Dan makes it,
 * however his box has changed since, as on iPhone). A draft that moved on after the stop fails the marker check before this runs.
 */
export function joinPassage(local: string, base: Draft, remote: Draft, passage: Passage, seen: readonly string[], choiceOpen = false): string | null {
  if (choiceOpen || seen.includes(passage.id) || local === remote.text || local === base.text) return null;
  if (base.text.trim() && !continues(local, base.text)) return null;
  const wanted = passage.passage.trim();
  if (!wanted || holds(local, wanted)) return null;
  const joined = local.trim() ? `${local}\n\n${passage.passage}` : passage.passage;
  return joined.length > draftLimit ? null : joined;
}

/** A draft kept or sent on its own never carries the marker. */
export function plainDraft(value: Draft): Draft { return { text: value.text, revision: value.revision }; }
