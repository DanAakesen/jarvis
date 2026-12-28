// Offline: Home's "more in Tasks" lands on the whole list, while ordinary navigation keeps the day filter.
// Build first (npx vite build) and run with Electron: npx electron scripts/check-home-tasks-jump.cjs
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
app.setPath('userData', mkdtempSync(join(tmpdir(), 'jarvis-home-jump-')));
const deadline = setTimeout(() => { console.error('Home jump check timed out'); app.exit(1); }, 90000);

void app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, width: 1280, height: 840, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true } });
    const wc = win.webContents;
    await win.loadFile(join(__dirname, '../dist/index.html'));
    const run = (fn, arg) => wc.executeJavaScript('(' + fn.toString() + ')(' + JSON.stringify(arg ?? null) + ')');
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    async function until(fn, arg) {
        for (let i = 0; i < 100; i++) { if (await run(fn, arg)) return; await delay(50); }
        throw new Error('Timed out: ' + fn + ' ' + (arg ?? ''));
    }
    const click = label => until(name => {
        const button = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === name || b.textContent.trim() === name);
        button?.click();
        return !!button;
    }, label);
    const rail = async name => { await run(label => document.querySelector('.jv-rail [aria-label="' + label + '"]').click(), name); await delay(600); };
    const list = () => run(() => ({
        filtered: !!document.querySelector('.jv-day-choice') || !!document.querySelector('.jv-wday[aria-pressed=true]'),
        open: document.querySelectorAll('.jv-lib-list .jv-task [role=checkbox][aria-checked=false]').length,
        undated: document.querySelectorAll('.jv-lib-list [role=group][aria-label="No date"] .jv-task').length,
        detail: !!document.querySelector('.jv-tasks-page .jv-task-detail'),
    }));

    // Sample data only: no desktop bridge, so nothing reaches an account or the network.
    await click('Open Chat'); await delay(500);
    await click('Expand to full app'); await delay(700);
    await click('Home'); await until(() => !!document.querySelector('[data-widget=tasks]'));
    await run(() => document.querySelector('[data-widget=tasks] [aria-label="New task"]').click());
    await until(() => document.activeElement?.matches('[data-widget=tasks] input'));
    for (let i = 1; i <= 8; i++) {
        await wc.insertText('Undated ' + i);
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
        await delay(200);
    }
    const more = () => run(() => [...document.querySelectorAll('[data-widget=tasks] .jv-link')].find(b => / more in Tasks$/.test(b.textContent))?.textContent);
    await until(() => [...document.querySelectorAll('[data-widget=tasks] .jv-link')].some(b => / more in Tasks$/.test(b.textContent)));
    const promised = await more();

    await rail('Tasks');
    await run(() => document.querySelector('.jv-wday.is-now').click());
    await delay(300);
    const today = await list();
    assert(today.filtered && today.undated === 0, 'Today should filter the undated tasks out: ' + JSON.stringify(today));
    await run(() => document.querySelector('.jv-lib-list .jv-task__open').click());
    await delay(300);
    await rail('Home'); await rail('Tasks');
    assert((await list()).filtered, 'Ordinary navigation should keep the chosen day');

    await rail('Home');
    await click(promised); await delay(700);
    const all = await list();
    assert(!all.filtered && !all.detail && all.undated === 8 && all.open === 11, promised + ' should open the whole list: ' + JSON.stringify(all));
    console.log('Home jump opens the whole Tasks list; rail navigation keeps the day filter.');
    clearTimeout(deadline); app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
