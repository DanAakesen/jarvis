import { expect, it, vi } from 'vitest';
import { createXDeliveryWorker, createXFindingDelivery, createXWatchDelivery, type XPostDeliveryStore } from './x-watch-delivery.js';
import { createInboxStore } from '../inbox/store.js';
import { memoryConversations, memoryVault } from '../pi/brain/brain.testkit.js';
import { BrainCommsRefusal, createBrainComms } from '../pi/brain/comms.js';
import type { InboxVault } from '../inbox/store.js';
import { type VaultFile } from '../vault/github-client.js';
import { blobSha } from '../inbox/note.js';
import type { XWatch } from '@jarvis/contracts';

it('honours the current watch on delayed delivery and preserves the original finding on replay', async () => {
  const vault = memoryVault();
  const watch: XWatch = { id: 'updates', handle: 'example', interest: 'Model launches', delivery: 'inbox', enabled: true };
  const deliver = createXFindingDelivery(createInboxStore({ vault }), undefined, async () => ({ watches: [watch] }));
  const at = '2026-12-03T07:00:00Z';
  const evidence = [{ source: 'x', ref: 'event-1', identity: 'updates', label: 'Watch', observedAt: at, verifiedAt: at,
    xWatchIds: ['updates'], xDelivery: 'push' as const, xPostId: '123' }];
  const signal = new AbortController().signal;
  expect(await deliver(evidence, 'Announcement', 'A new model is available.', signal)).toMatchObject({ inboxOnly: true });
  expect(await deliver(evidence, 'Changed wording', 'A second summary.', signal)).toMatchObject({
    title: 'Announcement', text: 'A new model is available.\n\nhttps://x.com/i/web/status/123',
  });
  watch.enabled = false;
  await expect(deliver(evidence, 'Title', 'Finding', signal)).rejects.toThrow('active watch');
  expect(vault.files.size).toBe(1);
});

it('refuses a finding that cites a candidate whose text is gone before any Inbox write', async () => {
  const vault = memoryVault();
  const deliver = createXFindingDelivery(createInboxStore({ vault }), undefined, undefined, id => id === '321');
  const at = '2026-12-03T07:00:00Z';
  const evidence = (xPostId: string) => [{ source: 'x', ref: 'event-' + xPostId, identity: 'topic', label: 'Watch',
    observedAt: at, verifiedAt: at, xWatchIds: ['topic'], xDelivery: 'inbox' as const, xPostId }];
  const signal = new AbortController().signal;
  await expect(deliver(evidence('321'), 'Candidate', 'An unsupported finding.', signal)).rejects.toBeInstanceOf(BrainCommsRefusal);
  await expect(deliver([...evidence('322'), ...evidence('321')], 'Candidate', 'An unsupported finding.', signal))
    .rejects.toBeInstanceOf(BrainCommsRefusal);
  expect(vault.files.size).toBe(0);
  expect(await deliver(evidence('322'), 'Reviewed', 'A supported finding.', signal)).toMatchObject({ inboxOnly: true });
  expect(vault.files.size).toBe(1);
});

it('queues only the metadata of an ordinary match and never bookmarks it or sends a raw alert', async () => {
  const create = vi.fn();
  const push = vi.fn();
  const enqueue = vi.fn(async () => {});
  const service = createXWatchDelivery({ create }, undefined, push, { enqueue });
  const notice = { id: '12345', title: 'Post from @example', createdAt: '2026-12-03T07:00:00Z',
    push: false, reset: false, watchIds: ['person', 'topic'],
    text: 'Old payload with copied words', sourceText: 'Legacy full text that must never escape' };
  const signal = AbortSignal.timeout(1_000);
  await service(notice, signal);
  await service({ ...notice, push: true }, signal);
  expect(create).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'watch.matched',
    detail: { postId: '12345', url: 'https://x.com/i/web/status/12345', watchIds: ['person', 'topic'], delivery: 'inbox' },
  }));
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
    detail: expect.objectContaining({ delivery: 'push' }),
  }));
  // Posts of the same watches fold together in a busy day; another watch has its own group.
  await service({ ...notice, id: '12346', watchIds: ['topic', 'person'] }, signal);
  await service({ ...notice, id: '12347', watchIds: ['other'] }, signal);
  const signals = (enqueue.mock.calls as unknown as [{ signals?: { group?: string; ownerDirect?: boolean; importance?: string } }][]).map(([event]) => event.signals);
  expect(signals[0]?.group).toMatch(/^[0-9a-f]{32}$/u);
  expect(signals[0]?.ownerDirect).toBeUndefined();
  expect(signals[1]?.importance).toBeUndefined();
  expect(signals.slice(1, 3).map(item => item?.group)).toEqual([signals[0]?.group, signals[0]?.group]);
  expect(signals[3]?.group).not.toBe(signals[0]?.group);
  expect(JSON.stringify(enqueue.mock.calls)).not.toMatch(/copied words|Legacy full text/);
});

it('resumes received posts after restart, only pushing after Inbox succeeds and reusing the chat receipt after a lost acknowledgement', async () => {
  const post = { day: '2026-12-03', waitMs: 0, notice: { id: '456', title: 'X update', reset: true, text: 'An old quoted post must disappear', createdAt: '2026-12-03T07:00:00Z', push: true } };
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
    expect([...vaultFiles.values()][0]!.content).not.toContain('An old quoted post');
    expect(conversations.messages.at(-1)?.text).not.toContain('An old quoted post');
  } finally { await third.stop(); }
});

it('retries a durable semantic candidate after restart using IDs only and keeps it quiet until PI review', async () => {
  const post = { day: '2026-12-03', waitMs: 0, notice: {
    id: '789', title: 'X post candidate', createdAt: '2026-12-03T07:00:00Z', push: true,
    reset: false, watchIds: ['topic'], semanticReviewCandidate: true,
  } };
  let pending = true;
  let failedQueueOnce = true;
  const enqueue = vi.fn(async () => {
    if (failedQueueOnce) { failedQueueOnce = false; throw new Error('Queue temporarily unavailable'); }
  });
  const store: XPostDeliveryStore = {
    next: async () => pending ? post : null,
    acknowledge: async () => { pending = false; },
    defer: async () => { post.waitMs = 30_000; },
  };
  const inboxCreate = vi.fn();
  const push = vi.fn();
  const open = () => {
    const deliver = createXWatchDelivery({ create: inboxCreate }, undefined, push, { enqueue });
    const worker = createXDeliveryWorker(store, deliver, vi.fn());
    post.waitMs = 0;
    worker.start();
    return worker;
  };
  const first = open();
  try {
    await vi.waitFor(() => expect(post.waitMs).toBe(30_000));
    expect(pending).toBe(true);
    expect(inboxCreate).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  } finally { await first.stop(); }

  const second = open();
  try {
    await vi.waitFor(() => expect(pending).toBe(false));
    expect(inboxCreate).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ detail: {
      postId: '789', url: 'https://x.com/i/web/status/789', watchIds: ['topic'], delivery: 'push',
      semanticReviewCandidate: true,
    } }));
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain('raw post');
  } finally { await second.stop(); }
});
