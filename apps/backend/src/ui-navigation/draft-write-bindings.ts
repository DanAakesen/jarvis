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
  reminder_title: { owner_reminders: bind(['task'], ['create', 'update']) },
  reminder_notes: {},
  outreach_feedback_note: {},
  factory_merge_rules: { update_project: bind(['merge_rules']) },
  reply_draft: { mail_update_draft: bind(['body']), mail_draft_reply: bind(['replyBody']) },
};

const CONTENT_ARGUMENTS_BY_TOOL: ReadonlyMap<string, readonly string[]> = (() => {
  const byTool = new Map<string, Set<string>>();
  for (const tools of Object.values(DRAFT_WRITE_BINDINGS)) {
    for (const [tool, binding] of Object.entries(tools)) {
      const keys = byTool.get(tool) ?? new Set<string>();
      for (const key of binding.content) keys.add(key.split('#')[0]!);
      byTool.set(tool, keys);
    }
  }
  return new Map([...byTool].map(([tool, keys]) => [tool, [...keys]]));
})();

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

/**
 * Digests of the persisted-content arguments of a supported draft tool, keyed by argument name (with `#title` and `#body`
 * for the parts of a Markdown document); undefined for any tool that can persist no draft field.
 */
export function draftWriteContentDigests(
  tool: string,
  args: Record<string, unknown>,
): Readonly<Record<string, string>> | undefined {
  const keys = CONTENT_ARGUMENTS_BY_TOOL.get(tool);
  if (!keys) return undefined;
  const digests: Record<string, string> = {};
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string') contentVariants(key, value, digests);
  }
  return Object.keys(digests).length > 0 ? digests : undefined;
}

export function draftWriteBinding(field: UiNavigationEditableField, tool: string): DraftWriteBinding | undefined {
  return DRAFT_WRITE_BINDINGS[field][tool];
}
