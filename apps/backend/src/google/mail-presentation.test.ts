import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { LogController } from 'fastify';
import { createGoogleApiClient } from './api-client.js';
import { createMailModule } from './mail-routes.js';
import { sanitizeDeclarations, sanitizeStylesheet } from './mail-css.js';
import { receiptDownload, receiptHtml, receiptPictures } from './mail-receipt.testkit.js';
import { digest } from './mail-session.js';

const owner = 'synthetic-owner';
const email = 'fixture@example.org';
const account = digest('mail',owner,email);
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

const data = (value: string | Buffer) => {
  const buffer = Buffer.from(value);
  return { data: buffer.toString('base64url'), size: buffer.length };
};
const html = (value: string) => ({ mimeType: 'text/html', body: data(value) });
const message = (id: string, payload: object) => ({ id, threadId: 't1', historyId: '7', internalDate: '1000', snippet: '',
  labelIds: ['INBOX'], payload });

/** Every outbound request goes through this fetch, so a picture fetched by the server would show up in `calls`. */
async function fixture(messages: Record<string, ReturnType<typeof message>>, attachments: Record<string, Buffer> = {}) {
  const calls: URL[] = [];
  const state = { status: 200 };
  const google = createGoogleApiClient({
    tokens: { getToken: async () => 'synthetic', scopesFor: () => ['https://www.googleapis.com/auth/gmail.modify'] },
    fetch: async input => {
      const url = new URL(String(input));
      calls.push(url);
      const path = url.pathname.split('/users/me')[1];
      if (path === '/profile') return Response.json({ emailAddress: email, historyId: '1000' });
      if (state.status !== 200) return new Response(null, { status: state.status, headers: { 'Retry-After': '9' } });
      const file = /\/attachments\/(\w+)$/u.exec(path ?? '')?.[1];
      if (file && attachments[file]) return Response.json(data(attachments[file]));
      const found = messages[/^\/messages\/(\w+)$/u.exec(path ?? '')?.[1] ?? ''];
      return found ? Response.json(found) : new Response(null, { status: 404 });
    },
  });
  const app = Fastify({ logController: new LogController({ disableRequestLogging: true }) });
  const info = vi.spyOn(app.log, 'info');
  apps.push(app);
  app.decorate('ownerObjectId', owner);
  app.addHook('onRequest', async req => { if (!req.headers.anonymous) req.principal = { objectId: owner } as never; });
  app.register(createMailModule(google, undefined, false, undefined, { readGapMs: 0 }).registerRoutes);
  await app.ready();
  const get = (id: string, query = '?threadId=t1', headers: Record<string,string> = {}) => app.inject({
    url: '/mail/messages/' + id + '/presentation' + query, headers: { 'x-jarvis-mail-account': account, ...headers } });
  const paths = () => calls.map(url => url.pathname.split('/users/me')[1] + url.search);
  const logs = () => info.mock.calls.filter(c => c[1] === 'mail.presentation').map(c => c[0] as { source: string; reason: string });
  return { get, calls, paths, state, logs };
}

const count = (value: string, part: string) => value.split(part).length - 1;

