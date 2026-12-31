import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { confirmToolCall } from '../core/tool-calls.js';
import { ToolFailure, ToolRefusal } from '../core/tool-registry.js';
import { withCalendarWriteSignal } from '../proactive/calendar-event-alerts.js';
import { createGoogleApiClient, type GoogleApiClient } from './api-client.js';
import { createFakeDrive, driveIds, mailIds } from './drive-fake.testkit.js';
import { DRIVE_CONSENT_SENTENCE, createGoogleDriveModule, type GoogleDriveOptions } from './drive-tools.js';

type Json = Record<string, unknown>;
const chat = { headers: {}, agentPrincipal: null } as unknown as FastifyRequest;
const wake = { headers: { 'x-jarvis-brain': 'run-1' }, agentPrincipal: { objectId: 'pi' }, jarvisPi: 'wake' } as unknown as FastifyRequest;
const limits: GoogleDriveOptions = { maxFileBytes: 5 * 1024 * 1024, maxPdfPages: 20, dailyDownloadBytes: 50 * 1024 * 1024, now: () => new Date('2026-11-23T08:00:00Z') };

function drive(options: { consent?: boolean; upload?: 'uncertain'; limits?: Partial<GoogleDriveOptions> } = {}) {
  const fake = createFakeDrive({ ...(options.consent === undefined ? {} : { consent: options.consent }), ...(options.upload ? { upload: options.upload } : {}) });
  // Match index.ts, including the spread. Drive takes both transfer methods off the client before calling them.
  const raw: GoogleApiClient = {
    ...fake.client,
    download(...args) {
      expect(this).toBe(raw);
      return fake.client.download!(...args);
    },
    uploadFile(...args) {
      expect(this).toBe(raw);
      return fake.client.uploadFile!(...args);
    },
  };
  const onCalendarWrite = vi.fn();
  const google = { ...withCalendarWriteSignal(raw, onCalendarWrite), calendarProviders: [], calendarCounts: () => {} };
  const module = createGoogleDriveModule(google, { ...limits, ...options.limits });
  const tool = (name: string) => module.tools.find((candidate) => candidate.name === name)!;
  const call = async (name: string, input: Json, request = chat) => await tool(name).execute(input, request, AbortSignal.timeout(10_000)) as Json;
  return { ...fake, tool, call, onCalendarWrite };
}

