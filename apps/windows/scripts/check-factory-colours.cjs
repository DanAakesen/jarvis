// Settings → Appearance → Factory against a pretend shared account: saving, another device, offline, reset, an old
// profile and an older server. Needs `npm run dev` (JARVIS_PREVIEW_PORT for another port). COLOUR_SHOTS=<folder> saves pictures.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
app.setPath('userData', mkdtempSync(join(tmpdir(), 'jarvis-factory-colours-')));
app.disableHardwareAcceleration();
const deadline = setTimeout(() => { console.error('Factory colours check timed out'); app.exit(1); }, 60000);

const setup = async () => {
    const { React, createRoot } = window.testRenderer;
    for (const css of ['/src/styles.css', '/src/ui/appearance.css', '/src/design/tokens.css', '/src/design/components.css', '/src/design/polish.css']) await import(css);
    const keys = ['factory-decision', 'factory-test', 'factory-working', 'factory-queued', 'factory-done'];
    const hex = { type: ['string', 'null'], pattern: '^#[0-9a-fA-F]{6}$' };
    // `shared` is the account; `cache` is what this PC last read, which is all it has while offline.
    const account = { shared: { accent: '#FFB45C', theme: 'dark', radius: 24, gradient: 85 }, offline: false, supported: true, writes: [] };
    let cache;
    window.jarvisWindow = new Proxy({
        account: async () => ({ name: 'fixture' }),
        async appearance() {
            if (!account.offline) cache = structuredClone(account.shared);
            const fields = {
                theme: { type: 'string', enum: ['light', 'dark', 'system'] }, accent: hex,
                gradient: { type: 'integer', minimum: 0, maximum: 100 }, radius: { type: 'integer', minimum: 0, maximum: 48 },
                ...(account.supported ? Object.fromEntries(keys.map(key => [key, hex])) : {}),
            };
            return { data: { appearance: structuredClone(cache), effective: structuredClone(cache), options: { fields, orbPresets: [] } } };
        },
        async saveAppearance(patch) {
            if (account.offline) throw Error('Jarvis could not be reached.');
            account.writes.push(patch);
            for (const [key, value] of Object.entries(patch)) if (value === null) delete account.shared[key]; else account.shared[key] = value;
        },
    }, { get: (object, key) => object[key] ?? (String(key).startsWith('on') ? () => () => { } : async () => { }) });
    const { useAppearance, useTheme } = await import('/src/ui/useAppearance.ts');
    const { AppearanceView } = await import('/src/ui/AppearanceView.tsx');
    function Page() {
        const controller = useAppearance();
        useTheme(controller.profile);
        return React.createElement(AppearanceView, { controller });
    }
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;background:var(--page)';
    host.className = 'jv';
    document.body.replaceChildren(host);
    createRoot(host).render(React.createElement(Page));
    const swatch = label => document.querySelector(`button[data-colour="${label} colour"]`);
    const field = label => document.querySelector(`input[aria-label="${label} colour hex"]`);
    const type = (element, value) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value);
        element.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const section = () => swatch('Decision')?.closest('section');
    window.colours = {
        account,
        // Opens the picker in place when it is closed, then enters each value in its hex field.
        async drag(label, ...values) {
            if (swatch(label).getAttribute('aria-expanded') !== 'true') swatch(label).click();
            while (!field(label)) await new Promise(resolve => setTimeout(resolve, 10));
            for (const value of values) type(field(label), value.toLowerCase());
        },
        release(label) { field(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); },
        async choose(label, value) { await this.drag(label, value); this.release(label); },
        editGradient(value) { type(document.querySelector('.appearance-field input[type=range]'), String(value)); },
        reset() { this.button().click(); },
        button: () => [...section().querySelectorAll('button')].find(button => button.textContent.includes('Reset to defaults')),
        refresh() { window.dispatchEvent(new Event('focus')); },
        read() {
            const labels = ['Decision', 'Awaiting test', 'Working', 'Queued', 'Done'];
            const root = document.documentElement.style;
            return {
                values: labels.map(label => swatch(label)?.dataset.value).join(' '),
                disabled: labels.every(label => swatch(label)?.matches(':disabled')),
                resetDisabled: this.button()?.matches(':disabled'),
                busy: !!document.querySelector('.jv-setfields:disabled'),
                alert: document.querySelector('.jv-setalert')?.textContent ?? '',
                note: section()?.querySelector(':scope > p')?.textContent ?? '',
                footer: document.querySelector('.jv-settings__save .jv-status')?.textContent ?? '',
                marks: labels.map(label => {
                    const row = swatch(label).closest('.jv-setrow');
                    return row.querySelector('.jv-status').textContent + ':' + getComputedStyle(row.querySelector('.jv-status svg')).color;
                }),
                tokens: keys.map(key => root.getPropertyValue('--' + key).toUpperCase()).join(' '),
                writes: account.writes.length,
                stored: Object.values({ ...localStorage }).some(value => /factory-/.test(value)),
            };
        },
        scroll() { section().scrollIntoView({ block: 'end' }); },
    };
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
void app.whenReady().then(async () => {
    const win = new BrowserWindow({ width: 1180, height: 860, useContentSize: true, show: false, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true } });
    const errors = [];
    win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
    const run = code => win.webContents.executeJavaScript(code);
    const read = () => run('colours.read()');
    const account = () => run('colours.account');
    const until = async (stage, test) => {
        let seen;
        for (let i = 0; i < 150; i++, await sleep(20)) { seen = await read(); if (test(seen)) { console.log('ok', stage); return seen; } }
        assert.fail(stage + ': ' + JSON.stringify(seen));
    };
    const shot = async name => {
        if (!process.env.COLOUR_SHOTS) return;
        await run('colours.scroll()');
        await sleep(900);
        writeFileSync(join(process.env.COLOUR_SHOTS, name + '.png'), (await win.webContents.capturePage()).toPNG());
    };
    const standard = '#EF5356 #59A6F8 #E4B21A #9099A6 #21AD73';
    await win.loadURL('http://127.0.0.1:' + (process.env.JARVIS_PREVIEW_PORT || 5178) + '/scripts/check-hooks.html');
    await run('(' + setup.toString() + ')()');
    await run(`new Promise(resolve => { const wait = () => document.querySelector('button[data-colour="Done colour"]') ? resolve() : setTimeout(wait, 30); wait(); })`);

    await until('an old profile shows the five standard colours with nothing to reset',
        seen => seen.values === standard && seen.tokens === standard && seen.resetDisabled && !seen.disabled);
    await shot('factory-colours-standard');

    await run(`colours.drag('Awaiting test', '#111111', '#3366ff')`);
    await sleep(200);
    assert.equal((await read()).writes, 0);
    console.log('ok nothing is saved while the picker is still moving');
    await run(`colours.release('Awaiting test')`);
    await until('the choice is saved once, shown, and leaves the other four', seen => !seen.busy && seen.writes === 1
        && seen.values === standard.replace('#59A6F8', '#3366FF') && seen.tokens.startsWith('#EF5356 ') && !seen.resetDisabled);
    let now = await account();
    assert.deepEqual(now.writes, [{ 'factory-test': '#3366FF' }]);
    assert.equal(now.shared.accent, '#FFB45C');
    console.log('ok only that field was sent and the accent is untouched');

    await run(`colours.editGradient(40); colours.account.shared.radius = 8`);
    await until('an unsaved finish change is waiting', seen => seen.footer.includes('1 unsaved'));
    await run(`colours.choose('Working', '#ffaa00')`);
    await until('a colour saves while that change keeps waiting', seen => !seen.busy && seen.writes === 2 && seen.footer.includes('1 unsaved'));
    now = await account();
    assert.deepEqual(now.writes[1], { 'factory-working': '#FFAA00' });
    assert.deepEqual([now.shared.radius, now.shared.gradient], [8, 85]);
    console.log('ok the other device\'s change and the unsaved one are both kept');

    await run(`colours.account.shared['factory-done'] = '#008877'`);
    await run(`colours.choose('Done', '#22bb33')`);
    await until('a colour changed on another device is shown, not overwritten', seen => !seen.busy && seen.writes === 2
        && seen.alert.includes('Changed on another device') && seen.values.endsWith('#008877'));
    await run(`colours.choose('Done', '#22bb33')`);
    await until('picking again replaces it', seen => !seen.busy && seen.writes === 3 && !seen.alert && seen.values.endsWith('#22BB33'));

    await run(`colours.account.offline = true; colours.choose('Decision', '#cc0000')`);
    await until('offline, the change is refused in words and the shared colour returns', seen => !seen.busy && seen.writes === 3
        && seen.alert.startsWith('Not saved') && seen.values.startsWith('#EF5356') && seen.tokens.startsWith('#EF5356'));
    await run(`colours.reset()`);
    await until('offline, reset changes nothing', seen => !seen.busy && seen.writes === 3
        && seen.alert.startsWith('Not saved') && seen.values.includes('#3366FF'));
    assert.equal((await read()).stored, false);
    console.log('ok nothing is kept as a local profile');
    await run(`colours.account.shared['factory-test'] = '#0055aa'; colours.refresh()`);
    await sleep(300);
    assert.match((await read()).values, /#3366FF/);
    await run(`colours.account.offline = false; colours.refresh()`);
    await until('back online, the other device\'s colour arrives', seen => seen.values.includes('#0055AA') && seen.tokens.includes('#'));

    await run(`colours.account.shared = { ...colours.account.shared, 'factory-decision': '#59a6f8', 'factory-working': '#59a6f8', 'factory-queued': '#59a6f8', 'factory-done': '#59a6f8', 'factory-test': '#59a6f8' }; colours.refresh()`);
    const same = await until('identical choices are taken', seen => seen.values === Array(5).fill('#59A6F8').join(' '));
    assert.equal(new Set(same.marks.map(mark => mark.split(':')[0])).size, 5);
    console.log('ok identical colours keep five different words and icons');
    await shot('factory-colours-identical');

    await run(`colours.account.shared.theme = 'light'; colours.account.shared['factory-test'] = '#ffffff'; colours.refresh()`);
    await until('in light mode a white choice is darkened on the page, and stays white in the picker',
        seen => seen.values.includes('#FFFFFF') && !seen.tokens.includes('#FFFFFF'));
    await shot('factory-colours-light');

    const before = (await account()).writes.length;
    await run(`colours.reset()`);
    await until('reset returns the standard colours', seen => !seen.busy && seen.values === standard && seen.resetDisabled && !seen.alert);
    now = await account();
    assert.equal(now.writes.length, before + 1);
    assert.deepEqual(now.writes.at(-1), Object.fromEntries(['factory-decision', 'factory-test', 'factory-working', 'factory-queued', 'factory-done'].map(key => [key, null])));
    assert.deepEqual([now.shared.accent, now.shared.theme, now.shared.radius, now.shared.gradient], ['#FFB45C', 'light', 8, 85]);
    assert.match((await read()).footer, /1 unsaved/);
    console.log('ok only the five colour fields were reset');

    await run(`colours.account.supported = false; colours.refresh()`);
    await until('a server without these fields leaves the pickers off and says why',
        seen => seen.disabled && seen.resetDisabled && /cannot save these colours yet/.test(seen.note) && seen.values === standard);
    await shot('factory-colours-old-server');
    assert.equal((await account()).writes.length, before + 1);

    assert.deepEqual(errors, []);
    console.log('ok no console errors');
    clearTimeout(deadline);
    app.exit(0);
}).catch(error => { console.error(error.message); app.exit(1); });
