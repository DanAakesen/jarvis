// Run with Electron while the Vite dev server is listening on port 5178 (npx vite --port 5178).
// Renders Home's Notes widget against a counted synthetic server and checks the Recent / Pinned choice: switching, pins older
// than the latest read, the owner's remembered choice (also after a reload), the empty and loading states, the footer,
// the + button, the menu, All notes and opening a note, and the header at narrow widths. Nothing here is product data.
// Set NOTES_SHOTS to a folder to also write screenshots there.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-home-notes-')));
const shots = process.env.NOTES_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    for (const css of ['tokens', 'components', 'polish']) await import('/src/design/' + css + '.css');
    await import('/src/home/home.css');
    const { NotesWidget } = await import('/src/home/ListWidgets.tsx');
    const { WidgetContext } = await import('/src/design/Widget.tsx');
    const { PageReadContext } = await import('/src/ui/useWorkspaceRead.ts');
    const { PageReads } = await import('/src/ui/page-reads.ts');

    const calls = [], events = [];
    const now = Date.now();
    const folders = ['', 'Work/Plans', 'Personal', 'Work', '', 'Personal/Home', '', 'Work/Plans', 'Archive/2021', '', 'Archive/2020', 'Archive'];
    const all = folders.map((folder, i) => ({ path: (folder ? folder + '/' : '') + 'note-' + String(i + 1).padStart(2, '0') + '.md', title: 'Note ' + String(i + 1).padStart(2, '0') + (i === 3 ? ' with a title long enough to need truncating in a narrow widget' : ''), folder, updatedAt: new Date(now - (i + 1) * 3600000 * (i > 7 ? 400 : 1)).toISOString() }));
    const state = { mode: 'normal', account: 'acct', width: 520, generation: 0, reads: new PageReads('acct'), library: null };
    // The first three pins are older than the latest eight, the fourth is a note that no longer exists.
    const pinsFor = mode => mode === 'nopins' ? [] : [all[10].path, all[2].path, all[8].path, 'gone/missing.md'];
    function makeLibrary() {
        const rows = state.mode === 'nonotes' ? [] : all.map(note => ({ id: note.path, title: note.title, folder: note.folder, body: '', pinned: false }));
        return { notes: { items: rows, rows }, prefs: { pinnedNotePaths: state.mode === 'nonotes' ? [] : pinsFor(state.mode) }, loading: state.mode === 'loading', error: '', remote: true, connected: true, refresh() { events.push('library refresh'); },
            preference() { throw new Error('Home must not change a pin'); } };
    }
    const nothing = async () => { };
    window.jarvisWindow = {
        publishWorkspace: nothing, acknowledgeWorkspace: nothing, onWorkspaceEvent: () => () => { }, connectWorkspace: nothing, disconnectWorkspace: nothing,
        workspace: async (operation, params) => {
            calls.push({ operation, ...params });
            await new Promise(r => setTimeout(r, 30));
            if (operation === 'notes') return { notes: state.mode === 'nonotes' ? [] : all.slice(0, params.limit), hasMore: state.mode !== 'nonotes' };
            throw new Error('Unexpected read ' + operation);
        },
    };
    const controls = { editing: false, title: 'Notes', defaultTitle: 'Notes', chart: '', charts: [], parts: {}, colours: {}, off: [], pieces: [{ id: 'changed', name: 'Changed', on: true }], bare: true, setColour() { }, togglePiece() { }, rename() { }, setChart() { }, edit() { }, remove() { }, grow() { }, move() { } };
    function Test() {
        const [, bump] = R.useState(0);
        state.bump = () => bump(n => n + 1);
        const today = new Date().toLocaleDateString('sv');
        return R.createElement(PageReadContext.Provider, { value: state.reads },
            R.createElement('div', { className: 'desktop-page-content', style: { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--surface-page, #0e0f12)' } },
                R.createElement('div', { className: 'jv jv-home-page' }, R.createElement('div', { className: 'jv-home' },
                    R.createElement('section', { className: 'jv-panel jv-widget', 'data-widget': 'notes', 'aria-label': 'Notes', style: { width: state.width, height: 440, display: 'flex', flexDirection: 'column', margin: 12 } },
                        R.createElement(WidgetContext.Provider, { value: controls }, R.createElement(NotesWidget, {
                            account: state.account, library: state.library, today,
                            inspect: id => events.push('open ' + id), create: () => events.push('create'), openNotes: () => events.push('all notes'),
                        })))))));
    }
    let root;
    const q = selector => document.querySelector(selector);
    window.fx = {
        calls, events, state, all,
        mount(mode, account = 'acct', width = 520) {
            document.documentElement.dataset.motion = 'reduced';
            root?.unmount();
            document.body.replaceChildren();
            Object.assign(state, { mode, account, width, reads: new PageReads(account), generation: state.generation + 1 });
            state.library = makeLibrary();
            calls.length = 0; events.length = 0;
            root = createRoot(document.body.appendChild(document.createElement('div')));
            root.render(R.createElement(Test, { key: state.generation }));
        },
        setWidth(width) { state.width = width; state.bump(); },
        theme: name => document.documentElement.setAttribute('data-theme', name),
        click: label => {
            const el = [...document.querySelectorAll('button, [role=menuitem]')].find(b => b.textContent.trim() === label || b.getAttribute('aria-label') === label);
            if (!el) throw new Error('No button ' + label);
            el.click();
        },
        pressed: () => [...document.querySelectorAll('[data-widget=notes] .jv-seg button')].filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent.trim()),
        titles: () => [...document.querySelectorAll('[data-widget=notes] .jv-note b')].map(b => b.textContent.trim().slice(0, 7)),
        footer: () => q('[data-widget=notes] .jv-panel__foot')?.innerText.replace(/\s+/g, ' ').trim(),
        stored: () => localStorage.getItem('jarvis.windows.home.notes.v1'),
        head() {
            const panel = q('[data-widget=notes]').getBoundingClientRect(), head = q('[data-widget=notes] .jv-panel__head');
            const items = [...head.children].filter(e => e.getBoundingClientRect().width > 0).map(e => ({ cls: e.className || e.tagName, r: e.getBoundingClientRect() }));
            const seg = q('[data-widget=notes] .jv-seg').getBoundingClientRect(), title = head.querySelector('h3').getBoundingClientRect();
            return {
                inside: items.every(i => i.r.left >= panel.left - 0.5 && i.r.right <= panel.right + 0.5),
                noScroll: head.scrollWidth <= head.clientWidth + 1 && q('[data-widget=notes]').scrollWidth <= q('[data-widget=notes]').clientWidth + 1,
                segBelowTitle: seg.top >= title.bottom - 1,
                buttons: ['New note', 'Notes options'].every(l => { const b = q('[data-widget=notes] [aria-label="' + l + '"]')?.getBoundingClientRect(); return b && b.width > 0 && b.right <= panel.right + 0.5 && b.left >= panel.left; }),
                segHeight: seg.height,
                footerFits: (() => { const f = q('[data-widget=notes] .jv-panel__foot'), l = f.querySelector('.jv-link').getBoundingClientRect(), fr = f.getBoundingClientRect(); return f.scrollWidth <= f.clientWidth + 1 && fr.height < 40 && l.height < 24 && l.right <= fr.right + 0.5; })(),
            };
        },
        body: () => document.body.innerText,
    };
});

