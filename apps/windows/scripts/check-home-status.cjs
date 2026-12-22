// Run with Electron while a Vite dev server listens on HOME_STATUS_PORT (default 5178): npx vite --port <port> --strictPort.
// Renders the real Proactive page (with its Home briefing status, "look again" and Home budget) and the real Home against one counted
// synthetic server that answers the requests produced by electron/workspace-request.mjs' route names, and checks: opening
// either page reads for free and never writes (no look-again, budget or vote request, no saved layout); an old server shows no budget
// editor and no promise; a pending look keeps the valid messages, is never reported done on an idle result with an unchanged
// generatedAt, reads the canonical briefing once when generatedAt advances and stops after five bounded reads; navigation, a hidden
// window and an owner change stop the reads; two clicks send one look-again; the server's own empty answer clears what is no longer
// valid and nothing is brought back by the app; a dismissal and an expiry say so; a stale budget save is never retried, refetches once
// and keeps the entry; null, zero and an amount are sent as what they are. Dark and light, narrow and wide.
// Set HOME_STATUS_SHOTS to a folder (outside the repository) to also write screenshots there. Nothing here is product data.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-home-status-')));
const shots = process.env.HOME_STATUS_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const port = Number(process.env.HOME_STATUS_PORT || 5178);

const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    for (const css of ['tokens', 'components', 'polish']) await import('/src/design/' + css + '.css');
    const { DesktopProactive } = await import('/src/ui/ProactiveSettings.tsx');
    const { HomeView } = await import('/src/home/HomeView.tsx');
    const { forgetBriefing } = await import('/src/home/briefing-store.mjs');
    const { PageReadContext } = await import('/src/ui/useWorkspaceRead.ts');
    const { PageReads } = await import('/src/ui/page-reads.ts');
    const L = await import('/src/home/home-layout.mjs');

    const key = 'jarvis.windows.home.v1';
    const real = Date.now.bind(Date);
    Date.now = () => real();
    const wait = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => wait(fn, window.fx?.fast && ms >= 5000 ? ms / 100 : ms, ...args);
    document.hasFocus = () => true;
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

    const calls = [], writes = [];
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) { writes.push(name); return setItem.call(this, name, value); };
    const iso = ms => new Date(real() + ms).toISOString();
    let serial = 0;
    const make = (headline, over = {}) => ({ id: 'm' + ++serial, revision: 'r1', headline, body: 'A short synthetic note that only says something.', highlights: ['synthetic note'], expiresAt: iso(86_400_000), feedback: null, ...over });

    // The synthetic server. `status` is what the owner's status route says; the briefing route answers from `items`.
    const srv = {
        items: [], generatedAt: null, run: 'idle', assessment: 'ready', revision: 'rev-1', ceiling: null, spent: 1.25, reserved: 0,
        old: 'none', delay: 20, fail: null, outcome: 'queued', retryAfterSeconds: null, hold: null, conflictCurrent: false, limit: 0,
    };
    const feed = () => ({ state: srv.items.length ? 'ready' : 'empty', generatedAt: srv.generatedAt, items: srv.items.map(item => ({ ...item })) });
    const status = () => ({
        assessment: srv.items.length ? 'ready' : srv.generatedAt ? srv.assessment : 'never', run: srv.run, generatedAt: srv.generatedAt,
        retryAfterSeconds: srv.retryAfterSeconds, revision: srv.revision, monthlyCeilingDkk: srv.ceiling, spentDkk: srv.spent, reservedDkk: srv.reserved,
    });
    const refused = (code, message = '') => ({ refused: { status: code, message } });
    const nothing = async () => { };
    window.jarvisWindow = {
        publishWorkspace: nothing, acknowledgeWorkspace: nothing, onWorkspaceEvent: () => () => { }, connectWorkspace: nothing, disconnectWorkspace: nothing,
        workspace: async (operation, params = {}) => {
            calls.push({ operation, ...params });
            await new Promise(r => wait(r, srv.delay));
            if (srv.fail && operation.startsWith('homeBriefing')) throw new Error(srv.fail);
            switch (operation) {
                case 'proactiveStatus': return { paused: false, nextSlotAt: iso(3_600_000), budget: { estimatedSpendDkk: 4.8, monthlyLimitDkk: 30 } };
                case 'proactiveRuns': return { runs: [] };
                case 'proactiveWakes': return { wakes: [] };
                case 'inboxItems': return { items: [], truncated: false };
                case 'findings': return { items: [] };
                case 'homeBriefing': return srv.old === 'all' ? refused(404) : srv.limit ? { refused: { status: 429, message: '', retryAfterSeconds: srv.limit } } : feed();
                case 'homeBriefingStatus': return srv.old !== 'none' ? refused(404) : srv.limit ? { refused: { status: 503, message: '', retryAfterSeconds: srv.limit } } : status();
                case 'homeBriefingRefresh': {
                    if (srv.old === 'all') return refused(404);
                    if (srv.outcome === 'queued' || srv.outcome === 'coalesced') srv.run = 'queued';
                    return { outcome: srv.outcome, retryAfterSeconds: srv.retryAfterSeconds, current: feed() };
                }
                case 'homeBriefingSettings': {
                    if (srv.old !== 'none') return refused(404);
                    if (params.expectedRevision !== srv.revision) return { refused: { status: 409, message: 'stale_settings', ...(srv.conflictCurrent ? { current: status() } : {}) } };
                    srv.ceiling = params.monthlyCeilingDkk; srv.revision = 'rev-' + (Number(srv.revision.slice(4)) + 1);
                    return status();
                }
                case 'homeBriefingFeedback': {
                    srv.items = srv.items.filter(item => item.id !== params.id);
                    if (!srv.items.length) srv.assessment = 'dismissed';
                    return feed();
                }
                default: throw new Error('No synthetic data for ' + operation);
            }
        },
    };

    const shown = ['activity', 'usage', 'factory'];
    const only = (layout, ids) => ({ ...layout, items: layout.items.map(item => ({ ...item, hidden: !ids.includes(item.id) })) });
    const layout = () => L.normalize(only(L.defaultLayout(), ['briefing', ...shown]));
    const state = { width: 1400 };
    const library = { tasks: { items: [] }, notes: { items: [] }, remote: false, connected: true, loading: false, error: '', refresh() { } };
    const chat = { state: { voice: false }, busy: false, dispatch() { } };
    const homeProps = {
        beside: true, account: 'acct', library, chat, reduced: true, appearance: { profile: null },
        records: { inspectNote() { }, inspectTask() { }, createRecord() { } }, navigate() { }, openHealth() { }, openFactory() { },
    };
    const proactiveProps = { account: 'acct', openNote() { }, editing: () => false, discuss() { } };
    let root;
    const q = selector => document.querySelector(selector);
    const page = (view, width) => R.createElement(PageReadContext.Provider, { value: new PageReads('acct') },
        R.createElement('div', { style: { width, flex: 'none', height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
            view === 'proactive' || view === 'both' ? R.createElement('div', { style: { flex: view === 'both' ? '1 1 50%' : '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' } }, R.createElement(DesktopProactive, proactiveProps)) : null,
            view === 'home' || view === 'both' ? R.createElement('div', { style: { flex: view === 'both' ? '1 1 50%' : '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' } }, R.createElement(HomeView, homeProps)) : null));
    const render = (view, width) => {
        root?.unmount(); root = null; document.body.replaceChildren();
        const host = document.body.appendChild(document.createElement('div'));
        host.className = 'jv';
        Object.assign(host.style, { position: 'fixed', inset: '0', display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--page)' });
        root = createRoot(host);
        root.render(page(view, width));
    };
    window.fx = {
        calls, writes, srv, make, iso, fast: false,
        reset(over = {}) {
            root?.unmount(); root = null; forgetBriefing(); document.body.replaceChildren();
            calls.length = 0; writes.length = 0; hidden = false; window.fx.fast = false;
            Object.assign(srv, { items: [], generatedAt: iso(-90_000), run: 'idle', assessment: 'ready', revision: 'rev-1', ceiling: null, spent: 1.25, reserved: 0,
                old: 'none', delay: 20, fail: null, outcome: 'queued', retryAfterSeconds: null, conflictCurrent: false, limit: 0 }, over);
            localStorage.clear(); sessionStorage.clear();
            writes.length = 0;
            localStorage.setItem(key, JSON.stringify(layout())); localStorage.setItem(key + '.auto', '1');
            writes.length = 0;
            window.fx.before = localStorage.getItem(key);
        },
        mount(view, { theme = 'dark', width = 1400, items = [], fast = false, ...over } = {}) {
            window.fx.reset(over);
            srv.items = items.map(item => typeof item === 'string' ? make(item) : make(item.headline, item.ttl ? { expiresAt: iso(item.ttl) } : {}));
            window.fx.fast = fast;
            document.documentElement.dataset.motion = 'reduced';
            document.documentElement.setAttribute('data-theme', theme);
            Object.assign(state, { width });
            render(view, width);
        },
        // Moving between pages keeps the owner's store, as navigation does.
        go(view, width = state.width) { Object.assign(state, { width }); render(view, width); },
        unmount() { root?.unmount(); root = null; document.body.replaceChildren(); },
        resize(width) { Object.assign(state, { width }); },
        complete(over = {}) {
            srv.run = 'idle'; srv.generatedAt = iso(0);
            if (over.items) srv.items = over.items.map(item => typeof item === 'string' ? make(item) : item);
            if (over.assessment) srv.assessment = over.assessment;
        },
        hide(value) { hidden = value; document.dispatchEvent(new Event('visibilitychange')); },
        count: name => calls.filter(call => call.operation === name).length,
        paid: () => calls.filter(call => ['homeBriefingRefresh', 'homeBriefingSettings', 'homeBriefingFeedback'].includes(call.operation)).map(call => call.operation),
        status: () => q('[aria-label="Home briefing"]')?.textContent ?? null,
        text: () => document.body.textContent,
        has: label => [...document.querySelectorAll('button')].some(b => b.getAttribute('aria-label') === label || b.textContent.trim() === label),
        disabled: label => [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label || b.textContent.trim() === label)?.disabled ?? null,
        press(label) {
            const el = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label || b.textContent.trim() === label);
            if (!el) throw new Error('No button ' + label);
            if (el.disabled) throw new Error('Button ' + label + ' is disabled');
            el.click();
        },
        type(label, value) {
            const el = q('[aria-label="' + label + '"]');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
            el.dispatchEvent(new Event('input', { bubbles: true }));
        },
        value: label => q('[aria-label="' + label + '"]')?.value ?? null,
        panel: () => !!q('[data-widget=briefing]'),
        quiet: () => q('.jv-pagehead .jv-briefing-quiet')?.textContent ?? null,
        side: () => document.documentElement.scrollWidth > window.innerWidth + 1,
        reveal() { q('[aria-label="Home briefing"]')?.scrollIntoView({ block: 'center' }); },
        // Whether the editor and the rest of the Home briefing block fit their column: nothing is cut off or pushed outside it.
        fit() {
            const block = q('[aria-label="Home briefing"]');
            if (!block) return null;
            const box = block.getBoundingClientRect(), out = [];
            for (const el of block.querySelectorAll('*')) { const r = el.getBoundingClientRect(); if (r.width && (r.right > box.right + 1 || r.left < box.left - 1)) out.push(el.tagName + '.' + el.className + ':' + Math.round(r.right - box.right)); }
            return { width: Math.round(box.width), out, side: window.fx.side() };
        },
    };
});

