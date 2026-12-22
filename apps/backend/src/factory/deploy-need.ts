/**
 * Positive evidence for "this merge needed no deployment": every changed file checked against the push filters of the repository's
 * Deploy workflows. Anything this reader cannot vouch for is `unknown`, never `not_needed`.
 */
export type DeployNeed = 'needed' | 'not_needed' | 'unknown';

/** `*` stops at `/`, `**` does not and a leading `**\/` may match nothing; the other glob operators are not interpreted. */
function matcher(pattern: string): RegExp | null {
  if (/[?+[\]{}\\]/u.test(pattern)) return null;
  const source = pattern.split(/(\*\*\/|\*\*|\*)/u).map((part) => part === '**/' ? '(?:.*/)?'
    : part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.^$|()]/gu, '\\$&')).join('');
  return new RegExp(`^${source}$`, 'u');
}

/** GitHub's filter order: the last matching pattern wins and `!` excludes. `null` when a pattern cannot be interpreted. */
function matches(patterns: readonly string[], value: string): boolean | null {
  let included = false;
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    const pattern = matcher(negated ? raw.slice(1) : raw);
    if (!pattern) return null;
    if (pattern.test(value)) included = !negated;
  }
  return included;
}

/** A plain or quoted YAML scalar without its trailing comment; `null` for anything richer. */
function scalar(text: string): string | null {
  const match = /^(?:'([^']*)'|"([^"\\]*)"|([^\s'"#&*!{}[\]|>][^#]*?))(?:\s+#.*)?$/u.exec(text.trim());
  return match ? match[1] ?? match[2] ?? match[3]! : null;
}

function list(text: string): string[] | null {
  const items = text.split(',').filter((item) => item.trim()).map(scalar);
  return items.every((item): item is string => item !== null) ? items : null;
}

interface PushTrigger {
  /** The `paths` filter, or null when every file starts the workflow. */
  readonly paths: readonly string[] | null;
}

/**
 * Reads the `on:` block of a workflow: `'none'` when it does not run on pushes to the default branch, `null` when it is written in a way
 * this reader cannot vouch for (inline triggers, other events that may deploy, ignore filters).
 */
export function pushTrigger(workflow: string, defaultBranch: string): PushTrigger | 'none' | null {
  const lines = workflow.split(/\r?\n/u).filter((line) => line.trim() && !line.trim().startsWith('#'));
  const start = lines.findIndex((line) => /^(?:on|'on'|"on"):\s*(?:#.*)?$/u.test(line));
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && /^[^\s-]/u.test(line));
  const block = lines.slice(start + 1, end < 0 ? undefined : end);
  if (!block.length) return null;
  const indentOf = (line: string) => line.length - line.trimStart().length;
  const triggerIndent = indentOf(block[0]!);
  let trigger = '';
  let key = '';
  let pushes = false;
  const filters = new Map<string, string[]>();
  for (const line of block) {
    const text = line.trim();
    if (indentOf(line) === triggerIndent && !text.startsWith('-')) {
      const match = /^(push|workflow_dispatch|schedule):(.*)$/u.exec(text);
      if (!match) return null;
      trigger = match[1]!;
      key = '';
      if (trigger === 'push') {
        pushes = true;
        if (!/^\s*(?:#.*)?$/u.test(match[2]!)) return null;
      }
      continue;
    }
    if (trigger !== 'push') continue;
    if (text.startsWith('-')) {
      const item = scalar(text.slice(1));
      if (!key || item === null) return null;
      filters.get(key)!.push(item);
      continue;
    }
    const match = /^(branches|paths|tags):(.*)$/u.exec(text);
    if (!match) return null;
    const rest = match[2]!.trim();
    const inline = /^\[(.*)\](?:\s+#.*)?$/u.exec(rest);
    if (inline) {
      const items = list(inline[1]!);
      if (!items) return null;
      filters.set(match[1]!, items);
      key = '';
    } else if (!rest || rest.startsWith('#')) {
      key = match[1]!;
      filters.set(key, []);
    } else {
      return null;
    }
  }
  if (!pushes || (filters.has('tags') && !filters.has('branches'))) return 'none';
  const branches = filters.get('branches');
  if (branches) {
    const onDefault = branches.length ? matches(branches, defaultBranch) : null;
    if (onDefault === null) return null;
    if (!onDefault) return 'none';
  }
  const paths = filters.get('paths');
  return paths && !paths.length ? null : { paths: paths ?? null };
}

/**
 * Whether the changed files of a merge should have started one of the repository's Deploy workflows. `not_needed` is only answered when
 * every Deploy workflow could be read, at least one runs on the default branch and none of them takes any of the changed files.
 */
export function evaluateDeployNeed(
  workflows: readonly string[], paths: readonly string[], defaultBranch: string,
): DeployNeed {
  if (!paths.length) return 'unknown';
  let unreadable = false;
  let followed = 0;
  for (const workflow of workflows) {
    const trigger = pushTrigger(workflow, defaultBranch);
    if (trigger === null) unreadable = true;
    if (trigger === null || trigger === 'none') continue;
    followed += 1;
    if (trigger.paths === null) return 'needed';
    for (const path of paths) {
      const taken = matches(trigger.paths, path);
      if (taken) return 'needed';
      if (taken === null) unreadable = true;
    }
  }
  return unreadable || !followed ? 'unknown' : 'not_needed';
}
