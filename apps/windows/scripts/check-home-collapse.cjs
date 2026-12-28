// Run with Electron while a Vite dev server listens on HOME_COLLAPSE_PORT (default 5178): npx vite --port <port> --strictPort.
// Renders the real HomeView and its real grid against a counted synthetic server and checks that the Home message takes no room while it
// has nothing to show: the widget below moves to the top of the grid (measured, empty against populated), in the Free grid with a custom
// layout and in the 2/3/4 column grids, narrow and wide; no panel flashes while loading; the last dismissal, expiry and a later message
// come and go through the store alone; cached messages survive a failed read; Edit Home still shows and configures the panel; a removed
// widget is never read; and the saved layout is never written by any of it. Nothing here is product data.
// Set HOME_COLLAPSE_SHOTS to a folder (outside the repository) to also write screenshots there.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-home-collapse-')));
const shots = process.env.HOME_COLLAPSE_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const port = Number(process.env.HOME_COLLAPSE_PORT || 5178);

const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    const { HomeView } = await import('/src/home/HomeView.tsx');
    const { forgetBriefing } = await import('/src/home/briefing-store.mjs');
    const { PageReadContext } = await import('/src/ui/useWorkspaceRead.ts');
    const { PageReads } = await import('/src/ui/page-reads.ts');
    const L = await import('/src/home/home-layout.mjs');

    const key = 'jarvis.windows.home.v1';
    const real = Date.now.bind(Date);
    const clock = { skew: 0 };
    Date.now = () => real() + clock.skew;
    const wait = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => wait(fn, window.fx?.fast && ms >= 5000 ? ms / 100 : ms, ...args);
    document.hasFocus = () => true;

    const calls = [], writes = [];
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) { writes.push(name); return setItem.call(this, name, value); };
    const iso = ms => new Date(Date.now() + ms).toISOString();
    let serial = 0;
    const make = (headline, over = {}) => ({ id: 'm' + ++serial, revision: 'r1', headline, body: 'A short synthetic note that only says something.', highlights: ['synthetic note'], expiresAt: iso(86_400_000), feedback: null, ...over });
    const srv = { state: 'ready', items: [], fail: null, delay: 30, generatedAt: iso(-60_000) };
    const feed = () => {
        const state = srv.state === 'ready' && !srv.items.length ? 'empty' : srv.state;
        return { state, generatedAt: state === 'ready' ? srv.generatedAt : null, items: state === 'ready' ? srv.items.map(item => ({ ...item })) : [] };
    };
    const nothing = async () => { };
    window.jarvisWindow = {
        publishWorkspace: nothing, acknowledgeWorkspace: nothing, onWorkspaceEvent: () => () => { }, connectWorkspace: nothing, disconnectWorkspace: nothing,
        workspace: async (operation, params) => {
            calls.push({ operation, ...params });
            await new Promise(r => wait(r, srv.delay));
            if (!operation.startsWith('homeBriefing')) throw new Error('No synthetic data for ' + operation);
            if (srv.fail) throw new Error(srv.fail);
            if (operation === 'homeBriefing') return feed();
            if (operation === 'homeBriefingRefresh') { srv.generatedAt = iso(0); return { outcome: 'queued', retryAfterSeconds: null, current: feed() }; }
            if (operation === 'homeBriefingFeedback') {
                srv.items = srv.items.filter(item => item.id !== params.id);
                srv.generatedAt = iso(0);
                return feed();
            }
            throw new Error('Unexpected ' + operation);
        },
    };

    const shown = ['activity', 'usage', 'factory'];
    const only = (layout, ids) => ({ ...layout, items: layout.items.map(item => ({ ...item, hidden: !ids.includes(item.id) })) });
    const layouts = {
        free: () => L.normalize(only(L.defaultLayout(), ['briefing', ...shown])),
        custom: () => L.normalize({ ...only(L.defaultLayout(), ['briefing', ...shown]), items: only(L.defaultLayout(), ['briefing', ...shown]).items.map(item =>
            item.id === 'briefing' ? { ...item, x: 1, y: 1, w: 12, h: 4 } : item.id === 'usage' ? { ...item, x: 13, y: 1, w: 12, h: 8 }
                : item.id === 'activity' ? { ...item, x: 1, y: 5, w: 12, h: 4 } : item.id === 'factory' ? { ...item, x: 1, y: 9, w: 24, h: 4 } : item) }),
        grid2: () => L.normalize({ ...only(L.defaultLayout(), ['briefing', ...shown]), grid: 2 }),
        grid3: () => L.normalize({ ...only(L.defaultLayout(), ['briefing', ...shown]), grid: 3 }),
        grid4: () => L.normalize({ ...only(L.defaultLayout(), ['briefing', ...shown]), grid: 4 }),
        removed: () => L.normalize(L.hideWidget(only(L.defaultLayout(), ['briefing', ...shown]), 'briefing')),
        alone: () => L.normalize(only(L.defaultLayout(), ['briefing'])),
    };

    const state = { width: 1400, generation: 0 };
    const library = { tasks: { items: [] }, notes: { items: [] }, remote: false, connected: true, loading: false, error: '', refresh() { } };
    const chat = { state: { voice: false }, busy: false, dispatch() { } };
    const props = {
        beside: true, account: 'acct', library, chat, reduced: true, appearance: { profile: null },
        records: { inspectNote() { }, inspectTask() { }, createRecord() { } }, navigate() { }, openHealth() { }, openFactory() { },
    };
    let root;
    const q = selector => document.querySelector(selector);
    const seen = { flashes: 0, panels: 0 };
    let observer = null;
    const inspect = () => {
        const panel = q('[data-widget=briefing]');
        if (panel) { seen.panels++; if (!panel.querySelector('.jv-briefing__lead') && !panel.querySelector('.jv-briefing__quiet')) seen.flashes++; }
    };
    window.fx = {
        calls, writes, srv, make, iso, fast: false, seen,
        reset() {
            root?.unmount(); root = null; forgetBriefing(); document.body.replaceChildren();
            calls.length = 0; writes.length = 0; clock.skew = 0; seen.flashes = 0; seen.panels = 0;
            Object.assign(srv, { state: 'ready', items: [], fail: null, delay: 30, generatedAt: iso(-60_000) });
            localStorage.clear();
            window.fx.fast = false;
        },
        mount(kind, width = 1400, opts = {}) {
            window.fx.reset();
            Object.assign(srv, { state: opts.state ?? 'ready', delay: opts.delay ?? 30, fail: opts.fail ?? null,
                items: (opts.items ?? []).map(item => typeof item === 'string' ? make(item) : make(item.headline, item.ttl ? { expiresAt: iso(item.ttl) } : {})) });
            window.fx.fast = !!opts.fast;
            const layout = layouts[kind]();
            localStorage.setItem(key, JSON.stringify(layout));
            localStorage.setItem(key + '.auto', '1');
            localStorage.setItem(key + '.day', '1');
            writes.length = 0;
            window.fx.before = localStorage.getItem(key);
            Object.assign(state, { width, generation: state.generation + 1 });
            document.documentElement.dataset.motion = 'reduced';
            if (!document.documentElement.hasAttribute('data-theme')) document.documentElement.setAttribute('data-theme', 'dark');
            observer?.disconnect();
            observer = new MutationObserver(inspect);
            observer.observe(document.body, { subtree: true, childList: true, attributes: true });
            const host = document.body.appendChild(document.createElement('div'));
            host.className = 'jv';
            Object.assign(host.style, { position: 'fixed', inset: '0', display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--page)' });
            root = createRoot(host);
            root.render(R.createElement(PageReadContext.Provider, { value: new PageReads('acct') },
                R.createElement('div', { style: { width, flex: 'none', height: '100%', display: 'flex', flexDirection: 'column' } }, R.createElement(HomeView, props))));
        },
        layout: kind => layouts[kind](),
        m() {
            const grid = q('.jv-widgets'), box = grid?.getBoundingClientRect(), tops = {};
            for (const section of document.querySelectorAll('.jv-widgets > [data-widget]')) tops[section.dataset.widget] = Math.round(section.getBoundingClientRect().top - box.top);
            return {
                grid: !!grid, tops, ids: Object.keys(tops), panel: !!q('[data-widget=briefing]'), words: document.body.textContent.includes('Nothing for Home'),
                head: q('.jv-pagehead .jv-briefing-quiet')?.textContent ?? null, side: document.documentElement.scrollWidth > window.innerWidth + 1,
                height: Math.round(q('[data-widget=briefing]')?.getBoundingClientRect().height ?? 0), body: document.body.textContent.slice(0, 600),
            };
        },
        count: name => calls.filter(call => call.operation === name).length,
        press(label) {
            const el = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label || b.textContent.trim() === label);
            if (!el) throw new Error('No button ' + label);
            if (el.disabled) throw new Error('Button ' + label + ' is disabled');
            el.click();
        },
        has: label => [...document.querySelectorAll('button')].some(b => b.getAttribute('aria-label') === label || b.textContent.trim() === label),
        skew(ms) { clock.skew = ms; },
        blur() { document.hasFocus = () => false; window.dispatchEvent(new Event('blur')); },
        focus() { document.hasFocus = () => true; window.dispatchEvent(new Event('focus')); },
        stored: () => localStorage.getItem(key),
        saved: () => JSON.parse(localStorage.getItem(key)),
    };
});