describe('GET /mail/messages/:messageId/presentation', () => {
  it('rebuilds a nine-table receipt with inert remote pictures, a working button and nothing active', async () => {
    const { get, calls, paths, logs } = await fixture({
      m1: message('m1', html('<p><img src="https://images.example.org/older.png">Older</p>')),
      m2: message('m2', html(receiptHtml)),
    });
    const response = await get('m2');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    const body = response.json();
    expect(Object.keys(body).sort()).toEqual(['html','messageId','threadId']);
    expect(body).toMatchObject({ messageId: 'm2', threadId: 't1' });
    const page: string = body.html;
    expect(page.startsWith('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">')).toBe(true);
    expect(count(page, '<table')).toBe(9);
    expect(count(page, 'width="700"')).toBe(5);
    expect(count(page, 'data-jarvis-src=')).toBe(3);
    for (const url of receiptPictures) expect(page).toContain('data-jarvis-src="' + url.replaceAll('&', '&amp;') + '"');
    expect(page).not.toMatch(/\ssrc=/u);
    expect(page).toContain('width="30%"');
    expect(page).toContain('width="120"');
    expect(page).toContain('style="width:100%;max-width:700px;height:auto"');
    expect(page).toContain('<a class="button" style="display:inline-block;padding:14px 28px;background-color:#1a73e8;color:#ffffff;text-decoration:none;font-weight:bold" href="'
      + receiptDownload.replaceAll('&', '&amp;') + '" target="_blank" rel="noopener noreferrer">Download receipt</a>');
    expect(page).toContain('href="mailto:help@example.org"');
    expect(page).toContain('style="display:none;max-height:0;overflow:hidden">Your receipt preheader');
    expect(page).toContain('@media screen and (max-width: 700px){.container{width:100%!important;max-width:100%!important;table-layout:auto!important}');
    expect(page).toContain('.column{display:block!important;width:100%!important}');
    expect(page).toContain('@media only screen and (max-device-width: 480px){h1{font-size:22px!important}}');
    expect(page).toContain('.wrapper{background-color:#f4f4f4}');
    expect(page).not.toContain('min-width:600px');
    // Narrow screens: every fixed wide element is marked, and a wide class gets its own rule.
    expect(count(page, ' data-jarvis-wide')).toBe(5);
    expect(page).toContain('.container{width:700px;max-width:700px;margin:0 auto;table-layout:fixed;background-color:#ffffff}\n' +
      '@media (max-width:700px){:where(.container){width:100%!important}}');
    expect(page).toContain('<a>Unsafe</a>');
    expect(page).not.toMatch(/<script|<form|<input|<button|<link|@import|@font-face|url\(|javascript:|onclick|steal|<!--/u);

    // Only the opened message is read: no sibling, thread, attachment or remote host.
    expect(paths().map(p => p.split('?')[0])).toEqual(['/profile','/messages/m2']);
    expect(paths()[1]).toBe('/messages/m2?format=full');
    expect(calls.every(url => url.host === 'gmail.googleapis.com')).toBe(true);
    expect((await get('m2')).json().html).toBe(page);
    expect(logs().map(l => l.source)).toEqual(['miss','hit']);
    expect(JSON.stringify(logs())).not.toContain('example.org');
  });

  it('embeds referenced raster parts only and leaves other pictures without a source', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452','hex');
    const file = (id: string, attachmentId: string, size: number, mimeType = 'image/png') => ({ mimeType, filename: id + '.png',
      headers: [{ name: 'Content-ID', value: '<' + id + '>' }], body: { attachmentId, size } });
    const svg = Buffer.from('<svg onload="x()"/>');
    const { get, paths } = await fixture({ m1: message('m1', { mimeType: 'multipart/mixed', parts: [
      { mimeType: 'multipart/related', parts: [
        html('<p>Seal <img src="cid:seal@shop" width="120" alt="Seal"><img src="cid:fake@shop" alt="Fake">' +
          '<img src="cid:absent@shop"><img src="data:image/png;base64,' + png.toString('base64') + '">' +
          '<img src="data:image/svg+xml;base64,' + svg.toString('base64') + '"><img src="http://images.example.org/plain.png">' +
          '<img src="//images.example.org/relative.png"></p>'),
        file('seal@shop','seal',png.length), file('fake@shop','fake',svg.length), file('unused@shop','unused',png.length),
      ] },
      { mimeType: 'application/pdf', filename: 'receipt.pdf', body: { attachmentId: 'pdf', size: 900 } },
    ] }) }, { seal: png, fake: svg });
    const page: string = (await get('m1')).json().html;
    const embedded = 'src="data:image/png;base64,' + png.toString('base64') + '"';
    expect(count(page, embedded)).toBe(2);
    expect(page).toContain('<img width="120" alt="Seal" ' + embedded + '>');
    expect(page).toContain('<img alt="Fake">');
    expect(page).toContain('data-jarvis-src="https://images.example.org/relative.png"');
    expect(page).not.toMatch(/svg|plain\.png|cid:/u);
    expect(paths().filter(p => p.includes('/attachments/')).sort())
      .toEqual(['/messages/m1/attachments/fake', '/messages/m1/attachments/seal']);
  });

  it('keeps spacers thin, rules inside media styles and the styles after an oversized one', async () => {
    const source = '<style>' + '.big{color:red}'.repeat(20_000) + '</style>' +
      '<style media="screen">@media (max-width: 600px){.a{display:block!important}}</style>' +
      '<style media="all">@media (max-width: 500px){.b{display:none}}</style><style>.later{color:blue}</style>' +
      '<p>Receipt</p><img src="https://images.example.org/gap.gif" width="600" height="1">' +
      '<img src="https://images.example.org/gap.gif" style="width:600px;height:20px">' +
      '<img src="https://images.example.org/hero.png" width="700" height="200">';
    const { get } = await fixture({ m1: message('m1', html(source)) });
    const page: string = (await get('m1')).json().html;
    expect(page).toContain('@media screen{@media (max-width: 600px){.a{display:block!important}}}');
    expect(page).toContain('@media all{@media (max-width: 500px){.b{display:none}}}');
    expect(page).toContain('.later{color:blue}');
    expect(page).not.toContain('.big');
    const [hairline, gap, hero] = page.match(/<img[^>]*>/gu)!;
    expect(hairline).toContain('<img width="600" height="1" data-jarvis-wide data-jarvis-src=');
    expect(gap).toContain('<img style="width:600px;height:20px" data-jarvis-wide data-jarvis-src=');
    expect(hero).toContain('<img width="700" height="200" style="aspect-ratio:700/200" data-jarvis-wide data-jarvis-scale data-jarvis-src=');
    // Only a marked picture gives up its declared height on a narrow screen.
    expect(page).toContain(':where(img[data-jarvis-scale]){height:auto!important}');
    expect(page).not.toContain('img[data-jarvis-wide]');
  });

  it('answers null without formatted content, and never crosses account, thread or missing messages', async () => {
    const damaged = { mimeType: 'text/html', body: { ...data('<p>Cut</p>'), size: 99 } };
    const { get, paths, state } = await fixture({
      plain: message('plain', { mimeType: 'text/plain', body: data('Just text') }),
      cut: message('cut', { mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: data('Cut') }, damaged] }),
      empty: message('empty', html('<style>p{color:red}</style><script>x()</script>')),
      ok: message('ok', html('<p>Fine</p>')),
    });
    for (const id of ['plain','cut','empty']) expect((await get(id)).json()).toEqual({ messageId: id, threadId: 't1', html: null });
    expect((await get('gone')).statusCode).toBe(404);
    expect((await get('ok','?threadId=other')).statusCode).toBe(404);
    for (const query of ['', '?threadId=t1&extra=1']) expect((await get('ok',query)).statusCode).toBe(400);
    expect((await get('ok','?threadId=t1',{ anonymous: '1' })).statusCode).toBe(401);
    const reads = paths().filter(p => p.startsWith('/messages/')).length;
    expect((await get('ok','?threadId=t1',{ 'x-jarvis-mail-account': digest('mail',owner,'other@example.org') })).statusCode).toBe(409);
    expect(paths().filter(p => p.startsWith('/messages/'))).toHaveLength(reads);
    state.status = 429;
    const throttled = await get('ok');
    expect(throttled.statusCode).toBe(429);
    expect(throttled.headers['retry-after']).toBe('9');
    state.status = 200;
    const before = paths().length;
    expect((await get('ok')).statusCode).toBe(429);
    expect(paths()).toHaveLength(before);
  });
});

