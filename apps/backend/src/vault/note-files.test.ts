import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createMemoryVault, createVaultIndexFake } from '../pi/conformance/groups/notes-vault.testkit.js';
import { resolveNoteLink } from '../../../windows/shared/markdown-links.mjs';
import { taskLineVersion } from '../proactive/todo-file.js';
import { MAX_VAULT_FILE_BYTES, gitBlobSha, type VaultTreeEntry } from './github-client.js';
import { createVaultModule } from './index.js';

const config = { ...loadConfig({}), logLevel: 'silent' as const };
const headers = { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` };
const signal = new AbortController().signal;
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

/** The in-memory vault plus what the GitHub client adds for multi-file commits and attachments: stored blobs and binary files. */
function vaultWithBlobs() {
  const vault = createMemoryVault();
  const texts = vault.files as Map<string, string>;
  const binaries = new Map<string, Buffer>();
  const blobs = new Map<string, Buffer>();
  const textTree = vault.tree.bind(vault);
  let commits = 0;
  const isText = (bytes: Buffer) => {
    if (bytes.includes(0)) return false;
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; }
  };
  return Object.assign(vault, {
    binaries,
    async createBlob(bytes: Uint8Array) {
      const sha = gitBlobSha(bytes);
      blobs.set(sha, Buffer.from(bytes));
      return sha;
    },
    async readFileBytes(path: string) {
      const bytes = binaries.get(path) ?? (texts.has(path) ? Buffer.from(texts.get(path)!, 'utf8') : undefined);
      return bytes ? { sha: gitBlobSha(bytes), bytes } : null;
    },
    async tree(treeSignal: AbortSignal) {
      return [...await textTree(treeSignal), ...[...binaries].map(([path, bytes]) => ({ path, sha: gitBlobSha(bytes), size: bytes.length }))]
        .sort((left, right) => left.path.localeCompare(right.path));
    },
    async rewriteTree<T>(plan: (entries: readonly VaultTreeEntry[]) => { changes: readonly { path: string; sha: string | null }[]; result: T }) {
      const files = new Map<string, Buffer>([...[...texts].map(([path, text]) => [path, Buffer.from(text, 'utf8')] as const), ...binaries]);
      for (const bytes of files.values()) blobs.set(gitBlobSha(bytes), bytes);
      const { changes, result } = plan([...files].map(([path, bytes]) => ({ path, type: 'blob', mode: '100644', sha: gitBlobSha(bytes) })));
      for (const change of changes) {
        texts.delete(change.path);
        binaries.delete(change.path);
        if (change.sha === null) continue;
        const bytes = blobs.get(change.sha)!;
        if (isText(bytes)) texts.set(change.path, bytes.toString('utf8'));
        else binaries.set(change.path, bytes);
      }
      commits += 1;
      return { commit: createHash('sha1').update(`commit ${commits}`).digest('hex'), result };
    },
  });
}

async function fixture(seed: Record<string, string>) {
  const vault = vaultWithBlobs();
  for (const [path, content] of Object.entries(seed)) vault.seed(path, content);
  const index = createVaultIndexFake();
  const onPreferenceChange = vi.fn(async () => {});
  const onIndexChange = vi.fn(async () => {});
  const module = createVaultModule({
    onPreferenceChange, onIndexChange, client: vault, indexStore: index, memoryStore: { getSourceMessage: async () => undefined },
  });
  await module.synchronize(signal);
  onIndexChange.mockClear();
  const app = buildApp(config, undefined, {
    modules: [module],
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
  });
  apps.push(app);
  const rename = (path: string, destination: string, sha = vault.shaOf(path)!) =>
    app.inject({ method: 'PATCH', url: '/notes/note', headers, payload: { path, destination, sha } });
  return { vault, module, app, rename, onPreferenceChange, onIndexChange };
}

const plan = 'Personal/Projects/Garden plan.md';
const renamed = 'Personal/Archive/Allotment plan.md';
const vaultNotes = {
  [plan]: '# Garden plan\n\nSow after [[Seeds]] arrive. Shared list: [[Notes]].\n\n## Beds\n\nThree raised beds.\n',
  'Personal/Projects/Seeds.md': '# Seeds\n\nFor [[Garden plan]], see [[Garden plan|the plan]] and ![[Garden plan]].\n',
  'Personal/Projects/Notes.md': '# Notes\n',
  'Work/Notes.md': '# Notes\n',
  'Work/Garden plan.md': '# Garden plan\n\nThe office planters.\n',
  'Personal/Journal/Monday.md': [
    '# Monday',
    '',
    'Unclear: [[Garden plan]]. Short path: [[Projects/Garden plan|the plan]].',
    'Heading: [[Personal/Projects/Garden plan#Beds]]. Markdown: [the plan](../Projects/Garden%20plan.md).',
    'Office: [[Work/Garden plan]]. Code stays: `[[Projects/Garden plan]]`.',
    '',
  ].join('\n'),
};

describe('note rename with links', () => {
  it('moves the note and rewrites every link to it in one commit, keeping aliases, headings, embeds and other notes of that name', async () => {
    const { vault, module, rename, onPreferenceChange, onIndexChange } = await fixture(vaultNotes);
    const response = await rename(plan, renamed);

    expect(response.statusCode).toBe(200);
    expect(vault.files.has(plan)).toBe(false);
    // Its own link to a sibling whose name is not unique now names the sibling's full path.
    expect(vault.files.get(renamed)).toBe('# Garden plan\n\nSow after [[Seeds]] arrive. Shared list: [[Personal/Projects/Notes]].\n\n## Beds\n\nThree raised beds.\n');
    expect(vault.files.get('Personal/Projects/Seeds.md'))
      .toBe('# Seeds\n\nFor [[Allotment plan]], see [[Allotment plan|the plan]] and ![[Allotment plan]].\n');
    expect(vault.files.get('Personal/Journal/Monday.md')).toBe([
      '# Monday',
      '',
      'Unclear: [[Garden plan]]. Short path: [[Personal/Archive/Allotment plan|the plan]].',
      'Heading: [[Personal/Archive/Allotment plan#Beds]]. Markdown: [the plan](../Archive/Allotment%20plan.md).',
      'Office: [[Work/Garden plan]]. Code stays: `[[Projects/Garden plan]]`.',
      '',
    ].join('\n'));
    expect(vault.files.get('Work/Garden plan.md')).toBe(vaultNotes['Work/Garden plan.md']);
    const body = response.json();
    expect(body).toMatchObject({ path: renamed, changedLinks: 7, ambiguousNotes: ['Personal/Journal/Monday.md'], uncheckedNotes: [] });
    expect(body.sha).toBe(vault.shaOf(renamed));
    expect(body.rewrittenNotes.map(({ path }: { path: string }) => path).sort()).toEqual(['Personal/Journal/Monday.md', 'Personal/Projects/Seeds.md']);
    expect(onPreferenceChange).toHaveBeenCalledWith({ op: 'renameNote', from: plan, to: renamed });

    // The index already holds the new paths and texts, so the sync after the commit raises no vault change event.
    await module.queueSynchronization();
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it('refuses an occupied destination, whatever its capital letters, and a stale version, writing nothing', async () => {
    const { vault, rename } = await fixture(vaultNotes);
    const before = JSON.stringify([...vault.files]);

    const occupied = await rename(plan, 'Work/garden PLAN.md');
    expect(occupied.statusCode).toBe(422);
    expect(occupied.json().error).toMatch(/already exists/u);
    const stale = await rename(plan, renamed, '0'.repeat(40));
    expect(stale.statusCode).toBe(409);
    const managed = await rename(plan, 'Inbox/Garden plan.md');
    expect(managed.statusCode).toBe(400);

    expect(JSON.stringify([...vault.files])).toBe(before);
  });

  it('prepares again when the vault changes while the rename is prepared: a new link, and a new file a moved link would now reach', async () => {
    const { vault, rename } = await fixture(vaultNotes);
    const realRewrite = vault.rewriteTree.bind(vault);
    vi.spyOn(vault, 'rewriteTree').mockImplementationOnce(async (...args) => {
      (vault.files as Map<string, string>).set('Personal/Journal/Tuesday.md', '# Tuesday\n\nWatered per [[Projects/Garden plan]].\n');
      // Not a link to the renamed note, but the moved note's [[Seeds]] would reach it from the new folder.
      (vault.files as Map<string, string>).set('Personal/Archive/Seeds.md', '# Seeds\n\nLast year.\n');
      return realRewrite(...args);
    });

    const response = await rename(plan, renamed);

    expect(response.statusCode).toBe(200);
    expect(vault.files.get(renamed)).toContain('Sow after [[Personal/Projects/Seeds]] arrive.');
    expect(vault.files.get('Personal/Journal/Tuesday.md')).toBe('# Tuesday\n\nWatered per [[Personal/Archive/Allotment plan]].\n');
  });

  it('rewrites with one scanner that skips code exactly: emoji before a link, indented code, inline code over lines, parentheses in a path', async () => {
    const odd = 'Notes/A+B (2).$.md';
    const scan = [
      '# Scan', '', '```', '😀😀😀 [a](A+B%20(2).$.md)', '```',
      'After: [a](A+B%20(2).$.md) and [[A+B (2).$.md]].', '',
      '    [a](A+B%20(2).$.md) is code', '',
      'Inline `one', '[a](A+B%20(2).$.md) two` stays.', '',
    ].join('\n');
    const { vault, app, rename } = await fixture({ [odd]: '# AB\n', 'Notes/Scan.md': scan });
    const response = await rename(odd, 'Notes/Done/C+D (3).md');

    expect(response.statusCode).toBe(200);
    expect(response.json().changedLinks).toBe(2);
    expect(vault.files.get('Notes/Scan.md')).toBe(scan
      .replace('After: [a](A+B%20(2).$.md) and [[A+B (2).$.md]].', 'After: [a](C+D%20%283%29.md) and [[C+D (3).md]].'));
    // The index reads links with the same scanner: one edge, not four.
    const graph = (await app.inject({ method: 'GET', url: '/knowledge/graph', headers })).json();
    expect(graph.edges.filter(({ type }: { type: string }) => type === 'link')).toHaveLength(1);
  });

  it('writes a path every reader resolves the same way: the backend graph, Windows and iPhone', async () => {
    const { vault, app, rename } = await fixture({
      'Work/Old.md': '# Old\n', 'Personal/New.md': '# Other new\n', 'General/Note.md': 'See [[Work/Old]] and [x](../Work/Old.md).\n',
    });
    const response = await rename('Work/Old.md', 'Work/Archive/New.md');

    expect(response.statusCode).toBe(200);
    expect(vault.files.get('General/Note.md')).toBe('See [[Work/Archive/New]] and [x](../Work/Archive/New.md).\n');
    const notes = [...vault.files.keys()].map((id) => ({ id, title: id }));
    for (const target of ['Work/Archive/New', '../Work/Archive/New.md']) {
      expect(resolveNoteLink(target, 'General/Note.md', notes)).toBe('Work/Archive/New.md');
    }
    const graph = (await app.inject({ method: 'GET', url: '/knowledge/graph', headers })).json();
    const pathOf = new Map(graph.nodes.map(({ id, path }: { id: string; path: string }) => [id, path]));
    expect(graph.edges.filter(({ type }: { type: string }) => type === 'link')
      .map(({ source, target }: { source: string; target: string }) => [pathOf.get(source), pathOf.get(target)].sort()))
      .toEqual([['General/Note.md', 'Work/Archive/New.md']]);
  });

  it('leaves Inbox and PI notes as they are and names them, and refuses when a rewritten note would pass the file size limit', async () => {
    const { vault, rename } = await fixture({
      ...vaultNotes,
      'PI/Digest.md': '# Digest\n\nSee [[Personal/Projects/Garden plan]].\n',
      'Inbox/Item.md': '# Item\n\nFiled under [[Personal/Projects/Garden plan]].\n',
    });
    const response = await rename(plan, renamed);
    expect(response.statusCode).toBe(200);
    // An inbox item is a Jarvis document outside the notes index: left as it is, and not listed (a stated limit).
    expect(response.json().skippedNotes).toEqual(['PI/Digest.md']);
    expect(vault.files.get('Inbox/Item.md')).toBe('# Item\n\nFiled under [[Personal/Projects/Garden plan]].\n');
    expect(vault.files.get('PI/Digest.md')).toBe('# Digest\n\nSee [[Personal/Projects/Garden plan]].\n');

    const link = '[[Personal/Projects/Garden plan]]\n';
    const big = await fixture({ ...vaultNotes, 'Personal/Big.md': link + 'x'.repeat(MAX_VAULT_FILE_BYTES - link.length) });
    const before = JSON.stringify([...big.vault.files]);
    const refused = await big.rename(plan, renamed);
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error).toMatch(/larger than 256 KB/u);
    expect(JSON.stringify([...big.vault.files])).toBe(before);
  });

  it('moves the pin of a task with an ID whose link changes, and refuses when an open task without an ID would change', async () => {
    const task = '- [ ] Water the [[Garden plan]] beds 🆔 water-1';
    const { rename, onPreferenceChange } = await fixture({ [plan]: '# Garden plan\n', 'Personal/Todo/Week.md': `${task}\n` });
    expect((await rename(plan, renamed)).statusCode).toBe(200);
    expect(onPreferenceChange).toHaveBeenCalledWith({
      op: 'replaceTask',
      from: `Personal/Todo/Week.md#${taskLineVersion(task)}`,
      to: `Personal/Todo/Week.md#${taskLineVersion('- [ ] Water the [[Allotment plan]] beds 🆔 water-1')}`,
    });

    const plain = await fixture({ [plan]: '# Garden plan\n', 'Personal/Todo/Week.md': '- [ ] Water the [[Garden plan]] beds\n' });
    const before = JSON.stringify([...plain.vault.files]);
    const refused = await plain.rename(plan, renamed);
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error).toMatch(/open task/u);
    expect(JSON.stringify([...plain.vault.files])).toBe(before);
  });
});

