// Run with Electron while the Vite dev server is listening (npx vite --port 5178, or a free port named in MAIL_PORT).
// The formatted message view through the real Mail page, the synthetic Mail service, the window's own frame guard, request filter and
// content policy, and the shipped picture fetcher on a synthetic network. Every name, address and picture is made up; nothing reaches
// a remote host. Set MAIL_SHOTS to a folder to write screenshots, and MAIL_RECEIPT to an HTML file the service produced to check it too.
const { app, BrowserWindow, ipcMain, nativeImage, nativeTheme } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { pathToFileURL } = require('node:url');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mail-html-'));
app.setPath('userData', data);
app.disableHardwareAcceleration();
const root = path.join(__dirname, '..');
const origin = 'http://127.0.0.1:' + (process.env.MAIL_PORT || 5178);
const shots = process.env.MAIL_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const deadline = setTimeout(() => { console.error('Formatted mail check timed out'); app.exit(1); }, 240000);
// The picture channel as the app's preload exposes it, and a switch for the synthetic network.
const preload = path.join(data, 'preload.cjs');
fs.writeFileSync(preload, "const { contextBridge, ipcRenderer } = require('electron');\n" +
  "contextBridge.exposeInMainWorld('checkBridge', { mailPicture: url => ipcRenderer.invoke('owner:mail-picture', url), offline: value => ipcRenderer.invoke('check:offline', value) });\n");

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

const setup = `(async (pages) => {
  const { React: R, createRoot } = window.testRenderer;
  for (const sheet of ['tokens', 'components', 'polish', 'library']) await import('/src/design/' + sheet + '.css');
  const { MailView } = await import('/src/mail/MailView.tsx');
  const { mailRuntime, resetMailRuntime } = await import('/src/mail/runtime.ts');
  const opened = [], pictureCalls = [], held = [];
  const state = { hold: new Set(), account: 'acct', width: 1180, generation: 0 };
  window.jarvisWindow = {
    openWebLink: url => { opened.push(url); return Promise.resolve(true); }, mailSelect: () => Promise.resolve(),
    mailPicture: url => { pictureCalls.push(url); return window.checkBridge.mailPicture(url); },
  };
  let reactRoot, rerender;
  function Page() {
    const [, bump] = R.useState(0);
    rerender = () => bump(n => n + 1);
    return R.createElement('div', { className: 'jv', style: { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--page)' } },
      R.createElement('div', { className: 'desktop-page-content', style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', width: state.width } }, R.createElement(MailView, { account: state.account, key: state.account })));
  }
  const q = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const card = id => q('.jv-mail-msg[data-message="' + id + '"]');
  const frame = id => card(id)?.querySelector('iframe.jv-mail-frame') ?? null;
  window.fx = {
    opened, pictureCalls, state, held, card, frame,
    async mount({ width = 1180, offline = false, controls = {}, hold = [], override = {} } = {}) {
      document.documentElement.dataset.motion = 'reduced';
      document.documentElement.setAttribute('data-theme', 'dark');
      reactRoot?.unmount(); document.body.replaceChildren();
      resetMailRuntime(null);
      const runtime = mailRuntime(), fixture = runtime.fixture;
      for (const [id, html] of Object.entries({ ...pages, ...override })) fixture.controls.presentations.set(id, html);
      Object.assign(fixture.controls, controls);
      const transport = fixture.transport;
      fixture.transport = async (operation, input) => {
        if (operation === 'mailPresentation' && state.hold.has(input.messageId)) await new Promise(release => held.push(release));
        return transport(operation, input);
      };
      await window.checkBridge.offline(offline);
      Object.assign(state, { width, account: 'acct', hold: new Set(hold) });
      opened.length = 0; pictureCalls.length = 0; held.length = 0;
      reactRoot = createRoot(document.body.appendChild(document.createElement('div')));
      reactRoot.render(R.createElement(Page, { key: ++state.generation }));
      await runtime.hub.refresh().catch(() => {});
    },
    switchAccount() { state.account = 'other'; rerender(); },
    reads: () => mailRuntime().fixture.controls.calls.filter(c => c.operation === 'mailPresentation').map(c => c.path.match(/messages\\/([\\w-]+)\\//)[1]),
    open(subject) { const row = all('.jv-mail-row').find(r => r.innerText.includes(subject)); if (!row) throw new Error('No row ' + subject); row.querySelector('.jv-mail-main, button').click(); },
    rows: () => all('.jv-mail-row').length,
    toggle(id) { card(id).scrollIntoView({ block: 'start' }); card(id).querySelector('.jv-mail-msghead').click(); },
    shown: id => !!frame(id) && !frame(id).classList.contains('is-loading'),
    plain: id => card(id)?.querySelector('.jv-mail-body')?.innerText ?? null,
    notes: id => [...(card(id)?.querySelectorAll('.jv-mail-note') ?? [])].map(n => n.innerText),
    layout(id) {
      const f = frame(id), doc = f.contentDocument, width = f.clientWidth;
      const images = [...doc.images].map(img => { const r = img.getBoundingClientRect(); return { alt: img.alt, src: img.getAttribute('src')?.slice(0, 10) ?? null, width: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right) }; });
      const tables = [...doc.querySelectorAll('table.container')].map(t => { const r = t.getBoundingClientRect(); return { left: Math.round(r.left), width: Math.round(r.width), right: Math.round(r.right) }; });
      const stack = [...doc.querySelectorAll('.stack')].map(td => Math.round(td.getBoundingClientRect().top));
      const title = doc.querySelector('.title');
      return { width, height: f.clientHeight, content: doc.documentElement.scrollHeight, overflow: doc.documentElement.scrollWidth - width, zoom: doc.body.style.zoom, images, tables, stack, title: title && getComputedStyle(title).color, sandbox: f.getAttribute('sandbox'), bridge: typeof f.contentWindow.jarvisWindow };
    },
    at(id, selector) { const f = frame(id), el = f.contentDocument.querySelector(selector); el.scrollIntoView?.({ block: 'center' }); const a = el.getBoundingClientRect(), r = f.getBoundingClientRect(), z = parseFloat(el.ownerDocument.body.style.zoom || '1'); return { x: Math.round(r.left + a.left + a.width / 2), y: Math.round(r.top + a.top + a.height / 2), z }; },
    letter: () => { const l = q('.jv-mail-letter'); return { scrollTop: l.scrollTop, scrollHeight: l.scrollHeight, height: l.clientHeight }; },
    openRow: () => !!q('.jv-mail-row.is-open'),
  };
})`;

