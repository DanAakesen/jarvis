import type { UiNavigationEditableField } from '@jarvis/contracts';
import { draftContentDigest, normalizeDraftContent } from './draft-digest.js';

/**
 * For one editable UI draft field and one existing Jarvis write tool: the argument names that carry the text the tool
 * actually persists for that field, and the operations of a multi-operation tool that may persist it. A reviewed draft is
 * saved only by a write whose digest of one of these arguments equals the staged text; the same text in another argument
 * (a subject for a body, a title for a note) is never a save.
 */
export interface DraftWriteBinding {
  readonly content: readonly string[];
  readonly operations?: readonly string[];
}

const bind = (content: readonly string[], operations?: readonly string[]): DraftWriteBinding =>
  operations ? { content, operations } : { content };

/**
 * Authoritative mapping from each editable field to the tools able to persist it. Reads, sends, deletes and unrelated tools
 * have no entry. A field whose text no tool can store (reminder notes, outreach feedback notes) has no binding and can
 * therefore never settle as saved.
 */
export const DRAFT_WRITE_BINDINGS: Readonly<Record<UiNavigationEditableField, Readonly<Record<string, DraftWriteBinding>>>> = {
  priority_text: {
    memory_remember: bind(['content']),
    memory_correct: bind(['content']),
    update_profile: bind(['aboutMe', 'soul']),
    vault_write: bind(['content', 'append']),
  },
  note_title: { vault_write: bind(['content', 'content#title']) },
  note_body: { vault_write: bind(['content', 'content#body', 'append', 'append#body']) },
  task_title: { vault_task_create: bind(['text']), vault_task_edit: bind(['newText']) },
  task_notes: { vault_task_create: bind(['notes']), vault_task_edit: bind(['notes']) },
  calendar_title: { calendar_create_event: bind(['subject']), calendar_update_event: bind(['title']) },
  calendar_location: { calendar_create_event: bind(['location']), calendar_update_event: bind(['location']) },
  calendar_notes: { calendar_create_event: bind(['description']), calendar_update_event: bind(['description']) },
  // Only `create` stores the title (the named vault task's own text); update and snooze change the schedule alone.
  reminder_title: { owner_reminders: bind(['task'], ['create']) },
  reminder_notes: {},
  outreach_feedback_note: {},
  factory_merge_rules: { update_project: bind(['merge_rules']) },
  reply_draft: { mail_update_draft: bind(['body']), mail_draft_reply: bind(['replyBody']) },
};

const MAX_DIGESTED_CHARACTERS = 65_536;

/**
 * Digests of the text one argument carries: the whole value and, for Markdown, its leading H1 title and the body after it,
 * because a note is stored as one document while the UI edits its title and body separately.
 */
function contentVariants(key: string, value: string, into: Record<string, string>): void {
  const whole = normalizeDraftContent(value);
  if (whole.length === 0 || whole.length > MAX_DIGESTED_CHARACTERS) return;
  into[key] = draftContentDigest(whole);
  const heading = /^#[ \t]+([^\n]+)\n?([\s\S]*)$/u.exec(whole);
  if (!heading) return;
  const title = normalizeDraftContent(heading[1]!);
  const body = normalizeDraftContent(heading[2]!);
  if (title) into[`${key}#title`] = draftContentDigest(title);
  if (body) into[`${key}#body`] = draftContentDigest(body);
}

interface PersistedWrite {
  /** The one record the write changed, as the tool's own success result reports it. Undefined when it did not, which matches no staged target. */
  readonly target?: unknown;
  /**
   * The record a refused, failed or unanswered call was aimed at, from the arguments. It can describe a write that may have
   * happened, never a confirmed one. Left out when the arguments do not name the record the tool would really change.
   */
  readonly attempted?: unknown;
  /** The text the tool stored, keyed by the content names of its binding. */
  readonly content: Readonly<Record<string, unknown>>;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function idText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : undefined;
  }
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : undefined;
}

/**
 * What each supported tool really persisted. `result` is the tool's own success payload, so the target is the record it
 * says it changed and the text is what it says it stored; without one (a refused or failed call) only the requested
 * target and text are known, which can describe an uncertain write but never a committed one. Arguments are used for a
 * target or text only where the tool writes exactly that argument to exactly that place.
 */
