// Run with Electron while the Vite dev server is listening on port 5178 (npx vite --port 5178).
// Renders Usage -> GitHub against a synthetic server and checks that the only money on the page is GitHub's billable figure after
// discounts, even when gross spend is $1,211: text, accessibility tree, attributes, pseudo-elements and hover are all scanned.
// Also checks missing/older/stale/unavailable answers, UTC month rollover, account isolation and the layout at several desktop widths.
// Set USAGE_SHOTS to a folder to write screenshots there. The server-sent usage/github navigation command is checked against the whole
// app in check-usage-navigation.cjs.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-usage-github-')));
const shots = process.env.USAGE_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

// Runs in the page. Builds a synthetic GitHub usage server; nothing here is product data.
const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    for (const css of ['tokens', 'components', 'polish']) await import('/src/design/' + css + '.css');
    const { DesktopUsage } = await import('/src/chat/DesktopUsage.tsx');
    const { PageReadContext } = await import('/src/ui/useWorkspaceRead.ts');
    const { PageReads } = await import('/src/ui/page-reads.ts');
    const { forgetGitHubUsage, monthKey } = await import('/src/usage/github-usage.ts');
    const contracts = await import('/@id/@jarvis/contracts');

    // The 60 second timer of the page is driven by hand and the UTC clock by an offset, so a month can turn over without waiting.
    const realNow = Date.now.bind(Date), realSet = window.setInterval.bind(window), realClear = window.clearInterval.bind(window);
    const timers = new Map();
    const state = { account: 'acct', usageView: undefined, link: 0, reads: new PageReads('acct'), force: null, offset: 0, queue: [], fallback: null, generation: 0 };
    Date.now = () => realNow() + state.offset;
    window.setInterval = (fn, ms, ...rest) => { const id = realSet(fn, ms, ...rest); if (ms === 60000) timers.set(id, fn); return id; };
    window.clearInterval = id => { timers.delete(id); realClear(id); };

    const calls = [];
    const iso = ms => new Date(ms).toISOString();
    const days = (month, count) => Array.from({ length: count }, (_, i) => ({ date: month + '-' + String(i + 1).padStart(2, '0'), count: i % 3 === 0 ? 0 : 20 + i * 3 }));
    // Gross spend ($1,211), included allowances and an included note are in the body on purpose: the page must never show them.
    const body = (over = {}) => {
        const month = monthKey(Date.now());
        return { status: 'ok', fetchedAt: iso(Date.now()), stale: false, month, resetsOn: '2000-01-01', plan: 'Pro',
            premiumRequests: { used: 412, included: 300, daily: days(month, 14) },
            actionsMinutes: { used: 9812, byRunner: [{ runner: 'ubuntu', minutes: 8200 }, { runner: 'windows', minutes: 1312 }, { runner: 'macos', minutes: 300 }, { runner: 'idle', minutes: 0 }] },
            actionsCompute: { usedUsd: 1211, included: 50 }, storage: { averageGb: 1.5, included: 2 }, billedUsd: 0, includedNote: 'Included: $1,211 of $3,000 gross', ...over };
    };
    const answer = () => state.queue.length ? state.queue.shift() : state.fallback ?? body();
    const nothing = async () => { };
    window.jarvisWindow = {
        publishWorkspace: nothing, acknowledgeWorkspace: nothing, onWorkspaceEvent: () => () => { }, connectWorkspace: nothing, disconnectWorkspace: nothing,
        workspace: async (operation, params) => {
            calls.push({ operation, account: state.account, at: Date.now() });
            if (operation === 'githubUsage') {
                const next = answer();
                if (next && next.delay) await new Promise(r => setTimeout(r, next.delay));
                else await new Promise(r => setTimeout(r, 20));
                const value = next && next.delay ? next.body : next;
                if (value && value.throw) throw new Error(value.throw);
                return typeof value === 'function' ? value() : value;
            }
            await new Promise(r => setTimeout(r, 20));
            if (operation === 'azureBill') return { period: params.period, groupBy: params.groupBy, timeZone: 'Europe/Copenhagen', today: iso(Date.now()).slice(0, 10), bill: { status: 'unavailable', reason: 'Not used by this check.', checkedAt: iso(Date.now()) } };
            throw new Error('Unexpected read ' + operation);
        },
    };

    function Test() {
        const [, force] = R.useReducer(n => n + 1, 0);
        state.force = force;
        return R.createElement(PageReadContext.Provider, { value: state.reads },
            R.createElement('div', { className: 'desktop-page-content', style: { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--surface-page, #0e0f12)' } },
                // The same remount rule as the desktop shell: a new account or a new deep link starts the page afresh.
                R.createElement(DesktopUsage, { key: (state.account ?? 'preview') + (state.usageView ? state.usageView + state.link : ''), account: state.account, initialView: state.usageView, openTask() { } })));
    }
    let root;
    const fx = {
        calls, state, make: body, contracts,
        mount(options = {}) {
            const { account = 'acct', view, queue = [], fallback = null, offset = 0 } = options;
            document.documentElement.dataset.motion = 'reduced';
            root?.unmount();
            document.body.replaceChildren();
            forgetGitHubUsage();
            Object.assign(state, { account, usageView: view, link: 0, reads: new PageReads(account ?? 'x'), queue: [...queue], fallback, offset, generation: state.generation + 1 });
            calls.length = 0;
            root = createRoot(document.body.appendChild(document.createElement('div')));
            root.render(R.createElement(Test, { key: state.generation }));
        },
        switchAccount(account) { state.account = account; state.reads = new PageReads(account ?? 'x'); state.force(); },
        tick() { for (const fn of [...timers.values()]) fn(); },
        theme: name => document.documentElement.setAttribute('data-theme', name),
        click: label => {
            const el = [...document.querySelectorAll('button, [role=button]')].find(b => b.textContent.trim() === label || b.getAttribute('aria-label') === label);
            if (!el) throw new Error('No button ' + label);
            el.click();
        },
        text: selector => [...document.querySelectorAll(selector)].map(e => e.textContent.trim()).join(' | '),
        body: () => document.body.innerText,
        // Everything a person, a screen reader or a tooltip could be shown: rendered and hidden text, attributes and CSS-generated content.
        surfaces() {
            const out = [document.body.innerText, document.body.textContent];
            for (const el of document.querySelectorAll('*')) {
                for (const a of el.attributes) if (a.name !== 'class' && a.name !== 'style') out.push(a.name + '=' + a.value);
                for (const p of ['::before', '::after']) { const c = getComputedStyle(el, p).content; if (c && c !== 'none' && c !== 'normal') out.push(c); }
            }
            return out.join('\n');
        },
        targets() {
            return [...document.querySelectorAll('button, .jv-kpi, .jv-cellbar, tbody tr, .jv-panel, .jv-sub, [data-tip], [title]')].map(el => {
                el.scrollIntoView({ block: 'center' });
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
            }).filter(Boolean);
        },
        overflow() {
            const bad = [];
            for (const el of document.querySelectorAll('.jv-usage-page, .jv-page__body, .jv-panel, .jv-usage-kpis, .jv-kpi, .jv-pagehead')) {
                if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'visible') bad.push(el.className + ' ' + el.scrollWidth + '>' + el.clientWidth);
            }
            const page = document.querySelector('.jv-usage-page');
            if (page && page.scrollWidth > page.clientWidth + 1) bad.push('page scrolls sideways');
            const kpis = [...document.querySelectorAll('.jv-kpi')].map(el => el.getBoundingClientRect());
            for (const r of kpis) if (r.right > innerWidth + 1) bad.push('tile beyond the window');
            return bad;
        },
    };
    window.fx = fx;
});