const check = async () => {
    const assert = require('node:assert/strict');
    const window = new BrowserWindow({ show: false, width: 700, height: 560, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const load = async () => { await window.loadURL('http://127.0.0.1:5178/scripts/check-hooks.html'); await window.webContents.executeJavaScript('(' + setup.toString() + ')()'); };
    const run = code => window.webContents.executeJavaScript('(async()=>{try{return await (' + code + ')}catch(e){throw new Error(e&&e.message||String(e))}})()');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(expression, what) {
        for (let i = 0; i < 160; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
        throw new Error('Timed out: ' + (what ?? expression) + '\n' + (await run('fx.body()')).slice(0, 1200));
    }
    const eq = async (code, expected, what) => assert.deepEqual(await run(code), expected, what ?? code);
    const shot = async name => {
        if (!shots) return;
        await sleep(1500);
        fs.writeFileSync(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG());
    };
    const resize = (w, h) => { window.setContentSize(w, h); return sleep(250); };
    await load();
    const log = [], pass = text => log.push(text);
    const rows = '[...document.querySelectorAll("[data-widget=notes] .jv-note")].length';

    // 1. Recent is the default and reads the latest eight; the footer says so.
    await run('fx.mount("normal")');
    await until(rows + '===8');
    await eq('fx.pressed()', ['Recent']);
    await eq('fx.titles()', ['Note 01', 'Note 02', 'Note 03', 'Note 04', 'Note 05', 'Note 06', 'Note 07', 'Note 08']);
    await eq('fx.footer()', 'Latest 8 notes by last change All notes');
    await eq('document.querySelector("[data-widget=notes] .jv-sub")', null, 'the static "recent" label is gone');
    await eq('document.querySelector("[data-widget=notes] .jv-seg").getAttribute("aria-label")', 'Notes to list');
    await eq('document.querySelector("[data-widget=notes] .jv-panel__foot [role=status]")!==null', true, 'the count is announced politely');
    await eq('fx.calls.map(c=>c.operation+":"+c.sort+":"+c.limit)', ['notes:updated:8']);
    await shot('notes-recent-wide-dark');
    pass('Recent is the default and shows the latest eight with an accurate footer');

    // 2. Pinned lists every pin of the library in the Notes page's order, including the ones older than the latest eight, and reads nothing.
    await run('fx.click("Pinned")');
    await until(rows + '===3');
    await eq('fx.pressed()', ['Pinned']);
    await eq('fx.titles()', ['Note 11', 'Note 03', 'Note 09'], 'pin order, older pins included, the missing note skipped');
    await eq('fx.footer()', '3 pinned All notes');
    await eq('fx.calls.length', 1, 'switching reads nothing more');
    await eq('document.querySelectorAll("[data-widget=notes] .jv-note__meta [aria-label=Pinned]").length', 3);
    await eq('fx.stored()', JSON.stringify({ acct: 'pinned' }));
    await shot('notes-pinned-wide-dark');
    await run('fx.click("Recent")');
    await until(rows + '===8');
    await eq('fx.stored()', JSON.stringify({ acct: 'recent' }));
    await run('fx.click("Pinned")');
    await until(rows + '===3');
    pass('Pinned shows the same pins in the same order, older pins included, with no extra read and no pin change');

    // 3. The three controls still work from both views.
    await run('document.querySelector("[data-widget=notes] .jv-note").click()');
    await eq('fx.events', ['open ' + (await run('fx.all[10].path'))], 'a pinned note opens');
    await run('fx.click("New note")');
    await run('fx.click("All notes")');
    await eq('fx.events.slice(1)', ['create', 'all notes']);
    await run('fx.click("Notes options")');
    await until('document.querySelector("[role=menu]")');
    await run('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
    await run('fx.click("Recent")');
    await until(rows + '===8');
    await run('document.querySelector("[data-widget=notes] .jv-note").click()');
    await eq('fx.events.at(-1)', 'open ' + (await run('fx.all[0].path')), 'a recent note opens');
    pass('+, the menu, All notes and opening a note work in both views');

    // 4. The choice is remembered per owner, across a remount and across a reload.
    await run('fx.click("Pinned")');
    await run('fx.mount("normal","acct")');
    await until(rows + '===3');
    await eq('fx.pressed()', ['Pinned'], 'same owner, remounted');
    await run('fx.mount("normal","someone-else")');
    await until(rows + '===8');
    await eq('fx.pressed()', ['Recent'], 'another owner starts on Recent');
    await run('fx.click("Pinned")');
    await eq('fx.stored()', JSON.stringify({ acct: 'pinned', 'someone-else': 'pinned' }));
    await run('fx.click("Recent")');
    await run('fx.mount("normal","acct")');
    await until(rows + '===3');
    await eq('fx.pressed()', ['Pinned'], "one owner's change does not touch another's");
    await load();
    await run('fx.mount("normal","acct")');
    await until(rows + '===3');
    await eq('fx.pressed()', ['Pinned'], 'after a reload');
    await eq('fx.footer()', '3 pinned All notes');
    // A switch of owner while the widget stays mounted follows the new owner.
    await run('(()=>{fx.state.account="someone-else";fx.state.reads=new (fx.state.reads.constructor)("someone-else");fx.state.bump();})()');
    await until(rows + '===8');
    await eq('fx.pressed()', ['Recent']);
    pass("The last choice is kept per owner on this PC, across remounts and reloads, and a new owner starts on Recent");

    // 5. Empty and loading states.
    await run('localStorage.clear()');
    await run('fx.mount("nopins")');
    await run('fx.click("Pinned")');
    await until('fx.body().includes("No pinned notes")');
    await eq('fx.footer()', '0 pinned All notes');
    assert.match(await run('fx.body()'), /Pin a note in Notes and it stays here/);
    await eq('fx.stored()', JSON.stringify({ acct: 'pinned' }), 'an empty Pinned view is still the owner\'s choice');
    await shot('notes-pinned-empty-dark');
    await run('fx.click("Show recent")');
    await until(rows + '===8');
    await eq('fx.pressed()', ['Recent']);
    await run('localStorage.clear()');
    await run('fx.mount("nonotes")');
    await run('fx.click("Pinned")');
    await until('fx.body().includes("No notes yet")');
    assert.match(await run('fx.body()'), /pin the ones you want to keep close/);
    await run('fx.click("New note")');
    await eq('fx.events', ['create']);
    await run('localStorage.clear()');
    await run('fx.mount("loading")');
    await run('fx.click("Pinned")');
    await until('fx.footer()==="Reading pins… All notes"');
    await eq('fx.body().includes("No pinned notes")', false, 'a library still reading is not "no pins"');
    pass('Empty and loading Pinned views say what is true and offer the next step');

    // 6. Layout at wide, default and narrow widths, in both themes.
    await run('localStorage.clear()');
    await run('fx.mount("normal","acct",520)');
    await until(rows + '===8');
    for (const [width, below] of [[520, false], [320, false], [280, true], [240, true]]) {
        await run('fx.setWidth(' + width + ')');
        await sleep(250);
        const head = await run('fx.head()');
        assert.ok(head.inside && head.noScroll && head.buttons && head.footerFits, 'header and footer fit at ' + width + ' px: ' + JSON.stringify(head));
        assert.equal(head.segBelowTitle, below, 'segmented control wraps below the title only when narrow, at ' + width + ' px');
        await eq('document.querySelector("[data-widget=notes] .jv-seg").getBoundingClientRect().width>0', true);
    }
    await shot('notes-recent-narrow-dark');
    await run('fx.click("Pinned")');
    await until(rows + '===3');
    await shot('notes-pinned-narrow-dark');
    await run('fx.theme("light")');
    await shot('notes-pinned-narrow-light');
    await run('fx.setWidth(520)');
    await shot('notes-pinned-wide-light');
    await run('fx.theme("dark")');
    pass('The header keeps its title, choice, + and menu inside the widget from 520 px down to 240 px');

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