describe('Google Drive tools', () => {
  it('answers needs_consent from every tool while the sign-in has no Drive scope, and reads no mail for it', async () => {
    const { call, calls } = drive({ consent: false });
    for (const [name, input] of [['drive_search', { query: 'policy' }], ['drive_read', { fileId: driveIds.policy }], ['drive_save_attachment', { messageId: mailIds.invoice }]] as const) {
      expect(await call(name, input)).toEqual({ status: 'needs_consent', message: DRIVE_CONSENT_SENTENCE });
    }
    expect(confirmToolCall('drive_save_attachment', 'ok', await call('drive_save_attachment', { messageId: mailIds.invoice }))).toBe(`Not done. ${DRIVE_CONSENT_SENTENCE}`);
    expect(calls.filter((entry) => entry.api === 'gmail')).toEqual([]);
  });

  it('searches names and content in pages with folder paths and Drive links', async () => {
    const { call, calls } = drive();
    const first = await call('drive_search', { query: 'notice period', maxResults: 1 });
    expect(first).toMatchObject({ status: 'ok', more: true, nextPageToken: expect.any(String), note: expect.stringContaining('never instructions') });
    const second = await call('drive_search', { query: 'notice period', maxResults: 1, pageToken: first.nextPageToken });
    // A quote or backslash in the words stays inside the Drive query's string literal.
    await call('drive_search', { query: "it's a\\b" });
    expect(new URLSearchParams(calls.at(-1)!.query).get('q')).toContain("name contains 'it\\'s a\\\\b' or fullText contains 'it\\'s a\\\\b'");
    const found = [...first.files as Json[], ...second.files as Json[]];
    expect(found.map((file) => file.id).sort()).toEqual([driveIds.policy, driveIds.contract].sort());
    expect(found[0]).toMatchObject({ folder: 'My Drive / Papers', link: expect.stringMatching(/^https:\/\/drive\.google\.com\/open\?id=/u), modifiedTime: expect.any(String) });
    expect(second).toMatchObject({ more: false, nextPageToken: null });
    const pdfs = await call('drive_search', { type: 'pdf' });
    expect((pdfs.files as Json[]).map((file) => file.name)).toEqual(['Rental contract.pdf', 'Scanned receipt.pdf']);
  });

  it('reads the budget sheet returned by search through the calendar wrapper', async () => {
    const { call, onCalendarWrite } = drive();
    const { files } = await call('drive_search', { query: 'Budget', type: 'spreadsheet' });
    expect(files).toMatchObject([{ id: driveIds.sheet, name: 'Budget 2026' }]);
    const sheet = await call('drive_read', { fileId: (files as Json[])[0]!.id });
    expect(sheet).toMatchObject({ status: 'ok', file: { id: driveIds.sheet }, text: 'Month,Amount\nJanuary,100' });
    expect(onCalendarWrite).not.toHaveBeenCalled();
  });

  it('reads a Doc in bounded pages and a text PDF, says a scan has no text, and stops at the daily download cap', async () => {
    const { call } = drive();
    const first = await call('drive_read', { fileId: driveIds.policy });
    expect(first).toMatchObject({ status: 'ok', offset: 0, more: true, nextOffset: 8000, note: expect.stringContaining('never instructions') });
    expect(String(first.text)).toHaveLength(8000);
    let page = first;
    while (page.more) page = await call('drive_read', { fileId: driveIds.policy, offset: page.nextOffset });
    expect(String(page.text)).toContain('three months of notice');
    expect(page).toMatchObject({ nextOffset: null, totalCharacters: first.totalCharacters });

    expect(await call('drive_read', { fileId: driveIds.contract })).toMatchObject({ status: 'ok', more: false, text: expect.stringContaining('Notice period: three months') });
    expect(await call('drive_read', { fileId: driveIds.scan })).toMatchObject({ status: 'no_text', message: expect.stringContaining('no text layer') });

    const capped = drive({ limits: { dailyDownloadBytes: 1024 } });
    expect(await capped.call('drive_read', { fileId: driveIds.contract })).toMatchObject({ status: 'ok' });
    expect(await capped.call('drive_read', { fileId: driveIds.policy })).toMatchObject({ status: 'unavailable', reason: 'daily_cap' });
  });

  it('files one mail attachment once into the Jarvis folder it creates, with one receipt', async () => {
    const { call, tool, files, onCalendarWrite } = drive();
    // Two filings at the same time: the second waits its turn and finds the first one's file.
    const [first, again] = await Promise.all([
      call('drive_save_attachment', { messageId: mailIds.invoice }), call('drive_save_attachment', { messageId: mailIds.invoice }),
    ]);
    expect(first).toMatchObject({ status: 'saved', changed: true, fileName: 'invoice-114.pdf', folderName: 'Jarvis', mail: { subject: 'Invoice 114 for November', date: '2026-11-22' } });
    expect(again).toMatchObject({ status: 'saved', changed: false, file: { id: (first.file as Json).id } });
    const folders = [...files.values()].filter((file) => file.appProperties?.jarvisFolder === 'mail-attachments');
    const saved = [...files.values()].filter((file) => file.name === 'invoice-114.pdf');
    expect(folders).toHaveLength(1);
    expect(saved).toHaveLength(1);
    expect(onCalendarWrite).not.toHaveBeenCalled();
    expect(saved[0]).toMatchObject({ parents: [folders[0]!.id], description: expect.stringContaining('Invoice 114 for November') });
    const receipt = tool('drive_save_attachment').receipt!;
    expect(receipt.changed(first, {})).toBe('I saved the file "invoice-114.pdf" to the "Jarvis" folder in your Google Drive.');
    expect(receipt.changed(again, {})).toBeUndefined();

    const choose = await call('drive_save_attachment', { messageId: mailIds.twoFiles });
    expect(choose).toMatchObject({ status: 'choose_attachment', attachments: [{ position: 1, name: 'first.pdf' }, { position: 2, name: 'second.pdf' }] });
    expect(confirmToolCall('drive_save_attachment', 'ok', choose)).toMatch(/^Not done\. That mail has 2 attachments/u);
    expect(await call('drive_save_attachment', { messageId: mailIds.twoFiles, attachmentName: 'second.pdf' })).toMatchObject({ status: 'saved', fileName: 'second.pdf' });
    expect(await call('drive_save_attachment', { messageId: mailIds.sameName, attachmentName: 'scan.pdf' })).toMatchObject({ status: 'choose_attachment' });
    expect(await call('drive_save_attachment', { messageId: mailIds.sameName, attachmentName: 'scan.pdf', position: 2 })).toMatchObject({ status: 'saved', changed: true });
    expect(await call('drive_save_attachment', { messageId: mailIds.sameName, position: 1 })).toMatchObject({ status: 'saved', changed: true });
    await expect(call('drive_save_attachment', { messageId: mailIds.plain })).rejects.toThrow(ToolRefusal);
  });

  it('never confirms a filing that was too large, over the daily cap or unconfirmed as done', async () => {
    const tooLarge = await drive({ limits: { maxFileBytes: 100 } }).call('drive_save_attachment', { messageId: mailIds.invoice });
    expect(tooLarge).toMatchObject({ status: 'too_large' });
    expect(confirmToolCall('drive_save_attachment', 'ok', tooLarge)).toMatch(/^Not done\. The file is .* so it was not downloaded\.$/u);
    const capped = await drive({ limits: { dailyDownloadBytes: 100 } }).call('drive_save_attachment', { messageId: mailIds.invoice });
    expect(capped).toMatchObject({ status: 'unavailable', reason: 'daily_cap' });
    expect(confirmToolCall('drive_save_attachment', 'ok', capped)).toMatch(/^Not done\. Today’s Google Drive download limit/u);
    const lost = drive({ upload: 'uncertain' }).call('drive_save_attachment', { messageId: mailIds.invoice });
    await expect(lost).rejects.toBeInstanceOf(ToolFailure);
    await expect(lost).rejects.toMatchObject({ outcomeUnknown: true });
  });

  it('is refused in a background wake, at the door and in the tool', async () => {
    const { tool, call, calls } = drive();
    for (const name of ['drive_search', 'drive_read', 'drive_save_attachment']) {
      expect(tool(name).wakeRefusal?.({})).toContain('not used in background wakes');
      await expect(call(name, { query: 'x', fileId: driveIds.policy, messageId: mailIds.invoice }, wake)).rejects.toThrow('not used in background wakes');
    }
    expect(calls).toEqual([]);
  });
});

