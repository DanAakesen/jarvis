import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createMemoryVault, createVaultIndexFake } from '../pi/conformance/groups/notes-vault.testkit.js';
import { noteCreatedAt, recoverRename, renameNote } from './note-rename.js';
import { noteLinks, vaultUrl } from './note-links.js';
import { resolveVaultLink, vaultFileSet } from './note-attachments.js';
import { createRenameJournal, emptyNotesPreferences, publicNotesPreferences } from './notes-preferences.js';
import { gitBlobSha, MAX_VAULT_FILE_BYTES, type VaultTreeEntry, type VaultTreeRewrite } from './github-client.js';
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
    async recoverRename() { return true; },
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
    async rewriteTree<T>(plan: (entries: readonly VaultTreeEntry[]) => VaultTreeRewrite<T>) {
      const files = new Map<string, Buffer>([...[...texts].map(([path, text]) => [path, Buffer.from(text, 'utf8')] as const), ...binaries]);
      for (const bytes of files.values()) blobs.set(gitBlobSha(bytes), bytes);
      const { changes, result, beforePublish } = plan([...files].map(([path, bytes]) => ({ path, type: 'blob', mode: '100644', sha: gitBlobSha(bytes) })));
      const commit = createHash('sha1').update(`commit ${commits + 1}`).digest('hex');
      await beforePublish?.(commit, '1'.repeat(40));
      for (const change of changes) {
        texts.delete(change.path);
        binaries.delete(change.path);
        if (change.sha === null) continue;
        const bytes = blobs.get(change.sha)!;
        if (isText(bytes)) texts.set(change.path, bytes.toString('utf8'));
        else binaries.set(change.path, bytes);
      }
      commits += 1;
      return { commit, result };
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
  return { vault, module, app, onPreferenceChange, onIndexChange };
}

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

  it('answers a repeated upload with an embed that opens the stored file, even when its bare name reaches a root file', async () => {
    const photo = Buffer.concat([png, Buffer.from('photo')]);
    const { app, vault } = await fixture({ 'Personal/Garden/Beds.md': '# Beds\n', 'photo.png.md': '# Photo\n' });
    vault.binaries.set('photo.png', png);
    vault.binaries.set('Personal/Garden/photo.png', photo);

    const reused = await upload(app, 'Personal/Garden/Beds.md', 'photo.png', photo);
    expect(reused.statusCode).toBe(200);
    expect(reused.json()).toMatchObject({ path: 'Personal/Garden/photo.png', commit: null, embed: '![[Personal/Garden/photo.png]]' });
    const embedded = await app.inject({
      method: 'GET', url: `/notes/attachment?path=${encodeURIComponent('Personal/Garden/Beds.md')}&target=${encodeURIComponent('Personal/Garden/photo.png')}`, headers,
    });
    expect(embedded.rawPayload.equals(photo)).toBe(true);
  });
});

