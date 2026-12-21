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

/** Dan's unsent edit followed by the passage, joined the way the backend joins a passage onto a draft. Null when it would not be a safe join. */
export function joinPassage(local: string, base: Draft, remote: Draft, passage: Passage, seen: readonly string[]): string | null {
  if (seen.includes(passage.id) || local === remote.text || local === base.text) return null;
  // The same words already in the box are Dan's own, not this stop, so they stay a conflict instead of being doubled.
  if (local.includes(passage.passage)) return null;
  const joined = local.trim() ? `${local}\n\n${passage.passage}` : passage.passage;
  return joined.length > draftLimit ? null : joined;
}

/** A draft kept or sent on its own never carries the marker. */
export function plainDraft(value: Draft): Draft { return { text: value.text, revision: value.revision }; }
