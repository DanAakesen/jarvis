// Run with Electron while the Vite dev server is listening on port 5178 (npx vite --port 5178).
// Drives the PI activity and Outreach tabs of the Proactive overview against a counted synthetic server that answers the real
// requests produced by electron/workspace-request.mjs. Checks: wakes group by local day and keep every check; the primary
// outcome, the other outcomes, reasons and messages read honestly for current and old payloads; links open only through the
// safe opener; opening writes nothing; Outreach shows only unrated messages by default; a message moves to Reviewed only on a
// confirmed answer for the same id and rating; failures, wrong answers, duplicate clicks, stale re-reads and owner switches
// never move, duplicate or leak a row; drafts survive the toggle; counts follow the loaded rows; the layout holds from 320 px up.
// Set PI_SHOTS to a folder to also write screenshots there. Nothing here is product data.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-pi-activity-')));
const shots = process.env.PI_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    for (const css of ['tokens', 'components', 'polish']) await import('/src/design/' + css + '.css');
    await import('/src/design/settings.css');
    await import('/src/ui/proactive.css');
    const { workspaceRequest } = await import('/electron/workspace-request.mjs');
    const { WakeLog, OutreachLog } = await import('/src/ui/ProactiveInsights.tsx');
    const { noteDrafts } = await import('/src/ui/proactive-outreach.ts');

    const u = n => '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0');
    const at = (daysAgo, h, m = 0) => { const d = new Date(); d.setDate(d.getDate() - daysAgo); d.setHours(h, m, 0, 0); return d.toISOString(); };
    const longLink = 'https://example.com/a/very/long/path/that/keeps/going/and/going/report.html?with=query&and=more&even=more';
    const wakes = () => [
        { id: 'w1', at: at(0, 9, 30), trigger: 'mixed', eventCount: 4, deliveryConfirmed: true, quietReason: null, lastSuccessfulCheckAt: null,
          outcomes: [{ code: 'note', line: 'Updated a PI document.', count: 3 }, { code: 'failed', line: 'The check did not finish. The model timed out.', count: 1, reason: 'model_timeout' }, { code: 'sent', line: 'Sent a Chat message.', count: 1 }],
          messages: [{ id: 'm1', text: 'Your flight moved to gate B4. Details: ' + longLink + '.\nSecond line stays.' }] },
        { id: 'w2', at: at(0, 9, 5), trigger: 'x', eventCount: 1, deliveryConfirmed: false, quietReason: 'no_new_evidence', lastSuccessfulCheckAt: null,
          outcomes: [{ code: 'quiet', line: 'Stayed quiet. The post was already covered.', count: 1, reason: 'covered' }], messages: [] },
        { id: 'w3', at: at(0, 7, 0), trigger: 'morning', eventCount: 6, deliveryConfirmed: false, quietReason: null, lastSuccessfulCheckAt: null,
          outcomes: [{ code: 'calendar', line: 'Updated the calendar.', count: 1 }, { code: 'task', line: 'Updated Vault Tasks.', count: 1 }], messages: [] },
        { id: 'w7', at: at(0, 6, 0), trigger: 'event', eventCount: 1, deliveryConfirmed: true, quietReason: null, lastSuccessfulCheckAt: null,
          outcomes: [{ code: 'asked', line: 'Asked you in Chat.', count: 2 }],
          messages: [{ id: 'm2', text: 'Open http://user:secret@evil.example/x or javascript:alert(1) or https://example.org/ok.' }] },
        { id: 'w4', at: at(1, 21, 10), trigger: 'scheduled', eventCount: 2, outcomes: [{ line: 'Updated a PI document.', count: 1 }], messages: [] },
        { id: 'w5', at: at(1, 12, 0), trigger: 'mixed', eventCount: 3, outcomes: [], messages: [], quietReason: 'missing_source', deliveryConfirmed: false },
        { id: 'w6', at: at(5, 8, 0), trigger: 'weather', eventCount: 1, outcomes: [{ code: 'notice_pending', line: 'A notice is waiting.', count: 1 }], messages: [] },
    ];
    const delivery = { push: { channel: 'push', status: 'sent', reason: null } };
    // The backend names every vote's version (a 64-character hex revision) and answers a write with the new one.
    let revisions = 0;
    const newRevision = () => (++revisions).toString(16).padStart(64, '0');
    const outreach = () => [
        { id: u(1), eventIds: [], tier: 'high', title: 'Your flight leaves from a new gate', body: 'Gate B4 now. Details: ' + longLink, why: 'Your flight leaves in 2 hours.', category: 'travel', batchId: 'b', itemId: 'i', delivery: [delivery.push], pushedAt: at(0, 9, 13), rating: null, ratingNote: null, ratedAt: null, createdAt: at(0, 9, 12) },
        { id: u(2), eventIds: [], tier: 'medium', title: 'Two tasks are due today', body: 'Send the invoice and call the dentist.', why: 'Sent by PI after its own review of what matters now.', category: 'todo', batchId: 'b', itemId: 'i', delivery: [{ channel: 'push', status: 'failed', reason: 'device_unregistered' }], pushedAt: null, rating: null, ratingNote: null, ratedAt: null, createdAt: at(0, 7, 40) },
        { id: u(3), eventIds: [], tier: 'low', title: 'A long message with no natural breaks', body: 'First paragraph.\n\nSecond paragraph with ' + 'x'.repeat(120) + ' and more.', why: '', category: 'news', batchId: 'b', itemId: 'i', delivery: [delivery.push], pushedAt: at(1, 18, 6), rating: null, ratingNote: null, ratedAt: null, createdAt: at(1, 18, 5) },
        { id: u(4), eventIds: [], tier: 'medium', title: 'The tennis court is free at 18:00', body: 'Court 2 is open this evening.', why: 'You booked it last week.', category: 'suggestion', batchId: 'b', itemId: 'i', delivery: [delivery.push], pushedAt: at(1, 8, 1), rating: 'up', ratingNote: 'Helpful', ratedAt: at(1, 9, 0), createdAt: at(1, 8, 0) },
        { id: u(5), eventIds: [], tier: 'low', title: 'Rain is expected tomorrow', body: 'Light rain from noon.', why: '', category: 'weather', batchId: 'b', itemId: 'i', delivery: [], pushedAt: at(3, 7, 1), rating: 'down', ratingNote: null, ratedAt: at(3, 9, 0), createdAt: at(3, 7, 0) },
    ].map(o => ({ ...o, revision: newRevision() }));

    const requests = [], opened = [];
    const accounts = {};
    const state = { account: 'a', width: 900, key: 0, view: 'outreach' };
    const seed = (account, over = {}) => { accounts[account] = { wakes: wakes(), outreach: outreach(), ...over }; };
    const fail = text => { throw new Error(text); };
    const knobs = { readMs: 20, writeMs: 20, failNext: 0, wrongRating: false, wrongId: false, down: false, readsFrozen: null };
    function serve(req, account) {
        const s = accounts[account];
        const [route] = req.path.split('?');
        if (req.method === 'GET') {
            if (s.down || knobs.down) fail('Jarvis is unavailable.');
            if (route === '/proactive/wakes') return { wakes: JSON.parse(JSON.stringify(s.wakes)) };
            if (route === '/proactive/outreach') return { outreach: JSON.parse(JSON.stringify(s.outreach)) };
            fail('404');
        }
        const match = /^\/proactive\/outreach\/([^/]+)\/feedback$/.exec(route);
        if (!match || req.method !== 'POST') fail('404');
        if (knobs.failNext > 0) { knobs.failNext -= 1; fail('Jarvis returned HTTP 500.'); }
        const row = s.outreach.find(o => o.id === match[1]);
        if (!row) fail('Jarvis returned HTTP 404.');
        const note = typeof req.body.note === 'string' ? req.body.note.trim() : '';
        row.rating = req.body.rating; row.ratingNote = note || null; row.ratedAt = new Date().toISOString(); row.revision = newRevision();
        const answer = JSON.parse(JSON.stringify(row));
        if (knobs.wrongRating) answer.rating = answer.rating === 'up' ? 'down' : 'up';
        if (knobs.wrongId) answer.id = u(99);
        return answer;
    }
    window.jarvisWindow = {
        publishWorkspace: async () => { }, acknowledgeWorkspace: async () => { }, onWorkspaceEvent: () => () => { }, connectWorkspace: async () => { }, disconnectWorkspace: async () => { },
        openWebLink: async url => { opened.push(url); },
        workspace: async (operation, params) => {
            const req = workspaceRequest(operation, params);
            const account = state.account;
            requests.push({ account, method: req.method, path: req.path, body: req.body === undefined ? undefined : JSON.parse(JSON.stringify(req.body)) });
            let result, error;
            try { result = serve(req, account); } catch (e) { error = e; }
            await new Promise(r => setTimeout(r, req.method === 'GET' ? knobs.readMs : knobs.writeMs));
            if (error) throw error;
            return result;
        },
    };
    function Test() {
        const [, bump] = R.useState(0);
        state.bump = () => bump(n => n + 1);
        const view = state.view === 'wakes' ? R.createElement(WakeLog, { account: state.account }) : R.createElement(OutreachLog, { account: state.account });
        return R.createElement('div', { className: 'jv jv-page jv-proactive-page', style: { position: 'fixed', inset: 0, overflow: 'auto', background: 'var(--page)' } },
            R.createElement('section', { className: 'jv-proactive', style: { width: state.width, maxWidth: '100%' } }, view));
    }
    let root;
    const q = selector => document.querySelector(selector);
    const all = selector => [...document.querySelectorAll(selector)];
    const item = title => all('.pa-item').find(a => a.querySelector('.pa-title').textContent === title);
    const wakeRow = title => all('.pa-row').find(a => a.querySelector('.pa-sum strong').textContent === title);
    const typeInto = (el, value) => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const rateButton = (title, name) => [...item(title).querySelectorAll('.pa-rate')].find(b => b.textContent.trim() === name);
    window.fx = {
        requests, opened, accounts, state, knobs, u, at,
        reset() {
            requests.length = 0; opened.length = 0; Object.assign(knobs, { readMs: 20, writeMs: 20, failNext: 0, wrongRating: false, wrongId: false, down: false });
            noteDrafts.keepOnly('\u0000');
            for (const k of Object.keys(accounts)) delete accounts[k];
            seed('a'); seed('b', { outreach: outreach().slice(0, 2).map(o => ({ ...o, id: u(200 + parseInt(o.id.slice(-2), 16)), title: 'Other owner ' + o.title })), wakes: [] });
        },
        seed,
        mount(over = {}) {
            root?.unmount();
            document.body.replaceChildren();
            Object.assign(state, { account: 'a', width: 900, view: 'outreach', key: state.key + 1 }, over);
            if (!document.documentElement.hasAttribute('data-theme')) document.documentElement.setAttribute('data-theme', 'dark');
            document.documentElement.dataset.motion = 'reduced';
            root = createRoot(document.body.appendChild(document.createElement('div')));
            root.render(R.createElement(Test));
        },
        set(over) { Object.assign(state, over); state.bump(); },
        theme: name => document.documentElement.setAttribute('data-theme', name),
        body: () => document.body.innerText,
        text: selector => q(selector)?.innerText ?? null,
        reads: () => requests.filter(r => r.method === 'GET').map(r => r.path),
        writes: () => requests.filter(r => r.method !== 'GET'),
        // What each write sent, with the guard shown as present or missing: no vote leaves without the revision it was based on.
        sent: () => requests.filter(r => r.method !== 'GET').map(w => ({ ...w.body, expectedRevision: /^[0-9a-f]{64}$/.test(w.body.expectedRevision) ? 'guarded' : 'MISSING' })),
        settle() { document.getAnimations().forEach(a => { try { a.finish(); } catch { } }); return true; },
        // PI activity
        groups: () => all('.pa-day').map(g => ({ head: g.querySelector('.pa-dayhead').innerText.replace(/\s+/g, ' ').trim(), rows: [...g.querySelectorAll('.pa-row')].map(r => r.querySelector('.pa-sum strong').textContent) })),
        wakeRows: () => all('.pa-row').map(r => ({ time: r.querySelector('.pa-time').textContent, title: r.querySelector('.pa-sum strong').textContent, meta: r.querySelector('.pa-meta').textContent, excerpt: r.querySelector('.pa-excerpt')?.textContent ?? null, expanded: r.querySelector('.pa-line').getAttribute('aria-expanded'), tone: r.dataset.tone })),
        toggleWake: title => wakeRow(title).querySelector('.pa-line').click(),
        wakeExtra: title => wakeRow(title).querySelector('.pa-extra')?.innerText ?? null,
        links: title => [...(wakeRow(title)?.querySelectorAll('a') ?? [])].map(a => ({ text: a.textContent, href: a.getAttribute('href'), title: a.title, inHeader: !!a.closest('.pa-line') })),
        clickLink: (title, index) => wakeRow(title).querySelectorAll('a')[index].click(),
        // Outreach
        filters: () => all('.pa-filters button').map(b => ({ name: b.childNodes[0].textContent, count: Number(b.querySelector('.pa-n').textContent), pressed: b.getAttribute('aria-pressed') })),
        filter: name => all('.pa-filters button').find(b => b.childNodes[0].textContent === name).click(),
        titles: () => all('.pa-item .pa-title').map(t => t.textContent),
        heads: () => all('.pa-day').map(g => g.querySelector('.pa-dayhead').innerText.replace(/\s+/g, ' ').trim()),
        meta: title => item(title).querySelector('.pa-meta').innerText.replace(/\s+/g, ' ').trim(),
        copy: title => item(title).querySelector('.pa-copy')?.textContent ?? null,
        openItem: title => item(title).querySelector('.pa-head').click(),
        extra: title => item(title).querySelector('.pa-extra')?.innerText ?? null,
        rate: (title, name) => rateButton(title, name).click(),
        rateTwice: (title, name) => { rateButton(title, name).click(); rateButton(title, name).click(); },
        pressedRatings: title => [...item(title).querySelectorAll('.pa-rate[aria-pressed]')].map(b => b.textContent.trim() + ':' + b.getAttribute('aria-pressed')),
        noteLabel: title => [...item(title).querySelectorAll('.pa-rate')].map(b => b.textContent.trim()).filter(t => /note/i.test(t)),
        noteToggle: title => [...item(title).querySelectorAll('.pa-rate')].find(b => /note/i.test(b.textContent)).click(),
        noteValue: title => item(title)?.querySelector('.pa-noteinput')?.value ?? null,
        noteMax: title => item(title)?.querySelector('.pa-noteinput')?.maxLength ?? null,
        setNote: (title, value) => typeInto(item(title).querySelector('.pa-noteinput'), value),
        itemMessage: title => item(title)?.querySelector('.pa-error, .pa-busy')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        tryAgain: title => [...item(title).querySelectorAll('.pa-error button')][0].click(),
        saveNote: title => [...item(title).querySelectorAll('.pa-rate')].find(b => b.textContent.trim() === 'Save note').click(),
        hasSave: title => !![...item(title)?.querySelectorAll('.pa-rate') ?? []].find(b => b.textContent.trim() === 'Save note'),
        focused: () => { const a = document.activeElement; return a?.closest('.pa-item') ? a.closest('.pa-item').querySelector('.pa-title').textContent + '|' + a.textContent.trim() : a?.textContent?.trim().replace(/\d+$/, '') ?? null; },
        live: () => q('.pa [role=status].jv-sr')?.textContent ?? '',
        refresh: () => q('button[aria-label^="Refresh"]').click(),
        alerts: () => all('[role=alert]').map(a => a.innerText.replace(/\s+/g, ' ').trim()),
        click: label => { const el = all('button').find(b => b.textContent.trim() === label || b.getAttribute('aria-label') === label); if (!el) throw new Error('No button ' + label + ' in ' + document.body.innerText.slice(0, 400)); el.click(); },
        state: () => document.querySelector('.pa-state')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        foot: () => document.querySelector('.pa-foot')?.innerText ?? null,
        loading: () => !!q('.jv-loading'),
        overflow: () => { const box = q('.jv-proactive'); return { x: box.scrollWidth > box.clientWidth + 1, page: document.scrollingElement.scrollWidth > document.scrollingElement.clientWidth + 1 }; },
        cut: () => { const bad = []; const box = q('.jv-proactive').getBoundingClientRect(); for (const el of document.querySelectorAll('.pa button, .pa input, .pa a')) { const r = el.getBoundingClientRect(); if (r.width && (r.left < box.left - 1 || r.right > box.right + 1)) bad.push((el.getAttribute('aria-label') || el.textContent).trim().slice(0, 30)); } return bad; },
        nativeMarkers: () => document.querySelectorAll('details, summary').length,
    };
});