const PERSISTED_WRITES: Readonly<Record<string, (args: Record<string, unknown>, result: Record<string, unknown> | undefined) => PersistedWrite>> = {
  memory_remember: (a, r) => ({ target: r?.id, content: { content: a.content } }),
  // A correction changes the memory it names in place; any other id, or a key that looks like one, is not that memory.
  memory_correct: (a, r) => ({
    target: r && idText(r.id) !== undefined && idText(r.id) === idText(a.memoryId) ? r.id : undefined,
    attempted: a.memoryId,
    content: { content: a.content },
  }),
  // The profile has no record id; each text counts only if the result lists its section as updated.
  update_profile: (a, r) => {
    const updated = Array.isArray(r?.updated) ? r.updated : undefined;
    return { content: {
      aboutMe: !r || updated?.includes('About me') ? a.aboutMe : undefined,
      soul: !r || updated?.includes('Soul') ? a.soul : undefined,
    } };
  },
  vault_write: (a, r) => ({ target: r?.path, attempted: a.path, content: { content: a.content, append: a.append } }),
  // A new task has no id until the write reports it, and an edit names its task by path, line and text, not by id.
  vault_task_create: (a, r) => ({ target: r?.id, content: r ? { text: r.text, notes: r.notes } : { text: a.text, notes: a.notes } }),
  // A schedule-only edit resends the existing text, so the stored text is the truth, not newText.
  vault_task_edit: (a, r) => ({ target: r?.id, content: r ? { newText: r.text, notes: r.notes } : { newText: a.newText, notes: a.notes } }),
  // An existing entry found again by its mail thread is returned without a write.
  calendar_create_event: (a, r) => ({
    target: r?.eventId,
    content: r?.resumed === true ? {} : { subject: a.subject, location: a.location, description: a.description },
  }),
  // eventId in the result is the event actually patched: a series edit of one occurrence patches its master, so for that
  // scope the requested id does not say which event an unanswered call may have changed.
  calendar_update_event: (a, r) => ({
    target: r?.eventId,
    ...(a.scope === 'series' ? {} : { attempted: a.eventId }),
    content: { title: a.title, location: a.location, description: a.description },
  }),
  // Only creating stores a title, and it stores the named task's own text; update and snooze move the schedule.
  owner_reminders: (_a, r) => {
    const reminder = asRecord(r?.reminder);
    return { target: reminder?.id, content: { task: reminder?.task } };
  },
  update_project: (a, r) => ({
    target: r && idText(r.id) !== undefined && idText(r.id) === idText(a.projectId) ? r.id : undefined,
    attempted: a.projectId,
    content: { merge_rules: a.merge_rules },
  }),
  mail_update_draft: (a) => ({ target: a.draftId, attempted: a.draftId, content: { body: a.body } }),
  mail_draft_reply: (a) => ({ target: a.messageId, attempted: a.messageId, content: { replyBody: a.replyBody } }),
};

export interface PersistedDraftWrite {
  /** Confirmed identity: only from a successful result. */
  readonly targetIds?: readonly string[];
  /** Requested identity of a call that did not succeed; may be absent when the arguments do not name the real target. */
  readonly attemptedTargetIds?: readonly string[];
  readonly contentDigests?: Readonly<Record<string, string>>;
}

/**
 * The authoritative target and content digests of one call of a draft-capable tool (keyed by content name, with `#title`
 * and `#body` for the parts of a Markdown document); undefined for any tool that can persist no draft field.
 */
export function persistedDraftWrite(
  tool: string,
  args: Record<string, unknown>,
  outcome: 'ok' | 'refused' | 'error',
  result?: unknown,
): PersistedDraftWrite | undefined {
  const extract = Object.hasOwn(PERSISTED_WRITES, tool) ? PERSISTED_WRITES[tool] : undefined;
  if (!extract) return undefined;
  const persisted = extract(args, outcome === 'ok' ? asRecord(result) ?? {} : undefined);
  const target = idText(outcome === 'ok' ? persisted.target : undefined);
  const attempted = idText(outcome === 'ok' ? undefined : persisted.attempted);
  const digests: Record<string, string> = {};
  for (const [key, value] of Object.entries(persisted.content)) {
    if (typeof value === 'string') contentVariants(key, value, digests);
  }
  return {
    ...(target ? { targetIds: [target] } : {}),
    ...(attempted ? { attemptedTargetIds: [attempted] } : {}),
    ...(Object.keys(digests).length > 0 ? { contentDigests: digests } : {}),
  };
}

export function draftWriteBinding(field: UiNavigationEditableField, tool: string): DraftWriteBinding | undefined {
  return DRAFT_WRITE_BINDINGS[field][tool];
}