describe('note details and tags', () => {
  it('returns size and commit dates with the note, and counts tags from frontmatter and text but not from code', async () => {
    const { app } = await fixture({
      'Personal/Beans.md': '---\ntags:\n  - garden # main bed\n  # - hidden\n  - Seasonal/spring\n---\n# Beans\n\nPole beans #garden #2026\n',
      'Personal/Shed.md': '# Shed\n\nTools #Garden and #shed.\n\n```\n#notatag\n```\n\n    #indented\n\n> ```\n> #quoted\n> ```\n',
    });
    const created = await app.inject({ method: 'POST', url: '/notes', headers, payload: { path: 'Personal/Peas.md', content: '# Peas\n\n#seasonal/summer\n' } });
    expect(created.statusCode).toBe(200);

    const note = await app.inject({ method: 'GET', url: `/notes/note?path=${encodeURIComponent('Personal/Peas.md')}`, headers });
    expect(note.json()).toMatchObject({ size: Buffer.byteLength('# Peas\n\n#seasonal/summer\n'), createdAt: expect.any(String) });
    expect(note.json().updatedAt).toBe(note.json().createdAt);

    const tags = await app.inject({ method: 'GET', url: '/notes/tags', headers });
    expect(tags.json()).toEqual({
      tags: [
        { name: 'garden', count: 2 },
        { name: 'Seasonal/spring', count: 1 },
        { name: 'seasonal/summer', count: 1 },
        { name: 'shed', count: 1 },
      ],
      truncated: false,
    });
    const nested = await app.inject({ method: 'GET', url: '/notes?tag=seasonal', headers });
    expect(nested.json().notes.map(({ path }: { path: string }) => path)).toEqual(['Personal/Beans.md', 'Personal/Peas.md']);
  });
});

