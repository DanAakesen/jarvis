import { expect } from 'vitest';
import { createFakeDrive, driveIds, mailIds } from '../../../google/drive-fake.testkit.js';
import { createGoogleDriveModule } from '../../../google/drive-tools.js';
import type { GroupFactory } from '../types.testkit.js';

type Json = Record<string, unknown>;
const object = (value: unknown): Json => {
  expect(value !== null && typeof value === 'object' && !Array.isArray(value), 'the result is a structured object').toBe(true);
  return value as Json;
};

/**
 * Google Drive (search, read, file a mail attachment) over an in-memory Drive and mailbox behind the Google client interface
 * (google/drive-fake.testkit.ts). Every name and text is invented.
 */
export const googleDriveGroup: GroupFactory = () => {
  const fake = createFakeDrive();
  return {
    id: 'google-drive',
    covers: ['googleDrive'],
    modules: [createGoogleDriveModule(fake.client, { maxFileBytes: 5 * 1024 * 1024, maxPdfPages: 20, dailyDownloadBytes: 50 * 1024 * 1024 })],
    cases: {
      drive_search: [{
        label: 'by content', arguments: { query: 'notice period' }, ownerMessage: 'find my insurance policy in Google Drive',
        check: (result) => {
          expect(object(result).status).toBe('ok');
          expect((object(result).files as Json[]).map((file) => file.id)).toContain(driveIds.policy);
        },
      }],
      drive_read: [{
        label: 'a Google Doc', arguments: { fileId: driveIds.policy }, ownerMessage: 'what does my insurance policy say about notice?',
        check: (result) => expect(object(result)).toMatchObject({ status: 'ok', more: true, nextOffset: 8000 }),
      }],
      drive_save_attachment: [{
        label: 'the invoice from a mail', arguments: { messageId: mailIds.invoice }, ownerMessage: 'save the attachment from the invoice mail to Drive',
        check: (result) => expect(object(result)).toMatchObject({ status: 'saved', fileName: 'invoice-114.pdf' }),
      }],
    },
  };
};