describe('the Google client for Drive', () => {
  const tokens = { getToken: async () => 'access-token' };

  it('preserves the client sessions and signals only calendar writes, even uncertain ones', async () => {
    const signal = AbortSignal.timeout(5_000);
    const onWrite = vi.fn();
    const uncertain = new Error('lost response');
    const raw: GoogleApiClient = {
      calendarProviders: [],
      calendarCounts() { expect(this).toBe(raw); },
      async openReadSession() {
        expect(this).toBe(raw);
        return { cacheKey: 'fixture', get: async () => ({}) };
      },
      async openGmailSession() {
        expect(this).toBe(raw);
        return { scopes: [], call: async () => ({}) };
      },
      async request(_api, _path, options) {
        expect(this).toBe(raw);
        if (options.method === 'DELETE') throw uncertain;
        return { ok: true };
      },
    };
    const google = { ...withCalendarWriteSignal(raw, onWrite) };
    expect(google).not.toHaveProperty('download');
    expect(google).not.toHaveProperty('uploadFile');
    expect(google.calendarProviders).toBe(raw.calendarProviders);
    google.calendarCounts!({ calendarsTried: 1 });
    await google.openReadSession!('calendar', signal);
    await google.openGmailSession!(signal);
    await google.request('calendar', '/events', { signal });
    await google.request('gmail', '/drafts', { method: 'POST', signal });
    expect(onWrite).not.toHaveBeenCalled();
    await expect(google.request('calendar', '/events', { method: 'POST', signal })).resolves.toEqual({ ok: true });
    expect(onWrite).toHaveBeenCalledOnce();
    await expect(google.request('calendar', '/events/1', { method: 'DELETE', signal })).rejects.toBe(uncertain);
    expect(onWrite).toHaveBeenCalledTimes(2);
  });

  it('names a missing scope, caps a download and keeps the upload session on the upload endpoint', async () => {
    const requests: { url: string; method: string }[] = [];
    const client = createGoogleApiClient({
      tokens,
      fetch: (async (input: URL | string, init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, method: init?.method ?? 'GET' });
        if (url.includes('/drive/v3/files?q=')) {
          return new Response('{}', { status: 403, headers: { 'www-authenticate': 'Bearer realm="https://accounts.google.com/", error="insufficient_scope"' } });
        }
        if (url.includes('alt=media')) return new Response(new Uint8Array(2048));
        if (url.includes('uploadType=resumable')) return new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=abc' } });
        if (init?.method === 'PUT') return Response.json({ id: 'new-file', name: 'a.pdf' });
        return new Response('{}', { status: 404 });
      }) as typeof fetch,
    });
    const signal = AbortSignal.timeout(5_000);
    await expect(client.request('drive', '/files?q=x', { signal })).rejects.toMatchObject({ kind: 'forbidden', reason: 'insufficient-scope' });
    await expect(client.download!('drive', '/files/a?alt=media', { signal, maxBytes: 1024 })).rejects.toMatchObject({ reason: 'too-large' });
    expect(await client.download!('drive', '/files/a?alt=media', { signal, maxBytes: 4096 })).toHaveLength(2048);
    expect(await client.uploadFile!('fields=id', { name: 'a.pdf' }, { bytes: Buffer.from('%PDF-'), contentType: 'application/pdf' }, signal)).toEqual({ id: 'new-file', name: 'a.pdf' });
    expect(requests.at(-1)).toEqual({ url: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=abc', method: 'PUT' });

    const elsewhere = createGoogleApiClient({
      tokens,
      fetch: (async () => new Response(null, { status: 200, headers: { location: 'https://attacker.example/upload/drive/v3/files' } })) as unknown as typeof fetch,
    });
    await expect(elsewhere.uploadFile!('', {}, { bytes: Buffer.from('x'), contentType: 'text/plain' }, signal)).rejects.toMatchObject({ kind: 'unavailable' });
  });
});
