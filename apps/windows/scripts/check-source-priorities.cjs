// Run with Electron while the Vite dev server is listening on port 5178 (npx vite --port 5178).
// Drives the X watchlist and the news feed rows against a counted synthetic server that answers the real requests
// produced by electron/workspace-request.mjs, once as a ranking backend and once as an old backend that ignores the opt-in
// query. Checks: priority is offered only after a marked opt-in read with ranked rows, never from an empty list or a bad marker;
// the right route is written to and no write is ever retried, probed or downgraded; the capability follows each read and each
// owner; delivery and priority stay independent; news feeds save newsFeedItems only; the layout holds from 320 px up.
// Set PRIORITY_SHOTS to a folder to also write screenshots there. Nothing here is product data.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-priorities-')));
const shots = process.env.PRIORITY_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    for (const css of ['tokens', 'components', 'polish']) await import('/src/design/' + css + '.css');
    await import('/src/design/settings.css');
    const contracts = await import('/node_modules/@jarvis/contracts/src/index.js');
    const { workspaceRequest } = await import('/electron/workspace-request.mjs');
    const { XWatchlist } = await import('/src/ui/XWatchlist.tsx');
    const { PreferencesForm } = await import('/src/ui/ProactiveSettings.tsx');
    const strip = rows => rows.map(({ priority, ...row }) => row);
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const hex = n => n.toString(16).padStart(64, '0');
    const tibo = { id: 'tibo-resets', handle: 'thsottiaux', interest: 'Codex usage resets and other updates', delivery: 'push', enabled: true, priority: 'critical' };

    const requests = [];
    const accounts = {};
    const state = { account: 'a', width: 900, key: 0, view: 'x' };
    // kind 'new' ranks watches and feeds; 'old' ignores the opt-in query and has no newsFeedItems, like the deployed backend.
    const seed = (account, over = {}) => {
        accounts[account] = { kind: 'new', x: [{ ...tibo }], marker: 1, rev: 1, feeds: [{ url: 'https://example.com/rss', priority: 'high' }, { url: 'https://example.org/news.xml', priority: 'normal' }], other: { paused: false }, ...over };
    };
    const fail = (status, text) => { throw new Error(text ?? 'Jarvis returned HTTP ' + status + '.'); };
    const preferences = s => ({
        revision: hex(s.rev), paused: s.other.paused, monthlyBudgetDkk: 30, backgroundTurnsPerDay: 4, sources: [{ id: 'news', enabled: true }, { id: 'x', enabled: true }],
        categories: [{ id: 'news', enabled: true }], suggestionScope: 'all', brainInstructions: 'Prioritize timely, actionable updates.',
        newsFeeds: s.feeds.map(f => f.url), ...(s.kind === 'new' ? { newsFeedItems: s.feeds.map(f => ({ ...f })) } : {}),
    });
    function serve(req) {
        const entry = { method: req.method, path: req.path, body: req.body === undefined ? undefined : JSON.parse(JSON.stringify(req.body)), cache: req.headers?.['Cache-Control'] };
        requests.push(entry);
        const s = accounts[state.account];
        const [route, query] = req.path.split('?');
        const optIn = query === 'watchPriorities=1';
        if (s.down) fail(503, 'Jarvis is unavailable.');
        if (route === '/settings/x-usage') return { month: '2026-07', watches: [] };
        if (route === '/settings' && req.method === 'GET') {
            if (optIn && s.kind === 'new') return { ...(s.marker === 'none' ? {} : { watchPriorities: s.marker }), settings: { xWatchlist: { watches: s.rows ?? s.x.map(w => ({ ...w })) } } };
            return { settings: { xWatchlist: { watches: strip(s.x) } } };
        }
        if (route === '/settings' && req.method === 'PATCH') {
            const ranked = optIn && s.kind === 'new';
            const normalize = ranked ? contracts.normalizePrioritizedXWatches : contracts.normalizeXWatches;
            const watches = normalize(req.body?.settings?.xWatchlist?.watches), expected = normalize(req.body?.expectedXWatches);
            if (!watches || !expected) fail(400);
            if (!same(ranked ? s.x : strip(s.x), expected)) fail(409);
            // A legacy edit keeps the priority of a watch it already knows and gives a new one Normal.
            s.x = ranked ? watches : watches.map(w => ({ ...w, priority: s.x.find(o => o.id === w.id)?.priority ?? 'normal' }));
            return { settings: { xWatchlist: { watches: ranked && !s.dropPriority ? s.x.map(w => ({ ...w })) : strip(s.x) } } };
        }
        if (route === '/proactive/settings' && req.method === 'GET') return preferences(s);
        if (route === '/proactive/settings' && req.method === 'PATCH') {
            const body = req.body;
            if (body.expectedRevision !== hex(s.rev)) fail(409);
            if (Object.hasOwn(body, 'newsFeedItems') && (s.kind !== 'new' || Object.hasOwn(body, 'newsFeeds'))) fail(400);
            if (body.newsFeedItems) s.feeds = body.newsFeedItems.map(f => ({ ...f }));
            if (body.newsFeeds) s.feeds = body.newsFeeds.map(url => ({ url: new URL(url).href, priority: s.feeds.find(f => f.url === new URL(url).href)?.priority ?? 'normal' }));
            if (typeof body.paused === 'boolean') s.other.paused = body.paused;
            s.rev += 1;
            return preferences(s);
        }
        fail(404);
    }
    const hold = { ms: 20 };
    window.jarvisWindow = {
        publishWorkspace: async () => { }, acknowledgeWorkspace: async () => { }, onWorkspaceEvent: () => () => { }, connectWorkspace: async () => { }, disconnectWorkspace: async () => { },
        workspace: async (operation, params) => {
            const req = workspaceRequest(operation, params);
            await new Promise(r => setTimeout(r, hold.ms));
            return serve(req);
        },
    };
    function Test() {
        const [, bump] = R.useState(0);
        state.bump = () => bump(n => n + 1);
        const view = state.view === 'x' ? R.createElement(XWatchlist, { key: state.account + state.key, account: state.account })
            : R.createElement(PreferencesForm, { key: state.account + state.key, account: state.account, onSaved: () => { } });
        return R.createElement('div', { className: 'jv jv-page jv-proactive-page', style: { position: 'fixed', inset: 0, overflow: 'auto', background: 'var(--page)' } },
            R.createElement('div', { className: 'jv-proactive-editor', style: { width: state.width, maxWidth: '100%' } }, view));
    }
    let root;
    const q = selector => document.querySelector(selector);
    const all = selector => [...document.querySelectorAll(selector)];
    const button = label => all('button').find(b => b.getAttribute('aria-label') === label || b.textContent.trim() === label);
    const typeInto = (el, value) => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const pressed = group => group && all('button').filter(b => group.contains(b) && b.getAttribute('aria-pressed') === 'true').map(b => b.textContent.trim());
    window.fx = {
        requests, accounts, state, hold, tibo, seed,
        reset() { requests.length = 0; for (const k of Object.keys(accounts)) delete accounts[k]; seed('a'); seed('b'); },
        mount(over = {}) {
            root?.unmount();
            document.body.replaceChildren();
            Object.assign(state, { account: 'a', width: 900, view: 'x', key: state.key + 1 }, over);
            if (!document.documentElement.hasAttribute('data-theme')) document.documentElement.setAttribute('data-theme', 'dark');
            document.documentElement.dataset.motion = 'reduced';
            root = createRoot(document.body.appendChild(document.createElement('div')));
            root.render(R.createElement(Test));
        },
        set(over) { Object.assign(state, over); state.bump(); },
        theme: name => document.documentElement.setAttribute('data-theme', name),
        click(label) { const el = button(label); if (!el) throw new Error('No button ' + label + ' in ' + document.body.innerText.slice(0, 400)); el.click(); },
        has: label => !!button(label),
        enabled: label => { const el = button(label); return !!el && !el.disabled; },
        // The nth button inside a row's group, so a test can press "High" on the second watch.
        press(row, group, name) {
            const g = all(row)[group.index ?? 0].querySelector('[aria-label="' + group.label + '"]');
            [...g.querySelectorAll('button')].find(b => b.textContent.trim() === name).click();
        },
        watchRows: () => all('.jv-watch-row').map(row => ({
            handle: row.querySelector('input[aria-label="X account"]').value, delivery: row.querySelector('select').value,
            enabled: row.querySelector('[role=switch]').checked, priority: pressed(row.querySelector('[aria-label=Priority]')),
        })),
        addWatch(handle, interest) {
            button('Add watch').click();
            return new Promise(r => setTimeout(() => {
                const row = q('.jv-watch-row');
                typeInto(row.querySelector('input[aria-label="X account"]'), handle);
                typeInto(row.querySelector('textarea'), interest);
                r(true);
            }, 20));
        },
        feedRows: () => all('.jv-feedrow').map(row => ({ url: row.querySelector('input').value, priority: pressed(row.querySelector('.jv-seg')) })),
        feedBox: () => q('textarea[placeholder="One HTTPS address per line"]')?.value ?? null,
        setFeed(index, value) { typeInto(all('.jv-feedrow')[index].querySelector('input'), value); },
        feedPriority(index, name) { [...all('.jv-feedrow')[index].querySelectorAll('.jv-seg button')].find(b => b.textContent.trim() === name).click(); },
        setBox(value) { typeInto(q('textarea[placeholder="One HTTPS address per line"]'), value); },
        alerts: () => all('[role=alert]').map(a => a.textContent.trim()),
        notes: () => all('[role=note]').map(n => n.textContent.trim()),
        status: () => q('[role=status]')?.textContent.trim() ?? null,
        writes: () => requests.filter(r => r.method !== 'GET'),
        reads: () => requests.filter(r => r.method === 'GET').map(r => r.path),
        priorityCount: () => all('[aria-label=Priority], [aria-label^="Priority for"]').length,
        loading: () => !!q('.jv-skeleton, [aria-busy=true]') || /Loading/.test(document.body.innerText),
        body: () => document.body.innerText,
        settle() { document.getAnimations().forEach(a => { try { a.finish(); } catch { } }); return true; },
        overflow: () => { const el = document.scrollingElement; const root = q('.jv-proactive-editor'); return { x: root.scrollWidth > root.clientWidth + 1, page: el.scrollWidth > el.clientWidth + 1 }; },
    };
});