describe('email CSS rebuild', () => {
  it('reads long whitespace and broken url() values in one pass', () => {
    // A backtracking pattern needs minutes for either input and fails the test's time limit.
    const spaces = ' '.repeat(500_000);
    expect(sanitizeDeclarations('color:red' + spaces + 'x;width:1px' + spaces + '!' + spaces + 'IMPORTANT'))
      .toBe('width:1px!important');
    expect(sanitizeDeclarations('background:' + 'url('.repeat(200_000))).toBe('');
    expect(sanitizeDeclarations('background:#eee url(a) ' + 'url('.repeat(200_000) + 'white')).toBe('background-color:#eee');
  });

  it('keeps the selector and media shapes real receipts use', () => {
    const rules = 'a[x-apple-data-detectors]{color:inherit!important}\n#outlook a{padding:0}\n' +
      '.ExternalClass,.ExternalClass p{line-height:100%}\n' +
      '@media only screen and (max-width: 400px){.stack td.col{display:block!important}.items td{font-size:13px!important}}';
    expect(sanitizeStylesheet(rules.replaceAll(',', ', ').replace('{.stack', '{\n.stack').replace('}.items', '}\n.items')))
      .toBe(rules.replace('!important}.items', '!important}\n.items'));
  });

  it('drops everything that could load a resource or leave the style element', () => {
    expect(sanitizeDeclarations('background: url(https://x.example/white.png) no-repeat #eee; color:red')).toBe('background-color:#eee;color:red');
    for (const value of ['background-image:url(x)', 'width:expression(alert(1))', 'background-color:u\\72l(x)', 'behavior:url(x)',
      'position:fixed', 'font-family:"</style><script>"', 'width:image-set("a.png" 1x)', 'color:var(--x)']) {
      expect(sanitizeDeclarations(value)).toBe('');
    }
    expect(sanitizeDeclarations('font:bold 14px/1.4 -apple-system, "Segoe UI"; width:calc(100% - 20px)'))
      .toBe('font:bold 14px/1.4 -apple-system, "Segoe UI";width:calc(100% - 20px)');
    expect(sanitizeStylesheet('@import "https://x.example/a.css"; a[href="</style>"]{color:red} .a::-x{color:red} ' +
      'div > p.note:hover, u + .body {color:blue} @media (prefers-color-scheme: dark){p{color:#fff}} @supports (x){p{color:red}}'))
      .toBe('div > p.note:hover,u + .body{color:blue}');
    // Malformed input is dropped, never repaired into something else.
    for (const css of ['} p { color:red', '{color:red}', 'p { color:red', 'a'.repeat(5000) + '!{color:red}']) {
      expect(sanitizeStylesheet(css)).toBe('');
    }
  });
});