const check = async () => {
    const assert = require('node:assert/strict');
    const window = new BrowserWindow({ show: false, width: 1500, height: 960, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
    await window.loadURL('http://127.0.0.1:5178/scripts/check-hooks.html');
    const run = code => window.webContents.executeJavaScript('(async()=>{try{return await (' + code + ')}catch(e){throw new Error(e&&e.message||String(e))}})()');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(expression, what) {
        for (let i = 0; i < 160; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
        throw new Error('Timed out: ' + (what ?? expression) + '\n' + (await run('fx.body()')).slice(0, 1200));
    }
    const eq = async (code, expected, what) => assert.deepEqual(await run(code), expected, what ?? code);
    const shot = async name => {
        if (!shots) return;
        await sleep(600);
        // A window that is not shown only repaints on input, so nudge it before capturing.
        window.webContents.sendInputEvent({ type: 'mouseMove', x: 3, y: 3 });
        window.webContents.invalidate();
        await sleep(400);
        fs.writeFileSync(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG());
    };
    const resize = (w, h) => { window.setContentSize(w, h); return sleep(250); };
    await window.webContents.executeJavaScript('(' + setup.toString() + ')()');
    const dbg = window.webContents.debugger;
    dbg.attach('1.3');
    await dbg.sendCommand('Accessibility.enable');
    const log = [];
    const pass = text => log.push(text);

    const forbidden = /1[,.]?211|3[,.]?000|usedUsd|actionsCompute|gross|allowance|overage|included/i;
    const money = /[$€£]\s?\d[\d,.]*|\d[\d,.]*\s?(?:USD|dollars?)\b/gi;
    // Collects the accessible names, descriptions and values the browser exposes, as a screen reader would announce them.
    async function accessibility() {
        const { nodes } = await dbg.sendCommand('Accessibility.getFullAXTree');
        return nodes.flatMap(n => [n.name?.value, n.description?.value, n.value?.value]).filter(v => typeof v === 'string' && v).join('\n');
    }
    async function hovered() {
        const points = await run('fx.targets()');
        const seen = [];
        for (const p of points) {
            window.webContents.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y });
            await sleep(40);
            seen.push(await run('fx.surfaces()'));
        }
        window.webContents.sendInputEvent({ type: 'mouseMove', x: 1, y: 1 });
        return seen.join('\n');
    }
    // The only money allowed anywhere is the listed amounts; nothing gross, no allowance, nothing implying an overage.
    async function onlyMoney(allowed, what, withHover = false) {
        const all = [await run('fx.surfaces()'), await accessibility(), withHover ? await hovered() : ''].join('\n');
        const found = [...new Set((all.match(money) ?? []).map(m => m.replace(/\s/g, '')))];
        assert.deepEqual(found.sort(), [...allowed].sort(), what + ': money found ' + JSON.stringify(found));
        const bad = all.match(forbidden);
        assert.equal(bad && all.slice(Math.max(0, bad.index - 60), bad.index + 60), null, what + ': forbidden text');
    }
    const headline = async () => run('document.querySelector("[aria-label=\\"Billable usage\\"] .num-lg")?.textContent');
    const open = async (options, ready = 'Billable usage so far') => {
        await run('fx.mount(' + JSON.stringify(options ?? {}) + ')');
        await until('document.body.innerText.includes(' + JSON.stringify(ready) + ')', ready);
    };

    // 1. $1,211 gross and $0 net: the page shows $0 and nothing else that is money, anywhere a person or a screen reader could reach.
    await open({ view: 'github' });
    await eq('fx.calls.map(c=>c.operation)', ['githubUsage'], 'opening GitHub reads GitHub once and nothing else');
    assert.equal(await headline(), '$0.00');
    const first = await run('fx.text(".jv-kpi")');
    assert.match(first, /Billable usage so far\s*\$0\.00After discounts · excludes subscriptions · \w+ \d{4} · resets 1 \w{3}/);
    await onlyMoney(['$0.00'], 'gross 1211 / net 0', true);
    assert.match(await run('fx.body()'), /Includes public repositories/);
    assert.match(await run('fx.body()'), /9,812\s*min/);
    assert.match(await run('fx.body()'), /1\.5\s*GB/);
    assert.match(await run('fx.body()'), /412\s*requests/);
    assert.match(await run('fx.body()'), /Units, not money/);
    assert.match(await run('fx.text(".jv-usage-note")'), /Subscriptions are not part of this figure/);
    const runners = await run('[...document.querySelectorAll("[aria-label=\\"Actions by runner\\"] tbody tr")].map(r=>r.children[0].textContent.trim()+":"+r.children[1].textContent.trim())');
    assert.deepEqual(runners, ['ubuntu:8,200', 'windows:1,312', 'macos:300'], 'runner minutes, biggest first, zero rows left out');
    assert.equal((await run('document.querySelectorAll("[aria-label=\\"Copilot requests per day\\"] tbody tr").length')) > 0, true);
    await shot('github-wide-dark');
    await run('fx.theme("light")');
    await shot('github-wide-light');
    await run('fx.theme("dark")');
    pass('Gross $1,211 with $0 net shows only $0.00: text, hidden text, attributes, accessibility tree and hover are free of gross, allowances and overage');

    // 2. A positive net is the only figure; gross never appears beside it.
    await open({ view: 'github', fallback: await run('fx.make({billedUsd:12.5})') });
    assert.equal(await headline(), '$12.50');
    await onlyMoney(['$12.50'], 'net 12.50');
    pass('A positive billable figure is shown as it is, with nothing gross next to it');

    // 3. Missing, older, negative or malformed net is unknown, never zero; no money is drawn at all.
    const { billedUsd, ...older } = await run('fx.make()');
    for (const [name, payload] of [['missing', older], ['negative', { ...older, billedUsd: -1 }], ['text', { ...older, billedUsd: '0' }], ['null', { ...older, billedUsd: null }]]) {
        await open({ view: 'github', fallback: payload });
        assert.equal(await headline(), 'Not reported', name);
        assert.match(await run('fx.body()'), /GitHub did not report billable usage, so none is assumed\./, name);
        await onlyMoney([], name + ' net');
    }
    await open({ view: 'github', fallback: { status: 'ok', month: await run('(()=>{const d=new Date(Date.now());return d.toISOString().slice(0,7)})()'), billedUsd: 4 } });
    assert.equal(await headline(), '$4.00');
    const sparse = await run('fx.text("[aria-label=Activity] .jv-kpi")');
    assert.equal((sparse.match(/Not reported/g) ?? []).length, 3, 'actions, storage and Copilot are each "Not reported", not 0');
    assert.doesNotMatch(await run('fx.body()'), /Read \d/, 'an older payload without a read time does not invent one');
    assert.match(await run('fx.body()'), /Old: may be out of date\./);
    pass('A missing or malformed net is "Not reported", a sparse older payload shows unknown components and an Old note, never zero');

    // 4. Stale: a good read, then a failed refresh keeps the figure, says it is old and why.
    await open({ view: 'github', queue: [await run('fx.make()'), { status: 'unavailable', reason: 'GitHub returned 429 for $1,211.40', checkedAt: new Date().toISOString() }] });
    await run('fx.click("Refresh GitHub usage")');
    await until('document.body.innerText.includes("Old: the last refresh failed")');
    assert.equal(await headline(), '$0.00', 'the last good figure stays');
    assert.match(await run('fx.body()'), /Old: the last refresh failed/);
    assert.match(await run('fx.text(".jv-pagehead")'), /Couldn't refresh · showing the read before/);
    await onlyMoney(['$0.00'], 'stale');
    await shot('github-stale');
    pass('A failed refresh keeps the last good figure, marks it old and scrubs dollar amounts out of the server reason');

    // 5. Nothing held and nothing answered: each state explains itself and offers only what works.
    const states = [
        ['not connected', { status: 'not_connected', reason: 'GitHub billing is not connected.', checkedAt: '' }, 'GitHub usage is not connected', null],
        ['unavailable', { status: 'unavailable', reason: 'GitHub is away. Billing shows $1,211.40.', checkedAt: '' }, 'GitHub usage did not answer', 'Try again'],
        ['unknown', { status: 'future_state' }, 'GitHub usage is not shown', 'Try again'],
        ['invalid', { status: 'ok', month: 'May' }, 'Could not load GitHub usage', 'Retry'],
        ['older server', { refused: { status: 404 } }, 'GitHub usage is not on this server yet', null],
    ];
    for (const [name, payload, title, retry] of states) {
        await open({ view: 'github', fallback: payload }, title);
        assert.match(await run('fx.body()'), new RegExp(title), name);
        assert.equal(await run('[...document.querySelectorAll("button")].filter(b=>["Try again","Retry"].includes(b.textContent.trim())).map(b=>b.textContent.trim())[0] ?? null'), retry, name + ': a retry button only when trying again can help');
        await onlyMoney([], name);
    }
    await open({ view: 'github', queue: [{ throw: 'Jarvis could not reach the server.' }] }, 'Jarvis could not reach the server.');
    await onlyMoney([], 'failure');
    await run('fx.click("Retry")');
    await until('document.body.innerText.includes("Billable usage so far")', 'retry reads again');
    await shot('github-unavailable');
    pass('Not connected, unavailable, unknown, invalid, older-server and failed reads each explain themselves, show no money and recover');

    // 6. On demand: remounting or switching views inside the young read does not ask again; refresh does.
    await open({ view: 'github' });
    await run('fx.click("Azure bill")');
    await until('fx.calls.some(c=>c.operation==="azureBill")', 'Azure view reads Azure');
    assert.equal(await run('[...document.querySelectorAll(".jv-seg button")].find(b=>b.textContent==="Azure bill").getAttribute("aria-pressed")'), 'true');
    await run('fx.click("GitHub")');
    await until('document.body.innerText.includes("Billable usage so far")');
    await run('fx.click("Jarvis estimates")');
    await until('[...document.querySelectorAll(".jv-seg button")].find(b=>b.textContent==="Jarvis estimates").getAttribute("aria-pressed")==="true"');
    await run('fx.click("GitHub")');
    await until('document.body.innerText.includes("Billable usage so far")');
    await eq('fx.calls.filter(c=>c.operation==="githubUsage").length', 1, 'a young read is reused when the view is left and entered again');
    await run('fx.click("Refresh GitHub usage")');
    await until('fx.calls.filter(c=>c.operation==="githubUsage").length===2', 'Refresh forces a read');
    pass('GitHub sits beside Azure and Jarvis estimates, reads on demand and reuses a young read');

    // 7. UTC rollover: with the month turned over under an open page, the old month is never drawn.
    const nextMonth = await run('(()=>{const d=new Date(Date.now());return Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1)-Date.now()+5000})()');
    await open({ view: 'github' });
    const oldMonth = (await run('fx.body()')).match(/[A-Z][a-z]+ \d{4}/)[0];
    const stillOld = await run('fx.make()');
    await run('fx.state.offset=' + nextMonth);
    await run('fx.tick()');
    await until('document.body.innerText.includes("Billable usage so far") && !document.body.innerText.includes(' + JSON.stringify(oldMonth) + ')', 'the new month replaces the old');
    assert.notEqual((await run('fx.body()')).match(/[A-Z][a-z]+ \d{4}/)[0], oldMonth, 'the month name moved on');
    assert.equal(await run('fx.calls.filter(c=>c.operation==="githubUsage").length'), 2, 'the turn of the month read exactly once more');
    // The server still answers with the finished month: that is a failure, not figures.
    await open({ view: 'github' });
    await run('fx.state.fallback=' + JSON.stringify(stillOld));
    await run('fx.state.offset=' + nextMonth);
    await run('fx.tick()');
    await until('document.body.innerText.includes("GitHub still answered with figures for another month.")', 'a finished month is a failure');
    assert.doesNotMatch(await run('fx.body()'), /9,812/, 'finished-month figures are not drawn');
    await onlyMoney([], 'finished month');
    await shot('github-rollover');
    pass('When the UTC month turns over the old figures are dropped, the new month is read once, and a server stuck on the old month is shown as a failure');

    // 8. Account isolation: a late answer for the first account never reaches the second.
    const slowA = await run('fx.make({billedUsd:77,plan:"Team A"})');
    await run('fx.mount(' + JSON.stringify({ view: 'github', account: 'alice', queue: [{ delay: 400, body: slowA }] }) + ')');
    await until('fx.calls.length===1', 'the first account starts its read');
    await run('fx.state.fallback=fx.make({billedUsd:3,plan:"Pro B"})');
    await sleep(100);
    await run('fx.switchAccount("bob")');
    await until('document.body.innerText.includes("Billable usage so far")');
    assert.equal(await headline(), '$3.00');
    await sleep(600);
    assert.equal(await headline(), '$3.00', 'the slow answer of the first account arrived late and changed nothing');
    assert.doesNotMatch(await run('fx.body()'), /Team A|\$77/);
    await eq('fx.calls.map(c=>c.account)', ['alice', 'bob'], 'each account reads for itself');
    await run('fx.switchAccount(null)');
    await until('document.body.innerText.includes("Sign in to load your workspace.")', 'signed out');
    await onlyMoney([], 'signed out');
    pass('A late answer for the first account never reaches the second, and signing out shows nothing of either');

    // 9. Layout at realistic desktop widths: no sideways scroll, no clipped tiles, headline fully inside the window.
    for (const [w, h] of [[1500, 960], [1180, 780], [980, 720], [800, 700]]) {
        await resize(w, h);
        await open({ view: 'github' });
        const bad = await run('fx.overflow()');
        assert.deepEqual(bad, [], 'no overflow at ' + w + 'x' + h);
        await onlyMoney(['$0.00'], 'width ' + w);
        await shot('github-' + w);
    }
    await resize(1500, 960);
    pass('Layouts at 1500, 1180, 980 and 800 px wide have no overflow, and the money rule holds at every width');

    dbg.detach();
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
