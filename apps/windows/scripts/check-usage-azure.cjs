// Run with Electron while the Vite dev server is listening on port 5178 (npx vite --port 5178).
// Renders Home's Usage widget and the Usage page against a counted synthetic server and checks that both follow one period,
// read once, keep the Azure bill apart from Jarvis's estimates and show delayed, stale, throttled and older-server reads honestly.
// Set USAGE_SHOTS to a folder to also write screenshots there.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-usage-')));
const shots = process.env.USAGE_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

// Runs in the page. Builds a synthetic Azure Cost Management server; nothing here is product data.
const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    for (const css of ['tokens', 'components', 'polish']) await import('/src/design/' + css + '.css');
    await import('/src/home/home.css');
    const { UsageWidget } = await import('/src/home/UsageWidget.tsx');
    const { DesktopUsage } = await import('/src/chat/DesktopUsage.tsx');
    const { WidgetContext } = await import('/src/design/Widget.tsx');
    const { PageReadContext } = await import('/src/ui/useWorkspaceRead.ts');
    const { PageReads } = await import('/src/ui/page-reads.ts');
    const { useNotifications } = await import('/src/design/Feedback.tsx');
    const { setUsagePeriod, usagePeriod } = await import('/src/usage/usage-period.ts');
    const { money } = await import('/src/usage/azure-bill.ts');

    const day = 86400000, iso = ms => new Date(ms).toISOString().slice(0, 10);
    const calls = [];
    const state = { mode: 'normal', page: 'home', account: 'acct', reads: new PageReads('acct'), setPage: null, generation: 0 };
    const todayMs = () => Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
    const range = period => {
        const t = new Date(todayMs()), y = t.getUTCFullYear(), m = t.getUTCMonth();
        if (period === 'current_month') return [Date.UTC(y, m, 1), todayMs()];
        if (period === 'last_month') return [Date.UTC(y, m - 1, 1), Date.UTC(y, m, 0)];
        return [todayMs() - (parseInt(period) - 1) * day, todayMs()];
    };
    const names = { service: ['Compute', 'Storage', 'Networking', 'Databases', 'Foundry Models', 'Search', 'Messaging'], resource: ['app-backend', 'db-main', 'storage-main', 'gateway', 'search-main', 'bus-main', 'logs'], meter: ['Compute hours', 'Transactions', 'Data transfer', 'Reads', 'Writes', 'Queries', 'Ingestion'] };
    const cents = n => Math.round(n * 100) / 100;
    const weights = [7, 5, 4, 3, 2, 1.5, 1];
    function bill(period, groupBy) {
        const mode = state.mode, [from, to] = range(period), count = (to - from) / day + 1;
        if (mode === 'nocost') return { status: 'ok', fetchedAt: new Date().toISOString(), stale: false, currency: null, from: iso(from), to: iso(to), days: count, billedThrough: null, total: 0, previous: { from: iso(from - count * day), to: iso(from - day), total: 0 }, groups: [], groupCount: 0, series: [], daily: Array.from({ length: count }, (_, i) => ({ date: iso(from + i * day), complete: false, total: 0, costs: [] })) };
        const billedThrough = mode === 'delayed' ? iso(Math.min(to, todayMs()) - 3 * day) : iso(Math.min(to, todayMs()) - (period === 'last_month' ? 0 : 1) * day);
        const all = names[groupBy], top = all.slice(0, 5), series = [...top, 'Other'];
        const daily = Array.from({ length: count }, (_, i) => {
            const date = iso(from + i * day), complete = date <= billedThrough && date < iso(todayMs());
            const costs = !complete && date > billedThrough ? series.map(() => 0) : series.map((_, s) => cents((s === 5 ? weights[5] + weights[6] : weights[s]) * (1 + ((i * 7 + s * 3) % 5) / 10)));
            if (mode === 'credit' && i === 1) costs[5] = cents(costs[5] - 20);
            return { date, complete, total: cents(costs.reduce((a, c) => a + c, 0)), costs };
        });
        const total = cents(daily.reduce((a, d) => a + d.total, 0));
        const groups = all.map((name, s) => ({ name, cost: cents(daily.reduce((a, d) => a + (s < 5 ? d.costs[s] : d.costs[5] * weights[s] / (weights[5] + weights[6])), 0)), previousCost: 0 }));
        groups.forEach(g => { g.previousCost = cents(g.cost * 0.8); });
        const body = { status: 'ok', fetchedAt: new Date().toISOString(), stale: false, currency: 'DKK', from: iso(from), to: iso(to), days: count, billedThrough, total, previous: { from: iso(from - count * day), to: iso(from - day), total: cents(total * 0.8) }, groups, groupCount: groups.length, series, daily };
        if (mode === 'older') return body;
        const parts = [['infrastructure', .4], ['models', .3], ['voice', .08], ['factory', .12], ['shared', .05], ['unclassified', .05]].map(([key, share]) => ({ key, cost: cents(total * share) }));
        parts[5].cost = cents(total - parts.slice(0, 5).reduce((a, c) => a + c.cost, 0));
        Object.assign(body, { scope: 'rg-jarvis', basis: 'ActualCost', partial: mode === 'delayed', delayed: mode === 'delayed',
            breakdown: { status: 'ok', fetchedAt: body.fetchedAt, stale: false, currency: 'DKK', from: body.from, to: body.to, billedThrough, categories: parts } });
        if (mode === 'stale') Object.assign(body, { stale: true, refreshError: 'Azure returned 429', fetchedAt: new Date(Date.now() - 3600000).toISOString() });
        // A fresh bill whose previous period and category split could not be read or refreshed: comparisons are absent, not zero.
        if (mode === 'credit') Object.assign(body, { previousAvailable: false, previous: null,
            breakdown: { ...body.breakdown, stale: true, refreshError: 'Azure returned 429', fetchedAt: new Date(Date.now() - 7200000).toISOString() } });
        return body;
    }
    const unavailable = { status: 'unavailable', reason: 'Azure Cost Management is throttling requests. Retry after 5 minutes.', checkedAt: new Date().toISOString() };
    function azure(period, groupBy) {
        const mode = state.mode;
        const part = mode === 'throttled' ? unavailable : bill(period, groupBy);
        const sub = mode === 'older' ? undefined : mode === 'throttled' ? { ...unavailable, status: 'not_connected', reason: 'No subscription reader is set up.' }
            : mode === 'nocost' ? { status: 'ok', fetchedAt: new Date().toISOString(), stale: false, from: part.from, to: part.to, currency: null, total: 0, billedThrough: null, partial: false, delayed: false }
            : { status: 'ok', fetchedAt: new Date().toISOString(), stale: mode === 'stale', from: part.from, to: part.to, currency: 'DKK', total: cents(part.total * 1.9), billedThrough: part.billedThrough, partial: mode === 'delayed', delayed: mode === 'delayed' };
        const budget = mode === 'throttled' || mode === 'older' ? { status: 'not_connected', reason: '', checkedAt: '' }
            : { status: 'ok', fetchedAt: new Date().toISOString(), stale: false, month: iso(todayMs()).slice(0, 7), currency: 'DKK', amount: 6000, spent: 2400, billedThrough: part.billedThrough, alertPercents: [80, 100], alert: 'none', forecast: { status: 'ok', total: 5200, reachedOn: null } };
        return { period, groupBy, timeZone: 'Europe/Copenhagen', today: iso(todayMs()), bill: part, ...(sub ? { subscription: sub } : {}), budget };
    }
    function usage(period) {
        const [from, to] = range(period === 'today' || period === 'all' ? 'current_month' : period);
        const entries = Array.from({ length: 12 }, (_, i) => ({ at: new Date(from + i * 3600000).toISOString(), agent: 'jarvis', source: i % 3 ? 'jarvis_model' : 'voice', model: 'sample-large', role: 'chat', metric: 'input_tokens', quantity: 1000 + i, costDkk: 1.5, costUsd: 0.2, estimated: true }));
        const partial = state.mode === 'partial';
        const priced = partial ? entries.map(e => ({ ...e, costStatus: 'estimated' })) : entries;
        if (partial) priced.push({ ...entries[0], source: 'jarvis_model', model: 'sample-large', costDkk: 40, costUsd: 5.5, costStatus: 'unverified' }, { ...entries[1], costDkk: null, costUsd: null, costStatus: 'unverified' });
        return { period, from: new Date(from).toISOString(), to: new Date(to + day - 1).toISOString(), entries: priced, totalEntries: String(priced.length), truncated: false, toolCalls: [],
            ...(partial ? { pricing: { basis: 'estimate', historicalEstimates: 'none', unverifiedCosts: 'excluded' } } : {}) };
    }
    const nothing = async () => { };
    window.jarvisWindow = {
        publishWorkspace: nothing, acknowledgeWorkspace: nothing, onWorkspaceEvent: () => () => { }, connectWorkspace: nothing, disconnectWorkspace: nothing,
        workspace: async (operation, params) => {
            calls.push({ operation, ...params });
            await new Promise(r => setTimeout(r, 30));
            if (state.mode === 'failure') throw new Error('Jarvis could not reach the server.');
            if (operation === 'azureBill') return azure(params.period, params.groupBy);
            if (operation === 'usage') return usage(params.period);
            throw new Error('Unexpected read ' + operation);
        },
    };

    const controls = { editing: false, title: 'Usage', defaultTitle: 'Usage', chart: 'stacked', charts: [], parts: {}, colours: {}, off: [], pieces: [], bare: false, setColour() { }, togglePiece() { }, rename() { }, setChart() { }, edit() { }, remove() { }, grow() { }, move() { } };
    function Test() {
        const [page, setPage] = R.useState(state.page);
        // The app shell shows these as toasts; the harness only records them.
        state.alerts = useNotifications(state.account);
        state.setPage = p => { state.page = p; setPage(p); };
        return R.createElement(PageReadContext.Provider, { value: state.reads },
            R.createElement('div', { className: 'desktop-page-content', style: { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--surface-page, #0e0f12)' } },
                page === 'bare' ? R.createElement('div', { className: 'jv jv-home-page' }, R.createElement('div', { className: 'jv-home' })) :
                page === 'home' ? R.createElement('div', { className: 'jv jv-home-page' }, R.createElement('div', { className: 'jv-home' }, R.createElement('div', { className: 'jv-widgets jv-layout-grid' },
                    R.createElement('section', { className: 'jv-panel jv-widget', 'data-widget': 'usage', 'aria-label': 'Usage', style: { '--w': 10, '--rows': 10, '--x': 15, '--y': 1 } },
                        R.createElement(WidgetContext.Provider, { value: controls }, R.createElement(UsageWidget, { account: state.account, open: () => state.setPage('usage') })))))) :
                R.createElement(DesktopUsage, { account: state.account, openTask() { } })));
    }
    let root;
    const fx = {
        calls, state,
        money: n => money.format(n),
        mount(page, mode, account = 'acct') {
            document.documentElement.dataset.motion = 'reduced';
            root?.unmount();
            document.body.replaceChildren();
            Object.assign(state, { page, mode, account, reads: new PageReads(account), generation: state.generation + 1 });
            setUsagePeriod('current_month');
            calls.length = 0;
            root = createRoot(document.body.appendChild(document.createElement('div')));
            root.render(R.createElement(Test, { key: state.generation }));
        },
        go: page => state.setPage(page),
        theme: name => document.documentElement.setAttribute('data-theme', name),
        expected: (period, group, mode) => { const was = state.mode; state.mode = mode ?? was; const r = azure(period, group); state.mode = was; return r; },
        click: label => {
            const el = [...document.querySelectorAll('button, [role=button], option')].find(b => b.textContent.trim() === label || b.getAttribute('aria-label') === label);
            if (!el) throw new Error('No button ' + label);
            el.click();
        },
        pick: (select, value) => {
            const el = document.querySelector(select);
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, value);
            el.dispatchEvent(new Event('change', { bubbles: true }));
        },
        period: usagePeriod,
        text: selector => [...document.querySelectorAll(selector)].map(e => e.textContent.trim()).join(' | '),
        toasts: () => (state.alerts?.popups ?? []).map(p => p.message + (p.action ? ' [' + p.action.label + ']' : '')),
        body: () => document.body.innerText,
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
        await sleep(2000);
        fs.writeFileSync(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG());
    };
    const resize = (w, h) => { window.setContentSize(w, h); return sleep(250); };
    await window.webContents.executeJavaScript('(' + setup.toString() + ')()');
    const log = [];
    const pass = text => log.push(text);
    const widgetTotal = 'document.querySelector("[data-widget=usage] .num-lg")?.textContent';
    const pageTotal = 'document.querySelector(".jv-usage-kpis .num-lg")?.textContent';

    // 1. Home reads once, for the month to date, and Usage opens on the same period without asking again.
    await run('fx.mount("home","normal")');
    await until(widgetTotal);
    const month = await run('fx.expected("current_month","service")');
    await until(widgetTotal + ' === fx.money(' + month.bill.total + ')', 'Home headline is the Azure rg-jarvis total');
    assert.match(await run('fx.text("[data-widget=usage]")'), /rg-jarvis/);
    assert.match(await run('fx.text("[data-widget=usage] .jv-panel__foot, [data-widget=usage] footer")'), /Billed through/);
    await eq('fx.calls.map(c=>c.operation+":"+c.period+":"+c.groupBy)', ['azureBill:current_month:service'], 'one explicit read for Home');
    await eq('fx.period()', 'current_month');
    await shot('home-wide-dark');
    await run('fx.go("usage")');
    await until(pageTotal);
    await until(pageTotal + ' === fx.money(' + month.bill.total + ')', 'Usage headline equals Home headline');
    await eq('fx.calls.length', 1, 'switching to Usage reuses the read');
    pass('Home and Usage show one month-to-date figure from one request');

    // 2. Reconciliation: categories, groups and daily rows all add to the headline.
    const totalText = await run('fx.money(' + month.bill.total + ')');
    assert.match(await run('fx.text(".is-cats tfoot")'), new RegExp(totalText.replace('.', '\\.')));
    const cats = await run('[...document.querySelectorAll(".is-cats tbody tr")].map(r=>r.children[0].textContent.trim())');
    assert.deepEqual(cats, ['Infrastructure', 'Models', 'Voice', 'Factory', 'Shared', 'Unclassified']);
    const catSum = (await run('[...document.querySelectorAll(".is-cats tbody tr")].map(r=>Number(r.children[1].textContent.replace(/[^0-9.-]/g,"")))')).reduce((a, c) => a + c, 0);
    assert.ok(Math.abs(catSum - month.bill.total) < 0.011, 'categories add to the total: ' + catSum + ' vs ' + month.bill.total);
    const overview = await run('fx.text(".is-overview")');
    assert.match(overview, /Whole subscription · all resource groups/);
    assert.match(overview, /Monthly budget · /);
    assert.match(overview, /not added together/);
    assert.match(overview, /always the current month/);
    // The budget names the current month and its own billed-through date whatever period Usage shows.
    assert.match(await run('fx.text(".is-overview .jv-overview__part:last-child .jv-sub")'), /month to date · billed through/);
    assert.match(await run('fx.text(".jv-usage-kpis")'), /ActualCost/);
    assert.match(await run('fx.text(".jv-usage-kpis")'), /Previous period/);
    await shot('usage-wide-dark');
    // A long service name keeps its room in the four-column breakdown at common widths; a narrower table scrolls sideways instead of cutting it.
    const uncut = 'document.querySelectorAll(".is-side td.is-main").length>0&&[...document.querySelectorAll(".is-side td.is-main")].filter(e=>e.textContent.includes("Foundry")).every(e=>e.scrollWidth<=e.clientWidth+1)';
    for (const width of [1180, 1280, 1366, 1440, 1700, 1920]) {
        await resize(width, 900);
        await eq(uncut, true, 'Foundry Models is not cut in the Azure breakdown at ' + width + ' px');
    }
    await shot('usage-1366-dark');
    await resize(1500, 960);
    pass('Categories incl. unclassified reconcile to the total; the subscription is a separate panel');

    // 3. One period change reaches Usage and Home; day inspection and comparison are labelled.
    await run('fx.click("7 days")');
    await until(pageTotal + ' === fx.money(' + (await run('fx.expected("7d","service")')).bill.total + ')');
    await eq('fx.calls.length', 2);
    await eq('fx.calls[1].period+":"+fx.calls[1].groupBy', '7d:service');
    await run('fx.go("home")');
    await until(widgetTotal + ' === fx.money(' + (await run('fx.expected("7d","service")')).bill.total + ')');
    await eq('document.querySelector("[data-widget=usage] select").value', '7d');
    await eq('fx.calls.length', 2, 'Home reuses the Usage read of the shared period');
    await run('fx.pick("[data-widget=usage] select","30d")');
    await until(widgetTotal + ' === fx.money(' + (await run('fx.expected("30d","service")')).bill.total + ')');
    await run('fx.go("usage")');
    await until(pageTotal + ' === fx.money(' + (await run('fx.expected("30d","service")')).bill.total + ')');
    await eq('document.querySelector("[role=group][aria-label=Period] [aria-pressed=true]").getAttribute("aria-label")', '30 days');
    await eq('fx.calls.length', 3, 'one read per period, none for navigation');
    // Group changes make one explicit read and leave Home's grouping alone.
    await run('fx.click("Resource")');
    await until('fx.calls.length===4');
    await eq('fx.calls[3].groupBy', 'resource');
    await run('fx.go("home")');
    await sleep(300);
    await eq('fx.calls.length', 4, 'Home keeps its service read');
    await run('fx.go("usage")');
    await until(pageTotal);
    await run('fx.click("Service")');
    await sleep(300);
    await eq('fx.calls.length', 4, 'returning to a read group is served from the cache');
    // Day inspection is labelled and leaves the headline alone.
    await until('document.querySelector(".jv-usage-bars button")');
    await run('document.querySelector(".jv-usage-bars button").click()');
    await until('[...document.querySelectorAll(".jv-kpi__label")].some(e=>e.textContent.startsWith("Day · "))');
    assert.match(await run('fx.text(".is-side .jv-sub")'), /\w{3}/);
    await eq('fx.text(".is-side .jv-sub")!==fx.text("[role=group][aria-label=Period] [aria-pressed=true]")', true);
    await eq('[...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Show whole period")', true);
    await shot('usage-day-dark');
    await run('fx.click("Show whole period")');
    await until('![...document.querySelectorAll(".jv-kpi__label")].some(e=>e.textContent.startsWith("Day · "))');
    pass('Period is shared in both directions; days and previous periods are labelled; page switches add no requests');

    // 4. Jarvis estimates stay available, labelled apart, and do not touch the Azure read.
    const before = await run('fx.calls.length');
    await run('fx.click("Jarvis estimates")');
    await until('fx.calls.some(c=>c.operation==="usage")');
    await until('fx.text(".jv-usage-note").includes("not the Azure bill")||fx.body().includes("not Azure billing")');
    assert.match(await run('fx.body()'), /not Azure billing/);
    await eq('fx.calls.filter(c=>c.operation==="azureBill").length', before, 'estimates do not read Azure');
    await shot('estimates-wide-dark');
    await run('fx.click("Azure bill")');
    await until(pageTotal);
    pass('Jarvis estimates are a separate, labelled view that does not read or change the Azure figures');

    // 4b. Rows without a verified price are left out and said so; a wide source name is never cut; the Azure bill is untouched.
    await run('fx.mount("usage","partial")');
    await until(pageTotal);
    await run('fx.click("Jarvis estimates")');
    await until('fx.body().includes("partial")');
    assert.match(await run('fx.text(".jv-usage-kpis")'), /Jarvis's count, partial/);
    assert.match(await run('fx.text(".jv-usage-kpis")'), /2 unpriced/);
    assert.match(await run('fx.text(".jv-usage-note")'), /not counted, so these totals are partial/);
    // 12 priced rows at 1.5 DKK: the unverified 40 and the unpriced row add nothing and are not read as zero.
    await eq('document.querySelector(".jv-usage-kpis .num-lg").textContent.replace(/[^0-9.,]/g,"")', await run('(18).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})'), 'the total counts only priced rows');
    await eq('[...document.querySelectorAll(".jv-usage-page .jv-table td.is-main, .jv-usage-page .jv-kpi__label")].filter(e=>e.textContent.includes("Foundry")).every(e=>e.scrollWidth<=e.clientWidth+1)', true, 'Foundry models is not cut where space permits');
    await eq('[...document.querySelectorAll(".jv-usage-page .jv-table td.is-main")].some(e=>e.textContent.trim()==="Foundry models")', true);
    // Cut only where the panel really has no room: at every common width the name still shows whole (a narrower table scrolls sideways instead).
    for (const width of [1180, 1280, 1366, 1440, 1700, 1920]) {
        await resize(width, 900);
        await eq('[...document.querySelectorAll(".jv-usage-page .jv-table td.is-main")].filter(e=>e.textContent.includes("Foundry")).every(e=>e.scrollWidth<=e.clientWidth+1)', true, 'Foundry models is not cut at ' + width + ' px');
        if (width === 1366) await shot('estimates-partial-1366-dark');
    }
    await resize(1500, 960);
    await eq('fx.calls.filter(c=>c.operation==="azureBill").length', 1, 'the estimates view does not read Azure again');
    await shot('estimates-partial-dark');
    await run('fx.theme("light")');
    await shot('estimates-partial-light');
    await run('fx.theme("dark")');
    pass('Unverified and unpriced rows are excluded and the total says it is partial; Foundry models is not cut');

    // 5. Light theme and narrow widths.
    await run('fx.theme("light")');
    await shot('usage-wide-light');
    await resize(620, 900);
    await shot('usage-narrow-light');
    await eq('document.documentElement.scrollWidth<=window.innerWidth', true, 'no horizontal overflow at 620 px');
    await run('fx.theme("dark")');
    await shot('usage-narrow-dark');
    await run('fx.go("home")');
    await until(widgetTotal);
    await shot('home-narrow-dark');
    await resize(1500, 960);
    pass('Usage and the Home widget fit at 620 px without sideways scrolling');

    // 6. Delayed, stale, throttled, older server, no cost and failed reads.
    await run('fx.mount("usage","delayed")');
    await until(pageTotal);
    assert.doesNotMatch(await run('fx.body()'), /Partial: Azure has not finished posting|Delayed: Azure is posting/);
    assert.match(await run('fx.text(".jv-usage-page > .jv-pagehead .jv-fresh")'), /^Azure · partial · delayed · read /);
    assert.match(await run('fx.text(".jv-statuspop")'), /Partial: Azure has not finished posting/);
    assert.match(await run('fx.text(".jv-statuspop")'), /Delayed: Azure is posting cost later than usual/);
    await eq('[...document.querySelectorAll(".jv-unit")].filter(e=>/partial · delayed/.test(e.textContent)).length>=2', true, 'the amount and the subscription say partial and delayed beside the figure');
    assert.deepEqual(await run('fx.toasts()'), []);
    assert.match(await run('fx.text(".jv-panel__foot")'), /left out of the chart, not counted as zero/);
    await shot('usage-delayed-dark');
    await run('fx.go("home")');
    await until(widgetTotal);
    assert.match(await run('fx.text("[data-widget=usage] .jv-fresh")'), /Partial · Delayed/);
    pass('Delayed and partial reads say so beside the amount and in the header, raise no notice, and unreported days are left out, not drawn as zero');

    await run('fx.mount("usage","stale")');
    await until(pageTotal);
    await until('fx.toasts().length===1');
    assert.deepEqual(await run('fx.toasts()'), ['The bill and the subscription total could not refresh just now. Showing the last successful read. [Refresh]']);
    assert.doesNotMatch(await run('fx.body()'), /Showing the last successful read|could not refresh just now/);
    assert.match(await run('fx.text(".jv-usage-page > .jv-pagehead .jv-fresh")'), /^Azure · stale · read /);
    assert.match(await run('fx.text(".jv-statuspop")'), /The bill could not refresh: Azure returned 429\. Showing the read from /);
    await eq('document.querySelectorAll(".jv-usage-body > .jv-usage-note").length', 0, 'no paragraph is stacked above the overview');
    await shot('usage-stale-dark');
    await run('fx.go("home")');
    await until(widgetTotal);
    assert.match(await run('fx.text("[data-widget=usage] .jv-fresh")'), /Last successful read/);
    pass('A stale read keeps its figures, raises one notice with Refresh and shows no paragraph above the overview');

    await run('fx.mount("usage","throttled")');
    await until('fx.body().includes("not available right now")');
    assert.match(await run('fx.body()'), /throttling requests/);
    assert.doesNotMatch(await run('fx.body()'), /0\.00/);
    await shot('usage-throttled-dark');
    await run('fx.click("Try again")');
    await until('fx.calls.length===2');
    await run('fx.go("home")');
    await until('document.querySelector("[data-widget=usage]").innerText.includes("not available right now")');
    assert.doesNotMatch(await run('fx.text("[data-widget=usage]")'), /0\.00/);
    pass('A throttled bill shows the reason and read time, never zero, and retries on request');

    await run('fx.mount("usage","credit")');
    await until(pageTotal);
    assert.doesNotMatch(await run('fx.body()'), /Previous period/);
    await eq('Array.from(document.querySelectorAll("th")).some(th=>th.textContent==="Previous")', false, 'no previous column without a comparison');
    await until('fx.toasts().length===1');
    assert.deepEqual(await run('fx.toasts()'), ['The category split could not refresh just now. Showing the last successful read. [Refresh]']);
    assert.doesNotMatch(await run('fx.body()'), /could not refresh just now|which is older than the total/);
    assert.match(await run('fx.body()'), /Credits lower this total/);
    assert.match(await run('fx.text(".jv-usage-page > .jv-pagehead .jv-fresh")'), /^Azure · stale · read /);
    assert.match(await run('fx.text(".jv-statuspop")'), /The category split could not refresh: Azure returned 429\. Showing the read from /);
    assert.doesNotMatch(await run('fx.text(".jv-statuspop")'), /The bill could not refresh/);
    await eq('document.querySelectorAll(".jv-usage-cats-note .is-stale").length', 1, 'the stale category read keeps its own line');
    assert.match(await run('fx.text(".jv-usage-cats-note .is-stale")'), /^Last successful read .+ · Azure returned 429$/);
    await eq('document.querySelectorAll(".jv-usage-body > .jv-usage-note").length', 1, 'only the credit note stands above the overview');
    await shot('usage-credit-dark');
    await run('fx.go("home")');
    await until(widgetTotal);
    assert.match(await run('fx.text("[data-widget=usage]")'), /Credits lower this net total/);
    assert.match(await run('fx.text("[data-widget=usage]")'), /Categories: last successful read/);
    pass('A credit stays negative, a missing comparison drops the column, and a stale category split shows beside a fresh bill');

    await run('fx.mount("usage","older")');
    await until(pageTotal);
    assert.match(await run('fx.body()'), /No breakdown from this server/);
    assert.match(await run('fx.body()'), /This server does not report the subscription total yet/);
    await eq('fx.text(".jv-usage-kpis .jv-kpi__label").includes("resource group")', true, 'scope falls back to a plain label');
    await shot('usage-older-dark');
    await run('fx.go("home")');
    await until(widgetTotal);
    assert.match(await run('fx.text("[data-widget=usage] thead")'), /Service/);
    pass('An older server shows missing parts as missing and the Home widget falls back to services');

    await run('fx.mount("usage","nocost")');
    await until('fx.body().includes("No cost recorded")');
    assert.doesNotMatch(await run('fx.text(".jv-usage-kpis .num-lg")'), /\d/);
    await run('fx.go("home")');
    await until('document.querySelector("[data-widget=usage]").innerText.includes("No cost recorded")');
    pass('A period without cost reads "No cost recorded", not 0.00');

    await run('fx.mount("usage","failure")');
    await until('fx.body().includes("Jarvis could not reach the server")');
    await shot('usage-failed-dark');
    pass('A failed read shows the error with a retry');

    // 7. The cache never crosses accounts, and a hidden widget reads nothing.
    await run('fx.mount("home","normal","first")');
    await until(widgetTotal);
    await run('fx.mount("home","normal","second")');
    await until(widgetTotal);
    await eq('fx.calls.length', 1, 'a new account starts with its own read');
    // Home with its Usage widget hidden does not render it, so nothing reads Azure.
    await run('fx.mount("bare","normal")');
    await sleep(500);
    await eq('fx.calls.length', 0, 'nothing reads Azure unless a usage surface is on screen');
    pass('Reads belong to one account, and an unmounted surface reads nothing');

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
