// Run with Electron while the Vite dev server is listening (npx vite --port 5178, or a free port named in MAIL_PORT).
// The formatted message view through the real Mail page and synthetic Mail service, with the app's scheme, request filter, frame guard,
// content policy, picture handler and image broker. A TLS server on this PC with a throwaway certificate (openssl, for example Git's)
// stands in for the senders' servers, so nothing reaches a remote host and every name, address and picture is made up.
// Set MAIL_SHOTS to a folder to write screenshots, MAIL_RECEIPT to an HTML file the service produced to check it too, and
// MAIL_SIZING to the folder with the service's sizing-sanitized.html and ios-receipt-sanitized.html.
const { app, BrowserWindow, ipcMain, nativeImage, nativeTheme, protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const { randomBytes } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const root = path.join(__dirname, '..');
const { artifactScheme, allowsRequest, guardOwnerFrames } = require('../electron/artifact-guard.mjs');
const { createImageBroker } = require('../electron/artifact-images.mjs');
const { createMailPictures, mailPictureLimits } = require('../electron/mail-pictures.mjs');
protocol.registerSchemesAsPrivileged([artifactScheme]);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mail-html-'));
app.setPath('userData', data);
app.disableHardwareAcceleration();
const origin = 'http://127.0.0.1:' + (process.env.MAIL_PORT || 5178);
const pictureOrigin = 'jarvis-artifact://mail-picture/';
const shots = process.env.MAIL_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const deadline = setTimeout(() => { console.error('Formatted mail check timed out'); app.exit(1); }, 420000);
// The picture channels as the app's preload exposes them, and a switch for the synthetic network.
const preload = path.join(data, 'preload.cjs');
fs.writeFileSync(preload, "const { contextBridge, ipcRenderer } = require('electron');\n" +
  "contextBridge.exposeInMainWorld('checkBridge', { open: urls => ipcRenderer.invoke('owner:mail-pictures-open', urls), close: id => ipcRenderer.invoke('owner:mail-pictures-close', id), reset: offline => ipcRenderer.invoke('check:reset', offline) });\n");

// A receipt shaped like a real one: nine tables, four of them 700 wide inside full-width tables, class-based responsive rules,
// a hidden preheader, three remote pictures and a download button.
const remote = 'https://images.receipts.example.test/';
const download = 'https://receipts.example.test/download/AB-1042';
const css = ['body{margin:0;padding:0;background:#eef1f4;font-family:Arial,Helvetica,sans-serif}', '.container{margin:0 auto;background:#ffffff}',
  '.padded{padding:24px 40px}', '.title{font-size:22px;font-weight:bold;color:#16324f}', '.muted{color:#5b6b7b;font-size:13px}', '.amount{color:#16324f;font-weight:bold;text-align:right}',
  '.button{display:inline-block;font-size:16px;letter-spacing:.2px}', '.footer{background:#16324f;color:#ffffff;font-size:12px;text-align:center}',
  '@media (prefers-color-scheme: dark){.title,.amount{color:#ffffff !important}}',
  '@media only screen and (max-width:720px){.container{width:100% !important;max-width:100% !important;table-layout:fixed !important}.padded{padding-left:16px !important;padding-right:16px !important}.stack{display:block !important;width:100% !important;box-sizing:border-box !important;text-align:center !important}}']
  .join('\n');
let filler = '';
for (let i = 0; (css + filler).length < 4096; i++) filler += '\n.spare-' + i + '{margin:0;padding:0;border:0;line-height:1.4;max-width:700px}';
const receipt = '<!doctype html><html><head><style>' + css + filler + '</style></head><body>' +
  '<div style="display:none;max-height:0;overflow:hidden">Your Harbor Coffee receipt preview text</div>' +
  '<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#eef1f4"><tr><td><table class="container" width="700" align="center" cellpadding="0" cellspacing="0"><tr><td class="padded"><img data-jarvis-src="' + remote + 'logo.png" width="120" alt="Harbor Coffee"></td></tr></table></td></tr></table>' +
  '<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#eef1f4"><tr><td><table class="container" width="700" align="center" cellpadding="0" cellspacing="0"><tr><td><img data-jarvis-src="' + remote + 'banner.png" width="700" style="width: 100%; max-width: 700px; height: auto;" alt="Thank you"></td></tr></table></td></tr></table>' +
  '<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#eef1f4"><tr><td><table class="container" width="700" align="center" cellpadding="0" cellspacing="0"><tr>' +
  '<td class="stack padded" width="66%" valign="top"><p class="title">Your receipt</p><table width="100%" cellpadding="4" cellspacing="0"><tr><td>Filter coffee beans, 1 kg</td><td class="amount">149.00</td></tr><tr><td>Delivery to the office</td><td class="amount">39.00</td></tr><tr><td><strong>Total</strong></td><td class="amount">188.00</td></tr></table></td>' +
  '<td class="stack padded" valign="top"><img data-jarvis-src="' + remote + 'beans.png" width="30%" alt="Coffee beans"></td></tr></table></td></tr></table>' +
  '<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#eef1f4"><tr><td><table class="container" width="700" align="center" cellpadding="0" cellspacing="0"><tr><td class="padded" align="center"><a class="button" href="' + download + '" style="display:inline-block;background:#0b7a53;color:#ffffff;padding:14px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Download receipt</a></td></tr><tr><td class="footer padded">Harbor Coffee, Quay 4</td></tr></table></td></tr></table></body></html>';
const older = '<p>Earlier note from the shop.</p><img data-jarvis-src="' + remote + 'older.png" width="80" alt="Old logo">';
const inline = '<p>Terrace photo, sent inline.</p><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" alt="Inline photo" width="64" height="64">';
const hostile = '<p>Offer</p><script>parent.__ran=1</script><img src="https://tracker.example.test/open.gif" onerror="parent.__ran=2"><form action="https://evil.example.test"><input name="x"><p>Inside a form</p></form>' +
  '<meta http-equiv="refresh" content="0;url=https://evil.example.test/refresh"><iframe src="https://evil.example.test/frame"></iframe><link rel="stylesheet" href="https://evil.example.test/a.css">' +
  '<a href="javascript:alert(1)">Bad link</a><table background="https://evil.example.test/bg.png"><tr><td style="background:url(https://evil.example.test/css.png)">x</td></tr></table>';
const fixedWidth = '<table width="700" bgcolor="#ffeecc"><tr><td>A fixed 700 pixel table without responsive rules.</td></tr></table>';
// A long newsletter: sixty story pictures (three of them gone, one without alt text), a photo of several megabytes and a tracking pixel.
const news = 'https://news.example.test/';
const gone = [10, 30, 50];
const newsletter = '<h1>Weekly harbor news</h1>' + Array.from({ length: 60 }, (_, i) => '<h2>Story ' + (i + 1) + '</h2><p>A short synthetic story.</p><img data-jarvis-src="' + news + (gone.includes(i) ? 'gone/' : 'story/') + i + '.png" width="320" height="180" alt="' + (i === 50 ? '' : 'Story picture ' + (i + 1)) + '">').join('') +
  '<img data-jarvis-src="' + news + 'photo/large.png" width="600" alt="The big photo"><img data-jarvis-src="' + news + 'gone/pixel.gif" width="1" height="1" alt="">';
const slow = tag => Array.from({ length: 12 }, (_, i) => '<img data-jarvis-src="' + news + 'held/' + tag + '-' + i + '.png" width="100" alt="Held ' + i + '">').join('');
// A long multicolumn letter as the service serves it: its narrow-screen rules, wide marks, and the sender's unbroken line of spaces.
const serviceBase = ':where(html){color-scheme:light}:where(body){margin:0;overflow-wrap:break-word}:where(img,table,div,td,th,center){max-width:100%}' +
  '@media (max-width:700px){:where(table,div,td,th){box-sizing:border-box}:where([data-jarvis-wide]){width:100%!important}:where(td[data-jarvis-wide],th[data-jarvis-wide]){width:auto!important}:where(img[data-jarvis-scale]){height:auto!important}}';
const story2 = i => '<tr><td style="padding:16px 24px"><h2>Offer ' + i + '</h2><p>A short synthetic paragraph about an imaginary offer that runs over a couple of lines.</p></td></tr>';
const telco = '<!doctype html><html><head><style>' + serviceBase + '</style><style>@media only screen and (max-width:480px){.col{display:block!important;width:100%!important}}</style></head><body>' +
  '<div style="white-space:nowrap;font:15px courier;line-height:0">' + '&nbsp; '.repeat(40) + '</div>' +
  '<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#eeeeee"><tr><td align="center"><table width="640" cellpadding="0" cellspacing="0" bgcolor="#ffffff" id="main" data-jarvis-wide>' +
  '<tr><td><img data-jarvis-src="' + news + 'hero.png" width="640" alt="Hero" style="display:block;width:100%;height:auto" data-jarvis-wide></td></tr>' + story2(1) +
  '<tr><td style="padding:0 24px"><table width="100%"><tr><td class="col" width="296" valign="top"><img data-jarvis-src="' + news + 'card.png" width="296" alt="Card A"></td><td class="col" width="296" valign="top"><img data-jarvis-src="' + news + 'card.png?b" width="296" alt="Card B"></td></tr></table></td></tr>' +
  story2(2) + story2(3) + '</table></td></tr></table></body></html>';

// Sender colour cases as the service serves them (#2944).
const sent = (body, root = '', head = '') => '<!doctype html><html' + root + '><head><style>' + serviceBase + '</style>' + head + '</head>' + body + '</html>';
const colourMail = {
  white: sent('<body bgcolor="#102a43"><p id="a" style="color:#ffffff">White sender text</p><p id="b" style="color:#9fd3c7">Teal sender text</p></body>'),
  uncoloured: sent('<body bgcolor="#102a43"><p id="a">Uncoloured text</p><p><a id="link" href="https://example.test/x">Uncoloured link</a></p><p id="own" style="color:#f2a541">Orange sender text</p>' +
    '<table bgcolor="#ffffff" cellpadding="8"><tr><td id="card">Card text <a id="cardlink" href="https://example.test/y">card link</a></td></tr></table></body>'),
  margins: sent('<body style="background-color:#102a43;margin:24px auto;max-width:300px"><p id="a">Uncoloured text</p></body>'),
  tinted: sent('<body bgcolor="#fff4e5" style="margin:24px"><p id="a">Uncoloured on a tint</p></body>'),
  root: sent('<body><p id="a" style="color:#ffffff">White on a page the html element paints</p><p id="b">The html colour</p></body>', ' style="background-color:#102a43;color:#ffe8b0"'),
  ordinary: sent('<body><p id="a">Thanks for your order.</p><p><a id="link" href="https://example.test/o">View order</a></p></body>'),
  narrow: sent('<body><p id="a">Dark only on a narrow reader</p></body>', '', '<style>@media (max-width:600px){body{background-color:#102a43}}</style>'),
};

// A sender who forces every element visible (#2944): neither its styles nor Jarvis's may show as text, and they still apply.
const forced = (rule, body = '') => sent('<body' + body + '><style>.note{color:#336699}</style><h1>Your receipt</h1><p class="note">Total 188.00</p></body>', '', '<style>.x{margin:0}' + rule + '</style>');
const forcing = {
  '*{display:block}': forced('*{display:block}'),
  'body *{display:block}': forced('body *{display:block}'),
  'style,head{display:block!important}': forced('style,head{display:block!important}', ' bgcolor="#102a43"'),
  ':root head,:root style{display:block!important}': forced(':root head,:root style{display:block!important}'),
};

const setup = `(async (pages) => {
  const { React: R, createRoot } = window.testRenderer;
  for (const sheet of ['tokens', 'components', 'polish', 'library']) await import('/src/design/' + sheet + '.css');
  const { MailView } = await import('/src/mail/MailView.tsx');
  const { mailRuntime, resetMailRuntime } = await import('/src/mail/runtime.ts');
  const opened = [], pictureCalls = [], held = [], closed = [];
  const state = { hold: new Set(), account: 'acct', width: 1180, generation: 0, away: false, deaf: false };
  // A frame that never reports: its load event is stopped before the reader hears it.
  document.addEventListener('load', event => { if (state.deaf && event.target instanceof HTMLIFrameElement) event.stopImmediatePropagation(); }, true);
  let flashed = false, watcher;
  window.jarvisWindow = {
    openWebLink: url => { opened.push(url); return Promise.resolve(true); }, mailSelect: () => Promise.resolve(),
    mailPictures: { open: urls => { pictureCalls.push(...urls); return window.checkBridge.open(urls); }, close: id => { closed.push(id); return window.checkBridge.close(id); } },
  };
  let reactRoot, rerender;
  function Page() {
    const [, bump] = R.useState(0);
    rerender = () => bump(n => n + 1);
    return R.createElement('div', { className: 'jv', style: { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--page)' } },
      R.createElement('div', { className: 'desktop-page-content', style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', width: state.width } },
        state.away ? R.createElement('h1', null, 'Somewhere else') : R.createElement(MailView, { account: state.account, key: state.account })));
  }
  const q = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const card = id => q('.jv-mail-msg[data-message="' + id + '"]');
  const frame = id => card(id)?.querySelector('iframe.jv-mail-frame') ?? null;
  window.fx = {
    opened, pictureCalls, closed, state, held, card, frame,
    async mount({ width = 1180, offline = false, controls = {}, hold = [], override = {} } = {}) {
      document.documentElement.dataset.motion = 'reduced';
      document.documentElement.setAttribute('data-theme', 'dark');
      reactRoot?.unmount(); document.body.replaceChildren();
      resetMailRuntime(null);
      await window.checkBridge.reset(offline);
      const runtime = mailRuntime(), fixture = runtime.fixture;
      for (const [id, html] of Object.entries({ ...pages, ...override })) fixture.controls.presentations.set(id, html);
      // HTML mail carries its tags-only body too; it must never show while the page is on its way.
      for (const id of ['t02m1', 't02m3']) fixture.damage('t02', id, { html: '<p>.brand{color:#16324f}</p><p>Provisional ' + id + '</p>' });
      Object.assign(fixture.controls, controls);
      const transport = fixture.transport;
      fixture.transport = async (operation, input) => {
        if (operation === 'mailPresentation' && state.hold.has(input.messageId)) await new Promise(release => held.push(release));
        return transport(operation, input);
      };
      Object.assign(state, { width, account: 'acct', hold: new Set(hold), away: false, deaf: false });
      opened.length = 0; pictureCalls.length = 0; held.length = 0; closed.length = 0;
      reactRoot = createRoot(document.body.appendChild(document.createElement('div')));
      reactRoot.render(R.createElement(Page, { key: ++state.generation }));
      await runtime.hub.refresh().catch(() => {});
    },
    look(id) {
      const f = frame(id), d = f.contentDocument;
      const paint = e => { for (; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor.match(/[0-9.]+/g); if (c && !(c[3] < 0.5)) return 'rgb(' + c.slice(0, 3).join(', ') + ')'; } return 'canvas'; };
      const r = f.getBoundingClientRect();
      return { box: [r.left, r.top, r.right, Math.min(r.bottom, innerHeight)], height: f.clientHeight, under: getComputedStyle(f).backgroundColor, zoom: d.body.style.zoom,
        text: Object.fromEntries([...d.querySelectorAll('[id]')].map(e => [e.id, getComputedStyle(e).color + ' on ' + paint(e)])) };
    },
    switchAccount() { state.account = 'other'; rerender(); },
    resize(width) { state.width = width; rerender(); },
    deaf(value) { state.deaf = value; },
    fail(operation, status) { mailRuntime().fixture.controls.fail.set(operation, { status }); },
    watch() {
      flashed = false; watcher?.disconnect();
      watcher = new MutationObserver(records => { for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1 && (n.matches('.jv-mail-body') || n.querySelector('.jv-mail-body'))) flashed = true; });
      watcher.observe(document.documentElement, { childList: true, subtree: true });
    },
    flashed: () => flashed,
    loading: id => !!card(id)?.querySelector('.jv-mail-view .jv-loading'),
    text: id => card(id)?.innerText ?? '',
    frames: () => all('iframe').length,
    slot: () => Math.round(q('.jv-mail-slot:not([data-ghost])')?.getBoundingClientRect().height ?? 0),
    sample(id) {
      const f = frame(id), d = f.contentDocument, r = f.getBoundingClientRect();
      return { frame: f.clientWidth, box: [r.left, r.top, r.right], under: getComputedStyle(f).backgroundColor, zoom: d.body.style.zoom,
        over: d.documentElement.scrollWidth - f.clientWidth, fits: d.documentElement.scrollHeight <= f.clientHeight + 1, height: f.clientHeight,
        images: [...d.images].map(i => { const b = i.getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height), i.complete && i.naturalWidth > 0]; }),
        colours: ['.card td', 'a.button', '.amount', '.footer-text'].flatMap(s => { const e = d.querySelector(s); return e ? [[s, getComputedStyle(e).color, getComputedStyle(e).backgroundColor]] : []; }),
        columns: [...d.querySelectorAll('td.col')].slice(0, 3).map(e => Math.round(e.getBoundingClientRect().top)) };
    },
    code(d) {
      return { text: d.documentElement.innerText.split('\\n').map(l => l.trim()).filter(Boolean), styles: [...d.querySelectorAll('head, style')].filter(e => e.getClientRects().length).length,
        note: getComputedStyle(d.querySelector('.note')).color };
    },
    // The page as the frame gets it, before the reader has fitted or coloured it.
    async raw(html) {
      const { frameDocument } = await import('/src/mail/frame-document.ts');
      const f = document.createElement('iframe');
      f.setAttribute('sandbox', 'allow-same-origin');
      f.style.width = '600px';
      const loaded = new Promise(done => { f.onload = done; });
      f.srcdoc = frameDocument(html);
      document.body.append(f);
      await loaded;
      const seen = this.code(f.contentDocument);
      f.remove();
      return seen;
    },
    main(id) { const f = frame(id), d = f.contentDocument; return { width: Math.round(d.getElementById('main').getBoundingClientRect().width), frame: f.clientWidth, zoom: d.body.style.zoom, over: d.documentElement.scrollWidth - f.clientWidth }; },
    leave() { state.away = true; rerender(); },
    reads: () => mailRuntime().fixture.controls.calls.filter(c => c.operation === 'mailPresentation').map(c => c.path.match(/messages\\/([\\w-]+)\\//)[1]),
    open(subject) { const row = all('.jv-mail-row').find(r => r.innerText.includes(subject)); if (!row) throw new Error('No row ' + subject); row.querySelector('.jv-mail-main, button').click(); },
    search(text) { const box = q('input[type=search]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, text); box.dispatchEvent(new Event('input', { bubbles: true })); },
    rows: () => all('.jv-mail-row').length,
    toggle(id) { card(id).scrollIntoView({ block: 'start' }); card(id).querySelector('.jv-mail-msghead').click(); },
    shown: id => !!frame(id) && !frame(id).classList.contains('is-loading'),
    plain: id => card(id)?.querySelector('.jv-mail-body')?.innerText ?? null,
    notes: id => [...(card(id)?.querySelectorAll('.jv-mail-note') ?? [])].map(n => n.innerText),
    pictures: id => [...frame(id).contentDocument.images].map(img => { const r = img.getBoundingClientRect(); return { alt: img.alt, src: img.getAttribute('src')?.slice(0, 12) ?? null, loaded: img.complete && img.naturalWidth > 0, natural: img.naturalWidth, width: Math.round(r.width), height: Math.round(r.height), left: Math.round(r.left), right: Math.round(r.right) }; }),
    layout(id) {
      const f = frame(id), doc = f.contentDocument, width = f.clientWidth;
      const tables = [...doc.querySelectorAll('table.container')].map(t => { const r = t.getBoundingClientRect(); return { left: Math.round(r.left), width: Math.round(r.width), right: Math.round(r.right) }; });
      const stack = [...doc.querySelectorAll('.stack')].map(td => Math.round(td.getBoundingClientRect().top));
      const title = doc.querySelector('.title');
      return { width, height: f.clientHeight, content: doc.documentElement.scrollHeight, overflow: doc.documentElement.scrollWidth - width, zoom: doc.body.style.zoom, images: this.pictures(id), tables, stack, title: title && getComputedStyle(title).color, sandbox: f.getAttribute('sandbox'), bridge: typeof f.contentWindow.jarvisWindow };
    },
    at(id, selector) { const f = frame(id), el = f.contentDocument.querySelector(selector); el.scrollIntoView?.({ block: 'center' }); const a = el.getBoundingClientRect(), r = f.getBoundingClientRect(); return { x: Math.round(r.left + a.left + a.width / 2), y: Math.round(r.top + a.top + a.height / 2) }; },
    letter: () => { const l = q('.jv-mail-letter'); return { scrollTop: l.scrollTop, scrollHeight: l.scrollHeight, height: l.clientHeight }; },
    openRow: () => !!q('.jv-mail-row.is-open'),
  };
})`;

void app.whenReady().then(async () => {
  nativeTheme.themeSource = 'dark';
  // The senders' servers.
  const openssl = [process.env.OPENSSL, 'openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'].filter(Boolean).find(p => spawnSync(p, ['version'], { timeout: 20000 }).status === 0);
  if (!openssl) throw new Error('openssl is needed to make the throwaway certificate');
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(data, 'k.pem'), '-out', path.join(data, 'c.pem'), '-days', '1', '-subj', '/CN=images.example.test',
    '-addext', 'subjectAltName=DNS:images.example.test,DNS:images.receipts.example.test,DNS:news.example.test,DNS:images.example.org'], { stdio: 'ignore' });
  const cert = fs.readFileSync(path.join(data, 'c.pem'));
  const drawn = (width, height, colour) => nativeImage.createFromBitmap(Buffer.alloc(width * height * 4, Buffer.from([...colour, 255])), { width, height }).toPNG();
  const large = nativeImage.createFromBitmap(randomBytes(1600 * 1100 * 4), { width: 1600, height: 1100 }).toPNG();
  assert.ok(large.length > 4 * 1024 * 1024, 'the big photo is several megabytes: ' + large.length);
  const served = { 'logo.png': drawn(240, 80, [79, 50, 22]), 'banner.png': drawn(1400, 320, [83, 122, 11]), 'beans.png': drawn(400, 400, [33, 74, 122]), 'older.png': drawn(160, 160, [85, 85, 85]), 'badge.png': drawn(240, 60, [120, 90, 60]), 'large.png': large,
    'hero.png': drawn(1280, 480, [30, 90, 160]), 'card.png': drawn(592, 300, [160, 90, 30]), 'seal.png': drawn(1, 1, [200, 200, 200]) };
  const story = drawn(640, 360, [150, 100, 40]);
  const network = [], waiting = new Set();
  let offline = false, running = 0, peak = 0;
  const server = https.createServer({ key: fs.readFileSync(path.join(data, 'k.pem')), cert }, (req, res) => {
    const url = new URL('https://' + req.headers.host.replace(/:\d+$/, '') + req.url);
    network.push({ url: url.href, headers: req.headers });
    peak = Math.max(peak, ++running);
    res.on('close', () => { running--; waiting.delete(res); });
    const send = (status, bytes) => { res.writeHead(status, bytes ? { 'Content-Type': 'image/png' } : {}); res.end(bytes); };
    if (offline) return send(503);
    if (url.pathname.startsWith('/held/')) { waiting.add(res); res.writeHead(200, { 'Content-Type': 'image/png' }); res.write(served['logo.png'].subarray(0, 20)); return; }
    if (url.pathname.startsWith('/story/')) return setTimeout(() => send(200, story), 20);
    const bytes = url.pathname.startsWith('/gone/') ? undefined : served[url.pathname.split('/').pop()];
    send(bytes ? 200 : 404, bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // The shipped handler, broker and filter; only the name lookup and the connection are pointed at this PC.
  const mail = createMailPictures({ broker: createImageBroker({ limits: mailPictureLimits,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }], route: () => ({ address: '127.0.0.1', family: 4, port: server.address().port, ca: cert }) }) });
  protocol.handle('jarvis-artifact', request => mail.has(request.url) ? mail.serve(request) : new Response(null, { status: 404 }));
  ipcMain.handle('owner:mail-pictures-open', (event, urls) => mail.open(urls));
  ipcMain.handle('owner:mail-pictures-close', (event, id) => mail.close(id));
  ipcMain.handle('check:reset', (event, value) => { mail.clear(); offline = value; });
  const appPreload = fs.readFileSync(path.join(root, 'electron/preload.cjs'), 'utf8');
  for (const channel of ['owner:mail-pictures-open', 'owner:mail-pictures-close']) assert.ok(appPreload.includes(channel), channel);
  const policy = fs.readFileSync(path.join(root, 'index.html'), 'utf8').match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)[1];
  const window = new BrowserWindow({ show: false, width: 1180, height: 760, useContentSize: true, webPreferences: { preload, offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  const requests = [], blocked = [];
  window.webContents.session.webRequest.onBeforeRequest((details, done) => {
    requests.push(details.url);
    const cancel = !allowsRequest(details.url, { artifacts: { has: () => false }, pictures: mail, development: true });
    if (cancel) blocked.push(details.url);
    done({ cancel });
  });
  guardOwnerFrames(window.webContents);
  const run = code => window.webContents.executeJavaScript('(async()=>{try{return await (' + code + ')}catch(e){throw new Error(e&&e.message||String(e))}})()')
    .catch(error => { error.message += '\n  while running: ' + code.slice(0, 200); throw error; });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const until = async (expression, what, tries = 200) => {
    for (let i = 0; i < tries; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
    throw new Error('Timed out: ' + what + '\n' + (await run('document.body.innerText')).slice(0, 800));
  };
  const soon = async (condition, what) => { for (let i = 0; i < 200; i++) { if (condition()) return; await sleep(50); } throw new Error('Timed out: ' + what); };
  // With screenshots on, the whole message is shown: a tall window with the reader fitted to it.
  const shot = async (name, id) => {
    if (!shots) return;
    const [width] = window.getContentSize();
    window.setContentSize(width, 1500);
    await run('document.querySelector(".jv-mail-fit").click()');
    await sleep(600);
    await run('(fx.frame("' + id + '") ?? fx.card("' + id + '")).scrollIntoView({ block: "start" })');
    await sleep(400);
    fs.writeFileSync(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG());
    await run('document.querySelector(".jv-mail-fit").click()');
    window.setContentSize(width, 860);
    await sleep(600);
  };
  const tap = async point => {
    await sleep(200);
    window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
    window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
  };
  const key = async keyCode => { window.webContents.sendInputEvent({ type: 'keyDown', keyCode }); window.webContents.sendInputEvent({ type: 'char', keyCode }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode }); await sleep(200); };
  const bare = () => network.every(r => !r.headers.cookie && !r.headers.referer && !r.headers.authorization && !r.headers.origin);
  const passed = [];
  const pass = text => { passed.push(text); console.log('ok  ' + text); };
  const mount = async options => { network.length = 0; peak = 0; await run('fx.mount(' + JSON.stringify(options ?? {}) + ')'); await until('fx.rows() > 10', 'the list'); };
  const loaded = (id, count) => until('fx.pictures("' + id + '").filter(i => i.loaded).length === ' + count, count + ' pictures of ' + id, 600);

  await window.loadURL(origin + '/scripts/check-hooks.html');
  await run('(()=>{const m=document.createElement("meta");m.httpEquiv="Content-Security-Policy";m.content=' + JSON.stringify(policy) + ';document.head.appendChild(m)})()');
  await window.webContents.executeJavaScript(setup + '(' + JSON.stringify({ t02m3: receipt, t02m1: older, t02m2: null, t01m1: null, t07m1: inline, t04m1: hostile, t10m1: fixedWidth, t12m1: '<p>Late page</p>', t08m2: '<p><b>Part</b> of the contract note.</p>' }) + ')');

  // The list and search ask for nothing; opening a conversation reads only its open message and loads only its pictures.
  window.setContentSize(1440, 860);
  await mount({ width: 1440 });
  await run('fx.search("planning")');
  await sleep(1200);
  assert.ok(await run('fx.rows() > 0 && fx.rows() < 10'), 'the search narrowed the list');
  assert.deepEqual([await run('fx.reads()'), await run('fx.pictureCalls'), network], [[], [], []]);
  pass('the list and a search read no formatted view and load no picture');
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3")', 'the receipt frame');
  await loaded('t02m3', 3);
  await sleep(400);
  assert.deepEqual(await run('fx.reads()'), ['t02m3']);
  assert.deepEqual(network.map(r => r.url).sort(), [remote + 'banner.png', remote + 'beans.png', remote + 'logo.png']);
  assert.ok(bare(), 'no cookie, referrer, origin or sign-in');
  assert.equal(await run('fx.plain("t02m3")'), null, 'the plain view gives way');
  assert.deepEqual(await run('fx.notes("t02m3")'), []);
  let layout = await run('fx.layout("t02m3")');
  assert.deepEqual([layout.sandbox, layout.bridge], ['allow-same-origin', 'undefined']);
  assert.ok(layout.images.every(i => i.src === 'jarvis-artif'), JSON.stringify(layout.images));
  assert.ok(layout.width >= 700, 'wide reader: ' + layout.width);
  assert.equal(layout.overflow, 0); assert.equal(layout.zoom, '');
  assert.ok(layout.content <= layout.height + 1, 'no scroller of its own: ' + JSON.stringify([layout.content, layout.height]));
  for (const table of layout.tables) assert.ok(table.width === 700 && Math.abs(table.left - (layout.width - table.right)) <= 2, 'a centred 700 table: ' + JSON.stringify(table));
  assert.equal(layout.images[0].width, 120); assert.equal(layout.images[1].width, 700);
  assert.equal(layout.stack[0], layout.stack[1], 'side by side on a wide reader');
  assert.equal(layout.title, 'rgb(22, 50, 79)', 'the dark app theme does not turn the sender’s text white on white');
  assert.match(await run('fx.frame("t02m3").contentDocument.body.innerText'), /Your receipt[\s\S]*188\.00[\s\S]*Download receipt/);
  assert.doesNotMatch(await run('fx.frame("t02m3").contentDocument.body.innerText'), /preview text/, 'the hidden preheader stays hidden');
  pass('wide: ' + layout.width + 'px frame, four centred 700px tables, 120px and 700px pictures, no overflow or inner scroll, 3 pictures, sibling untouched');
  await shot('receipt-wide', 't02m3');

  // A tapped download button opens once in the browser; nothing navigates or downloads by itself.
  await tap(await run('fx.at("t02m3", "a.button")'));
  await until('fx.opened.length === 1', 'the download link');
  await sleep(300);
  assert.deepEqual(await run('fx.opened'), [download]);
  assert.equal(await run('fx.frame("t02m3").contentWindow.location.href'), 'about:srcdoc');
  pass('a real click on Download receipt opens exactly that link once; the frame does not navigate');

  // The collapsed sibling loads only when expanded; folding cancels its opening and expanding again fetches nothing new.
  await run('fx.toggle("t02m1")');
  await until('fx.shown("t02m1")', 'the older message');
  await loaded('t02m1', 1);
  assert.deepEqual(await run('fx.reads()'), ['t02m3', 't02m1']);
  assert.equal(network.length, 4);
  await run('fx.card("t02m2").click()'); await sleep(300); await run('fx.toggle("t02m1")');
  await until('!fx.frame("t02m1") && fx.closed.length >= 1', 'the fold');
  await run('fx.toggle("t02m1")');
  await until('fx.shown("t02m1")', 'the older message again');
  await loaded('t02m1', 1);
  assert.equal(await run('fx.reads().filter(id => id === "t02m1").length'), 1, 'folding and unfolding does not read again');
  assert.equal(network.length, 4, 'nor fetch its picture again');
  pass('expanding the older message reads and loads it once; folding cancels its opening and unfolding fetches nothing again');

  // Narrow: the sender's own responsive rules stack the columns and nothing is cut off.
  await mount({ width: 420 });
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3")', 'the narrow receipt');
  await loaded('t02m3', 3);
  await sleep(400);
  layout = await run('fx.layout("t02m3")');
  assert.ok(layout.width < 420, 'narrow frame ' + layout.width);
  assert.ok(layout.overflow <= 0, 'no horizontal cutoff: ' + layout.overflow);
  for (const image of layout.images) assert.ok(image.left >= 0 && image.right <= layout.width, 'picture inside: ' + JSON.stringify(image));
  assert.ok(layout.stack[1] > layout.stack[0], 'columns stack');
  assert.ok(layout.content <= layout.height + 1, 'no scroller of its own');
  pass('narrow: ' + layout.width + 'px frame, columns stacked, all pictures inside, no overflow or inner scroll');
  await shot('receipt-narrow', 't02m3');

  // The reader is the one scroller: the wheel over the message scrolls the letter.
  const before = await run('fx.letter()');
  const over = await run('(()=>{const r=fx.frame("t02m3").getBoundingClientRect(),l=document.querySelector(".jv-mail-letter").getBoundingClientRect();return{x:Math.round(r.left+40),y:Math.round(Math.max(r.top,l.top)+40)}})()');
  window.webContents.sendInputEvent({ type: 'mouseMove', ...over });
  window.webContents.sendInputEvent({ type: 'mouseWheel', ...over, deltaX: 0, deltaY: -200, canScroll: true });
  await sleep(700);
  const after = await run('fx.letter()');
  assert.ok(before.scrollHeight > before.height && after.scrollTop > before.scrollTop, JSON.stringify([before, after]));
  pass('the wheel over the message scrolls the letter (' + before.scrollTop + ' → ' + after.scrollTop + ')');

  // Escape inside the message closes the conversation, as on the letter.
  await run('fx.frame("t02m3").contentDocument.querySelector("a.button").focus()');
  await key('Escape');
  await until('!fx.openRow()', 'Escape closes the row');
  pass('Escape pressed inside the message closes the conversation');

  // Failed pictures take only the room of their alt text; the text and the link stay.
  await mount({ width: 420, offline: true });
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3")', 'the offline receipt');
  await until('fx.notes("t02m3").includes("3 pictures could not be loaded.")', 'the failure note');
  layout = await run('fx.layout("t02m3")');
  assert.ok(layout.images.every(i => !i.loaded && i.height <= 40), JSON.stringify(layout.images));
  assert.ok(layout.overflow <= 0 && layout.content <= layout.height + 1);
  await run('fx.frame("t02m3").contentDocument.querySelector("a.button").click()');
  assert.deepEqual(await run('fx.opened'), [download]);
  pass('unreachable pictures: compact alt text, a note says 3 could not be loaded, no overflow, the download link still opens');
  await shot('receipt-offline', 't02m3');

  // A long newsletter keeps every picture: sixty stories, a photo over 4 MB, three gone and a tracking pixel.
  await mount({ width: 1440, override: { t02m3: newsletter } });
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3")', 'the newsletter');
  await loaded('t02m3', 58);
  await until('fx.notes("t02m3").includes("3 pictures could not be loaded.")', 'the three gone pictures');
  await sleep(500);
  layout = await run('fx.layout("t02m3")');
  assert.equal(layout.images.length, 62);
  assert.equal(network.length, 62, 'every picture was asked for, once');
  assert.ok(peak <= 4, 'at most four at a time: ' + peak);
  assert.ok(bare());
  assert.equal(layout.images.find(i => i.alt === 'The big photo').natural, 1600);
  for (const n of [11, 31]) assert.ok(layout.images.find(i => i.alt === 'Story picture ' + n).height <= 40, 'compact');
  assert.equal(layout.images[50].height, 0, 'a gone picture without alt text takes no room');
  assert.ok(layout.overflow <= 0 && layout.content <= layout.height + 1, JSON.stringify([layout.overflow, layout.content, layout.height]));
  pass('a long newsletter shows all 58 pictures that exist (one of ' + Math.round(large.length / 1024 / 1024) + ' MB), 4 at a time; 3 gone ones are compact and said');
  await shot('newsletter', 't02m3');

  // Obsolete work is cancelled: twelve pictures that never finish, four in flight and eight waiting.
  const cancels = async (label, subject, id, leave) => {
    await mount({ width: 1440, override: { t02m3: '<p>Latest</p>', [id]: slow(label) } });
    await run('fx.open(' + JSON.stringify(subject) + ')');
    if (id === 't02m1') { await until('fx.shown("t02m3")', 'the latest message'); await run('fx.toggle("t02m1")'); }
    await soon(() => waiting.size === 4, label + ': four in flight');
    await run(leave);
    await soon(() => waiting.size === 0, label + ': the four in flight are cancelled');
    await sleep(600);
    assert.equal(network.length, 4, label + ': none of the eight waiting ones starts');
  };
  await cancels('fold', 'Quarterly planning notes', 't02m1', '(fx.card("t02m2").click(), new Promise(r => setTimeout(r, 300)).then(() => fx.toggle("t02m1")))');
  await cancels('other-conversation', 'Team offsite poll', 't12m1', 'fx.open("Visit on Thursday")');
  await cancels('leave-mail', 'Team offsite poll', 't12m1', 'fx.leave()');
  await cancels('account', 'Team offsite poll', 't12m1', 'fx.switchAccount()');
  pass('folding, opening another conversation, leaving Mail and changing account each cancel the 4 in flight and the 8 waiting pictures');

  // Plain, inline (CID) picture, unsupported service, partial and unreadable bodies, and a hostile page.
  await run('fx.mount({ controls: { gap: new Map([["t08:1", { status: "partial", parts: [{ part: "text", reason: "incomplete" }] }], ["t05:0", { status: "unavailable", parts: [{ part: "text", reason: "invalid" }] }]]) } })');
  await until('fx.rows() > 10', 'the list again');
  network.length = 0;
  await run('fx.open("Visit on Thursday")');
  await until('fx.reads().includes("t01m1")', 'the plain read');
  await sleep(300);
  assert.equal(await run('fx.frame("t01m1")'), null);
  assert.match(await run('fx.plain("t01m1")'), /move the visit/);
  await run('fx.open("Photos from the terrace")');
  await until('fx.shown("t07m1")', 'the inline picture');
  await loaded('t07m1', 1);
  assert.equal(network.length, 0, 'inline pictures need no fetch');
  await run('fx.open("Your order has shipped")');
  await until('fx.reads().includes("t03m1")', 'the unsupported read');
  await sleep(300);
  assert.equal(await run('fx.frame("t03m1")'), null);
  assert.match(await run('fx.plain("t03m1")'), /has shipped/);
  assert.match((await run('fx.notes("t03m1")')).join(), /remote items? not loaded/);
  assert.doesNotMatch((await run('fx.notes("t03m1")')).join(), /sender|read this/);
  await run('fx.open("Contract draft")');
  await until('fx.shown("t08m2")', 'the partial message');
  assert.match((await run('fx.notes("t08m2")')).join(), /Only part of this message/);
  await run('fx.open("Invoice for March")');
  await until('fx.notes("t05m1").join().includes("could not be read")', 'the unreadable message');
  await sleep(300);
  assert.ok(!(await run('fx.reads()')).includes('t05m1'), 'an unreadable body is not requested');
  pass('plain stays plain, an inline picture needs no fetch, an unsupported service keeps the current view with no claim about the sender, partial keeps its notice, unreadable is not read');
  await run('fx.open("Weekend letter")');
  await until('fx.shown("t04m1")', 'the hostile page');
  await sleep(800);
  const hostileDoc = 'fx.frame("t04m1").contentDocument';
  assert.equal(await run('window.__ran ?? null'), null);
  assert.deepEqual(await run('[' + hostileDoc + '.querySelectorAll("script,form,input,iframe,link").length, ' + hostileDoc + '.querySelectorAll("img[src], a[href], table[background]").length, ' + hostileDoc + '.body.innerText.includes("Inside a form")]'), [0, 0, true]);
  assert.equal(network.length, 0);
  pass('a hostile page runs no script, keeps no form, frame, stylesheet, remote source or script link, and requests nothing');

  // A fixed-width page without responsive rules is scaled to fit instead of being cut off.
  await mount({ width: 420 });
  await run('fx.open("Parking permit")');
  await until('fx.shown("t10m1")', 'the fixed page');
  await sleep(300);
  layout = await run('fx.layout("t10m1")');
  assert.ok(Number(layout.zoom) > 0.3 && Number(layout.zoom) < 1 && layout.overflow <= 0 && layout.content <= layout.height + 1, JSON.stringify(layout));
  pass('a fixed 700px page is scaled to ' + Number(layout.zoom).toFixed(2) + ' on a narrow reader');

  // Every state of a sender that forces all elements visible; no style text, and its styles still apply.
  const styled = {}, wanted = { text: ['Your receipt', 'Total 188.00'], styles: 0, note: 'rgb(51, 102, 153)' };
  for (const [name, page] of Object.entries(forcing)) {
    styled[name] = { raw: await run('fx.raw(' + JSON.stringify(page) + ')') };
    await mount({ width: 1440, override: { t02m3: page } });
    const seen = async () => { await until('fx.shown("t02m3")', name); await sleep(400); return run('fx.code(fx.frame("t02m3").contentDocument)'); };
    await run('fx.open("Quarterly planning notes")');
    styled[name].fitted = await seen();
    await run('fx.resize(420)'); await sleep(700);
    styled[name].narrow = await seen();
    await run('fx.open("Weekend letter")');
    await until('fx.shown("t04m1")', 'another message');
    await run('fx.open("Quarterly planning notes")');
    styled[name].reopened = await seen();
  }
  assert.deepEqual(styled, Object.fromEntries(Object.keys(forcing).map(name => [name, { raw: wanted, fitted: wanted, narrow: wanted, reopened: wanted }])), JSON.stringify(styled));
  pass('a sender forcing every element visible shows no style text before fitting, fitted, narrow or reopened; its styles still apply');

  // A hidden window reads nothing until it is visible.
  await mount();
  await run('Object.defineProperty(document, "visibilityState", { configurable: true, get: () => window.__visibility ?? "visible" }), window.__visibility = "hidden"');
  await run('fx.open("Quarterly planning notes")');
  await sleep(700);
  assert.deepEqual([await run('fx.reads()'), network.length], [[], 0]);
  await run('window.__visibility = "visible", document.dispatchEvent(new Event("visibilitychange"))');
  await until('fx.shown("t02m3")', 'the read once visible');
  await run('delete document.visibilityState');
  pass('a hidden window reads no view and loads nothing until it is visible');

  // A late page never lands under another message or another account.
  await mount({ hold: ['t12m1'] });
  await run('fx.open("Team offsite poll")');
  await until('fx.held.length === 1', 'the held read');
  await run('fx.open("Visit on Thursday")');
  await until('fx.plain("t01m1")', 'another message');
  await run('fx.held.splice(0).forEach(release => release())');
  await sleep(500);
  assert.equal(await run('document.querySelectorAll("iframe").length'), 0);
  await mount({ hold: ['t12m1'] });
  await run('fx.open("Team offsite poll")');
  await until('fx.held.length === 1', 'the held read before the switch');
  await run('fx.switchAccount()');
  await sleep(200);
  await run('fx.held.splice(0).forEach(release => release())');
  await sleep(500);
  assert.equal(await run('document.querySelectorAll("iframe").length'), 0);
  pass('a late page is dropped after another message is opened and after the account changes');

  // While its page is on the way a formatted message shows the loading outline, never its text first and then the page.
  await mount({ hold: ['t02m3'] });
  await run('fx.watch()');
  await run('fx.open("Quarterly planning notes")');
  await until('fx.held.length === 1 && fx.loading("t02m3")', 'the loading outline');
  await sleep(600);
  assert.equal(await run('fx.frames()'), 0);
  assert.doesNotMatch(await run('fx.text("t02m3")'), /Provisional|brand/);
  const outline = await run('fx.slot()');
  await shot('loading', 't02m3');
  await run('fx.held.splice(0).forEach(release => release())');
  await until('fx.shown("t02m3")', 'the page after the wait');
  await loaded('t02m3', 3);
  await sleep(700);
  const full = await run('fx.slot()');
  assert.deepEqual([await run('fx.loading("t02m3")'), await run('fx.flashed()'), full > outline], [false, false, true], outline + ' → ' + full);
  // A live resize refits the same frame.
  for (const [width, stacked] of [[420, true], [1180, false]]) {
    await run('fx.resize(' + width + ')'); await sleep(700);
    layout = await run('fx.layout("t02m3")');
    assert.ok(layout.overflow <= 0 && layout.content <= layout.height + 1 && (layout.stack[1] > layout.stack[0]) === stacked, width + ' ' + JSON.stringify(layout));
  }
  await run('fx.toggle("t02m1")');
  await until('fx.shown("t02m1")', 'the older formatted message');
  await run('fx.card("t02m2").click()'); await sleep(300); await run('fx.toggle("t02m1")');
  await until('!fx.frame("t02m1")', 'the fold');
  await run('fx.toggle("t02m1")');
  await until('fx.shown("t02m1")', 'the older message unfolded');
  assert.equal(await run('fx.flashed()'), false);
  pass('a held page shows the loading outline and no text, then the page; the row grows ' + outline + ' → ' + full + 'px; resizing and expand/collapse never show the text');

  // A page that never comes, or a frame that never reports, gives the text after a while; a late page does not replace it.
  await mount({ hold: ['t02m3'] });
  await run('fx.open("Quarterly planning notes")');
  await until('fx.loading("t02m3")', 'the outline of the slow page');
  let since = Date.now();
  await until('fx.plain("t02m3")', 'the text after the wait', 300);
  const slowFor = Date.now() - since;
  assert.ok(slowFor > 8000, 'waited ' + slowFor);
  assert.match(await run('fx.plain("t02m3")'), /Provisional t02m3/);
  await run('fx.held.splice(0).forEach(release => release())');
  await sleep(700);
  assert.deepEqual([await run('fx.frames()'), await run('fx.loading("t02m3")')], [0, false]);
  await run('fx.open("Visit on Thursday")');
  await until('fx.plain("t01m1")', 'another conversation');
  await run('fx.watch()');
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3")', 'the kept page on the next opening');
  assert.equal(await run('fx.flashed()'), false);
  await mount();
  await run('fx.deaf(true)');
  await run('fx.open("Quarterly planning notes")');
  await until('fx.loading("t02m3")', 'the outline while the frame stays silent');
  await until('fx.plain("t02m3")', 'the text when the frame never loads', 300);
  assert.deepEqual([await run('fx.frames()'), await run('fx.loading("t02m3")')], [0, false]);
  await run('fx.deaf(false)');
  await mount();
  await run('fx.fail("mailPresentation", 503)');
  since = Date.now();
  await run('fx.open("Quarterly planning notes")');
  await until('fx.plain("t02m3")', 'the text when the page fails');
  assert.ok(Date.now() - since < 4000, 'a failed read falls back at once');
  assert.deepEqual([await run('fx.frames()'), await run('fx.loading("t02m3")')], [0, false]);
  pass('a slow page or silent frame falls back to the text after ' + Math.round(slowFor / 1000) + ' s with no later swap; a failed read falls back at once');

  // Another conversation opened while one is loading keeps only its own page.
  await mount({ hold: ['t02m3'] });
  await run('fx.open("Quarterly planning notes")');
  await until('fx.loading("t02m3")', 'the held page');
  await run('fx.watch()');
  await run('fx.open("Weekend letter")');
  await until('fx.shown("t04m1")', 'the other page');
  await run('fx.held.splice(0).forEach(release => release())');
  await sleep(600);
  assert.deepEqual([await run('fx.frames()'), await run('fx.flashed()')], [1, false]);
  assert.match(await run('fx.frame("t04m1").contentDocument.body.innerText'), /Offer/);
  pass('switching while loading shows only the new conversation, with no text flash');

  // A sender's unbroken line of spaces, meant to hold a phone app's width, no longer shrinks the whole message.
  await mount({ width: 1440, override: { t02m3: telco } });
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3")', 'the telco letter');
  await loaded('t02m3', 3);
  const widths = [];
  for (const width of [1440, 900, 620, 420]) {
    await run('fx.resize(' + width + ')'); await sleep(700);
    const m = await run('fx.main("t02m3")');
    assert.ok(m.zoom === '' && m.over <= 0 && m.width >= Math.min(640, m.frame - 30), width + ' ' + JSON.stringify(m));
    widths.push(m.width + '/' + m.frame);
  }
  pass('a long multicolumn letter fills its reader at full size, main/frame ' + widths.join(', '));
  await shot('telco-narrow', 't02m3');

  const pixel = async (x, y) => { const [b, g, r] = (await window.webContents.capturePage({ x: Math.round(x), y: Math.round(y), width: 1, height: 1 })).toBitmap(); return 'rgb(' + [r, g, b].join(', ') + ')'; };
  const look = async () => {
    await run('fx.frame("t02m3").scrollIntoView({ block: "start" })');
    await sleep(300);
    const seen = await run('fx.look("t02m3")'), [left, top, right, bottom] = seen.box;
    seen.paper = [await pixel(left + 6, top + 6), await pixel(right - 6, top + 6), await pixel(left + 6, bottom - 6)];
    delete seen.box;
    return seen;
  };
  // Painted pixels in the frame's corners and computed text colours, wide, narrow and wide again.
  const ink = 'rgb(31, 31, 31)', white = 'rgb(255, 255, 255)', blue = 'rgb(0, 0, 238)', navy = 'rgb(16, 42, 67)', tint = 'rgb(255, 244, 229)';
  const on = (colour, behind) => colour + ' on ' + behind;
  const expected = {
    white: [navy, { a: on(white, navy), b: on('rgb(159, 211, 199)', navy) }],
    uncoloured: [navy, { a: on(white, navy), link: on(white, navy), own: on('rgb(242, 165, 65)', navy), card: on(ink, white), cardlink: on(blue, white) }],
    margins: [navy, { a: on(white, navy) }],
    tinted: [tint, { a: on(ink, tint) }],
    root: [navy, { a: on(white, navy), b: on('rgb(255, 232, 176)', navy) }],
    ordinary: [white, { a: on(ink, 'canvas'), link: on(blue, 'canvas') }],
    narrow: [white, { a: on(ink, 'canvas') }, [navy, { a: on(white, navy) }]],
  };
  const heights = [];
  for (const [name, [paper, text, narrowed = [paper, text]]] of Object.entries(expected)) {
    await mount({ width: 1440, override: { t02m3: colourMail[name] } });
    await run('fx.open("Quarterly planning notes")');
    await until('fx.shown("t02m3")', name);
    for (const [width, want] of [[1440, [paper, text]], [420, narrowed], [1440, [paper, text]]]) {
      await run('fx.resize(' + width + ')'); await sleep(700);
      const seen = await look();
      assert.deepEqual([seen.under, seen.paper, seen.text], [want[0], [want[0], want[0], want[0]], want[1]], name + ' at ' + width + ' ' + JSON.stringify(seen));
      assert.equal(seen.zoom, '', name);
      if (width === 1440) heights.push(seen.height);
    }
  }
  assert.ok(heights.every((height, i) => i % 2 === 0 || height === heights[i - 1]), 'a resize and back changes no height: ' + heights);
  pass('sender colours paint the whole frame wide and narrow, uncoloured text and links turn white only on a dark page, cards and ordinary mail keep dark ink; heights ' + heights.filter((_, i) => !(i % 2)).join(', '));

  // The same message again after another one: the same colours and size, read once, with no text in between.
  await mount({ width: 1440, override: { t02m3: colourMail.uncoloured } });
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3")', 'the dark message');
  await sleep(700);
  const first = await look();
  await run('fx.open("Weekend letter")');
  await until('fx.shown("t04m1")', 'another message');
  await run('fx.watch()');
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3")', 'the dark message again');
  await sleep(700);
  assert.deepEqual([await look(), await run('fx.flashed()'), (await run('fx.reads()')).filter(id => id === 't02m3').length], [first, false, 1]);
  pass('the same message opened again is the same size and colours, read once, with no text flash');

  // The service's own output, when given: the same journeys on what the backend really serves.
  const artifact = process.env.MAIL_RECEIPT;
  if (artifact) {
    const page = fs.readFileSync(artifact, 'utf8');
    const expected = [...page.matchAll(/data-jarvis-src="([^"]+)"/g)].map(m => m[1].replaceAll('&amp;', '&')).sort();
    const link = page.match(/<a class="button"[^>]*href="([^"]+)"/)[1].replaceAll('&amp;', '&');
    assert.equal(expected.length, 3, 'three hosted pictures');
    for (const width of [1440, 420]) {
      await mount({ width, override: { t02m3: page } });
      await sleep(400);
      assert.deepEqual([await run('fx.reads()'), await run('fx.pictureCalls'), network], [[], [], []], 'the list loads nothing');
      await run('fx.open("Quarterly planning notes")');
      await until('fx.shown("t02m3")', 'the service receipt at ' + width);
      await loaded('t02m3', 3);
      await sleep(500);
      assert.deepEqual(await run('fx.reads()'), ['t02m3']);
      assert.deepEqual(network.map(r => r.url).sort(), expected, 'its three pictures, once, and nothing for the collapsed siblings');
      assert.ok(bare());
      assert.deepEqual(await run('fx.opened'), [], 'no link without a tap');
      layout = await run('fx.layout("t02m3")');
      assert.ok(layout.overflow <= 0 && layout.content <= layout.height + 1, JSON.stringify(layout));
      for (const image of layout.images) assert.ok(image.left >= 0 && image.right <= layout.width && image.width > 0, JSON.stringify(image));
      assert.doesNotMatch(await run('fx.frame("t02m3").contentDocument.body.innerText'), /Your receipt from/, 'the hidden preheader stays hidden');
      if (width === 1440) {
        for (const table of layout.tables) assert.ok(table.width === 700 && Math.abs(table.left - (layout.width - table.right)) <= 2, JSON.stringify(table));
        assert.deepEqual([layout.images[1].width, layout.images[2].width], [700, 120]);
      }
      await tap(await run('fx.at("t02m3", "a.button")'));
      await until('fx.opened.length === 1', 'the service download link');
      assert.deepEqual(await run('fx.opened'), [link]);
      pass('service output at ' + layout.width + 'px: three pictures on opening, none before, nothing cut off, no inner scroll, the receipt link opens on a tap only');
      await shot('service-' + (width === 1440 ? 'wide' : 'narrow'), 't02m3');
    }
  }

  // The service's sizing and receipt samples for #2944, when given: sizes, spacer, button and colours, wide and narrow, on each opening.
  const sizing = process.env.MAIL_SIZING;
  if (sizing) {
    const samples = [
      // Narrow, the receipt's white card fills the width, so the corners show it rather than the page.
      ['sizing-sanitized.html', 'rgb(244, 244, 244)', {}, ['logo.png', 'banner.png?v=2', 'seal.png'].map(n => 'https://images.example.org/' + n),
        { 1440: [[400, 80], [400, 30], [600, 1], [500, 143], [400, 133]], 420: [[302, 60], [302, 23], [302, 1], [302, 86], [302, 101]] },
        [['.card td', 'rgb(34, 34, 34)', 'rgba(0, 0, 0, 0)']]],
      ['ios-receipt-sanitized.html', 'rgb(246, 249, 252)', { 420: 'rgb(255, 255, 255)' }, ['badge.png', 'banner.png', 'logo.png'].map(n => 'https://images.example.test/' + n),
        { 1440: [[186, 62], [700, 160], [120, 30]], 420: [[91, 30], [326, 75], [120, 30]] },
        [['a.button', 'rgb(255, 255, 255)', 'rgb(99, 91, 255)'], ['.amount', 'rgb(26, 31, 54)', 'rgba(0, 0, 0, 0)'], ['.footer-text', 'rgb(135, 146, 162)', 'rgba(0, 0, 0, 0)']]],
    ];
    for (const [file, paper, corners, pictures, sizes, colours] of samples) {
      const page = fs.readFileSync(path.join(sizing, file), 'utf8');
      for (const width of [1440, 420]) {
        await mount({ width, override: { t02m3: page } });
        await sleep(400);
        assert.deepEqual([await run('fx.reads()'), network], [[], []], 'the list loads nothing');
        const seen = async () => {
          await run('fx.open("Quarterly planning notes")');
          await until('fx.shown("t02m3") && fx.sample("t02m3").images.every(i => i[2])', file + ' at ' + width, 600);
          await sleep(500);
          await run('fx.frame("t02m3").scrollIntoView({ block: "start" })');
          await sleep(300);
          const result = await run('fx.sample("t02m3")'), [left, top, right] = result.box;
          result.paper = [result.under, await pixel(left + 6, top + 6), await pixel(right - 6, top + 6)];
          delete result.box;
          return result;
        };
        const first = await seen();
        assert.deepEqual(network.map(r => r.url).sort(), [...pictures].sort(), 'its pictures once, on opening');
        assert.ok(bare());
        assert.deepEqual(first.paper, [paper, corners[width] ?? paper, corners[width] ?? paper], file);
        assert.deepEqual(first.images.map(i => i.slice(0, 2)), sizes[width], file + ' at ' + width);
        assert.deepEqual(first.colours, colours, file);
        assert.ok(first.over <= 0 && first.zoom === '' && first.fits, file + ' at ' + width + ' ' + JSON.stringify(first));
        if (first.columns.length) assert.equal(new Set(first.columns).size, width === 1440 ? 1 : 3, 'columns ' + first.columns);
        await run('fx.open("Weekend letter")');
        await until('fx.shown("t04m1")', 'another message');
        await run('fx.watch()');
        assert.deepEqual(await seen(), first, file + ' opened again');
        assert.deepEqual([await run('fx.flashed()'), (await run('fx.reads()')).filter(id => id === 't02m3').length, network.length], [false, 1, 3]);
        pass(file + ' at ' + first.frame + 'px: pictures ' + first.images.map(i => i[0] + '×' + i[1]).join(', ') + ', sender colours, nothing zoomed or cut; identical when opened again');
        await shot(file.replace('.html', '-' + width), 't02m3');
      }
    }
  }

  const outside = requests.filter(url => !url.startsWith(origin + '/') && !url.startsWith('ws://127.0.0.1:') && !url.startsWith(pictureOrigin));
  assert.deepEqual(outside, []);
  assert.ok(blocked.every(url => url.startsWith(pictureOrigin)), 'only pictures of closed messages were cancelled: ' + blocked.filter(url => !url.startsWith(pictureOrigin)));
  pass('the window made ' + requests.length + ' requests, only to the test page and the app’s own picture address');
  console.log('\n' + passed.length + ' checks passed');
  clearTimeout(deadline);
  server.closeAllConnections();
  server.close();
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
