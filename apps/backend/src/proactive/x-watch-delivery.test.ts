import { expect, it, vi } from 'vitest';
import { createXWatchDelivery } from './x-watch-delivery.js';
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
  const service = createXWatchDelivery(inbox, undefined, async (id, text, signal) => {
    await chat.send({ text }, { runId: 'tibo-reset:' + id, sent: [], wrote: [], looked: [] }, signal);
  });
  const notice = { id: '12345', title: 'Post from @example', text: 'A qualifying X announcement.', createdAt: '2026-12-03T07:00:00Z', push: false, reset: false };
  const signal = new AbortController().signal;
  await service(notice, signal);
  await service(notice, signal);
  expect(records.size).toBe(1);
  expect(push).not.toHaveBeenCalled();
  const pushNotice = { ...notice, id: '12346', push: true };
  await service(pushNotice, signal);
  await service(pushNotice, signal);
  expect(records.size).toBe(2);
  expect([...records.keys()]).toContain('Inbox/2026-12-03 X post 12346.md');
  expect(push).toHaveBeenCalledOnce();
  for (let i = 3; i <= 9; i++) await service({ ...notice, id: String(12344 + i) }, signal);
  expect(records.size).toBe(9);
  expect([...records.values()].every(row => row.content.startsWith('# Post from @example\n'))).toBe(true);
  await service({ ...notice, id: '12353' }, signal);
  expect(records.size).toBe(9);
});
