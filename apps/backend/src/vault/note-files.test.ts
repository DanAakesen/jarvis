import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createMemoryVault, createVaultIndexFake } from '../pi/conformance/groups/notes-vault.testkit.js';
import { gitBlobSha, type VaultTreeEntry } from './github-client.js';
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
