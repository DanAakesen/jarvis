import { expect, it, vi } from 'vitest';
import { createXDeliveryWorker, createXWatchDelivery, type XPostDeliveryStore } from './x-watch-delivery.js';
import { createInboxStore } from '../inbox/store.js';
import { memoryConversations } from '../pi/brain/brain.testkit.js';
import { createBrainComms } from '../pi/brain/comms.js';
import type { InboxVault } from '../inbox/store.js';
import { VaultWriteConflictError, type VaultFile } from '../vault/github-client.js';
import { blobSha } from '../inbox/note.js';

it('archives an Inbox-only post once and uses one Inbox item and one push for replayed push delivery', async () => {
  const records = new Map<string, VaultFile>();
  const vault: InboxVault = {
    tree: async () => [...records.values()].map(({ path, sha }) => ({ path, sha })),
    read: async path => records.get(path) ?? null,
    write: vi.fn(async (path, content) => {
      if (records.has(path)) throw new VaultWriteConflictError();
      const sha = blobSha(content);
      records.set(path, { path, content, sha });
      return sha;
    }),
    move: vi.fn(),
  };
  const inbox = createInboxStore({ vault });
  const conversations = memoryConversations();
  const push = vi.fn();
  const chat = createBrainComms({ conversations: conversations.store, ownerObjectId: 'o', push, announce: vi.fn(), now: () => new Date() });
  const enqueue = vi.fn(async () => {});
  const service = createXWatchDelivery(inbox, undefined, async (id, text, signal, title) => {
    await chat.send({ text, ...(title ? { notificationTitle: title } : {}) }, { runId: 'tibo-reset:' + id, sent: [], wrote: [], looked: [] }, signal);
  }, { enqueue });
  const notice = { id: '12345', title: 'Post from @example', text: 'A qualifying X announcement.', createdAt: '2026-12-03T07:00:00Z', push: false, reset: false, watchIds: ['person', 'topic'] };
  const signal = new AbortController().signal;
  await service(notice, signal);
  await service(notice, signal);
  expect(records.size).toBe(1);
  expect(push).not.toHaveBeenCalled();
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ kind: 'watch.matched', detail: expect.objectContaining({
    delivery: 'inbox_only', watchIds: ['person', 'topic'], path: 'Inbox/2026-12-03 X post 12345.md',
  }) }));
  const pushNotice = { ...notice, id: '12346', push: true,
    sourceText: 'The release supports desktop. '.repeat(60) + 'Mobile handoffs ship later.' };
  enqueue.mockRejectedValueOnce(new Error('review queue offline'));
  await expect(service(pushNotice, signal)).rejects.toThrow('review queue offline');
  await service(pushNotice, signal);
  expect(records.size).toBe(2);
  expect([...records.keys()]).toContain('Inbox/2026-12-03 X post 12346.md');
  expect(push).toHaveBeenCalledOnce();
  expect(records.get('Inbox/2026-12-03 X post 12346.md')?.content).toContain('Watch delivery: Inbox and notification.');
  expect(records.get('Inbox/2026-12-03 X post 12346.md')?.content).toContain('Mobile handoffs ship later.');
  expect(conversations.addMessageInputs.at(-1)?.replyNotification?.evidence).toMatchObject({
    notificationTitle: 'Post from @example',
  });
  for (let i = 3; i <= 9; i++) await service({ ...notice, id: String(12344 + i) }, signal);
  expect(records.size).toBe(9);
  expect([...records.values()].every(row => row.content.startsWith('# Post from @example\n'))).toBe(true);
  await service({ ...notice, id: '12353' }, signal);
  expect(records.size).toBe(9);
});

it('resumes received posts after restart, only pushing after Inbox succeeds and reusing the chat receipt after a lost acknowledgement', async () => {
  const post = { day: '2026-12-03', waitMs: 0, notice: { id: '456', title: 'X update', text: 'A launch', createdAt: '2026-12-03T07:00:00Z', push: true } };
  let pending = true;
  let acknowledgements = 0;
  const store: XPostDeliveryStore = {
    next: async () => pending ? post : null,
    acknowledge: async () => {
      if (++acknowledgements === 1) throw new Error('SQL interrupted after chat outbox write');
      pending = false;
    },
    defer: async () => { post.waitMs = 30_000; },
  };
  const vaultFiles = new Map<string, VaultFile>();
  const vault: InboxVault = {
    tree: async () => [...vaultFiles.values()].map(({ path, sha }) => ({ path, sha })),
    read: async path => vaultFiles.get(path) ?? null,
    write: vi.fn(async (path, content) => {
      const sha = blobSha(content);
      vaultFiles.set(path, { path, content, sha });
      return sha;
    }).mockRejectedValueOnce(new Error('Vault offline')),
    move: vi.fn(),
  };
  const conversations = memoryConversations();
  const push = vi.fn();
  const reopen = () => {
    const chat = createBrainComms({ conversations: conversations.store, ownerObjectId: 'owner', push, announce: vi.fn(), now: () => new Date() });
    const deliver = createXWatchDelivery(createInboxStore({ vault }), undefined, async (id, text, signal, title) => {
      await chat.send({ text, ...(title ? { notificationTitle: title } : {}) }, { runId: 'tibo-reset:' + id, sent: [], wrote: [], looked: [] }, signal);
    });
    const worker = createXDeliveryWorker(store, deliver, vi.fn());
    post.waitMs = 0;
    worker.start();
    return worker;
  };
  const first = reopen();
  try {
    await vi.waitFor(() => expect(post.waitMs).toBe(30_000));
    expect(push).toHaveBeenCalledTimes(0);
    expect(vaultFiles.size).toBe(0);
  } finally { await first.stop(); }
  const second = reopen();
  try {
    await vi.waitFor(() => expect(post.waitMs).toBe(30_000));
    expect(push).toHaveBeenCalledOnce();
  } finally { await second.stop(); }
  const third = reopen();
  try {
    await vi.waitFor(() => expect(pending).toBe(false));
    expect(push).toHaveBeenCalledOnce();
    expect(vaultFiles.size).toBe(1);
  } finally { await third.stop(); }
});