const check = async () => {
    const assert = require('node:assert/strict');
    const window = new BrowserWindow({ show: false, width: 1400, height: 900, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const run = code => window.webContents.executeJavaScript('(async()=>{try{return await eval(' + JSON.stringify(code) + ')}catch(e){throw new Error(e&&e.message||String(e))}})()');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(expression, what, tries = 200) {
        for (let i = 0; i < tries; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
        throw new Error('Timed out: ' + (what ?? expression) + '\n' + JSON.stringify(await run('fx.status()')) + '\n' + JSON.stringify(await run('fx.calls.map(c => c.operation)')));
    }
    const eq = async (expression, expected, what) => assert.deepEqual(await run(expression), expected, what ?? expression);
    const shot = async name => {
        if (!shots) return;
        await sleep(250);
        await run('document.getAnimations().forEach(a => { try { a.finish(); } catch {} })');
        window.webContents.invalidate();
        await sleep(250);
        fs.writeFileSync(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG());
    };
    const resize = (w, h = 900) => { window.setContentSize(w, h); return sleep(250); };
    await window.loadURL('http://127.0.0.1:' + port + '/scripts/check-hooks.html');
    window.webContents.on('console-message', (...args) => { const text = String(args.at(-3) ?? args[0]?.message ?? ''); if (process.env.HOME_STATUS_LOG) console.log('[page]', text); });
    await window.webContents.executeJavaScript('(async()=>{try{await (' + setup.toString() + ')()}catch(e){throw new Error(e&&e.stack||String(e))}})()');
    if (shots) window.showInactive();
    const log = [], pass = text => log.push(text);
    const texts = async () => String(await run('fx.status()'));
    const opened = async (view, opts, what) => {
        await resize(opts.width ?? 1400);
        await run('fx.mount(' + JSON.stringify(view) + ',' + JSON.stringify({ width: 1400, ...opts }) + ')');
        if (view !== 'home') await until('fx.status() && fx.count("homeBriefingStatus")>=1 && fx.count("homeBriefing")>=1', what + ': the first reads');
        else await until('fx.count("homeBriefing")>=1', what + ': the first read');
        await sleep(300);
    };
    const two = ['Saturday has opened up.', 'Your flight leaves from a new gate.'];

    // 1. Opening reads for free and writes nothing, dark and light, narrow and wide; rotation and navigation add no request.
    for (const theme of ['dark', 'light']) for (const width of [1400, 600]) {
        const name = theme + '@' + width;
        await resize(width);
        await opened('proactive', { theme, width, items: two }, name);
        assert.equal(await run('fx.count("homeBriefing")'), 1, name + ': one briefing read');
        assert.equal(await run('fx.count("homeBriefingStatus")'), 1, name + ': one status read');
        await eq('fx.paid()', [], name + ': opening asks for nothing');
        await eq('fx.writes.filter(name => name.startsWith("jarvis.windows.home"))', [], name + ': no layout write');
        const said = await texts();
        assert.match(said, /2 messages on Home/, name);
        assert.match(said, /Home budget/, name);
        assert.match(said, /No separate Home ceiling\. Home looks stay within Jarvis's existing limits\./, name + ': null is no extra ceiling');
        assert.match(said, /Spent this month: 1\.25 DKK\. Reserved: 0 DKK\./, name + ': zero is shown as zero');
        await run('fx.reveal()');
        const fit = await run('fx.fit()');
        assert.deepEqual(fit.out, [], name + ': nothing leaves the block ' + JSON.stringify(fit));
        assert.equal(fit.side, false, name + ': no sideways scroll');
        await shot('proactive-' + theme + '-' + width);
        await run('fx.resize(' + (width === 1400 ? 600 : 1400) + ')');
        await sleep(100);
        await run('fx.go("home")'); await sleep(300); await run('fx.go("proactive")'); await sleep(400);
        assert.equal(await run('fx.count("homeBriefing")'), 1, name + ': navigation within the fresh window reads nothing more');
        assert.equal(await run('fx.count("homeBriefingStatus")'), 1, name + ': navigation within five seconds reads no status');
        await eq('fx.paid()', [], name + ': navigation and rotation ask for nothing');
    }
    pass('opening Proactive: one briefing read, one status read, no paid request, no layout write; dark/light, 600/1400, rotation and navigation add nothing');

    // 2. An old server: no editor, no promise, no retry storm; look again still works; a server with no Home at all asks for nothing.
    await resize(900);
    await opened('proactive', { items: ['Saturday has opened up.'], old: 'status', width: 900 }, 'old status');
    let said = await texts();
    assert.match(said, /1 message on Home/);
    assert.equal(await run('!!document.querySelector("form[aria-label=\\"Home budget\\"]")'), false, 'no budget editor');
    assert.doesNotMatch(said, /Home budget/, 'no budget block');
    await run('fx.press("Ask Jarvis to look again")');
    await until('fx.count("homeBriefingRefresh")===1', 'the one look');
    await until('/cannot report on a look/.test(fx.status())', 'old server says it cannot report', 100);
    await eq('fx.paid()', ['homeBriefingRefresh'], 'one look, no other write');
    assert.ok(await run('fx.count("homeBriefingStatus")') <= 2, 'old server: status read at most twice');
    assert.match(await texts(), /1 message on Home/, 'old server: the message stays');
    await shot('proactive-old-server');
    await opened('proactive', { old: 'all' }, 'no Home');
    said = await texts();
    assert.match(said, /does not offer Home yet/);
    await eq('fx.disabled("Ask Jarvis to look again")', true, 'no look on a server with no Home');
    await eq('fx.paid()', []);
    pass('old server: no budget editor, one look then "cannot report", no repeated reads; a server with no Home disables look again');

    // 3. A pending look keeps the valid messages; idle with the same generatedAt is not done; completion reads the briefing once.
    await opened('both', { items: two, fast: true, width: 1400 }, 'pending');
    await run('fx.press("Ask Jarvis to look again")');
    await eq('fx.disabled("Ask Jarvis to look again")', true, 'a second click is disabled');
    await eq('fx.disabled("Look again")', true, 'the Home button shares the busy state');
    await until('fx.count("homeBriefingRefresh")===1', 'the look');
    await until('fx.count("homeBriefingStatus")>=2', 'the first poll');
    assert.match(await texts(), /Checking whether Jarvis has looked/, 'still checking on an idle-looking answer');
    assert.equal(await run('fx.count("homeBriefing")'), 1, 'no canonical read before generatedAt advances');
    assert.match(await texts(), /2 messages on Home/, 'the messages stay while pending');
    assert.equal(await run('fx.panel()'), true, 'Home still shows the panel while pending');
    await run('fx.complete()');
    await until('!/Checking whether Jarvis has looked/.test(fx.status())', 'the check ends on an advanced generatedAt', 100);
    await sleep(300);
    assert.equal(await run('fx.count("homeBriefing")'), 2, 'one canonical read on completion');
    assert.match(await texts(), /2 messages on Home/, 'an empty assessment with no new findings keeps the valid messages');
    assert.equal(await run('fx.panel()'), true);
    assert.equal(await run('fx.count("homeBriefingRefresh")'), 1, 'no second look');
    await eq('fx.paid()', ['homeBriefingRefresh'], 'nothing but the one look was written');
    pass('pending look: messages stay, idle + unchanged generatedAt is not completion, advanced generatedAt gives exactly one canonical read, one POST');

    // 4. Empty against no valid items; "never" is not "looked and found nothing".
    await run('fx.complete({ items: [], assessment: "expired" }); fx.press("Reload")');
    await until('!/message(s)? on Home/.test(fx.status()) && /expired/.test(fx.status())', 'the authoritative empty clears what is no longer valid');
    assert.equal(await run('fx.panel()'), false, 'Home collapses once nothing is valid');
    assert.equal(await run('fx.has("Look again for a Home message")'), true, 'Home keeps one Look again in its header');
    await shot('both-empty-dark');
    await run('fx.complete({ items: [], assessment: "empty" }); fx.press("Reload")');
    await until('/had nothing for Home/.test(fx.status())', 'looked and found nothing');
    await opened('proactive', { items: [] }, 'never');
    await run('fx.srv.generatedAt = null; fx.press("Reload")');
    await until('/has not made a Home briefing yet/.test(fx.status())', 'never made one');
    assert.doesNotMatch(await texts(), /had nothing for Home/, 'a null generatedAt is never "looked and found nothing"');
    pass('empty: the server\'s own empty clears invalid items and Home collapses; expired, looked-and-empty and never-looked read differently');

    // 5. The server retains valid ones; the app never brings back what the server no longer sends.
    await opened('both', { items: [...two, 'A third note arrives.'] }, 'retain');
    assert.match(await texts(), /3 messages on Home/);
    await run('fx.srv.items = fx.srv.items.slice(0, 1); fx.press("Reload")');
    await until('/1 message on Home/.test(fx.status())', 'the server\'s shorter list is adopted');
    await run('fx.srv.items = []; fx.srv.assessment = "empty"; fx.srv.generatedAt = fx.iso(0); fx.press("Reload")');
    await until('!/message(s)? on Home/.test(fx.status())', 'the server\'s empty clears everything');
    await run('fx.srv.fail = "boom"; fx.press("Reload")');
    await sleep(500);
    assert.equal(await run('fx.panel()'), false, 'a failed read does not bring back cleared messages');
    pass('authoritative GET: shorter list adopted, empty clears, a later failure never resurrects');

    // 6. Dismissal and expiry.
    await opened('both', { items: two }, 'dismiss');
    await run('fx.press("Dismiss this message")');
    await until('/1 message on Home/.test(fx.status())', 'one message left');
    await run('fx.press("Dismiss this message")');
    await until('!/message(s)? on Home/.test(fx.status())', 'none left');
    assert.match(await texts(), /dismissed the latest Home messages|dismissed/i, 'Settings says the messages were dismissed');
    assert.equal(await run('fx.panel()'), false);
    assert.deepEqual(await run('fx.paid()'), ['homeBriefingFeedback', 'homeBriefingFeedback'], 'two votes, nothing else written');
    await opened('both', { items: [{ headline: 'A short-lived note.', ttl: 1500 }] }, 'expiry');
    await until('fx.panel()', 'shown');
    await until('!fx.panel()', 'expires without any request', 80);
    assert.equal(await run('fx.count("homeBriefing")'), 1, 'expiry is the clock, not a read');
    assert.match(await texts(), /expired/, 'Settings says the earlier messages expired');
    pass('dismissal and expiry leave nothing on Home, say so in Settings, and need no extra request');

    // 7. A look that finishes while the window is away: the check stops, says so, and a reload brings the result.
    await opened('both', { items: two, fast: true }, 'hidden');
    await run('fx.press("Ask Jarvis to look again")');
    await until('fx.count("homeBriefingRefresh")===1 && /next opportunity/.test(fx.status())', 'the look is answered');
    await run('fx.hide(true); fx.complete({ items: [...fx.srv.items, fx.make("A new note arrived while you were away.")] })');
    const before = await run('fx.count("homeBriefingStatus")');
    await sleep(2600);
    assert.equal(await run('fx.count("homeBriefingStatus")'), before, 'no status read while the window is hidden');
    assert.match(await texts(), /Stopped checking while this page or window was away/);
    await run('fx.hide(false)');
    await sleep(300);
    assert.match(await texts(), /2 messages on Home/, 'nothing changes by itself when the window returns: ' + await texts() + JSON.stringify(await run('fx.calls.map(c => c.operation)')));
    await run('fx.press("Reload")');
    await until('/3 messages on Home/.test(fx.status())', 'the reload brings the finished look');
    assert.equal(await run('fx.count("homeBriefingRefresh")'), 1, 'still one look');
    pass('refresh completed while hidden: reads stop, the page says so, one reload shows the result, one POST');

    // 8. Bounded: a look that never finishes is five reads, then "has not reported back"; navigation and owner change stop them.
    await opened('proactive', { items: two, fast: true }, 'bounded');
    await run('fx.press("Ask Jarvis to look again")');
    await until('/has not reported back/.test(fx.status())', 'the watch gives up', 160);
    const polled = await run('fx.count("homeBriefingStatus")');
    assert.equal(polled, 1 + 5, 'the open read and five bounded reads');
    await sleep(1200);
    assert.equal(await run('fx.count("homeBriefingStatus")'), polled, 'no read after the watch ends');
    await opened('proactive', { items: two, fast: true }, 'unmount');
    await run('fx.press("Ask Jarvis to look again")');
    await until('fx.count("homeBriefingRefresh")===1', 'the look');
    await run('fx.unmount()');
    const stopped = await run('fx.count("homeBriefingStatus")');
    await sleep(2700);
    assert.equal(await run('fx.count("homeBriefingStatus")'), stopped, 'leaving the page stops the reads');
    pass('bounded watch: five reads then stop; leaving the page clears the timer; no second look');

    // 8b. A wait the server names holds Reload (and the Home Retry) until its time, keeps the messages, and writes or asks for nothing.
    await opened('both', { items: two }, 'named wait');
    await run('fx.srv.limit = 3; fx.press("Reload")');
    await until('fx.disabled("Reload") === true && /asked the app to wait/.test(fx.status())', 'Reload is held and says when it returns');
    assert.match(await texts(), /2 messages on Home/, 'the messages stay through the wait');
    assert.equal(await run('fx.panel()'), true, 'Home still shows the cached message');
    const asked = await run('fx.calls.length');
    await sleep(600);
    assert.equal(await run('fx.calls.length'), asked, 'nothing is read while the server asked the app to wait');
    await shot('proactive-held-dark');
    await run('fx.srv.limit = 0');
    await until('fx.disabled("Reload") === false', 'Reload returns when the named time is over', 120);
    await run('fx.press("Reload")');
    await until('fx.count("homeBriefing")===3', 'the reload reads once the wait is over');
    assert.deepEqual(await run('fx.paid()'), [], 'a wait never causes a write or a paid look');
    pass('named wait: Reload is held with its time shown, cached messages stay, nothing is sent, Reload reads again when the wait ends');

    // 9. The budget: null, zero and an amount stay distinct; a stale save is not retried, refetches once and keeps the entry.
    await resize(900);
    await opened('proactive', { items: two, width: 900 }, 'budget');
    await run('fx.press("Set a ceiling")');
    await run('fx.type("Home budget per month in DKK", "0")');
    await sleep(100);
    await run('fx.press("Save")');
    await until('fx.count("homeBriefingSettings")===1', 'zero sent');
    assert.equal((await run('fx.calls.find(c => c.operation === "homeBriefingSettings")')).monthlyCeilingDkk, 0, 'zero is sent as 0');
    await until('/Saved\\./.test(fx.status())', 'zero saved');
    assert.match(await texts(), /Off\. Home makes no paid looks of its own\./, 'zero reads as off, not as inherit');
    await run('fx.press("Existing limits")');
    await run('fx.press("Save")');
    await until('fx.count("homeBriefingSettings")===2', 'null sent');
    assert.equal((await run('fx.calls.filter(c => c.operation === "homeBriefingSettings")[1].monthlyCeilingDkk')), null, 'null is sent as null');
    await until('/existing limits/i.test(fx.status()) && fx.srv.ceiling === null', 'inherit saved');
    // Another device changes the budget; this window still holds the old revision.
    await run('fx.srv.ceiling = 20; fx.srv.revision = "rev-9"');
    await run('fx.press("Set a ceiling")');
    await run('fx.type("Home budget per month in DKK", "50")');
    await sleep(100);
    const statusReads = await run('fx.count("homeBriefingStatus")');
    await run('fx.press("Save")');
    await until('fx.count("homeBriefingSettings")===3', 'the stale save');
    await until('fx.count("homeBriefingStatus")===' + (statusReads + 1), 'one refetch');
    await sleep(600);
    assert.equal(await run('fx.count("homeBriefingSettings")'), 3, 'the stale save is not retried');
    assert.equal(await run('fx.count("homeBriefingStatus")'), statusReads + 1, 'exactly one refetch');
    assert.equal(await run('fx.value("Home budget per month in DKK")'), '50', 'the entry stays');
    assert.match(await texts(), /changed somewhere else/);
    assert.equal(await run('fx.srv.ceiling'), 20, 'the other device\'s value is untouched');
    await run('fx.reveal()');
    await shot('proactive-conflict-dark-900');
    await run('fx.press("Save")');
    await until('fx.count("homeBriefingSettings")===4', 'the deliberate second save');
    await until('/Saved\\./.test(fx.status())', 'saved on the new revision');
    assert.equal(await run('fx.srv.ceiling'), 50);
    // The range and precision the shared contract accepts: up to four decimals, 0 to 1000, nothing rounded.
    for (const [typed, ok] of [['12.34567', false], ['1000.5', false], ['-1', false], ['', false], ['1000', true], ['0.0001', true]]) {
        await run('fx.type("Home budget per month in DKK", ' + JSON.stringify(typed) + ')');
        await sleep(80);
        assert.equal(await run('fx.disabled("Save")'), !ok, 'amount "' + typed + '": Save is ' + (ok ? 'allowed' : 'disabled'));
        assert.equal(/from 0 to 1000 DKK, with at most four decimals/.test(await run('fx.text()')), !ok, 'amount "' + typed + '": the range is explained only when it is wrong');
        if (typed === '12.34567') { await run('fx.reveal()'); await shot('proactive-invalid-dark-900'); }
    }
    // A stale save whose answer names the current status uses it: no extra read, the entry stays, and nothing is overwritten.
    await run('fx.srv.ceiling = 30; fx.srv.revision = "rev-90"; fx.srv.conflictCurrent = true');
    await run('fx.type("Home budget per month in DKK", "12.3456")');
    await sleep(100);
    const reads2 = await run('fx.count("homeBriefingStatus")');
    await run('fx.press("Save")');
    await until('fx.count("homeBriefingSettings")===5', 'the second stale save');
    await until('/changed somewhere else/.test(fx.status())', 'conflict notice');
    await sleep(600);
    assert.equal(await run('fx.count("homeBriefingSettings")'), 5, 'not retried');
    assert.equal(await run('fx.count("homeBriefingStatus")'), reads2, 'the current status in the answer is used without another read');
    assert.equal(await run('fx.value("Home budget per month in DKK")'), '12.3456', 'the entry stays');
    assert.equal(await run('fx.srv.ceiling'), 30, 'the other device\'s value is untouched');
    assert.match(await texts(), /30 DKK a month/, 'the current value is shown');
    await run('fx.press("Save")');
    await until('fx.count("homeBriefingSettings")===6', 'the deliberate save');
    await until('/Saved\\./.test(fx.status())', 'saved with four decimals');
    assert.equal(await run('fx.srv.ceiling'), 12.3456, 'four decimals are saved exactly');
    assert.match(await texts(), /12\.3456 DKK a month/, 'and shown exactly, not rounded to cents');
    pass('budget: 0, null and an amount are sent as themselves; 0 to 1000 with four decimals is accepted and anything else refused in the editor; a stale save is sent once, uses the status the conflict names or reads once, keeps the entry, and is only repeated by the owner');

    // 10. The budget editor and the whole block in each theme and width while editing.
    for (const theme of ['dark', 'light']) for (const width of [600, 1400]) {
        await resize(width);
        await opened('proactive', { theme, width, items: two, ceiling: 40, spent: 12.5, reserved: 3 }, 'edit ' + theme + width);
        await run('fx.press("Set a ceiling")');
        await run('fx.type("Home budget per month in DKK", "45")');
        await sleep(100);
        await run('fx.reveal()');
        const fit = await run('fx.fit()');
        assert.deepEqual(fit.out, [], theme + '@' + width + ': the editor stays inside its column ' + JSON.stringify(fit));
        await shot('proactive-editing-' + theme + '-' + width);
        await eq('fx.paid()', [], 'editing writes nothing until Save');
    }
    pass('the budget editor fits its column in both themes, narrow and wide, and writes nothing until Save');

    // 11. Home and Settings together: Home collapsed, look again from Settings fills it; Home's own button shares the one request.
    await resize(1400);
    await opened('home', { theme: 'dark', items: [] }, 'collapsed');
    assert.equal(await run('fx.panel()'), false, 'Home is collapsed');
    await shot('home-collapsed-dark');
    await opened('home', { theme: 'light', width: 600, items: [] }, 'collapsed narrow');
    await shot('home-collapsed-light-600');
    await resize(1400);
    await run('fx.srv.items = [fx.make("Saturday has opened up.")]; fx.srv.generatedAt = fx.iso(-5000)');
    await run('fx.go("proactive", 1400)');
    await until('fx.status() && fx.count("homeBriefingStatus")>=1', 'Settings opened');
    await run('fx.srv.items = []; fx.complete()');
    await run('fx.press("Ask Jarvis to look again")');
    await until('fx.count("homeBriefingRefresh")===1', 'the look from Settings');
    await run('fx.complete({ items: ["Saturday has opened up."] })');
    await until('/1 message on Home/.test(fx.status())', 'the new message arrives through the watch', 160);
    await run('fx.go("home", 1400)');
    await until('fx.panel()', 'Home shows the message from the same store', 100);
    assert.equal(await run('fx.count("homeBriefingRefresh")'), 1, 'one look in all');
    await shot('home-after-look-dark');
    pass('Home collapsed, Settings look again, the message appears on Home through the shared store with one request');

    console.log(log.map(line => ' - ' + line).join('\n'));
};

app.whenReady().then(() => check().then(() => app.exit(0), error => { console.error(error && error.stack || error); app.exit(1); }));