const check = async () => {
    const assert = require('node:assert/strict');
    const window = new BrowserWindow({ show: false, width: 1400, height: 900, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const run = code => window.webContents.executeJavaScript('(async()=>{try{return await (' + code + ')}catch(e){throw new Error(e&&e.message||String(e))}})()');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(expression, what) {
        for (let i = 0; i < 200; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
        throw new Error('Timed out: ' + (what ?? expression) + '\n' + JSON.stringify(await run('fx.m()')));
    }
    const m = () => run('fx.m()');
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
    await window.webContents.executeJavaScript('(' + setup.toString() + ')()');
    if (shots) window.showInactive();
    const log = [], pass = text => log.push(text);
    const shown = ['activity', 'factory', 'usage'];
    const one = 'fx.make("Saturday has opened up.")';
    // Waits for the first read to settle and returns the measurement.
    const settled = async (panel, what) => {
        await until('fx.count("homeBriefing")>=1', what + ': the first read');
        await sleep(250);
        await until('fx.m().panel===' + panel, what + ': panel ' + (panel ? 'shown' : 'collapsed'));
        await sleep(150);
        return m();
    };
    const noWrite = async what => {
        assert.deepEqual(await run('fx.writes.filter(name => name.startsWith("jarvis.windows.home"))'), [], what + ': the layout is not written');
        assert.equal(await run('fx.stored()'), await run('fx.before'), what + ': the saved layout is byte-identical');
    };

    // 1. Empty against populated, every layout and width, measured at the real grid.
    const kinds = [['free', 1400], ['free', 600], ['custom', 1400], ['custom', 600], ['grid2', 1400], ['grid3', 1400], ['grid3', 600], ['grid4', 1400]];
    const measured = [];
    for (const [kind, width] of kinds) {
        const name = kind + '@' + width;
        await resize(width + 0);
        await run('fx.mount(' + JSON.stringify(kind) + ',' + width + ',{items:["Saturday has opened up."]})');
        const full = await settled(true, name + ' populated');
        assert.equal(full.words, false, name);
        assert.ok(full.height > 60, name + ': the panel has its height (' + full.height + ')');
        const firstFull = Math.min(...Object.values(full.tops).filter((top, at) => Object.keys(full.tops)[at] !== 'briefing'));
        await shot(name + '-populated');

        await run('fx.mount(' + JSON.stringify(kind) + ',' + width + ',{state:"empty"})');
        const empty = await settled(false, name + ' empty');
        assert.equal(empty.words, false, name + ': no "Nothing for Home" text');
        assert.equal(empty.panel, false, name + ': no panel');
        assert.deepEqual([...empty.ids].sort(), shown, name + ': every other widget stays (' + empty.ids + ')');
        const tops = Object.values(empty.tops);
        assert.equal(Math.min(...tops), 0, name + ': the first widget starts at the top of the grid (' + JSON.stringify(empty.tops) + ')');
        assert.ok(firstFull >= (width < 700 ? 60 : 0), name + ': populated reference measured (' + JSON.stringify(full.tops) + ')');
        if (kind === 'free' && width > 700) assert.ok(empty.tops.activity === 0 && full.tops.activity >= full.height - 2, name + ': Activity moves up by the panel (' + full.tops.activity + ' to ' + empty.tops.activity + ')');
        if (kind === 'custom' && width > 700) assert.ok(empty.tops.usage === 0 && empty.tops.activity === 0 && full.tops.activity > 0, name + ': a widget beside the panel keeps its row, the one below slides under the top (' + JSON.stringify(empty.tops) + ')');
        assert.equal(empty.side, false, name + ': no sideways scroll');
        await noWrite(name);
        measured.push(name + ' ' + JSON.stringify(full.tops) + ' to ' + JSON.stringify(empty.tops));
        await shot(name + '-empty');
    }
    pass('Empty against populated through the real grid, nothing written: ' + measured.join('; '));

    // 2. The first read: no panel at any moment while it is loading, empty or populated.
    await resize(1400);
    await run('fx.mount("free",1400,{delay:400,state:"empty"})');
    await sleep(150);
    let now = await m();
    assert.equal(now.panel, false, 'loading: no panel');
    assert.equal(now.tops.activity, 0, 'loading: Activity already at the top');
    await until('fx.count("homeBriefing")===1');
    await sleep(700);
    assert.equal(await run('fx.seen.panels'), 0, 'an empty first read never draws a panel');
    await run('fx.mount("free",1400,{delay:400,items:["Saturday has opened up."]})');
    await sleep(150);
    assert.equal((await m()).panel, false, 'loading: still no panel');
    await until('fx.m().panel');
    await sleep(200);
    assert.equal(await run('fx.seen.flashes'), 0, 'the panel is never drawn empty before its message');
    pass('Initial loading draws no panel before a message exists, and an empty first answer never flashes one');

    // 3. Last dismissal collapses, a header status stays, and a new message comes back through the store without navigation or polling.
    await run('fx.mount("free",1400,{items:["Saturday has opened up.","Second"]})');
    await settled(true, 'dismissal');
    await run('fx.press("Dismiss this message")');
    await until('fx.count("homeBriefingFeedback")===1 && fx.m().height>0');
    await sleep(200);
    assert.equal((await m()).panel, true, 'one message left: the panel stays');
    await run('fx.press("Dismiss this message")');
    await until('fx.m().panel===false', 'the last dismissal collapses the panel');
    await sleep(150);
    now = await m();
    assert.equal(now.tops.activity, 0, 'after the last dismissal Activity is at the top');
    assert.equal(now.words, false);
    assert.equal(await run('fx.has("Look again for a Home message")'), true, 'Look again stays in the header');
    assert.equal(await run('fx.count("homeBriefing")'), 1, 'no extra read for a dismissal');
    await noWrite('dismissal');
    await shot('free-after-last-dismissal');
    await run('fx.srv.items=[fx.make("A new message")]');
    await run('fx.press("Look again for a Home message")');
    await until('fx.m().panel', 'Look again brings a new message back');
    assert.equal(await run('fx.count("homeBriefingRefresh")'), 1);
    assert.equal(await run('fx.count("homeBriefing")'), 1, 'the refresh answer is the only read');
    await run('fx.press("Dismiss this message")');
    await until('fx.m().panel===false && fx.count("homeBriefingFeedback")===3');
    // The window comes back after a while: the store's own age rule decides, and a newer message reappears with no navigation.
    await run('fx.srv.items=[fx.make("After a while")], fx.srv.generatedAt=fx.iso(0), fx.skew(120000)');
    await run('fx.blur()');
    await sleep(200);
    await run('fx.focus()');
    await until('fx.m().panel', 'regaining focus after the quiet minute reads once');
    assert.equal(await run('fx.count("homeBriefing")'), 2, 'exactly one more read, no polling');
    await noWrite('reappearance');
    pass('Last dismissal collapses with no empty panel; Look again and a returning window bring a message back, one read each, no navigation');

    // 4. Expiry: the panel leaves when the message does, and the store reads once afterwards and restores it.
    await run('fx.mount("free",1400,{fast:true,items:[{headline:"Soon gone",ttl:1500}]})');
    await settled(true, 'expiry');
    await until('fx.m().panel===false', 'expiry collapses the panel');
    assert.equal((await m()).tops.activity, 0, 'after expiry Activity is at the top');
    await run('fx.srv.items=[fx.make("Fresh")], fx.srv.generatedAt=fx.iso(0), fx.skew(61000)');
    await until('fx.m().panel', 'the single read after the quiet minute restores it');
    assert.equal(await run('fx.count("homeBriefing")'), 2);
    pass('Expiry collapses the panel on time and the store\u2019s one follow-up read restores it with no interaction');

    // 5. A failed read keeps what is cached, and with nothing cached shows a small status and Retry instead of a panel.
    await run('fx.mount("free",1400,{items:["Saturday has opened up."]})');
    await settled(true, 'cache');
    await run('fx.srv.fail="Network down", fx.skew(400000)');
    await run('fx.blur()');
    await sleep(200);
    await run('fx.focus()');
    await until('fx.count("homeBriefing")===2');
    await sleep(300);
    now = await m();
    assert.equal(now.panel, true, 'a failed read keeps the cached message');
    await run('fx.mount("free",1400,{fail:"Network down"})');
    await until('fx.count("homeBriefing")===1');
    await until('fx.m().head && fx.m().head.includes("could not be read")', 'a quiet status in the header');
    now = await m();
    assert.equal(now.panel, false, 'a failure with nothing cached takes no panel');
    assert.equal(now.tops.activity, 0);
    assert.equal(await run('fx.has("Retry")'), true, 'Retry is offered');
    await shot('free-offline-header');
    await run('fx.srv.fail=null, fx.srv.items=[' + one + ']');
    await run('fx.press("Retry")');
    await until('fx.m().panel', 'Retry restores the panel');
    pass('A failed read keeps the cached message; with none cached the header says the read failed and offers Retry, and Retry restores the panel');

    // 6. Edit Home keeps the panel so it can still be configured; cancelling or saving never saves a shifted row.
    await resize(1400);
    for (const kind of ['free', 'custom']) {
        await run('fx.mount(' + JSON.stringify(kind) + ',1400,{state:"empty"})');
        await settled(false, kind + ' edit');
        await run('fx.press("Edit Home")');
        await until('fx.m().panel', kind + ': Edit Home shows the panel');
        now = await m();
        assert.equal(now.words, true, kind + ': Edit Home says why the panel is quiet');
        assert.ok(now.tops.briefing === 0 && now.tops.activity >= (kind === 'free' ? 100 : 0), kind + ': the panel holds its place in Edit Home (' + JSON.stringify(now.tops) + ')');
        await shot(kind + '-edit-empty');
        await run('fx.press("Cancel")');
        await until('fx.m().panel===false', kind + ': Cancel collapses again');
        await noWrite(kind + ' cancel');
        await run('fx.press("Edit Home")');
        await until('fx.m().panel');
        await run('fx.press("Save layout")');
        await until('fx.m().panel===false', kind + ': Save collapses again');
        const before = JSON.parse(await run('fx.before')), after = await run('fx.saved()');
        const box = layout => Object.fromEntries(layout.items.map(item => [item.id, [item.x, item.y, item.w, item.h, item.hidden]]));
        assert.deepEqual(box(after), box(before), kind + ': saving from Edit Home keeps the saved rows, not the reclaimed ones');
        assert.equal((await m()).words, false);
    }
    pass('Edit Home shows and configures the quiet panel; Cancel writes nothing and Save keeps the saved rows');

    // 7. A widget the owner removed is neither shown nor read, and the rest is untouched; the briefing alone leaves a blank page, not "no widgets".
    await run('fx.mount("removed",1400,{items:["Saturday has opened up."]})');
    await sleep(900);
    now = await m();
    assert.equal(await run('fx.count("homeBriefing")'), 0, 'a removed widget makes no read');
    assert.equal(now.panel, false);
    assert.equal(now.head, null, 'no header status for a removed widget');
    assert.deepEqual([...now.ids].sort(), shown, 'the other widgets stay');
    await noWrite('removed');
    await run('fx.mount("alone",1400,{state:"empty"})');
    await settled(false, 'alone');
    assert.equal((await m()).body.includes('no widgets'), false, 'the only widget being quiet is not "no widgets"');
    await shot('alone-empty');
    pass('A removed widget is not read, shown or counted in the header; with the message the only widget the page is just its header');

    // 8. Nothing polls: several quiet seconds add no reads.
    await run('fx.mount("free",1400,{state:"empty"})');
    await settled(false, 'idle');
    await sleep(2500);
    assert.equal(await run('fx.calls.filter(call => call.operation.startsWith("homeBriefing")).length'), 1, 'one read, none after it');
    pass('A quiet Home makes one read and no more while it sits');

    window.destroy();
    return log;
};
app.whenReady().then(async () => {
    const log = await check();
    console.log(log.map(line => ' - ' + line).join('\n'));
    app.exit(0);
}).catch(error => {
    console.error(error);
    app.exit(1);
});