void app.whenReady().then(async () => {
  nativeTheme.themeSource = 'dark';
  const { allowsRequest, guardOwnerFrames } = await import(pathToFileURL(path.join(root, 'electron/artifact-guard.mjs')).href);
  const { createMailPictures } = await import(pathToFileURL(path.join(root, 'electron/mail-pictures.mjs')).href);
  // The network the fetcher sees: each request it would make is recorded with its headers and answered here.
  const network = [];
  let offline = false;
  const drawn = (width, height, colour) => nativeImage.createFromBitmap(Buffer.alloc(width * height * 4, Buffer.from([...colour, 255])), { width, height }).toPNG();
  const served = { 'logo.png': drawn(240, 80, [79, 50, 22]), 'banner.png': drawn(1400, 320, [83, 122, 11]), 'beans.png': drawn(400, 400, [33, 74, 122]), 'older.png': drawn(160, 160, [85, 85, 85]), 'badge.png': drawn(240, 60, [120, 90, 60]) };
  const picture = createMailPictures({
    lookup: (host, options, done) => done(null, [{ address: '203.0.113.9', family: 4 }]),
    request: (url, options, respond) => {
      const outgoing = new PassThrough();
      outgoing.end = () => options.lookup(url.hostname, { all: true }, () => {
        network.push({ url: url.href, headers: options.headers });
        const bytes = offline ? null : served[url.pathname.split('/').pop()];
        if (!bytes) return outgoing.emit('error', new Error('offline'));
        const response = new PassThrough();
        response.statusCode = 200; response.headers = {}; response.end(bytes);
        respond(response);
      });
      return outgoing;
    },
  });
  ipcMain.handle('owner:mail-picture', (event, url) => picture(url));
  ipcMain.handle('check:offline', (event, value) => { offline = value; });
  const policy = fs.readFileSync(path.join(root, 'index.html'), 'utf8').match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)[1];
  const window = new BrowserWindow({ show: false, width: 1180, height: 760, useContentSize: true, webPreferences: { preload, offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  const requests = [], blocked = [];
  window.webContents.session.webRequest.onBeforeRequest((details, done) => {
    requests.push(details.url);
    const cancel = !allowsRequest(details.url, { artifacts: { has: () => false }, development: true }) && !details.url.startsWith('data:');
    if (cancel) blocked.push(details.url);
    done({ cancel });
  });
  guardOwnerFrames(window.webContents);
  const errors = [];
  window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  const run = code => window.webContents.executeJavaScript('(async()=>{try{return await (' + code + ')}catch(e){throw new Error(e&&e.message||String(e))}})()')
    .catch(error => { error.message += '\n  while running: ' + code.slice(0, 200); throw error; });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const until = async (expression, what) => {
    for (let i = 0; i < 200; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
    throw new Error('Timed out: ' + what + '\n' + (await run('document.body.innerText')).slice(0, 800));
  };
  // With screenshots on, the whole message is shown: a tall window with the reader fitted to it.
  const shot = async (name, id) => {
    if (!shots) return;
    const [width] = window.getContentSize();
    window.setContentSize(width, 1500);
    await run('document.querySelector(".jv-mail-fit").click()');
    await sleep(600);
    await run('fx.frame("' + id + '").scrollIntoView({ block: "start" })');
    await sleep(400);
    fs.writeFileSync(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG());
    await run('document.querySelector(".jv-mail-fit").click()');
    window.setContentSize(width, 860);
    await sleep(600);
  };
  const key = async (keyCode) => { window.webContents.sendInputEvent({ type: 'keyDown', keyCode }); window.webContents.sendInputEvent({ type: 'char', keyCode }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode }); await sleep(200); };
  const passed = [];
  const pass = text => { passed.push(text); console.log('ok  ' + text); };

  await window.loadURL(origin + '/scripts/check-hooks.html');
  await run('(()=>{const m=document.createElement("meta");m.httpEquiv="Content-Security-Policy";m.content=' + JSON.stringify(policy) + ';document.head.appendChild(m)})()');
  await window.webContents.executeJavaScript(setup + '(' + JSON.stringify({ t02m3: receipt, t02m1: older, t02m2: null, t01m1: null, t07m1: inline, t04m1: hostile, t10m1: fixedWidth, t12m1: '<p>Late page</p>', t08m2: '<p><b>Part</b> of the contract note.</p>' }) + ')');

  // The list asks for nothing; opening a conversation reads only its open message, and its pictures.
  window.setContentSize(1440, 860);
  await run('fx.mount({ width: 1440 })');
  await until('fx.rows() > 10', 'the list');
  await sleep(400);
  assert.deepEqual([await run('fx.reads()'), await run('fx.pictureCalls.length')], [[], 0]);
  pass('the list with ' + await run('fx.rows()') + ' rows reads no formatted view and fetches no picture');
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3")', 'the receipt frame');
  await until('fx.layout("t02m3").images.every(i => i.src === "data:image")', 'the receipt pictures');
  await sleep(400);
  assert.deepEqual(await run('fx.reads()'), ['t02m3']);
  assert.deepEqual((await run('fx.pictureCalls')).sort(), [remote + 'banner.png', remote + 'beans.png', remote + 'logo.png']);
  assert.equal(await run('fx.plain("t02m3")'), null, 'the plain view gives way');
  assert.deepEqual(await run('fx.notes("t02m3")'), []);
  let layout = await run('fx.layout("t02m3")');
  assert.deepEqual([layout.sandbox, layout.bridge], ['allow-same-origin', 'undefined']);
  assert.ok(layout.width >= 700, 'wide reader: ' + layout.width);
  assert.equal(layout.overflow, 0); assert.equal(layout.zoom, '');
  assert.ok(layout.content <= layout.height + 1, 'no scroller of its own: ' + JSON.stringify([layout.content, layout.height]));
  for (const table of layout.tables) assert.ok(table.width === 700 && Math.abs(table.left - (layout.width - table.right)) <= 2, 'a centred 700 table: ' + JSON.stringify(table));
  assert.equal(layout.images[0].width, 120); assert.equal(layout.images[1].width, 700);
  assert.equal(layout.stack[0], layout.stack[1], 'side by side on a wide reader');
  assert.equal(layout.title, 'rgb(22, 50, 79)', 'the dark app theme does not turn the sender’s text white on white');
  assert.match(await run('fx.frame("t02m3").contentDocument.body.innerText'), /Your receipt[\s\S]*188\.00[\s\S]*Download receipt/);
  assert.doesNotMatch(await run('fx.frame("t02m3").contentDocument.body.innerText'), /preview text/, 'the hidden preheader stays hidden');
  pass('wide: ' + layout.width + 'px frame, four centred 700px tables, 120px and 700px pictures, no overflow, no inner scroll, 1 read, 3 picture fetches, sibling untouched');
  await shot('receipt-wide', 't02m3');

  // A tapped download button opens once in the browser; nothing navigates or downloads by itself.
  const button = await run('fx.at("t02m3", "a.button")');
  await sleep(200);
  window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: button.x, y: button.y });
  window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: button.x, y: button.y });
  await until('fx.opened.length === 1', 'the download link');
  await sleep(300);
  assert.deepEqual(await run('fx.opened'), [download]);
  assert.equal(await run('fx.frame("t02m3").contentWindow.location.href'), 'about:srcdoc');
  pass('a real click on Download receipt opens exactly that link once; the frame does not navigate');

  // The collapsed sibling loads only when it is expanded, and nothing is read or fetched again.
  await run('fx.toggle("t02m1")');
  await until('fx.shown("t02m1") && fx.layout("t02m1").images[0].src === "data:image"', 'the older message');
  assert.deepEqual(await run('fx.reads()'), ['t02m3', 't02m1']);
  assert.equal(await run('fx.pictureCalls.length'), 4);
  await run('document.querySelector(".jv-mail-earlier").click()');
  await sleep(300);
  await run('document.querySelector(".jv-mail-earlier").click()');
  await sleep(300);
  await run('fx.card("t02m1").scrollIntoView()');
  await sleep(500);
  assert.equal(await run('fx.reads().filter(id => id === "t02m1").length'), 1, 'folding and unfolding does not read again');
  assert.equal(await run('fx.pictureCalls.length'), 4);
  pass('expanding the older message reads it and its picture once; folding and unfolding fetches nothing again');

  // Narrow: the sender's own responsive rules stack the columns and nothing is cut off.
  await run('fx.mount({ width: 420 })');
  await until('fx.rows() > 10', 'the narrow list');
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3") && fx.layout("t02m3").images.every(i => i.src === "data:image")', 'the narrow receipt');
  await sleep(400);
  layout = await run('fx.layout("t02m3")');
  assert.ok(layout.width < 420, 'narrow frame ' + layout.width);
  assert.ok(layout.overflow <= 0, 'no horizontal cutoff: ' + layout.overflow);
  for (const image of layout.images) assert.ok(image.left >= 0 && image.right <= layout.width, 'picture inside: ' + JSON.stringify(image));
  assert.ok(layout.stack[1] > layout.stack[0], 'columns stack');
  assert.ok(layout.content <= layout.height + 1, 'no scroller of its own');
  pass('narrow: ' + layout.width + 'px frame, columns stacked, all pictures inside, no overflow, no inner scroll');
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

  // Offline pictures: text, link and layout stay.
  await run('fx.mount({ width: 420, offline: true })');
  await until('fx.rows() > 10', 'the offline list');
  await run('fx.open("Quarterly planning notes")');
  await until('fx.shown("t02m3")', 'the offline receipt');
  await sleep(500);
  layout = await run('fx.layout("t02m3")');
  assert.deepEqual(layout.images.map(i => i.src), [null, null, null]);
  assert.ok(layout.overflow <= 0 && layout.content <= layout.height + 1);
  await run('fx.frame("t02m3").contentDocument.querySelector("a.button").click()');
  assert.deepEqual(await run('fx.opened'), [download]);
  pass('offline pictures: alt text stands in, no overflow, the download link still opens');
  await shot('receipt-offline', 't02m3');

  // Plain, inline (CID) picture, unsupported service, partial and unreadable bodies, and a hostile page.
  await run('fx.mount({ controls: { gap: new Map([["t08:1", { status: "partial", parts: [{ part: "text", reason: "incomplete" }] }], ["t05:0", { status: "unavailable", parts: [{ part: "text", reason: "invalid" }] }]]) } })');
  await until('fx.rows() > 10', 'the list again');
  await run('fx.open("Visit on Thursday")');
  await until('fx.reads().includes("t01m1")', 'the plain read');
  await sleep(300);
  assert.equal(await run('fx.frame("t01m1")'), null);
  assert.match(await run('fx.plain("t01m1")'), /move the visit/);
  await run('fx.open("Photos from the terrace")');
  await until('fx.shown("t07m1")', 'the inline picture');
  assert.equal((await run('fx.layout("t07m1")')).images[0].src, 'data:image');
  assert.equal(await run('fx.pictureCalls.length'), 0, 'inline pictures need no fetch');
  await run('fx.open("Your order has shipped")');
  await until('fx.reads().includes("t03m1")', 'the unsupported read');
  await sleep(300);
  assert.equal(await run('fx.frame("t03m1")'), null);
  assert.match(await run('fx.plain("t03m1")'), /has shipped/);
  assert.match((await run('fx.notes("t03m1")')).join(), /remote item.*blocked/);
  await run('fx.open("Contract draft")');
  await until('fx.shown("t08m2")', 'the partial message');
  assert.match((await run('fx.notes("t08m2")')).join(), /Only part of this message/);
  await run('fx.open("Invoice for March")');
  await until('fx.notes("t05m1").join().includes("could not be read")', 'the unreadable message');
  await sleep(300);
  assert.ok(!(await run('fx.reads()')).includes('t05m1'), 'an unreadable body is not requested');
  pass('plain stays plain, an inline picture needs no fetch, an unsupported service keeps the current view, partial keeps its notice, unreadable is not read');
  await run('fx.open("Weekend letter")');
  await until('fx.shown("t04m1")', 'the hostile page');
  await sleep(800);
  const hostileDoc = 'fx.frame("t04m1").contentDocument';
  assert.equal(await run('window.__ran ?? null'), null);
  assert.deepEqual(await run('[' + hostileDoc + '.querySelectorAll("script,form,input,iframe,link").length, ' + hostileDoc + '.querySelectorAll("img[src], a[href], table[background]").length, ' + hostileDoc + '.body.innerText.includes("Inside a form")]'), [0, 0, true]);
  assert.equal(await run('fx.pictureCalls.length'), 0);
  pass('a hostile page runs no script, keeps no form, frame, stylesheet, remote source or script link, and requests nothing');

  // A fixed-width page without responsive rules is scaled to fit instead of being cut off.
  await run('fx.mount({ width: 420 })');
  await until('fx.rows() > 10', 'the list for the fixed page');
  await run('fx.open("Parking permit")');
  await until('fx.shown("t10m1")', 'the fixed page');
  await sleep(300);
  layout = await run('fx.layout("t10m1")');
  assert.ok(Number(layout.zoom) > 0.3 && Number(layout.zoom) < 1 && layout.overflow <= 0 && layout.content <= layout.height + 1, JSON.stringify(layout));
  pass('a fixed 700px page is scaled to ' + Number(layout.zoom).toFixed(2) + ' on a narrow reader');

  // A hidden window reads nothing until it is visible.
  await run('fx.mount()');
  await until('fx.rows() > 10', 'the list for visibility');
  await run('Object.defineProperty(document, "visibilityState", { configurable: true, get: () => window.__visibility ?? "visible" }), window.__visibility = "hidden"');
  await run('fx.open("Quarterly planning notes")');
  await sleep(700);
  assert.deepEqual([await run('fx.reads()'), await run('fx.pictureCalls.length')], [[], 0]);
  await run('window.__visibility = "visible", document.dispatchEvent(new Event("visibilitychange"))');
  await until('fx.shown("t02m3")', 'the read once visible');
  await run('delete document.visibilityState');
  pass('a hidden window reads no view and fetches nothing until it is visible');

  // A late answer never lands under another message or another account.
  await run('fx.mount({ hold: ["t12m1"] })');
  await until('fx.rows() > 10', 'the list for late answers');
  await run('fx.open("Team offsite poll")');
  await until('fx.held.length === 1', 'the held read');
  await run('fx.open("Visit on Thursday")');
  await until('fx.plain("t01m1")', 'another message');
  await run('fx.held.splice(0).forEach(release => release())');
  await sleep(500);
  assert.equal(await run('document.querySelectorAll("iframe").length'), 0);
  await run('fx.mount({ hold: ["t12m1"] })');
  await until('fx.rows() > 10', 'the list for the account switch');
  await run('fx.open("Team offsite poll")');
  await until('fx.held.length === 1', 'the held read before the switch');
  await run('fx.switchAccount()');
  await sleep(200);
  await run('fx.held.splice(0).forEach(release => release())');
  await sleep(500);
  assert.equal(await run('document.querySelectorAll("iframe").length'), 0);
  pass('a late answer is dropped after another message is opened and after the account changes');

  // The service's own output, when given: the same journeys on what the backend really serves.
  const artifact = process.env.MAIL_RECEIPT;
  if (artifact) {
    const served = fs.readFileSync(artifact, 'utf8');
    const expected = [...served.matchAll(/data-jarvis-src="([^"]+)"/g)].map(m => m[1].replaceAll('&amp;', '&')).sort();
    const link = served.match(/<a class="button"[^>]*href="([^"]+)"/)[1].replaceAll('&amp;', '&');
    assert.equal(expected.length, 3, 'three hosted pictures');
    for (const width of [1440, 420]) {
      network.length = 0;
      await run('fx.mount({ width: ' + width + ', override: { t02m3: ' + JSON.stringify(served) + ' } })');
      await until('fx.rows() > 10', 'the list for the service output');
      await sleep(400);
      assert.deepEqual([await run('fx.reads()'), await run('fx.pictureCalls'), network], [[], [], []], 'the list loads nothing');
      await run('fx.open("Quarterly planning notes")');
      await until('fx.shown("t02m3") && fx.layout("t02m3").images.every(i => i.src === "data:image")', 'the service receipt at ' + width);
      await sleep(500);
      assert.deepEqual(await run('fx.reads()'), ['t02m3']);
      assert.deepEqual(network.map(r => r.url).sort(), expected, 'its three pictures, once, and nothing for the collapsed siblings');
      for (const request of network) assert.deepEqual(Object.keys(request.headers), ['Accept', 'User-Agent'], 'no cookie, referrer or sign-in');
      assert.deepEqual(await run('fx.opened'), [], 'no link without a tap');
      layout = await run('fx.layout("t02m3")');
      assert.ok(layout.overflow <= 0 && layout.content <= layout.height + 1, JSON.stringify(layout));
      for (const image of layout.images) assert.ok(image.left >= 0 && image.right <= layout.width && image.width > 0, JSON.stringify(image));
      assert.doesNotMatch(await run('fx.frame("t02m3").contentDocument.body.innerText'), /Your receipt from/, 'the hidden preheader stays hidden');
      if (width === 1440) {
        for (const table of layout.tables) assert.ok(table.width === 700 && Math.abs(table.left - (layout.width - table.right)) <= 2, JSON.stringify(table));
        assert.deepEqual([layout.images[1].width, layout.images[2].width], [700, 120]);
      }
      const tap = await run('fx.at("t02m3", "a.button")');
      await sleep(200);
      window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: tap.x, y: tap.y });
      window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: tap.x, y: tap.y });
      await until('fx.opened.length === 1', 'the service download link');
      assert.deepEqual(await run('fx.opened'), [link]);
      pass('service output at ' + layout.width + 'px: three pictures loaded on opening, none before, nothing cut off, no inner scroll, the receipt link opens on a tap only');
      await shot('service-' + (width === 1440 ? 'wide' : 'narrow'), 't02m3');
    }
  }

  assert.ok(network.every(r => Object.keys(r.headers).join() === 'Accept,User-Agent'));
  const remoteRequests = requests.filter(url => !url.startsWith(origin + '/') && !url.startsWith('ws://127.0.0.1:') && !url.startsWith('data:'));
  assert.deepEqual([remoteRequests, blocked], [[], []]);
  pass('the window itself made ' + requests.length + ' requests, all to the local test server; pictures went through the app’s own fetcher');
  console.log('\n' + passed.length + ' checks passed');
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
