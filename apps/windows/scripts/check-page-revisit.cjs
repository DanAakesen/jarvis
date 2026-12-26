// Run with Electron while a Vite dev server listens on PAGE_REVISIT_PORT (default 5179): npx vite --port <port> --strictPort.
// Measures leaving and re-opening Health and Factory against a counted synthetic server with fixed delays. Every number is a
// SIMULATION: the delays stand in for the network and nothing here is product data or a live measurement. The real pages render
// inside the real PageView with one account-scoped PageReads, as FullChatApp does, and "away for five minutes" moves the clocks.
// Prints per visit: the server requests it made, the time until no outline is left, and what was blank or dimmed on the first frames.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-page-revisit-')));
const port = Number(process.env.PAGE_REVISIT_PORT || 5179);

const measure = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    for (const css of ['tokens', 'components', 'polish']) await import('/src/design/' + css + '.css');
    let offset = 0;
    const clock = performance.now.bind(performance), date = Date.now.bind(Date);
    performance.now = () => clock() + offset;
    Date.now = () => date() + offset;
    document.hasFocus = () => true;

    const { PageReadContext } = await import('/src/ui/useWorkspaceRead.ts');
    const { usePageUpdates } = await import('/src/ui/usePageUpdates.ts');
    const { PageReads } = await import('/src/ui/page-reads.ts');
    const { PageView } = await import('/src/design/PageMemory.tsx');
    const { DesktopHealth } = await import('/src/chat/DesktopHealth.tsx');
    const { DesktopFactory } = await import('/src/chat/DesktopFactory.tsx');
    const health = await import('/src/health/health-read.ts');
    const healthData = await import('/src/chat/health-data.ts');
    const progress = await import('/src/health/progress-sample.ts');
    const factory = await import('/src/chat/factory-data.ts');
    const { previewDelivery } = await import('/src/factory/delivery.ts');
    const { sampleOverview } = await import('/src/factory/overview.ts');
    const { localDate } = await import('/src/chat/health-data.ts');

    const delays = { healthQuery: 500, factoryTaskStatus: 900, factoryBoard: 700, factoryOverview: 700 }, delay = 300;
    let calls = [], pending = 0, offline = false;
    const answer = (operation, params) => {
        const today = localDate(new Date());
        switch (operation) {
            case 'loadLocal': return null;
            case 'saveLocal': return {};
            case 'healthQuery': return { items: params.workoutId ? [] : health.sampleRows(params.source, params.metric ?? '', today), coverage: { hasMore: false }, freshness: { sourceProcessedCommittedAt: new Date().toISOString() } };
            case 'healthProgress': return progress.sampleProgress(params, today);
            case 'healthWeekly': return progress.sampleWeekly(today);
            case 'healthHistory': return params.metric === 'body' ? { ranges: [{ metric_name: 'body_mass', first_date: today.slice(0, 4) + '-01-01', last_date: today }] } : healthData.sampleHistory(params.metric);
            case 'trainingTargets': return { targets: { gymSessionsPerWeek: 3, runSessionsPerWeek: 2, dailySteps: 8000 } };
            case 'nutritionTargets': return { targets: { restingKcal: 1900, deficitKcal: 200, proteinGrams: 130 } };
            case 'nutritionBudget': return healthData.sampleBudget();
            case 'mealLog': return healthData.sampleMeals();
            case 'workoutLog': return { ...healthData.sampleWorkouts(), hasMore: false };
            case 'sleepTarget': return { targets: { sleepHours: 8 } };
            case 'factoryProjects': return factory.sampleProjects();
            case 'factoryTasks': return { ...factory.sampleJobs(), tasks: factory.sampleJobs().tasks.filter(t => t.projectId === params.projectId && (!params.state || t.state === params.state)) };
            case 'factoryTaskStatus': return previewDelivery(params.id);
            case 'factoryTask': return factory.sampleDetail(params.id);
            case 'factoryOverview': return sampleOverview();
            case 'factoryBoard': return factory.sampleBoard();
            case 'factoryReleases': return factory.sampleReleases();
            case 'settings': return { settings: {}, options: { roles: {} }, credentials: [] };
            default: return {};
        }
    };
    window.jarvisWindow = {
        openWebLink: async () => { },
        workspace: async (operation, params = {}) => {
            if (operation === 'loadLocal' || operation === 'saveLocal') return answer(operation, params);
            calls.push(operation);
            pending++;
            try {
                await new Promise(r => setTimeout(r, delays[operation] ?? delay));
                if (offline) throw new Error('Simulated: offline.');
                return structuredClone(answer(operation, params));
            } finally { pending--; }
        },
    };

    const account = 'fixture', history = new Map(), reads = new PageReads(account);
    let go;
    function Shell() {
        usePageUpdates(reads);
        const [view, set] = R.useState({ page: 'away' });
        go = set;
        const content = view.page === 'health' ? R.createElement(DesktopHealth, { account, notes: [], open: () => { }, initial: view.initial })
            : view.page === 'factory' ? R.createElement(DesktopFactory, { account }) : null;
        return R.createElement(PageReadContext.Provider, { value: reads },
            R.createElement(PageView, { key: view.page, name: view.page, history, describe: () => { }, linked: !!view.initial, reduced: true }, content));
    }
    createRoot(document.body.appendChild(document.createElement('div'))).render(R.createElement(Shell));
    await new Promise(r => setTimeout(r, 200));

    const count = selector => document.querySelectorAll(selector).length;
    const ready = {
        health: () => count('.jv-hl-panel') > 0 && count('.jv-loading') === 0,
        factory: () => count('.jv-floor__row') > 0 && count('.jv-shiprow') > 0 && count('.jv-loading') === 0,
    };
    async function visit(label, view, { away = 0, fail = false } = {}) {
        go({ page: 'away' });
        await new Promise(r => setTimeout(r, 100));
        while (pending) await new Promise(r => setTimeout(r, 50));
        offset += away;
        offline = fail;
        calls = [];
        const start = clock();
        go(view);
        await new Promise(r => setTimeout(r, 50));
        const first = { outlines: count('.jv-loading'), dimmed: count('.jv-stale'), content: ready[view.page]() };
        let content = first.content ? Math.round(clock() - start) : null, quiet = clock();
        while (clock() - start < 15000) {
            if (content === null && ready[view.page]()) content = Math.round(clock() - start);
            if (pending) quiet = clock();
            else if (clock() - quiet > 400) break;
            await new Promise(r => setTimeout(r, 10));
        }
        const requests = {};
        for (const op of calls) requests[op] = (requests[op] ?? 0) + 1;
        const notRefreshed = [...document.querySelectorAll('.jv-fresh.is-stale')].length;
        offline = false;
        return { visit: label, contentMs: content, outlinesAtFirstFrame: first.outlines, dimmedAtFirstFrame: first.dimmed, contentLeftAtEnd: ready[view.page](), staleLabelsAtEnd: notRefreshed, requestCount: calls.length, requests };
    }
    const results = [];
    for (const [page, view, tab] of [['health', { page: 'health' }], ['health body', { page: 'health' }, 'body'], ['factory', { page: 'factory' }]]) {
        // The Body tab is what a return opens when it was the last one chosen.
        if (tab) { go({ page: 'away' }); await new Promise(r => setTimeout(r, 100)); history.set('health', { values: new Map([['tab', tab]]), scroll: new Map() }); }
        results.push(await visit(page + ' cold', view));
        // A Vite server that has hot-reloaded serves the pages a second copy of the read context, which would measure without any cache.
        if (page === 'factory' && !reads.peek(reads.key(account, 'factoryProjects', '{}'), () => true)) throw new Error('The pages did not use this cache. Restart Vite and run again.');
        results.push(await visit(page + ' return after 10 s', view, { away: 10_000 }));
        results.push(await visit(page + ' return after 5 min', view, { away: 300_000 }));
        results.push(await visit(page + ' return after 5 min, offline', view, { away: 300_000, fail: true }));
    }
    return results;
});

app.whenReady().then(async () => {
    const window = new BrowserWindow({ show: false, width: 1360, height: 940, webPreferences: { sandbox: true, backgroundThrottling: false, offscreen: true } });
    window.webContents.on('console-message', d => { if (d.level === 'error') console.error('[renderer]', d.message); });
    await window.loadURL('http://127.0.0.1:' + port + '/scripts/check-hooks.html');
    console.log('SIMULATED navigation measurements');
    for (const row of await window.webContents.executeJavaScript('(' + measure.toString() + ')()')) console.log(JSON.stringify(row));
    app.exit(0);
}).catch(error => {
    console.error(error);
    app.exit(1);
});