describe('note attachments', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]), Buffer.from('IHDR fixture')]);
  const upload = (app: ReturnType<typeof buildApp>, note: string, filename: string, bytes: Buffer) => {
    const boundary = 'fixture-boundary';
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return app.inject({
      method: 'POST', url: `/notes/attachments?path=${encodeURIComponent(note)}`, payload,
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
  };

  it('stores an image beside the note under a vault-unique name, once, and serves it by its content type', async () => {
    const { app, vault } = await fixture({ 'Personal/Garden/Beds.md': '# Beds\n', 'Personal/Garden/photo.png.md': '# Photo\n' });
    vault.binaries.set('Work/sketch.png', png.subarray(0, 10));

    const first = await upload(app, 'Personal/Garden/Beds.md', '../../sketch|1.PNG', png);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ path: 'Personal/Garden/sketch-1.png', contentType: 'image/png', embed: '![[sketch-1.png]]' });
    const again = await upload(app, 'Personal/Garden/Beds.md', 'sketch|1.png', png);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ path: 'Personal/Garden/sketch-1.png', commit: null });
    const clash = await upload(app, 'Personal/Garden/Beds.md', 'sketch.png', Buffer.concat([png, Buffer.from('x')]));
    expect(clash.json().path).toBe('Personal/Garden/sketch 2.png');

    const disguised = await upload(app, 'Personal/Garden/Beds.md', 'photo.png', Buffer.from('<svg onload="x()"></svg>'));
    expect(disguised.statusCode).toBe(415);

    const listed = await app.inject({ method: 'GET', url: `/notes/attachments?path=${encodeURIComponent('Personal/Garden/Beds.md')}`, headers });
    expect(listed.json().attachments.map(({ name }: { name: string }) => name)).toEqual(['sketch 2.png', 'sketch-1.png']);
    const read = await app.inject({
      method: 'GET', url: `/notes/attachment?path=${encodeURIComponent('Personal/Garden/Beds.md')}&target=sketch-1.png`, headers,
    });
    expect(read.statusCode).toBe(200);
    expect(read.headers['content-type']).toBe('image/png');
    expect(read.rawPayload.equals(png)).toBe(true);
    const escape = await app.inject({
      method: 'GET', url: `/notes/attachment?path=${encodeURIComponent('Personal/Garden/Beds.md')}&target=${encodeURIComponent('../Beds.md')}`, headers,
    });
    expect(escape.statusCode).toBe(404);
    const noNote = await app.inject({
      method: 'GET', url: `/notes/attachment?path=${encodeURIComponent('Personal/Garden/Gone.md')}&target=sketch-1.png`, headers,
    });
    expect(noNote.statusCode).toBe(404);

    const photo = Buffer.concat([png, Buffer.from('photo')]);
    const shadowed = await upload(app, 'Personal/Garden/Beds.md', 'photo.png', photo);
    expect(shadowed.statusCode).toBe(201);
    const embedTarget = /^!\[\[(.+)\]\]$/u.exec(shadowed.json().embed)![1]!;
    const embedded = await app.inject({
      method: 'GET', url: `/notes/attachment?path=${encodeURIComponent('Personal/Garden/Beds.md')}&target=${encodeURIComponent(embedTarget)}`, headers,
    });
    expect(embedded.rawPayload.equals(photo)).toBe(true);
  });
});