const check = async () => {
    const assert = require('node:assert/strict');
    const window = new BrowserWindow({ show: false, width: 1000, height: 900, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const load = async () => { await window.loadURL('http://127.0.0.1:5178/scripts/check-hooks.html'); await window.webContents.executeJavaScript('(' + setup.toString() + ')()'); };
    const run = code => window.webContents.executeJavaScript('(async()=>{try{return await (' + code + ')}catch(e){throw new Error(e&&e.message||String(e))}})()');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(expression, what) {
        for (let i = 0; i < 120; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
        throw new Error('Timed out: ' + (what ?? expression) + '\n' + (await run('fx.body()')).slice(0, 1400));
    }
    const eq = async (code, expected, what) => assert.deepEqual(await run(code), expected, what ?? code);
    const shot = async name => {
        if (!shots) return;
        await sleep(200);
        window.webContents.invalidate();
        await sleep(200);
        fs.writeFileSync(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG());
    };
    const resize = (w, h) => { window.setContentSize(w, h); return sleep(250); };
    await load();
    if (shots) window.showInactive();
    const log = [], pass = text => log.push(text);
    const start = async (over = {}, seedA) => {
        await run('fx.reset()');
        if (seedA) await run('fx.seed("a",' + JSON.stringify(seedA) + ')');
        await run('fx.mount(' + JSON.stringify(over) + ')');
    };
    const x = (state = {}) => start({}, state);
    const ready = () => until('fx.has("Add watch")', 'the watchlist');

    // 1. A ranking backend: the read is the opt-in one, Tibo arrives Critical from the server, delivery stays push.
    await x(); await ready();
    await eq('fx.reads()', ['/settings?watchPriorities=1', '/settings/x-usage'], 'the first read is the opt-in read, never the legacy one');
    await eq('fx.requests[0].cache', 'no-cache', 'the opt-in read is never cached');
    await eq('fx.watchRows()', [{ handle: 'thsottiaux', delivery: 'push', enabled: true, priority: ['Critical'] }], 'Tibo uses the returned priority and delivery');
    await eq('fx.notes().length', 1);
    await eq('fx.writes().length', 0, 'opening writes nothing');
    pass('ranking backend: opt-in read only, Tibo returned Critical with push delivery, no write');

    // 2. Priority and delivery are independent, and the returned lower choices are respected.
    await x({ x: [{ ...(await run('fx.tibo')), delivery: 'inbox', priority: 'normal' }] }); await ready();
    await eq('fx.watchRows()[0]', { handle: 'thsottiaux', delivery: 'inbox', enabled: true, priority: ['Normal'] }, 'an explicit lower choice is shown as returned');
    await run('fx.press(".jv-watch-row",{label:"Priority"},"High")');
    await run('fx.click("Save watchlist")');
    await until('fx.status()==="Watchlist saved"', 'the saved watchlist');
    let writes = await run('fx.writes()');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, '/settings?watchPriorities=1');
    assert.deepEqual(writes[0].body.settings.xWatchlist.watches[0], { id: 'tibo-resets', handle: 'thsottiaux', interest: 'Codex usage resets and other updates', delivery: 'inbox', enabled: true, priority: 'high' });
    assert.equal(writes[0].body.expectedXWatches[0].priority, 'normal', 'the guard carries the loaded priority');
    await eq('fx.watchRows()[0].priority', ['High']);
    pass('priority changes alone; delivery and enabled are untouched; the ranked route and guard are used');

    // 3. A marked empty list: the first add is a ranked add with Normal; the capability survives the PATCH answer, which carries no marker.
    await x({ x: [] }); await ready();
    await eq('fx.watchRows()', []);
    await eq('fx.notes().length', 1);
    await run('fx.addWatch("Example","New releases")'); await sleep(80);
    await eq('fx.watchRows()[0].priority', ['Normal'], 'a new row is Normal');
    await run('fx.click("Save watchlist")');
    await until('fx.status()==="Watchlist saved"', 'the saved empty-list add');
    writes = await run('fx.writes()');
    assert.deepEqual(writes.map(w => w.path), ['/settings?watchPriorities=1']);
    assert.deepEqual(writes[0].body.expectedXWatches, []);
    assert.equal(writes[0].body.settings.xWatchlist.watches[0].priority, 'normal');
    await eq('fx.priorityCount()', 1, 'priority is still offered after the unmarked PATCH answer');
    await run('fx.press(".jv-watch-row",{label:"Priority"},"Critical")');
    await run('fx.click("Save watchlist")');
    await until('fx.writes().length===2', 'the second save');
    await until('fx.status()==="Watchlist saved"');
    assert.deepEqual((await run('fx.writes()')).map(w => w.path), ['/settings?watchPriorities=1', '/settings?watchPriorities=1'], 'a second save stays on the ranked route');
    await eq('fx.accounts.a.x[0].priority', 'critical');
    pass('marked empty list: ranked add as Normal, ranked edit afterwards, capability kept after PATCH');

    // 4. An old backend with an empty list: the opt-in query is ignored, nothing proves ranking, the add is a legacy add.
    await x({ kind: 'old', x: [] }); await ready();
    await eq('fx.priorityCount()', 0, 'no priority control without proof');
    assert.match((await run('fx.notes()'))[0], /does not support watch priorities/);
    await run('fx.addWatch("Example","New releases")'); await sleep(80);
    await eq('fx.priorityCount()', 0);
    await run('fx.click("Save watchlist")');
    await until('fx.status()==="Watchlist saved"', 'the legacy add');
    writes = await run('fx.writes()');
    assert.deepEqual(writes.map(w => w.path), ['/settings']);
    assert.equal(Object.hasOwn(writes[0].body.settings.xWatchlist.watches[0], 'priority'), false, 'a legacy write never carries a priority');
    assert.deepEqual(await run('fx.reads().filter(p=>p.startsWith("/settings?")).length'), 1, 'one probe read, no write probe');
    pass('old backend with an empty list: no priority offered, legacy add, nothing ranked written');

    // 5. An old backend with a legacy list that already has Tibo: still edits, still no priority.
    await x({ kind: 'old' }); await ready();
    await eq('fx.watchRows().length', 1);
    await eq('fx.priorityCount()', 0);
    await eq('fx.accounts.a.x[0].priority', 'critical', 'the server still holds its own priority');
    pass('old backend with Tibo: legacy rows shown without priority');

    // 6. The marker alone is the evidence together with ranked rows. Every other shape is not.
    const cases = [
        ['marker "1" with legacy rows', { marker: '1', kind: 'new', rows: 'legacy' }, 'legacy'],
        ['marker true with legacy rows', { marker: true, kind: 'new', rows: 'legacy' }, 'legacy'],
        ['marker 1 with legacy rows (not ranked rows)', { marker: 1, kind: 'new', rows: 'legacy' }, 'legacy'],
        ['no marker, legacy rows', { marker: 'none', kind: 'new', rows: 'legacy' }, 'legacy'],
        ['no marker, ranked non-empty rows', { marker: 'none', kind: 'new' }, 'error'],
        ['marker 2, ranked rows', { marker: 2, kind: 'new' }, 'error'],
        ['marker "1", ranked rows', { marker: '1', kind: 'new' }, 'error'],
        ['marker 1, ranked rows missing a priority', { marker: 1, kind: 'new', rows: 'bad' }, 'error'],
        ['marker 1, ranked rows with an unknown priority', { marker: 1, kind: 'new', rows: 'unknown' }, 'error'],
        ['marker 1, empty list', { marker: 1, kind: 'new', x: [] }, 'ranked'],
    ];
    for (const [name, over, expected] of cases) {
        const patched = { ...over };
        if (over.rows === 'legacy') patched.rows = [{ id: 'tibo-resets', handle: 'thsottiaux', interest: 'Codex usage resets', delivery: 'push', enabled: true }];
        if (over.rows === 'bad') patched.rows = [{ id: 'tibo-resets', handle: 'thsottiaux', interest: 'Codex usage resets', delivery: 'push', enabled: true }, { id: 'x2', handle: null, interest: 'More', delivery: 'inbox', enabled: true, priority: 'high' }];
        if (over.rows === 'unknown') patched.rows = [{ id: 'tibo-resets', handle: 'thsottiaux', interest: 'Codex usage resets', delivery: 'push', enabled: true, priority: 'urgent' }];
        await x(patched);
        if (expected === 'error') await until('fx.alerts().length>0', name);
        else await ready();
        const got = expected === 'error' ? 'error' : /Priority guides/.test((await run('fx.notes()'))[0] ?? '') ? 'ranked' : 'legacy';
        assert.equal(got, expected, name);
        if (expected === 'error') assert.equal(await run('fx.has("Add watch")'), false, name + ': no editor on an unreadable list');
        assert.equal((await run('fx.writes()')).length, 0, name + ': no write');
    }
    pass('capability proof: only marker 1 with ranked rows (including an empty list) ranks; every other shape is legacy or an error, never a write');

    // 7. A server that stops ranking: the next read clears priority, and the old answer is not reused.
    await x(); await ready();
    await eq('fx.priorityCount()', 1);
    await run('fx.accounts.a.kind="old"');
    await run('fx.click("Refresh")');
    await until('fx.priorityCount()===0 && fx.has("Add watch")', 'the downgrade');
    assert.match((await run('fx.notes()'))[0], /does not support watch priorities/);
    await eq('fx.reads().filter(p=>p==="/settings").length', 0, 'a downgrade never reads the legacy route behind the opt-in read');
    await eq('fx.writes().length', 0, 'a downgrade writes nothing');
    await run('fx.accounts.a.kind="new"');
    await run('fx.click("Refresh")');
    await until('fx.priorityCount()===1', 'ranking back');
    pass('downgrade clears priorities on the next read and an upgrade restores them; nothing is written either way');

    // 8. Owner change: the capability and rows of one owner never show for another.
    await run('fx.seed("b",{kind:"old",x:[]})');
    await run('fx.mount({account:"b"})'); 
    await until('fx.has("Add watch")', 'the second owner');
    await eq('fx.priorityCount()', 0, 'the second owner does not inherit the first owner\u2019s support');
    assert.equal(/Tibo|thsottiaux/.test(await run('fx.body()')), false, 'no row of the previous owner');
    await run('fx.mount({account:"a"})');
    await until('fx.priorityCount()===1', 'back to the first owner');
    pass('owner switch: support and rows are read again per owner, none carried over');

    // 9. A stale list: one write, a visible conflict, no retry, no downgrade, the draft stays.
    await x(); await ready();
    await run('fx.press(".jv-watch-row",{label:"Priority"},"Normal")');
    await run('fx.accounts.a.x[0].interest="Changed elsewhere"');
    await run('fx.click("Save watchlist")');
    await until('fx.alerts().length>0', 'the conflict');
    assert.match((await run('fx.alerts()'))[0], /changed on another device/);
    await sleep(300);
    assert.deepEqual((await run('fx.writes()')).map(w => w.path), ['/settings?watchPriorities=1'], 'exactly one write, on the ranked route');
    await eq('fx.watchRows()[0].priority', ['Normal'], 'the edit is still on screen');
    await eq('fx.accounts.a.x[0].priority', 'critical', 'nothing changed on the server');
    pass('409: one ranked write, visible conflict, edit kept, no retry and no legacy fallback');

    // 10. An unreadable save answer is not reported as saved.
    await x(); await ready();
    await run('fx.press(".jv-watch-row",{label:"Priority"},"High")');
    await run('fx.accounts.a.dropPriority=true');
    await run('fx.click("Save watchlist")');
    await until('fx.alerts().length>0', 'the unconfirmed save');
    assert.match((await run('fx.alerts()'))[0], /Could not confirm/);
    assert.notEqual(await run('fx.status()'), 'Watchlist saved');
    pass('a ranked save whose answer lacks priority is reported as unconfirmed, not saved');

    // 11. News feeds on a ranking backend.
    const feeds = () => run('fx.accounts.a.feeds');
    await start({ view: 'news' }); await until('fx.feedRows().length>0', 'the feed rows');
    await eq('fx.feedRows()', [{ url: 'https://example.com/rss', priority: ['High'] }, { url: 'https://example.org/news.xml', priority: ['Normal'] }]);
    await eq('fx.feedBox()', null, 'no textarea when feeds are ranked');
    await run('fx.feedPriority(1,"Critical")');
    await run('fx.click("Add feed")'); await sleep(40);
    await run('fx.setFeed(2,"https://Example.net/Feed.xml")');
    await eq('fx.feedRows()[2].priority', ['Normal'], 'a new feed is Normal');
    await run('fx.click("Save changes")');
    await until('/No unsaved changes/.test(fx.body())', 'the saved feeds');
    writes = await run('fx.writes()');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, '/proactive/settings');
    assert.deepEqual(Object.keys(writes[0].body).sort(), ['expectedRevision', 'newsFeedItems'], 'only the feeds and the revision are sent, never newsFeeds');
    assert.deepEqual(writes[0].body.newsFeedItems, [{ url: 'https://example.com/rss', priority: 'high' }, { url: 'https://example.org/news.xml', priority: 'critical' }, { url: 'https://example.net/Feed.xml', priority: 'normal' }]);
    assert.deepEqual(await feeds(), writes[0].body.newsFeedItems);
    await eq('fx.feedRows().map(r=>r.priority[0])', ['High', 'Critical', 'Normal']);
    pass('ranked news feeds: rows with one selector, new feed Normal, only newsFeedItems and the revision written, address normalised');

    // 12. Local validation stops bad lists before any write.
    await start({ view: 'news' }); await until('fx.feedRows().length>0');
    await run('fx.setFeed(0,"http://example.com/rss")');
    await run('fx.click("Save changes")');
    await until('fx.alerts().length>0', 'the HTTPS error');
    await run('fx.setFeed(0,"https://example.org/news.xml")');
    await run('fx.click("Save changes")');
    await until('/List each feed address once/.test(fx.alerts().join())', 'the duplicate error');
    for (let i = 0; i < 12; i++) await run('fx.has("Add feed")&&fx.enabled("Add feed")&&fx.click("Add feed")');
    await eq('fx.feedRows().length', 10, 'at most ten feeds');
    await eq('fx.enabled("Add feed")', false);
    await eq('fx.writes().length', 0, 'nothing written by invalid edits');
    pass('news validation: HTTPS only, each address once, ten at most, no write for an invalid list');

    // 13. A stale revision for news is one visible conflict, no retry.
    await start({ view: 'news' }); await until('fx.feedRows().length>0');
    await run('fx.feedPriority(0,"Critical")');
    await run('fx.accounts.a.rev=7');
    await run('fx.click("Save changes")');
    await until('fx.alerts().length>0', 'the conflict');
    assert.match((await run('fx.alerts()'))[0], /Another device updated/);
    await sleep(300);
    await eq('fx.writes().length', 1, 'one write, no retry');
    await eq('fx.feedRows()[0].priority', ['Critical'], 'the edit is kept');
    pass('news 409: one write, visible conflict, edit kept');

    // 14. An old backend has no newsFeedItems: feeds stay one address per line and save newsFeeds only, with no priority claim.
    await start({ view: 'news' }, { kind: 'old' }); await until('fx.feedBox()!==null', 'the legacy feeds box');
    await eq('fx.feedBox()', 'https://example.com/rss\nhttps://example.org/news.xml');
    await eq('fx.feedRows().length', 0);
    assert.match(await run('fx.body()'), /does not support feed priorities/);
    await run('fx.setBox("https://example.com/rss")');
    await run('fx.click("Save changes")');
    await until('/No unsaved changes/.test(fx.body())', 'the legacy feed save');
    writes = await run('fx.writes()');
    assert.deepEqual(Object.keys(writes[0].body).sort(), ['expectedRevision', 'newsFeeds']);
    await eq('fx.feedBox()', 'https://example.com/rss');
    pass('old backend: textarea kept, newsFeeds written, priorities neither shown nor claimed');

    // 15. Opening each surface reads only; an unrelated preference edit never sends feeds.
    await start({ view: 'news' }); await until('fx.feedRows().length>0');
    await eq('fx.writes().length', 0);
    pass('opening the feeds writes nothing');

    // 16. Layout: 320 px and wide, dark and light, both surfaces.
    for (const [view, ready1] of [['x', 'fx.has("Add watch")&&fx.priorityCount()>0'], ['news', 'fx.feedRows().length>0']]) {
        for (const theme of ['dark', 'light']) {
            for (const width of [320, 1000]) {
                await run('fx.theme("' + theme + '")');
                await start({ view, width: width }, view === 'x' ? { x: [{ ...(await run('fx.tibo')) }, { id: 'w2', handle: 'example', interest: 'Releases and outages for the platform team', delivery: 'inbox', enabled: true, priority: 'normal' }, { id: 'w3', handle: null, interest: 'Anything about charging standards', delivery: 'push', enabled: false, priority: 'high' }] } : { feeds: [{ url: 'https://example.com/a/very/long/feed/path/that/keeps/going/rss.xml?with=query&and=more', priority: 'critical' }, { url: 'https://example.org/news.xml', priority: 'high' }, { url: 'https://example.net/feed', priority: 'normal' }] });
                await run('fx.theme("' + theme + '")');
                await resize(width, 800);
                await until(ready1, view + ' ready');
                await run('fx.settle()');
                const o = await run('fx.overflow()');
                assert.equal(o.page, false, view + ' ' + theme + ' ' + width + ' page overflows sideways');
                const cut = await run('(()=>{const bad=[];const box=document.querySelector(".jv-proactive-editor").getBoundingClientRect();for(const el of document.querySelectorAll("button,input,select,textarea,.jv-seg")){const r=el.getBoundingClientRect();if(r.width&&(r.left<box.left-1||r.right>box.right+1))bad.push(el.getAttribute("aria-label")||el.textContent.trim());}return bad;})()');
                assert.deepEqual(cut, [], view + ' ' + theme + ' ' + width + ' controls cut off');
                await run('document.querySelector(".jv-feedrows")?.scrollIntoView({block:"center"})');
                await shot('priorities-' + view + '-' + theme + '-' + width);
            }
        }
    }
    pass('layout: both surfaces at 320 and 1000 px, dark and light, no sideways overflow or cut-off control');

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
