import { GoogleApiError, type GoogleApiClient } from './api-client.js';

/**
 * An in-memory Google Drive and a small mailbox behind the GoogleApiClient interface, for the Drive tools' tests and their
 * conformance group. Every name and text is invented. `consent: false` answers every Drive call the way Google does for a sign-in
 * without Drive scopes. Drive queries are understood only as far as the Drive tools write them.
 */
export interface FakeDriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  modifiedTime?: string;
  /** What a full-text search sees and what an export or download returns. */
  content?: string | Buffer;
  appProperties?: Record<string, string>;
  description?: string;
  trashed?: boolean;
}

/** A one-page PDF; with `text` it has a text layer, without it is a page with nothing to extract, like a scan. */
export function testPdf(text?: string): Buffer {
  const stream = text === undefined ? '' : `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/gu, '\\$&')}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R${text === undefined ? '' : ' /Resources << /Font << /F1 5 0 R >> >>'} >>`,
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((value, index) => {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${index + 1} 0 obj\n${value}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

const policyText = Array.from({ length: 300 }, (_, index) =>
  `Section ${index + 1}. The insured home is covered for water damage, fire and theft as described in this clause.`).join('\n')
  + '\nNotice period: either party may end this policy with three months of notice.';

export const driveIds = {
  root: 'fld-root', papers: 'fld-papers', policy: 'doc-policy', contract: 'pdf-contract', scan: 'pdf-scan', sheet: 'sheet-budget',
} as const;
export const mailIds = { invoice: 'msg-invoice', twoFiles: 'msg-two-files', sameName: 'msg-same-name', plain: 'msg-plain' } as const;
const attachmentBytes = testPdf('Invoice 114. Amount due: 1,000 DKK.');

export function createFakeDrive(options: { consent?: boolean; upload?: 'uncertain' } = {}) {
  const files = new Map<string, FakeDriveFile>();
  const add = (file: FakeDriveFile) => files.set(file.id, file);
  add({ id: driveIds.root, name: 'My Drive', mimeType: 'application/vnd.google-apps.folder' });
  add({ id: driveIds.papers, name: 'Papers', mimeType: 'application/vnd.google-apps.folder', parents: [driveIds.root], modifiedTime: '2026-01-05T10:00:00.000Z' });
  add({ id: driveIds.policy, name: 'Home insurance policy', mimeType: 'application/vnd.google-apps.document', parents: [driveIds.papers], modifiedTime: '2026-10-01T09:00:00.000Z', content: policyText });
  add({ id: driveIds.contract, name: 'Rental contract.pdf', mimeType: 'application/pdf', parents: [driveIds.papers], modifiedTime: '2026-11-02T09:00:00.000Z', content: testPdf('Rental contract. Notice period: three months.') });
  add({ id: driveIds.scan, name: 'Scanned receipt.pdf', mimeType: 'application/pdf', parents: [driveIds.papers], modifiedTime: '2026-09-15T09:00:00.000Z', content: testPdf() });
  add({ id: driveIds.sheet, name: 'Budget 2026', mimeType: 'application/vnd.google-apps.spreadsheet', parents: [driveIds.root], modifiedTime: '2026-11-20T09:00:00.000Z', content: 'Month,Amount\nJanuary,100\n' });

  const attachmentPart = (partId: string, filename: string, attachmentId: string) => ({
    partId, mimeType: 'application/pdf', filename, headers: [{ name: 'Content-Disposition', value: `attachment; filename="${filename}"` }],
    body: { attachmentId, size: attachmentBytes.byteLength },
  });
  const messages: Record<string, Record<string, unknown>> = {
    [mailIds.invoice]: {
      id: mailIds.invoice, internalDate: String(Date.parse('2026-11-22T16:20:00Z')),
      payload: {
        mimeType: 'multipart/mixed', headers: [{ name: 'Subject', value: 'Invoice 114 for November' }],
        parts: [{ partId: '0', mimeType: 'text/plain', filename: '', body: { size: 5, data: Buffer.from('Hello').toString('base64url') } },
          attachmentPart('1', 'invoice-114.pdf', 'att-invoice')],
      },
    },
    [mailIds.twoFiles]: {
      id: mailIds.twoFiles, internalDate: String(Date.parse('2026-11-21T08:00:00Z')),
      payload: {
        mimeType: 'multipart/mixed', headers: [{ name: 'Subject', value: 'Two documents' }],
        parts: [attachmentPart('1', 'first.pdf', 'att-first'), attachmentPart('2', 'second.pdf', 'att-second')],
      },
    },
    [mailIds.sameName]: {
      id: mailIds.sameName, internalDate: String(Date.parse('2026-11-21T09:00:00Z')),
      payload: {
        mimeType: 'multipart/mixed', headers: [{ name: 'Subject', value: 'Two scans' }],
        parts: [attachmentPart('1', 'scan.pdf', 'att-scan-1'), attachmentPart('2', 'scan.pdf', 'att-scan-2')],
      },
    },
    [mailIds.plain]: {
      id: mailIds.plain, internalDate: String(Date.parse('2026-11-20T08:00:00Z')),
      payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'No files' }], body: { size: 2, data: Buffer.from('Hi').toString('base64url') } },
    },
  };

  const calls: { readonly api: string; readonly method: string; readonly path: string; readonly query?: string }[] = [];
  let created = 0;
  const refuseWithoutConsent = () => {
    if (options.consent === false) throw new GoogleApiError('forbidden', 403, 'insufficient-scope');
  };
  const unquote = (value: string) => value.replace(/\\(.)/gu, '$1');
  const contentOf = (file: FakeDriveFile) => Buffer.isBuffer(file.content) ? file.content.toString('latin1') : file.content ?? '';
  const shape = (file: FakeDriveFile) => ({
    id: file.id, name: file.name, mimeType: file.mimeType, ...(file.parents ? { parents: file.parents } : {}),
    ...(file.modifiedTime ? { modifiedTime: file.modifiedTime } : {}), version: '1',
    ...(Buffer.isBuffer(file.content) ? { size: String(file.content.byteLength) } : {}),
  });

  function list(params: URLSearchParams) {
    const q = params.get('q') ?? '';
    let found = [...files.values()].filter((file) => !file.trashed);
    const property = /appProperties has \{ key='([^']+)' and value='([^']+)' \}/u.exec(q);
    if (property) found = found.filter((file) => file.appProperties?.[property[1]!] === property[2]);
    const term = /name contains '((?:[^'\\]|\\.)*)'/u.exec(q);
    if (term) {
      const words = unquote(term[1]!).toLowerCase();
      found = found.filter((file) => file.name.toLowerCase().includes(words) || contentOf(file).toLowerCase().includes(words));
    }
    const parent = /'([^']+)' in parents/u.exec(q);
    if (parent) found = found.filter((file) => file.parents?.includes(parent[1]!));
    const mimeTypes = [...q.matchAll(/mimeType = '([^']+)'/gu)].map((match) => match[1]!);
    if (mimeTypes.length) found = found.filter((file) => mimeTypes.includes(file.mimeType));
    if (params.get('orderBy') === 'modifiedTime desc') found.sort((left, right) => (right.modifiedTime ?? '').localeCompare(left.modifiedTime ?? ''));
    const start = Number(params.get('pageToken') ?? 0);
    const size = Number(params.get('pageSize') ?? 100);
    const page = found.slice(start, start + size);
    return { files: page.map(shape), ...(start + size < found.length ? { nextPageToken: String(start + size) } : {}) };
  }

  const client: GoogleApiClient = {
    async request(api, path, { method = 'GET', body }) {
      const [route = '', query = ''] = path.split('?');
      calls.push({ api, method, path: route, query });
      const params = new URLSearchParams(query);
      if (api === 'gmail') {
        const attachment = /^\/users\/me\/messages\/([^/]+)\/attachments\/([^/]+)$/u.exec(route);
        if (attachment) {
          if (!messages[decodeURIComponent(attachment[1]!)]) throw new GoogleApiError('not-found', 404);
          return { size: attachmentBytes.byteLength, data: attachmentBytes.toString('base64url') };
        }
        const message = /^\/users\/me\/messages\/([^/]+)$/u.exec(route);
        const found = message ? messages[decodeURIComponent(message[1]!)] : undefined;
        if (!found) throw new GoogleApiError('not-found', 404);
        return found;
      }
      refuseWithoutConsent();
      if (route === '/files' && method === 'GET') return list(params);
      if (route === '/files' && method === 'POST') {
        const metadata = body as FakeDriveFile;
        const id = `new-${++created}`;
        add({ ...metadata, id, parents: metadata.parents ?? [driveIds.root], modifiedTime: '2026-11-23T08:00:00.000Z' });
        return shape(files.get(id)!);
      }
      const file = files.get(decodeURIComponent(route.replace(/^\/files\//u, '')));
      if (!file || method !== 'GET') throw new GoogleApiError('not-found', 404);
      return shape(file);
    },
    async download(api, path, { maxBytes }) {
      const [route = ''] = path.split('?');
      calls.push({ api, method: 'GET', path: route });
      refuseWithoutConsent();
      const file = files.get(decodeURIComponent(route.replace(/^\/files\//u, '').replace(/\/export$/u, '')));
      if (!file) throw new GoogleApiError('not-found', 404);
      const bytes = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content ?? '', 'utf8');
      if (bytes.byteLength > maxBytes) throw new GoogleApiError('rejected', undefined, 'too-large');
      return bytes;
    },
    async uploadFile(_query, metadata, content) {
      calls.push({ api: 'drive', method: 'UPLOAD', path: '/files' });
      refuseWithoutConsent();
      if (options.upload === 'uncertain') throw new GoogleApiError('uncertain');
      const id = `new-${++created}`;
      add({ ...(metadata as unknown as FakeDriveFile), id, content: content.bytes, modifiedTime: '2026-11-23T08:00:00.000Z' });
      return shape(files.get(id)!);
    },
  };

  return { client, files, calls };
}