const check = async () => {
    const assert = require('node:assert/strict');
    const window = new BrowserWindow({ show: false, width: 1000, height: 900, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const load = async () => { await window.loadURL('http://127.0.0.1:5178/scripts/check-hooks.html'); await window.webContents.executeJavaScript('(' + setup.toString() + ')()'); };
    window.webContents.on('console-message', (event, ...rest) => { const level = event.level ?? rest[0]; if (level === 'error' || level === 3) console.error('renderer:', event.message ?? rest[1]); });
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
    const start = async (over = {}) => { await run('fx.reset()'); await run('fx.mount(' + JSON.stringify(over) + ')'); };
    const outreach = async (over = {}) => { await start(over); await until('fx.titles().length>0||fx.state()', 'outreach'); };
    const wakes = async (over = {}) => { await start({ view: 'wakes', ...over }); await until('fx.wakeRows().length>0||fx.state()', 'wakes'); };
    const titleOf = n => ['Your flight leaves from a new gate', 'Two tasks are due today', 'A long message with no natural breaks', 'The tennis court is free at 18:00', 'Rain is expected tomorrow'][n - 1];
    const [t1, t2, t3, t4, t5] = [1, 2, 3, 4, 5].map(titleOf);
    const J = JSON.stringify;

    // 1. PI activity reads once, writes nothing, groups by local day and keeps every check.
    await wakes();
    await eq('fx.reads()', ['/proactive/wakes?limit=50'], 'one read of the existing 50-item list');
    await eq('fx.writes().length', 0, 'opening writes nothing');
    await eq('fx.nativeMarkers()', 0, 'no native disclosure markers');
    const groups = await run('fx.groups()');
    assert.deepEqual(groups.map(g => g.head.split(' ')[0]), ['Today', 'Yesterday', groups[2].head.split(' ')[0]]);
    assert.match(groups[2].head, /\d{4}/, 'older days carry the full date');
    assert.deepEqual(groups[0].rows.length + groups[1].rows.length + groups[2].rows.length, 7, 'every check is kept, none merged');
    assert.deepEqual(groups[0].rows, ['The check did not finish', 'Stayed quiet', 'Updated the calendar', 'Asked you 2 questions in Chat'], 'newest first within the day');
    pass('PI activity: one read, no write, local-day groups with Today/Yesterday/full date, 7 checks kept in order');

    // 2. Outcomes are read honestly.
    const rows = await run('fx.wakeRows()');
    const byTitle = Object.fromEntries(rows.map(r => [r.title, r]));
    assert.equal(byTitle['The check did not finish'].tone, 'fail');
    assert.match(byTitle['The check did not finish'].meta, /Multiple sources · 4 events · The model timed out\. · Also sent a Chat message, updated 3 PI documents/);
    assert.ok(!rows.some(r => /\+\d/.test(r.title + r.meta)), 'no unexplained +N');
    assert.equal(byTitle['The check did not finish'].excerpt.startsWith('Your flight moved to gate B4.'), true, 'the message is previewed');
    assert.equal(byTitle['Stayed quiet'].tone, 'quiet');
    assert.equal((byTitle['Stayed quiet'].meta.match(/already covered/g) || []).length, 1, 'the quiet reason appears once');
    assert.match(byTitle['Updated the calendar'].meta, /Also updated Vault Tasks/);
    assert.equal(byTitle['Updated a PI document'].tone, 'change', 'an old payload with no code is still read');
    assert.equal(byTitle['No outcome was recorded'].tone, 'missing');
    assert.match(byTitle['No outcome was recorded'].meta, /A source was missing/);
    assert.equal(byTitle['A notice is waiting for delivery'].tone, 'pending');
    pass('PI activity: failures lead, other outcomes named, quiet vs missing vs pending vs change, legacy payload, reason once');

    // 3. Expansion shows real messages, safe links only, and the lost-message note.
    await run('fx.toggleWake("The check did not finish")');
    const extra = await run('fx.wakeExtra("The check did not finish")');
    assert.match(extra, /The check did not finish/); assert.match(extra, /The model timed out/); assert.match(extra, /Updated 3 PI documents/); assert.match(extra, /Sent a Chat message/);
    assert.match(extra, /Second line stays/); assert.match(extra, /Chat message/);
    const links = await run('fx.links("The check did not finish")');
    assert.equal(links.length, 1); assert.equal(links[0].inHeader, false);
    assert.ok(links[0].text.length < 52 && links[0].title.startsWith('https://example.com/a/very/long'), 'the link is shortened on screen and complete in its title');
    await run('fx.clickLink("The check did not finish",0)');
    await eq('fx.opened.length', 1); assert.equal((await run('fx.opened[0]')).startsWith('https://example.com/a/very/long/path'), true);
    await run('fx.toggleWake("Asked you 2 questions in Chat")');
    const second = await run('fx.links("Asked you 2 questions in Chat")');
    assert.deepEqual(second.map(l => l.href), ['https://example.org/ok'], 'credentials and javascript: are never links');
    assert.match(await run('fx.wakeExtra("Asked you 2 questions in Chat")'), /One sent message is no longer available/);
    assert.equal(await run('fx.wakeRows().find(r=>r.title==="Asked you 2 questions in Chat").expanded'), 'true');
    await run('fx.toggleWake("Asked you 2 questions in Chat")');
    assert.equal(await run('fx.wakeExtra("Asked you 2 questions in Chat")'), null, 'collapsing closes the detail');
    await eq('fx.writes().length', 0);
    pass('PI activity: real messages and counts, shortened links via the safe opener only, collapse works, nothing written');

    // 4. Read failure and empty state.
    await start({ view: 'wakes' }); await run('fx.knobs.down=true'); await run('fx.mount({view:"wakes"})');
    await until('fx.alerts().length>0', 'error');
    assert.match((await run('fx.alerts()'))[0], /could not be loaded/);
    await run('fx.knobs.down=false'); await run('fx.click("Retry")'); await until('fx.wakeRows().length>0', 'retry loaded');
    await run('fx.accounts.a.wakes=[]'); await run('fx.refresh()'); await until('fx.state()==="No background activity yet."', 'empty');
    pass('PI activity: error with Retry recovers, empty state is honest');

    // 5. Outreach: default shows only unrated, counts of the loaded rows, no write on open.
    await outreach();
    await eq('fx.filters()', [{ name: 'To review', count: 3, pressed: 'true' }, { name: 'Reviewed', count: 2, pressed: 'false' }]);
    await eq('fx.titles()', [t1, t2, t3], 'To review has only unrated messages, newest first');
    await eq('fx.reads()', ['/proactive/outreach?limit=50']);
    await eq('fx.writes().length', 0, 'opening and looking write nothing');
    const heads = await run('fx.heads()');
    assert.deepEqual(heads.map(h => h.split(' ')[0]), ['Today', 'Yesterday']);
    assert.match(await run('fx.meta(' + J(t1) + ')'), /Travel.*High priority/);
    assert.equal(await run('fx.copy(' + J(t1) + ')').then(c => c.startsWith('Gate B4 now.')), true);
    await run('fx.filter("Reviewed")');
    await eq('fx.titles()', [t4, t5]);
    assert.match(await run('fx.meta(' + J(t4) + ')'), /Useful/); assert.match(await run('fx.meta(' + J(t5) + ')'), /Not useful/);
    await eq('fx.pressedRatings(' + J(t4) + ')', ['Useful:true', 'Not useful:false']);
    await eq('fx.writes().length', 0, 'switching views writes nothing');
    pass('Outreach: To review default with only unrated, Reviewed has up and down, counts from the loaded rows, no write on open or switch');

    // 6. Expansion: body once, real rationale only, delivery once with failures, safe links.
    await run('fx.filter("To review")');
    await run('fx.openItem(' + J(t1) + ')');
    let ex = await run('fx.extra(' + J(t1) + ')');
    assert.match(ex, /Your flight leaves in 2 hours\./); assert.match(ex, /Push sent at \d/); assert.equal((ex.match(/sent/gi) || []).length, 1, 'delivery is said once');
    await run('fx.openItem(' + J(t2) + ')');
    ex = await run('fx.extra(' + J(t2) + ')');
    assert.doesNotMatch(ex, /Sent by PI after its own review/); assert.match(ex, /Push failed: device unregistered/);
    await run('fx.openItem(' + J(t3) + ')');
    ex = await run('fx.extra(' + J(t3) + ')');
    assert.match(ex, /Second paragraph/); assert.match(ex, /First paragraph\.\s*\n\s*\n?\s*Second/);
    await eq('fx.copy(' + J(t1) + ')', null, 'an open message does not repeat its body as a preview');
    pass('Outreach: full body with line breaks, stock reason omitted, delivery once with failure reason, no repeated preview');

    // 7. Rating: confirmed up moves the row, focus goes to the next row, counts update, no extra write.
    await run('fx.rate(' + J(t1) + ',"Useful")');
    await until('fx.titles().length===2', 'moved out');
    await eq('fx.titles()', [t2, t3]);
    await eq('fx.filters()', [{ name: 'To review', count: 2, pressed: 'true' }, { name: 'Reviewed', count: 3, pressed: 'false' }]);
    assert.equal(await run('fx.focused()'), t2 + '|Useful', 'focus goes to the next row');
    assert.match(await run('fx.live()'), /Moved to Reviewed/);
    await eq('fx.sent()', [{ rating: 'up', note: '', expectedRevision: 'guarded' }]);
    await run('fx.filter("Reviewed")');
    await eq('fx.titles()', [t1, t4, t5]);
    // Change the rating and the note of a reviewed row.
    await run('fx.rate(' + J(t4) + ',"Not useful")');
    await until('fx.pressedRatings(' + J(t4) + ')[1]==="Not useful:true"', 'rating changed');
    await eq('fx.sent()[1]', { rating: 'down', note: '', expectedRevision: 'guarded' }, 'the opposite thumb clears the old note (an empty string, never null)');
    await eq('fx.titles()', [t1, t4, t5], 'a changed rating stays in Reviewed');
    await run('fx.noteToggle(' + J(t4) + ')');
    await eq('fx.noteValue(' + J(t4) + ')', '');
    await eq('fx.noteMax(' + J(t4) + ')', 400);
    assert.equal(await run('fx.hasSave(' + J(t4) + ')'), false);
    await run('fx.setNote(' + J(t4) + ',"Wrong gate, too late")');
    assert.equal(await run('fx.hasSave(' + J(t4) + ')'), true);
    await run('fx.saveNote(' + J(t4) + ')');
    await until('!fx.hasSave(' + J(t4) + ')', 'note saved');
    await eq('fx.sent()[2]', { rating: 'down', note: 'Wrong gate, too late', expectedRevision: 'guarded' });
    await eq('fx.accounts.a.outreach.find(o=>o.title===' + J(t4) + ').ratingNote', 'Wrong gate, too late');
    pass('Outreach: confirmed rating moves the row, focus to next, counts follow, rating and note changes use the canonical row');

    // 8. Failures keep the row and the draft; a wrong answer is not a confirmation; retry works.
    await outreach();
    await run('fx.noteToggle(' + J(t2) + ')'); await run('fx.setNote(' + J(t2) + ',"Not now")');
    await run('fx.knobs.failNext=1'); await run('fx.rate(' + J(t2) + ',"Not useful")');
    await until('fx.itemMessage(' + J(t2) + ')&&/Could not confirm/.test(fx.itemMessage(' + J(t2) + '))', 'failure shown');
    await eq('fx.titles()', [t1, t2, t3], 'a failed save does not move the row');
    await eq('fx.noteValue(' + J(t2) + ')', 'Not now', 'the draft is kept');
    await eq('fx.filters()[0].count', 3);
    await run('fx.tryAgain(' + J(t2) + ')');
    await until('fx.titles().length===2', 'retry moved it');
    await eq('fx.sent()', [{ rating: 'down', note: 'Not now', expectedRevision: 'guarded' }, { rating: 'down', note: 'Not now', expectedRevision: 'guarded' }], 'a retry repeats the same attempt');
    await outreach();
    await run('fx.knobs.wrongRating=true'); await run('fx.rate(' + J(t1) + ',"Useful")');
    await until('/Could not confirm/.test(fx.itemMessage(' + J(t1) + ')||"")', 'wrong rating rejected');
    await eq('fx.titles()', [t1, t2, t3]);
    await run('fx.knobs.wrongRating=false'); await run('fx.knobs.wrongId=true'); await run('fx.tryAgain(' + J(t1) + ')');
    await until('/Could not confirm/.test(fx.itemMessage(' + J(t1) + ')||"")', 'wrong id rejected');
    await sleep(100);
    await eq('fx.titles()', [t1, t2, t3], 'an answer for another id or rating never moves a row');
    await run('fx.knobs.wrongId=false'); await run('fx.noteToggle(' + J(t3) + ')'); await run('fx.setNote(' + J(t3) + ',"a\\u200Bb")');
    await run('fx.rate(' + J(t3) + ',"Useful")');
    await until('/hidden character/.test(fx.itemMessage(' + J(t3) + ')||"")', 'hidden character blocked');
    await eq('fx.writes().filter(w=>w.body.note.includes("\\u200B")).length', 0, 'a note the server would reject is never sent');
    pass('Outreach: failed save keeps row and draft and retries honestly; wrong rating or id is not a confirmation; bad notes are blocked locally');

    // 9. Duplicate clicks, drafts across the toggle, no implicit write.
    await outreach();
    await run('fx.knobs.writeMs=300'); await run('fx.rateTwice(' + J(t1) + ',"Useful")');
    await sleep(500);
    await eq('fx.writes().length', 1, 'a double click sends one request');
    await run('fx.knobs.writeMs=20');
    await run('fx.noteToggle(' + J(t2) + ')'); await run('fx.setNote(' + J(t2) + ',"Draft kept")');
    await run('fx.filter("Reviewed")'); await run('fx.filter("To review")');
    await eq('fx.noteValue(' + J(t2) + ')', 'Draft kept', 'an unsent note survives the toggle');
    await eq('fx.writes().length', 1, 'typing a note writes nothing');
    pass('Outreach: duplicate click sends once; unsent notes survive the toggle; typing writes nothing');

    // 10. Stale re-read cannot undo a confirmed rating; counts after a refresh come from the server.
    await outreach();
    await run('fx.knobs.readMs=400'); await run('fx.knobs.writeMs=40');
    await run('fx.refresh()'); await sleep(60);
    await run('fx.rate(' + J(t1) + ',"Useful")');
    await until('fx.titles().length===2', 'moved');
    await sleep(600);
    await eq('fx.titles()', [t2, t3], 'a read that began before the rating does not bring the row back');
    await eq('fx.filters().map(f=>f.count)', [2, 3]);
    await run('fx.knobs.readMs=20'); await run('fx.accounts.a.outreach.find(o=>o.title===' + J(t2) + ').rating="up"'); await run('fx.refresh()');
    await until('fx.titles().length===1', 'refresh reflects the server');
    await eq('fx.filters().map(f=>f.count)', [1, 4], 'counts after a refresh come from the loaded rows');
    pass('Outreach: a stale read cannot undo a confirmed rating; a later refresh is authoritative; counts follow the rows');

    // 11. Owner switch drops everything, including a late answer.
    await outreach();
    await run('fx.noteToggle(' + J(t1) + ')'); await run('fx.setNote(' + J(t1) + ',"for a")');
    await run('fx.knobs.writeMs=300'); await run('fx.rate(' + J(t1) + ',"Useful")');
    await sleep(60); await run('fx.set({account:"b"})');
    await until('fx.titles().some(t=>t.startsWith("Other owner"))', 'owner b rows');
    await sleep(500);
    assert.ok((await run('fx.titles()')).every(t => t.startsWith('Other owner')), 'no row of the previous owner');
    await eq('fx.live()', '', 'a late answer for the previous owner announces nothing');
    await eq('fx.filters().map(f=>f.count)', [2, 0]);
    await run('fx.filter("Reviewed")'); assert.match(await run('fx.state()'), /not rated a message yet/);
    await eq('fx.noteValue(' + J('Other owner ' + t1) + ')', null, 'no draft carries over');
    pass('Outreach: an owner switch resets rows, drafts and answers, and ignores a late response');

    // 12. Empty states and the 50-row notice.
    await outreach(); await run('fx.accounts.a.outreach.forEach(o=>{o.rating=o.rating||"up"})'); await run('fx.refresh()');
    await until('fx.state()&&/caught up/.test(fx.state())', 'caught up');
    assert.match(await run('fx.state()'), /View reviewed messages/); await run('fx.click("View reviewed messages")');
    await eq('fx.filters()[1].pressed', 'true');
    await run('fx.accounts.a.outreach=[]'); await run('fx.refresh()'); await until('fx.state()', 'empty');
    await run('fx.filter("To review")'); assert.match(await run('fx.state()'), /No messages from the last 90 days/);
    await run('fx.accounts.a.outreach=Array.from({length:50},(_,i)=>({...fx.accounts.b.outreach[0],id:fx.u(300+i),title:"Message "+i,createdAt:fx.at(0,8,i),pushedAt:null,delivery:[]}))'); await run('fx.refresh()');
    await until('fx.foot()', '50 rows');
    assert.match(await run('fx.foot()'), /50 most recent messages from the last 90 days/);
    pass('Outreach: caught-up, nothing-recent and nothing-reviewed states with a switch; the 50-row notice');

    // 13. Layout at narrow, split and wide, both themes, both tabs.
    for (const theme of ['dark', 'light']) {
        for (const width of [320, 700, 1000]) {
            for (const view of ['wakes', 'outreach']) {
                await start({ view, width });
                await run('fx.theme("' + theme + '")');
                await resize(width, 900);
                await until(view === 'wakes' ? 'fx.wakeRows().length' : 'fx.titles().length', view + ' ready');
                if (view === 'wakes') { await run('fx.toggleWake("The check did not finish")'); await run('fx.toggleWake("Stayed quiet")'); }
                else { await run('fx.openItem(' + J(t1) + ')'); await run('fx.noteToggle(' + J(t2) + ')'); await run('fx.setNote(' + J(t2) + ',"A note that is long enough to need the full width of the field")'); await run('fx.openItem(' + J(t3) + ')'); }
                await run('fx.settle()');
                const o = await run('fx.overflow()');
                assert.equal(o.page, false, view + ' ' + theme + ' ' + width + ' page overflows sideways');
                assert.equal(o.x, false, view + ' ' + theme + ' ' + width + ' panel overflows sideways');
                assert.deepEqual(await run('fx.cut()'), [], view + ' ' + theme + ' ' + width + ' controls cut off');
                await shot((view === 'wakes' ? 'activity' : 'outreach') + '-' + theme + '-' + width);
                if (view === 'outreach' && width === 700) { await run('fx.filter("Reviewed")'); await shot('outreach-reviewed-' + theme + '-' + width); }
            }
        }
    }
    pass('layout: both tabs at 320, 700 and 1000 px, dark and light, no sideways overflow or cut-off control');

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
