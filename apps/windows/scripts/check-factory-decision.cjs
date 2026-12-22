// The task page when its decision report fails or is old: it says so, keeps saying so through a retry and clears on recovery.
// An awaiting-test issue is a blue test, not a red decision. Needs `npm run dev` (JARVIS_PREVIEW_PORT for another port). DECISION_SHOTS=<folder> saves pictures.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
app.setPath('userData', mkdtempSync(join(tmpdir(), 'jarvis-decision-check-')));
app.disableHardwareAcceleration();
const deadline = setTimeout(() => { console.error('Factory decision check timed out'); app.exit(1); }, 45000);

const setup = async () => {
    const { React, createRoot } = window.testRenderer;
    for (const css of ['/src/styles.css', '/src/ui/appearance.css', '/src/design/tokens.css', '/src/design/components.css', '/src/design/polish.css', '/src/design/factory.css']) await import(css);
    const { FactoryDetail } = await import('/src/chat/FactoryTask.tsx');
    const data = await import('/src/chat/factory-data.ts');
    const { sampleOverview } = await import('/src/factory/overview.ts');
    const { previewDelivery } = await import('/src/factory/delivery.ts');
    // The decision report answers as ok, stale (the server could not refresh it) or fail; hold keeps it pending until released.
    // testing labels #42 as awaiting a test, or makes the labels unreadable.
    let mode, root, held = [], testing = false;
    window.jarvisWindow = {
        async workspace(operation, input) {
            if (operation === 'factoryOverview') {
                if (mode === 'hold') await new Promise(resolve => held.push(resolve));
                if (mode === 'fail') throw Error('Jarvis could not be reached.');
                return { ...sampleOverview(), stale: mode === 'stale' };
            }
            if (operation === 'factoryTask') return data.sampleDetail(input.id);
            if (operation === 'factoryTaskStatus') return previewDelivery(input.id);
            if (operation === 'factoryBoard') {
                if (testing === 'unreadable') throw Error('Jarvis could not be reached.');
                const board = data.sampleBoard();
                if (testing) board.columns.flatMap(column => column.cards).find(card => card.issue.number === 42).issue.labels = ['needs-decision', 'awaiting-test'];
                return board;
            }
            return {};
        },
        onWorkspaceEvent: () => () => { }, openWebLink: async () => { },
    };
    Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
    const note = () => document.querySelector('.jv-ftask section[aria-label="Decision status"], .jv-ftask section[aria-label="Needs you"]');
    window.decision = {
        open(id, first, labels = false) {
            mode = first;
            testing = labels;
            root?.unmount();
            const host = document.createElement('div');
            host.className = 'jv jv-factory-page';
            document.body.replaceChildren(host);
            root = createRoot(host);
            root.render(React.createElement(FactoryDetail, { account: 'fixture-' + labels, id }));
        },
        set(next) { mode = next; held.splice(0).forEach(resolve => resolve()); },
        refresh() { window.dispatchEvent(new Event('jarvis-workspace-update')); },
        retry() { note().querySelector('button').click(); },
        read() {
            const section = note(), button = section?.querySelector('button');
            return {
                task: document.querySelector('.jv-ftask')?.getAttribute('data-factory-task') ?? null,
                kind: section?.getAttribute('aria-label') ?? null,
                text: section?.textContent ?? '',
                red: !!section?.querySelector('.jv-status--decision'),
                blue: !!section?.querySelector('.jv-status--test'),
                pageRed: !!document.querySelector('.jv-ftask :is(.jv-status--decision, .jv-status--critical, .is-critical, .is-needs_dan)'),
                retry: button ? button.disabled ? 'busy' : 'ready' : 'none',
            };
        },
    };
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
void app.whenReady().then(async () => {
    const win = new BrowserWindow({ width: 900, height: 760, useContentSize: true, show: false, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true } });
    const errors = [];
    win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
    const run = code => win.webContents.executeJavaScript(code);
    const see = async (stage, { text, ...want }) => {
        let seen;
        for (let i = 0; i < 150; i++, await sleep(20)) {
            seen = await run('decision.read()');
            if (Object.entries(want).every(([key, value]) => seen[key] === value) && (!text || text.test(seen.text))) return console.log('ok', stage);
        }
        assert.fail(stage + ': ' + JSON.stringify(seen));
    };
    const shot = async name => {
        if (!process.env.DECISION_SHOTS) return;
        await sleep(900);
        writeFileSync(join(process.env.DECISION_SHOTS, name + '.png'), (await win.webContents.capturePage()).toPNG());
    };
    const press = async answer => { await run(`decision.set('hold'); decision.retry()`); if (answer) await run(`decision.set('${answer}')`); };
    const becomes = next => run(`decision.set('${next}'); decision.refresh()`);
    const none = { task: '31', kind: null };
    const unavailable = { task: '31', kind: 'Decision status', text: /^Decision status unavailableRetry$/, red: false };
    const old = { task: '31', kind: 'Decision status', text: /^No decision openLast available · \d.*Retry$/, red: false };
    await win.loadURL('http://127.0.0.1:' + (process.env.JARVIS_PREVIEW_PORT || 5178) + '/scripts/check-hooks.html');
    await run('(' + setup.toString() + ')()');

    await run(`decision.open('31', 'fail')`);
    await see('a failed report with nothing read is unavailable, not red', { ...unavailable, retry: 'ready' });
    await shot('decision-unavailable');
    await press();
    await see('it stays unavailable while the retry is pending', { ...unavailable, retry: 'busy' });
    await run(`decision.set('fail')`);
    await see('a retry that fails can be tried again', { ...unavailable, retry: 'ready' });
    await press('ok');
    await see('a retry that lands with no decision clears the note', none);

    await becomes('stale');
    await see('a stale report with no decision shows its age', { ...old, retry: 'ready' });
    await shot('decision-stale-empty');
    await press();
    await see('the age stays while the retry is pending', { ...old, retry: 'busy' });
    await run(`decision.set('ok')`);
    await see('a current report clears the age', none);

    await becomes('fail');
    await see('a lost connection keeps the last report with its age', { ...old, retry: 'ready' });
    await press();
    await see('and keeps it through the retry', { ...old, retry: 'busy' });
    await run(`decision.set('ok')`);
    await see('until it recovers', none);

    await run(`decision.open('32', 'ok')`);
    const needed = { task: '32', kind: 'Needs you', red: true };
    await see('a current decision is red with no retry', { ...needed, text: /^To decide(?!.*Last available)/, retry: 'none' });
    await becomes('fail');
    await see('an old decision stays red and shows its age', { ...needed, text: /Last available · \d/, retry: 'ready' });
    await shot('decision-needed-stale');
    await press('ok');
    await see('and is current again after a retry', { ...needed, text: /^To decide(?!.*Last available)/, retry: 'none' });

    await run(`decision.open('32', 'ok', true)`);
    await see('awaiting-test wins over needs-decision: a blue test, nothing red', { task: '32', kind: 'Needs you', blue: true, red: false, pageRed: false, text: /^Awaiting testTry it/ });
    await shot('decision-test');
    await run(`decision.open('32', 'ok', 'unreadable')`);
    await see('unread labels are neither a decision nor a test', { task: '32', kind: 'Needs you', blue: false, red: false, text: /^Needs youRetry/, retry: 'ready' });
    await run(`decision.open('31', 'ok', 'unreadable')`);
    await see('and a task with nothing waiting says the test status is unknown', { task: '31', kind: 'Decision status', text: /^Test status unavailableRetry$/ });

    assert.deepEqual(errors, []);
    console.log('ok no console errors');
    clearTimeout(deadline);
    app.exit(0);
}).catch(error => { console.error(error.message); app.exit(1); });