describe('atomic note rename', () => {
  const from = 'Work/Sub/Café (1).md';
  const to = 'Work/Sub/Green (2).md';
  const other = 'General/Index.md';
  const rules = { writable: () => true, checkIndex: () => {} };

  function setup(notes: Record<string, string>) {
    const vault = vaultWithBlobs();
    for (const [path, content] of Object.entries(notes)) vault.seed(path, content);
    const state = emptyNotesPreferences();
    state.pinnedNotePaths.push(from);
    state.recentVisits.push({ path: from, openedAt: '2025-01-01T00:00:00.000Z' });
    const moveEvidence = vi.fn(async () => {});
    const journal = createRenameJournal(async () => state, async apply => {
      await apply(state, moveEvidence);
      return state;
    });
    return {
      vault, journal, state, moveEvidence,
      run: (source = from, dest = to) => renameNote(vault, journal, rules, source, dest, vault.shaOf(source)!, signal),
    };
  }

  it('round trips a varied vault, reaching the same files and preserving every byte outside known destinations', async () => {
    const make = (name: string, url: string) => {
      const files: Record<string, string> = {
        [name === 'Café (1)' ? from : to]: '\uFEFF# Title\r\n\r\n[[' + name + '#Heading|alias]] ![[file.png]]  \r\n',
        'Work/Local.md': '[a](Sub/' + url + '.md) [b](Sub/' + name.replace(' ', '%20') + '.md)',
        'General/Other.md': 'No links here.\t ',
      };
      for (const eol of ['\n', '\r\n', '\r']) {
        for (const prefix of ['', '> ', '- ']) {
          const path = 'General/Page' + Object.keys(files).length + '.md';
          files[path] = [
            '\uFEFF---', 'tags: [blue]', 'info: |', '  ---', '  [literal](Café%20(1).md)', '---', '',
            '    [[Café (1)]]', '', '> ~~~md [[Café (1)]]', '> [[Café (1)]]', '> ~~~', '',
            '- code', '', '      [[Café (1)]]', '', '<div>', '[[Café (1)]]', '</div>', '',
            '\\[[Café (1)]] \x60multi', '[[Café (1)]]\x60', '',
            prefix + '🪐 ![[ ' + name + ' |label]] [nested [text]](../Work/Sub/' + url + '.md#end "title")  ',
            '', '[reference][] ![reference] [[Other]]', '', '[reference]: <Work/Sub/' + url + '.md> "keep"  ',
            '[reference]: <Work/Sub/Café (1).md>', '[unused]: <Work/Sub/Café (1).md>',
            '', '<' + vaultUrl + 'Work/Sub/' + url + '.md?raw=1#heading>', '\t',
          ].join(eol);
        }
      }
      return files;
    };
    const original = make('Café (1)', 'Caf%C3%A9%20%281%29');
    const expected = make('Green (2)', 'Green%20%282%29');
    const { vault, state, run } = setup(original);
    const picture = Buffer.from([0, 1, 2]);
    vault.binaries.set('Work/Sub/file.png', picture);
    const targets = () => {
      const files = vaultFileSet([...vault.files.keys(), ...vault.binaries.keys()], 'notes');
      return [...vault.files].flatMap(([path, text]) => noteLinks(text).map(link =>
        resolveVaultLink(path, link.target, files).path)).sort();
    };
    const before = targets();
    const rewrite = vi.spyOn(vault, 'rewriteTree');
    expect(before.filter(path => path === from)).toHaveLength(39);
    const result = await run();
    expect(result.changedLinks).toBe(39);
    expect(Object.fromEntries(vault.files)).toEqual(expected);
    expect(targets()).toEqual(before.map(path => path === from ? to : path).sort());
    expect(state.pinnedNotePaths).toEqual([to]);
    expect(state.recentVisits[0]?.path).toBe(to);
    expect(vault.binaries.get('Work/Sub/file.png')).toEqual(picture);
    const parent = '1'.repeat(40);
    vi.spyOn(vault, 'history').mockResolvedValue([{ parent, message: rewrite.mock.calls[0]![1], sha: result.commit, updatedAt: new Date(0) }]);
    const current = vault.readFileBytes.bind(vault);
    vi.spyOn(vault, 'readFileBytes').mockImplementation(async (path, _max, _signal, ref) => {
      if (ref !== parent) return current(path);
      const bytes = Buffer.from(original[path]!);
      return { bytes, sha: gitBlobSha(bytes) };
    });
    await run(to, from);
    expect(Object.fromEntries(vault.files)).toEqual(original);
    expect(targets()).toEqual(before);
  });

  it('keeps links above and below an indented thematic break in the body', async () => {
    const { vault, run } = setup({ 'Work/Café.md': 'Body', 'Work/Index.md': '  ---\n[a](Café.md)\n---\n[b](Café.md)\n' });
    expect((await run('Work/Café.md', 'Work/Green.md')).changedLinks).toBe(2);
    expect(vault.files.get('Work/Index.md')).toBe('  ---\n[a](Green.md)\n---\n[b](Green.md)\n');
  });

  it('understands escape syntax, Unicode, nested parentheses, images and multiline reference destinations', async () => {
    const { run, vault } = setup({
      [from]: '# Alpha',
      'Work/List.md': '- [x] Read [[Café (1)]]\n- [ ] Read [text](Café%20(1).md)\n- [ ] Read [[Café (1)]] 🆔 stable',
      'Work/Board.canvas': JSON.stringify({ nodes: [{ text: 'a'.repeat(MAX_VAULT_FILE_BYTES) }] }),
      'Work/Damaged.canvas': '{"nodes": [missing',
      [other]: '[[cafe\u0301 (1)]] ![a](Café%20\\(1\\).md) [b](Café%20(1).md) [c][k]\n\n[k]:\n  <Work/Sub/Café (1).md>\n',
    });
    expect((await run()).changedLinks).toBe(7);
    expect(vault.files.get('Work/List.md')).toBe('- [x] Read [[Green (2)]]\n- [ ] Read [text](Green%20(2).md)\n- [ ] Read [[Green (2)]] 🆔 stable');
    const root = setup({ 'Book.md': 'Body' });
    await expect(root.run('Book.md', 'ClAuDe.md')).rejects.toMatchObject({ status: 400 });
    expect(vault.files.get(other)).toBe('[[Green (2)]] ![a](Green%20\\(2\\).md) [b](Green%20(2).md) [c][k]\n\n[k]:\n  <Work/Sub/Green (2).md>\n');
  });

  it('refuses the whole change before staging on a collision, protected link, task identity, uncertain range or size limit', async () => {
    const link = '[[Café (1)]]';
    const short = '[a](Café%20(1).md)';
    const cases: Array<[Record<string, string>, RegExp, string?]> = [
      [{ 'Work/GREEN (2).MD': '' }, /already uses/u],
      [{ 'General/cafe\u0301 (1).md': '' }, /already uses/u],
      [{ 'PI/Summary.md': link }, /protected/u],
      [{ 'inBoX/Entry.md': link }, /protected/u],
      [{ 'Work/Sub/Green (2)': '' }, /already uses/u],
      [{ [other]: '<span>' + link + '</span>' }, /inline HTML/u],
      [{ [other]: '[[Café (1)\\|alias]]' }, /separator/u],
      [{ [other]: '---\nrelated: "' + link + '"\n---\n' }, /frontmatter/u],
      [{ [other]: '[x](Café%20(1).md%23heading)' }, /separator/u],
      [{ 'Work/List.md': '# Tasks\n- [ ] Read ' + link }, /Work\/List.md, line 2.*identity/u],
      [{ 'Work/Board.canvas': '{"nodes":[{"file":"Work/Sub/Café (1).md"}]}' }, /Board\.canvas/u],
      [{ 'Work/Damaged.canvas': '{"file":"Caf\\u00e9 (1).md"' }, /Damaged\.canvas/u],
      [{ 'Work/List.md': '- [ ] ' + link + ' 🆔 stable 🔺 📅 2030-07-01 🕒 08:00 [reminder:: at_due_time]' }, /reminder/u],
      [{ [other]: '[[Green (2)]]' }, /meaning/u],
      [{ [other]: '\uFEFF' + short + 'x'.repeat(MAX_VAULT_FILE_BYTES - Buffer.byteLength(short) - 3) }, /256 KiB/u, 'Work/Sub/Longer name.md'],
    ];
    for (const [overrides, reason, target] of cases) {
      const seed = { [from]: 'Source', 'Work/Backlink.md': link, ...overrides };
      const { run, vault, state } = setup(seed);
      const create = vi.spyOn(vault, 'createBlob');
      await expect(run(from, target)).rejects.toThrow(reason);
      expect(create).not.toHaveBeenCalled();
      expect(Object.fromEntries(vault.files)).toEqual(seed);
      expect(state.pinnedNotePaths).toEqual([from]);
      expect(state.pendingRename).toBeUndefined();
    }
  });

  it('rechecks a rejection after recovery published but failed to move the evidence', async () => {
    const { vault, journal, state, moveEvidence, run } = setup({ [from]: 'Source' });
    const verify = vi.spyOn(vault, 'recoverRename');
    const commit = 'a'.repeat(40);
    const parent = 'b'.repeat(40);
    vi.spyOn(vault, 'rewriteTree').mockImplementationOnce(async plan => {
      const change = plan([{ path: from, sha: vault.shaOf(from)!, type: 'blob', mode: '100644' }]);
      await change.beforePublish!(commit, parent);
      // The client saw the parent, but a recovery worker wins the owner lock first.
      moveEvidence.mockRejectedValueOnce(new Error('SQL offline'));
      await expect(recoverRename(vault, journal, signal)).rejects.toThrow('SQL offline');
      await change.rejected!(commit);
      throw new Error('conflict');
    });
    await expect(run()).rejects.toThrow('conflict');
    expect(verify.mock.calls).toEqual([[commit, parent, signal, true], [commit, parent, signal, false]]);
    expect(moveEvidence).toHaveBeenCalledTimes(2);
    expect(state.pinnedNotePaths).toEqual([to]);
    expect(await journal.pending()).toBeUndefined();
  });

  it('keeps an expired published rename through an outage and repairs it without replaying Git', async () => {
    const task = (name: string) => '- [ ] Read [[' + name + ']] 🆔 stable';
    const version = (name: string) => createHash('sha256').update(task(name)).digest('hex');
    const { vault, journal, state, run, moveEvidence } = setup({ [from]: task('Café (1)') });
    state.pinnedTaskIds.push(from + '#' + version('Café (1)'));
    vi.spyOn(journal, 'finish').mockRejectedValueOnce(new Error('offline'));
    const { commit } = await run();
    const intent = state.pendingRename!;
    intent.preparedAt -= 25 * 60 * 60_000;
    const verify = vi.spyOn(vault, 'recoverRename').mockRejectedValueOnce(new Error('unknown ancestry'));
    await expect(recoverRename(vault, journal, signal)).rejects.toThrow('unknown ancestry');
    expect(publicNotesPreferences(state)).toMatchObject({ renameRecovery: 'needs_review', renameRecoveryPaths: { from, to } });
    expect(state.pinnedNotePaths).toEqual([from]);
    expect(moveEvidence).not.toHaveBeenCalled();
    await recoverRename(vault, journal, signal);
    expect(verify.mock.calls).toEqual([[commit, intent.parent, signal, false], [commit, intent.parent, signal, false]]);
    expect(moveEvidence).toHaveBeenCalledExactlyOnceWith(intent);
    expect(state.pinnedNotePaths).toEqual([to]);
    expect(intent.versions).toEqual([{ path: from, before: version('Café (1)'), after: version('Green (2)') }]);
    expect(state.pinnedTaskIds).toEqual([to + '#' + version('Green (2)')]);
    expect(state.recentVisits[0]?.path).toBe(to);
    expect(publicNotesPreferences(state)).not.toHaveProperty('renameRecovery');
    expect(publicNotesPreferences(state)).not.toHaveProperty('renameRecoveryPaths');
    await journal.prepare(intent);
    verify.mockResolvedValueOnce(false);
    await recoverRename(vault, journal, signal);
    expect(publicNotesPreferences(state)).not.toHaveProperty('renameRecovery');
    expect(moveEvidence).toHaveBeenCalledTimes(1);
  });

  it('finishes the SQL moves when the fast-forward crosses the recovery deadline', async () => {
    const { vault, journal, state, moveEvidence } = setup({ [from]: 'Source' });
    const commit = 'a'.repeat(40);
    const parent = 'b'.repeat(40);
    const preparedAt = Date.now() - (24 * 60 - 1) * 60_000;
    await journal.prepare({ from, to, commit, parent, preparedAt, versions: [] });
    const clock = vi.spyOn(Date, 'now');
    try {
      const verify = vi.spyOn(vault, 'recoverRename').mockImplementationOnce(async () => {
        clock.mockReturnValue(preparedAt + 24 * 60 * 60_000);
        return true;
      });
      await recoverRename(vault, journal, signal);
      expect(verify).toHaveBeenCalledWith(commit, parent, signal, true);
      expect(moveEvidence).toHaveBeenCalledTimes(1);
      expect(state.pinnedNotePaths).toEqual([to]);
      expect(state.recentVisits[0]?.path).toBe(to);
      expect(await journal.pending()).toBeUndefined();
    } finally { clock.mockRestore(); }
  });

  it('rejects a stale tree and recovers a published rename exactly once after losing the SQL reply', async () => {
    const { run, vault, journal, state } = setup({ [from]: 'Source', [other]: '[[Café (1)]]' });
    const real = vault.rewriteTree.bind(vault);
    vi.spyOn(vault, 'rewriteTree').mockImplementationOnce(async (...args) => {
      vault.seed(other, 'new edit [[Café (1)]]');
      return real(...args);
    });
    await expect(run()).rejects.toMatchObject({ status: 409 });
    expect(vault.files.get(other)).toBe('new edit [[Café (1)]]');
    expect(vault.files.has(to)).toBe(false);
    const created = new Date('2024-06-02T00:00:00Z');
    vi.spyOn(vault, 'history').mockResolvedValue([{ message: 'created', sha: 'a'.repeat(40), updatedAt: created }]);
    vi.spyOn(journal, 'finish').mockRejectedValueOnce(new Error('offline'));
    const result = await run();
    expect(result.preferencesPending).toBe(true);
    expect(state.pendingRename?.commit).toBe(result.commit);
    expect(vault.files.get(other)).toBe('new edit [[Green (2)]]');
    await expect(run(to, from)).rejects.toMatchObject({ status: 409 });
    const index = createVaultIndexFake();
    const restarted = createVaultModule({
      client: vault, indexStore: index, renameJournal: journal, memoryStore: { getSourceMessage: async () => undefined },
    });
    await restarted.synchronize(signal);
    expect((await index.files(null, signal)).map(note => note.path).sort()).toEqual([other, to]);
    expect((await index.graphData([other, to], '', signal)).links).toEqual([{ sourcePath: other, targetPath: 'Green (2)' }]);
    expect(state.pinnedNotePaths).toEqual([to]);
    state.pinnedNotePaths.push(from);
    await journal.finish(result.commit, true);
    expect(state.pinnedNotePaths).toEqual([to, from]);
    const message = vi.mocked(vault.rewriteTree).mock.calls.at(-1)![1];
    const history = [{ message, sha: result.commit, updatedAt: new Date('2026-01-01') }];
    expect(noteCreatedAt(to, history)).toBe(created.toISOString());
    expect(noteCreatedAt(other, history)).toBe(history[0]!.updatedAt.toISOString());
  });
});
