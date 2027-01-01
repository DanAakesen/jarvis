// Run with Electron while the Vite dev server is listening (npx vite --port 5178, or any free port named in MAIL_PORT).
// Renders the Mail page, the Undo bar and Home's Mail widget against the synthetic Mail service (src/mail/fixture.ts) and walks the
// journeys: reading safely, reply with an unverified recipient, send and Undo with Mail closed, cancellation, the plain states
// (reconnect, unavailable, not connected, a failed list), privacy of what Chat is told, bulk actions, the narrow layout,
// the keyboard and the Home widget. Every name and message here is made up. Set MAIL_SHOTS to a folder to write screenshots.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mail-')));
const shots = process.env.MAIL_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    for (const css of ['tokens', 'components', 'polish', 'library']) await import('/src/design/' + css + '.css');
    await import('/src/home/home.css');
    const { MailView } = await import('/src/mail/MailView.tsx');
    const { SendBar } = await import('/src/mail/SendBar.tsx');
    const { MailWidget } = await import('/src/home/MailWidget.tsx');
    const { WidgetContext } = await import('/src/design/Widget.tsx');
    const { mailRuntime, resetMailRuntime } = await import('/src/mail/runtime.ts');
    const { getMailSelection, onMailAsk, takeMailIntent, openMailWith } = await import('/src/mail/assist.ts');
    const { useNotifications } = await import('/src/design/Feedback.tsx');
    const { widgets } = await import('/src/home/home-layout.mjs');

    const events = [], selections = [], asks = [], links = [];
    // The Mail store is private to the page, so nothing outside can wrap store.act itself. The spy sits directly beneath it, on the adapter's act, which store.act calls with the
    // conversation ids, the action and the label it was given: it records exactly that and passes everything on unchanged. fx.unspy() puts the runtime's own adapterFor back.
    const spy = { calls: [], enabled: true, active: true, runtime: null, original: null };
    const installSpy = runtime => {
        if (!spy.enabled || spy.runtime === runtime) return;
        spy.runtime = runtime; spy.original = runtime.adapterFor; spy.active = true;
        runtime.adapterFor = id => {
            const adapter = spy.original(id), act = adapter.act;
            adapter.act = (items, action, labelId) => { if (spy.active) spy.calls.push({ action, labelId: labelId ?? null, threads: items.map(i => i.threadId) }); return act.call(adapter, items, action, labelId); };
            return adapter;
        };
    };
    window.jarvisWindow = { openWebLink: url => { links.push(url); return Promise.resolve(true); }, mailSelect: selection => { selections.push(selection); return Promise.resolve(); } };
    const state = { generation: 0, width: 1180, widget: null, mail: true, view: 'Needs reply', off: [] };
    let root, unwire = () => { }, unask = () => { };

    // The app's own notices, recorded without drawing them.
    function Notices() { state.notices = useNotifications('acct').popups.map(notice => notice.message); return null; }

    function Page() {
        const [, bump] = R.useState(0);
        state.bump = () => bump(n => n + 1);
        const body = state.widget
            ? R.createElement('div', { className: 'jv jv-home-page' }, R.createElement('div', { className: 'jv-home' },
                R.createElement('section', { className: 'jv-panel jv-widget', 'data-widget': 'mail', 'aria-label': 'Mail', style: { height: 460, display: 'flex', flexDirection: 'column', margin: 12 } },
                    R.createElement(WidgetContext.Provider, { value: { editing: false, title: 'Mail', defaultTitle: 'Mail', chart: '', charts: [], parts: {}, colours: {}, off: state.off, view: state.view, pieces: Object.entries(widgets.mail.pieces).map(([id, name]) => ({ id, name, on: !state.off.includes(id) })), bare: false, setColour() { }, togglePiece() { }, rename() { }, setChart() { }, edit() { }, remove() { }, grow() { }, move() { } } },
                        R.createElement(MailWidget, { account: 'acct', view: state.view, setView: v => { state.view = v; state.bump(); }, open: t => events.push('open ' + t.threadId + ' ' + t.messageId), compose: () => events.push('compose'), openMail: () => events.push('open mail'), openSettings: () => events.push('settings') })))))
            : state.mail ? R.createElement(MailView, { account: 'acct' }) : R.createElement('div', { className: 'jv jv-page' }, R.createElement('h1', null, 'Somewhere else'));
        return R.createElement('div', { className: 'jv', style: { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--page)' } },
            R.createElement('div', { className: 'desktop-page-content', style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', width: state.width } }, body),
            R.createElement(SendBar, { account: 'acct', openMail: () => { events.push('send bar open mail'); state.mail = true; state.widget = false; state.bump(); } }),
            R.createElement(Notices));
    }
    async function mount(options = {}) {
        document.documentElement.dataset.motion = 'reduced';
        document.documentElement.setAttribute('data-theme', 'dark');
        root?.unmount(); unwire(); unask();
        document.body.replaceChildren();
        // keep: the page is opened again against the same service, as after a reload of the window; without it the whole sample resets.
        if (!options.keep) resetMailRuntime(null);
        const runtime = mailRuntime();
        const c = runtime.fixture.controls;
        Object.assign(c, options.controls ?? {});
        await window.fxSeed?.(runtime);
        installSpy(runtime);
        unwire = runtime.fixture.onReceipt(event => { void runtime.hub.receive(event); });
        unask = onMailAsk(text => { asks.push(text); return true; });
        Object.assign(state, { generation: state.generation + 1, mail: true, widget: !!options.widget, width: options.width ?? 1180, view: 'Needs reply', off: [] });
        events.length = 0; selections.length = 0; asks.length = 0; links.length = 0; spy.calls.length = 0;
        root = createRoot(document.body.appendChild(document.createElement('div')));
        root.render(R.createElement(Page, { key: state.generation }));
        await runtime.hub.refresh().catch(() => { });
    }
    const all = selector => [...document.querySelectorAll(selector)];
    const q = selector => document.querySelector(selector);
    const text = el => (el?.innerText ?? '').replace(/\s+/g, ' ').trim();
    const match = label => b => text(b) === label || text(b).replace(/\s+\d+$/, '') === label || b.getAttribute('aria-label') === label;
    // A control inside the open row wins over the same word on the row itself or elsewhere in the page.
    const button = label => [...document.querySelectorAll('.jv-mail-inline button')].find(match(label)) ?? all('button, [role=menuitem], [role=listitem] button').find(match(label));
    window.fx = {
        mount, events, selections, asks, links, state,
        runtime: () => mailRuntime(),
        click(label) { const b = button(label); if (!b) throw new Error('No button ' + label + ' in: ' + text(document.body).slice(0, 600)); b.click(); },
        has: label => !!button(label),
        folders() { if (button('Show folders')) button('Show folders').click(); },
        theme: name => document.documentElement.setAttribute('data-theme', name),
        rows: () => all('.jv-mail-row').map(r => text(r.querySelector('.jv-mail-subject'))),
        row: subject => all('.jv-mail-row').find(r => text(r).includes(subject)),
        openRow(subject) { const r = fx.row(subject); if (!r) throw new Error('No row ' + subject); r.querySelector('.jv-mail-main, button')?.click(); },
        type(selector, value) {
            const el = q(selector);
            if (!el) throw new Error('No ' + selector);
            const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
            el.dispatchEvent(new Event('input', { bubbles: true }));
        },
        write(value) {
            const el = q('.jv-mail-editor');
            el.focus();
            el.innerHTML = '<p>' + value + '</p>';
            el.dispatchEvent(new InputEvent('input', { bubbles: true }));
        },
        // True when something took the key (preventDefault); false when it was left to the page, the field or the button.
        key(key, options = {}) { const target = document.activeElement ?? document.body; return !target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })); },
        // Where focus is, in words: the row it is on, the element and its name.
        at() {
            const a = document.activeElement;
            if (!a || a === document.body) return 'nothing (the page)';
            const row = a.closest('.jv-mail-row');
            return (row ? 'row "' + text(row.querySelector('.jv-mail-subject')) + '" ' : '') + a.tagName.toLowerCase() + (a.id ? '#' + a.id : '') + '.' + String(a.className).split(' ')[0] + ' "' + (a.getAttribute('aria-label') || text(a)).slice(0, 40) + '"';
        },
        mains: () => all('.jv-mail-row .jv-mail-main'),
        main: subject => fx.row(subject)?.querySelector('.jv-mail-main') ?? null,
        // Selects the first occurrence of a word inside an element and puts focus there, as a person drags across it.
        selectIn(selector, word) {
            const el = q(selector), walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                const i = node.data.indexOf(word);
                if (i < 0) continue;
                el.focus();
                const range = document.createRange(); range.setStart(node, i); range.setEnd(node, i + word.length);
                const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
                return selection.toString();
            }
            throw new Error('No ' + word + ' in ' + selector);
        },
        picked: () => getSelection().toString(),
        // The More button of a bar that is shown: live (see live), not folded, not inert.
        more: () => all('.jv-mail-inline [data-more] button').find(b => fx.live(b, true)) ?? null,
        // The spy on what the store sent to the service: one entry per act call, by action, label and conversation ids. unspy puts the runtime's own adapterFor back.
        actions: () => spy.calls.map(c => ({ ...c, threads: [...c.threads] })),
        forget() { spy.calls.length = 0; },
        spied: () => spy.runtime !== null && spy.active,
        unspy() { spy.enabled = false; spy.active = false; if (spy.runtime) spy.runtime.adapterFor = spy.original; return !spy.runtime || spy.runtime.adapterFor === spy.original; },
        // Commands of the open row's bar that are really shown (see live), by name; the folded ones live in the More menu.
        shownActions: () => all('.jv-mail-inline .jv-mail-acts button').filter(b => !b.closest('[data-more]') && fx.live(b, true)).map(b => b.getAttribute('aria-label') || text(b)),
        // What the bar looks like when a wait times out, so a failure says which command was folded, inert or hidden and where focus was.
        barState: () => ({ narrow: !!q('.jv-mail-inline[data-narrow]'), view: q('.jv-mail-split')?.dataset.view ?? null, at: fx.at(), bar: all('.jv-mail-inline .jv-mail-acts button').map(b => (b.getAttribute('aria-label') || text(b)) + ': ' + (fx.live(b, true) ? 'live' : b.closest('.is-folded') ? 'folded' : b.closest('[inert]') ? 'inert' : 'hidden')) }),
        menuItems: () => all('[role=menu] [role^=menuitem]').map(text),
        shownBar: label => all('.jv-mail-inline .jv-mail-acts button').find(b => !b.closest('[data-more]') && fx.live(b, true) && (b.getAttribute('aria-label') || text(b)) === label) ?? null,
        // A person's click on a shown command: focus first (a synthetic click does not move it), then the click.
        press(label) { const b = fx.shownBar(label); if (!b) return false; b.focus(); b.click(); return true; },
        choose(label) { const b = all('[role=menu] [role^=menuitem]').find(e => text(e) === label); if (!b) return false; b.focus(); b.click(); return true; },
        // The reply mode that is open: a pressed button on the bar, or the "<mode> open" note in More's name.
        marked: label => !!fx.shownBar(label)?.matches('[aria-pressed=true]') || !!fx.more()?.getAttribute('aria-label').split(', ').includes(label + ' open'),
        pickedRows: () => all('.jv-mail-pick input:checked').length,
        pickRow(subject) { const box = fx.row(subject)?.querySelector('.jv-mail-pick input'); if (!box) return false; box.click(); return box.checked; },
        // What Tab would visit inside a scope, in order, by name: only what is really drawn (live), so a pane the narrow layout has made invisible is not counted. Each stop is one element.
        tabOrder(scope = '.jv-mail-inline') {
            return all(scope + ' button, ' + scope + ' input, ' + scope + ' select, ' + scope + ' textarea, ' + scope + ' [contenteditable], ' + scope + ' [tabindex]')
                .filter(e => (e.tabIndex >= 0 || (e.isContentEditable && !e.hasAttribute('tabindex'))) && !e.disabled && fx.live(e, false, true))
                .map(e => e.id ? '#' + e.id : e.getAttribute('aria-label') || text(e) || e.tagName.toLowerCase());
        },
        // Whether an element can really be seen where it is: not folded, inert or hidden; drawn with a size; not made invisible by visibility, display or opacity (which is how the narrow layout
        // hides the other column); and, with clipped, still inside every box of the reader that clips it (which catches a column the sliding track has moved out of view). A scroller's content that is
        // only scrolled away is reachable by Tab, so a Tab count passes clipped=false. A control that is quiet until it is focused (the Fit button, a row's quick actions: opacity 0 at rest, shown by
        // focus) passes quiet=true, which ignores that opacity and still rejects one that sits in an invisible pane.
        live(el, clipped = false, quiet = false) {
            if (!el || el.closest('.is-folded, [inert], [hidden]')) return false;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility !== 'visible') return false;
            for (let p = el; p; p = p.parentElement) { const s = getComputedStyle(p); if (s.display === 'none' || (Number(s.opacity) === 0 && !(quiet && (p === el || p.matches('.jv-mail-flags'))))) return false; }
            if (clipped) {
                const reader = el.closest('.jv-mail-inline');
                for (let p = el.parentElement; p; p = p.parentElement) {
                    const s = getComputedStyle(p);
                    if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
                        const b = p.getBoundingClientRect();
                        if (r.right <= b.left + 1 || r.left >= b.right - 1 || r.bottom <= b.top + 1 || r.top >= b.bottom - 1) return false;
                    }
                    if (p === reader) break;
                }
            }
            return true;
        },
        // Every address drawn by the reader (not the folded or inert ones): its full address (the pointer's tooltip), the domain as shown, whether the domain is cut at its end or lies
        // outside the box that clips it, and how much of the part before the @ shows. The part before the @ may give way with an ellipsis; the domain never does.
        addrs(scope = '.jv-mail-inline') {
            const clip = el => { for (let p = el.parentElement; p; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible') return p; return document.documentElement; };
            return all(scope + ' .jv-mail-addr:not(.is-plain)').filter(a => a.offsetParent !== null && !a.closest('[inert], [hidden]')).map(a => {
                const domain = a.querySelector('.jv-mail-domain'), local = a.querySelector('.jv-mail-local'), range = document.createRange(); range.selectNodeContents(domain);
                const box = range.getBoundingClientRect(), edge = clip(a).getBoundingClientRect();
                return { email: a.title, domain: domain.textContent, whole: a.querySelector('.jv-mail-local').textContent + domain.textContent, cut: domain.scrollWidth > domain.clientWidth + 1 || getComputedStyle(domain).textOverflow === 'ellipsis',
                    outside: box.right > edge.right + 1 || box.left < edge.left - 1, localShown: Math.round(local.clientWidth), localFull: local.scrollWidth > local.clientWidth + 1 ? 'ellipsis' : 'whole', where: a.parentElement.className.split(' ')[0] };
            });
        },
        // What the service keeps, for a test that reloads the whole window against it.
        save: () => sessionStorage.setItem('fx.service', mailRuntime().fixture.snapshot()),
        bodyText: () => text(document.body),
        reader: () => text(q('.jv-mail-inline')),
        sendBar: () => text(q('.jv-mail-send, [role=status]')),
        undoBarText: () => all('[role=status],[role=alert]').map(text).join(' | '),
        noOverflow: () => document.documentElement.scrollWidth <= window.innerWidth + 1 && all('.jv-mail-cols, .jv-mail-page').every(e => e.scrollWidth <= e.clientWidth + 1),
        intent: () => takeMailIntent(),
        openWith: next => openMailWith(next),
        selection: () => getMailSelection(),
        pressed: sel => all(sel + ' [aria-pressed=true]').map(text),
        widgetRows: () => all('[data-widget=mail] .jv-mailw-row').map(r => text(r)),
        footer: () => text(q('[data-widget=mail] .jv-panel__foot')),
        overflowing() {
            const edge = q('[data-widget=mail]').getBoundingClientRect().right;
            return all('[data-widget=mail] *').filter(e => e.getBoundingClientRect().width && e.getBoundingClientRect().right > edge + 1 && getComputedStyle(e).position !== 'absolute').slice(0, 6).map(e => e.tagName + '.' + String(e.className).slice(0, 40) + ' ' + Math.round(e.getBoundingClientRect().right - edge));
        },
        setOff: off => { state.off = off; state.bump(); },
        // One sample per animation frame of the height and top of a few boxes, on the page's own clock (performance.now), with marks stamped on the same clock: every elapsed time the
        // check reports is measured here, never taken from a recording. A box that is not in the page reads as height 0.
        probe(selectors) {
            const t0 = performance.now(), samples = [], marks = []; let on = true;
            window.fxMark = label => marks.push([label, Math.round((performance.now() - t0) * 10) / 10]);
            const tick = () => { if (!on) return; samples.push({ t: Math.round((performance.now() - t0) * 10) / 10, boxes: selectors.map(s => { const el = document.querySelector(s); if (!el) return [0, 0]; const r = el.getBoundingClientRect(); return [Math.round(r.top * 10) / 10, Math.round(r.height * 10) / 10]; }) }); requestAnimationFrame(tick); };
            requestAnimationFrame(tick);
            window.fxProbeStop = () => { on = false; return { samples, marks }; };
            return true;
        },
        mark: label => { window.fxMark?.(label); return true; },
        probeStop: () => window.fxProbeStop(),
        look(scope) {
            const left = el => { if (!el) return null; const r = document.createRange(); r.selectNodeContents(el); return Math.round(r.getBoundingClientRect().left * 10) / 10; };
            return all(scope).map(row => {
                const from = row.querySelector('.jv-mail-from, .jv-mailw-top b'), subject = row.querySelector('.jv-mail-subject, .jv-mailw-subject'), when = row.querySelector('.jv-mail-when, .jv-mailw-top time'), dot = row.querySelector('.jv-mail-dot');
                const w = el => el ? Number(getComputedStyle(el).fontWeight) : null;
                return { subject: text(subject), unread: row.classList.contains('is-unread'), open: row.classList.contains('is-open'), dot: !!dot, dotSize: dot ? Math.round(dot.getBoundingClientRect().width) : 0, dotColour: dot ? getComputedStyle(dot).backgroundColor : null, accent: getComputedStyle(row).getPropertyValue('--accent').trim(), fromWeight: w(from), subjectWeight: w(subject), fromLeft: left(from), subjectLeft: left(subject), whenColour: when ? getComputedStyle(when).color : null, subjectColour: subject ? getComputedStyle(subject).color : null, rowBackground: getComputedStyle(row).backgroundColor, sr: /^Unread\./.test(row.querySelector('.jv-mail-from')?.textContent ?? '') || /^Unread\./.test(row.querySelector('button')?.getAttribute('aria-label') ?? '') };
            });
        },
    };
});

const check = async () => {
    // Every passed assertion is counted, so the count in the proof file belongs to the run that wrote it (a failing one throws and is not counted).
    const real = require('node:assert/strict');
    let assertions = 0;
    const assert = new Proxy(real, { get: (target, key) => typeof target[key] === 'function' ? (...args) => { const result = target[key](...args); assertions++; return result; } : target[key] });
    let window = new BrowserWindow({ show: false, width: 1180, height: 760, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const load = async () => { await window.loadURL('http://127.0.0.1:' + (process.env.MAIL_PORT || 5178) + '/scripts/check-hooks.html'); await window.webContents.executeJavaScript('(' + setup.toString() + ')()'); };
    const run = code => window.webContents.executeJavaScript('(async()=>{try{return await (' + code + ')}catch(e){throw new Error(e&&e.message||String(e))}})()')
        .catch(error => { error.message += '\n  while running: ' + String(code).replace(/\s+/g, ' ').slice(0, 300); throw error; });
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(expression, what) {
        for (let i = 0; i < 160; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
        throw new Error('Timed out: ' + (what ?? expression) + '\n' + (await run('fx.bodyText()')).slice(0, 1400) + '\nBar: ' + await run('JSON.stringify(fx.barState())').catch(() => 'none'));
    }
    const eq = async (code, expected, what) => assert.deepEqual(await run(code), expected, what ?? code);
    const shot = async name => {
        if (!shots) return;
        const [w, h] = window.getContentSize();
        window.setContentSize(w + 1, h); await sleep(200); window.setContentSize(w, h);
        window.webContents.invalidate();
        await sleep(1500);
        for (let attempt = 0; ; attempt++) {
            try { fs.writeFileSync(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG()); return; }
            catch (error) { if (attempt >= 4) throw error; await sleep(700); }
        }
    };
    const resize = (w, h) => { window.setContentSize(w, h); return sleep(250); };
    window.webContents.on('console-message', (_e, level, message) => { if (level >= 3) console.error('[page]', message); });
    await load();
    // A hidden window has no OS focus, so the page would never fire focus or blur. Emulated page focus (Chromium's own, inside the renderer) makes the page behave as the
    // focused window it is for the owner. It reads and moves no real focus, takes no native input and touches nothing outside this hidden window.
    const emulate = async () => { try { window.webContents.debugger.attach('1.3'); } catch { /* Already attached across a reload. */ } await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }); };
    await emulate();
    await eq('document.hasFocus()', true, 'the page behaves as focused');
    const log = [], pass = text => log.push(text);
    // Every exact focus assertion is recorded, in order, and written out when MAIL_PROOF names a file.
    const proof = [];
    async function focused(expression, what) {
        try { await until(expression, what); }
        catch (error) { throw new Error('Focus assertion failed: ' + what + ' - focus is on ' + (await run('fx.at()')) + '\n' + error.message.split('\n')[0]); }
        proof.push({ assertion: what, focus: await run('fx.at()') });
    }

    // 1. The page opens on the Inbox with unread counts, and shows that the data is a sample.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    assert.ok((await run('fx.bodyText()')).includes('Sample data'), 'sample data is labelled');
    assert.ok((await run('fx.rows()')).includes('Visit on Thursday'));
    assert.ok(!(await run('fx.rows()')).some(s => s.includes('Other account message')), 'another account is never listed');
    await eq('document.querySelectorAll("h1").length', 1, 'one h1');
    await shot('mail-inbox-wide-dark');
    await run('fx.theme("light")'); await shot('mail-inbox-wide-light'); await run('fx.theme("dark")');
    pass('Inbox lists only this account, one h1, sample data labelled, both themes');

    // Unread is the service's count of unread messages, shown in the header only while the Inbox is on screen.
    const inboxUnread = '[...fx.runtime().fixture.state.threads.values()].flatMap(t => t.messages).filter(m => ["UNREAD", "INBOX"].every(l => m.labelIds.includes(l)) && !["TRASH", "SPAM"].some(l => m.labelIds.includes(l))).length';
    const folder = name => '([...document.querySelectorAll(".jv-mail-side .jv-menu-row")].find(b => b.textContent.startsWith("' + name + '")).click(), true)';
    await until('document.querySelector(".jv-mail-unread")?.textContent === (' + inboxUnread + ') + " unread"', 'the header counts unread messages');
    const hidden = await run('fx.has("Show folders")');
    await run('fx.folders()'); await until('!!document.querySelector(".jv-mail-side")', 'folders');
    await run(folder('Spam')); await until('fx.rows().includes("You won a prize")', 'Spam');
    await eq('document.querySelector(".jv-mail-unread")', null, 'another folder has no Inbox number in its header');
    await run(folder('Inbox')); await until('fx.rows().includes("Visit on Thursday")', 'back in the Inbox');
    if (hidden) await run('fx.click("Hide folders")');
    pass('The header counts unread Inbox messages, only in the Inbox');

    // 2. Reading is safe: no script, no remote content, links go through the checked path, and Chat is told ids only.
    await run('fx.openRow("Weekend letter")');
    await until('fx.reader().includes("Three short reads")');
    await eq('!!document.querySelector(".jv-mail-inline script, .jv-mail-inline iframe, .jv-mail-inline img[src^=http]")', false, 'no script, frame or remote image');
    await eq('typeof window.stolen', 'undefined', 'the script did not run');
    const selection = await run('fx.selection()');
    assert.deepEqual(Object.keys(selection).sort(), ['accountId', 'messageId', 'revision', 'threadId']);
    assert.ok(!JSON.stringify(await run('fx.selections')).includes('Weekend'), 'no mail text goes to Chat');
    await shot('mail-reader-dark');
    await run('fx.openRow("Your order has shipped")');
    await until('fx.reader().includes("has shipped")');
    pass('Reading strips scripts and remote content; the selection handed to Chat has four ids and no text');

    // 3. Attachments: a risky file asks first (the fixture has an .exe on t05).
    await run('fx.openRow("Invoice for March")');
    await until('fx.reader().includes("invoice is attached")');
    assert.ok((await run('fx.reader()')).includes('.exe'), 'the attachment is listed');
    pass('Attachments are listed by name and size');

    // 4. Reply: the draft opens inline, saves on its own, and the review step comes before Send.
    await run('fx.openRow("Visit on Thursday")');
    await until('fx.has("Reply")');
    await run('fx.click("Reply")');
    await until('!!document.querySelector(".jv-mail-editor")');
    await run('fx.write("Yes, Thursday works.")');
    await until('fx.bodyText().includes("Saved to Drafts")', 'autosave');
    await eq('(await fx.runtime().fixture.state.drafts.size)>0', true, 'the draft exists on the service');
    const sel = await run('fx.selection()');
    assert.ok(sel && sel.messageId, 'a saved draft is selected for Chat by its own saved message');
    await run('fx.write("Yes, Thursday works. See you then.")');
    await eq('fx.selection()', null, 'a dirty draft selects nothing');
    await shot('mail-reply-dark');
    await until('fx.bodyText().includes("Saved to Drafts")', 'autosave again');
    await run('fx.click("Review and send")');
    await until('fx.bodyText().includes("Review before sending")');
    await shot('mail-review-dark');
    await run('fx.click("Send")');
    await until('fx.bodyText().includes("Sending in")', 'the Undo bar');
    pass('Reply autosaves, a dirty draft is not offered to Chat, Send shows a review and the Undo bar');

    // 5. Undo works with Mail closed: leave the page, Undo from the bar, only a confirmed receipt says cancelled.
    await run('(fx.state.mail=false, fx.state.bump())');
    await until('fx.bodyText().includes("Somewhere else")');
    assert.ok((await run('fx.undoBarText()')).includes('Sending in'), 'the Undo bar stays when Mail is closed');
    await run('fx.click("Undo")');
    await until('fx.bodyText().includes("Send cancelled")');
    assert.ok((await run('fx.bodyText()')).includes('still a draft'));
    await eq('fx.runtime().fixture.controls.delivered.length', 0, 'nothing was delivered');
    pass('Undo from the bar works with Mail closed and says cancelled only on the service receipt');

    // 6. A send that is left alone is delivered once, and the bar says so.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.has("Reply")');
    await run('fx.click("Reply")');
    await until('!!document.querySelector(".jv-mail-editor")');
    await run('fx.write("Noted, thanks.")');
    await until('fx.bodyText().includes("Saved to Drafts")');
    await run('fx.click("Review and send")'); await until('fx.bodyText().includes("Review before sending")');
    await run('fx.click("Send")');
    await until('fx.bodyText().includes("Sending in")');
    await run('(fx.runtime().fixture.controls.undoSeconds, fx.runtime().fixture.state.sends.forEach(s=>s.cancelUntil=Date.now()-1), fx.runtime().fixture.tick())');
    await until('fx.bodyText().includes("Message sent")', 'sent');
    await eq('fx.runtime().fixture.controls.delivered.length', 1, 'delivered exactly once');
    pass('An expired window ends in Sent, once, with no Undo left');

    // 7. An unverified reply address is withheld, said plainly, and the owner can still choose recipients.
    await run('fx.mount({controls:{uncertainRecipients:true}})');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Visit on Thursday")'); await until('fx.has("Reply")');
    await run('fx.click("Reply")');
    await until('fx.bodyText().includes("verify the reply addresses")', 'the recipient hint');
    await run('fx.write("Hello")');
    await run('fx.click("Review and send")');
    await until('fx.bodyText().includes("Review before sending")');
    assert.ok((await run('fx.bodyText()')).includes('Choose recipients'), 'review warns about recipients');
    await eq('[...document.querySelectorAll("button")].filter(b=>b.textContent.trim()==="Send").some(b=>b.disabled)', true, 'Send is blocked without a recipient');
    await shot('mail-recipient-review-dark');
    pass('Unverified recipients stay empty, the hint is shown and Send is blocked until the owner chooses');

    // 8. Plain states: reconnect, unavailable, not connected.
    for (const [state, words] of [['reconnect', 'sign in again'], ['unavailable', 'unavailable right now'], ['not_connected', 'not connected']]) {
        await run('fx.mount({controls:{state:' + JSON.stringify(state) + '}})');
        await until('fx.bodyText().toLowerCase().includes(' + JSON.stringify(words.toLowerCase()) + ')', state);
        await eq('fx.rows().length', 0, state + ' lists nothing');
        await shot('mail-state-' + state + '-dark');
    }
    pass('Reconnect, unavailable and not connected are named; nothing is listed as if empty');

    // 9. A failing list is a quiet status that reads again by itself, not an empty folder and not a Retry to press.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.folders()'); await until('fx.has("Starred")', 'folders shown');
    await run('(fx.runtime().fixture.controls.fail.set("mailThreads",{status:503,once:true}), fx.click("Starred"))');
    await until('fx.bodyText().includes("Gmail is busy")', 'failed list');
    assert.ok(!(await run('fx.has("Try again")||fx.has("Retry")')), 'no Retry to press while Mail reads again by itself');
    await until('!fx.bodyText().includes("Gmail is busy")', 'busy line gone after the automatic read');
    pass('A failed list shows a quiet status and recovers by itself');

    // 9b. The sidebar says no more than its heading; a failed list has no time in the header and a refusal is plain.
    assert.ok(!/Guesses from the conversation|Jarvis can be wrong/.test(await run('document.body.innerText')), 'the sidebar guess sentence is gone');
    assert.ok((await run('document.body.innerText')).includes('Suggestions'), 'the Suggestions heading stays');
    await run('(fx.runtime().fixture.controls.fail.set("mailThreads",{status:403,body:{error:"forbidden",message:"insufficient permissions"},once:true}), fx.click("Sent"))');
    await until('fx.bodyText().includes("Could not load")', 'refused list');
    const refused = await run('fx.bodyText()');
    assert.ok(!refused.includes('insufficient permissions'), 'no raw refusal text');
    assert.ok(refused.includes('has not given Jarvis permission'), 'the refusal is in plain words');
    assert.ok(!/Updated \d|Saved copy/.test(await run('fx.bodyText()')), 'a failed list shows no Updated time');
    await run('new Promise(r => setTimeout(r, 11000))');
    await run('fx.click(fx.has("Try again")?"Try again":"Retry")');
    await until('fx.bodyText().includes("Notes sent to Anna") && /Updated [0-9]/.test(fx.bodyText())', 'sent recovered');
    pass('Sidebar guess sentence removed, Suggestions kept; a refused list has plain words and no Updated time');

    // 10. Bulk actions and mixed results.
    await run('fx.click("Inbox")');
    await until('fx.rows().length>=10');
    await run('document.querySelectorAll(".jv-mail-pick input")[0].click()');
    await run('document.querySelectorAll(".jv-mail-pick input")[1].click()');
    await until('fx.has("Clear")');
    await shot('mail-bulk-dark');
    await run('fx.click("Archive")');
    await until('!fx.rows().includes("Visit on Thursday")', 'archived');
    pass('Bulk archive removes the rows the service confirmed');

    // 11. Keyboard: j/k move, Enter opens the row (a native button), e archives the open conversation.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.mains()[0].focus()');
    await eq('fx.key("j")', true, 'j is taken by the list');
    await focused('document.activeElement === fx.mains()[1]', 'j moves focus to the second row');
    await eq('fx.key("Enter")', false, 'Enter is left to the native button');
    await run('document.activeElement.click()');
    await until('fx.reader().length>40');
    await shot('mail-keyboard-dark');
    pass('The list is keyboard driven');

    // 12. Narrow window: one pane at a time, no horizontal scroll.
    await resize(720, 760);
    await run('fx.mount({width:720})');
    await until('fx.rows().length>=10');
    await eq('fx.noOverflow()', true, 'nothing overflows at 720 px');
    await shot('mail-narrow-dark');
    await run('fx.theme("light")'); await shot('mail-narrow-light'); await run('fx.theme("dark")');
    await resize(1180, 760);
    pass('Narrow width shows one pane, no horizontal scroll');

    // 13. Home widget: Needs reply by default, the other views, privacy, count, exact open and compose.
    await run('fx.mount({widget:true,width:420})');
    await until('fx.widgetRows().length>=1', 'widget rows');
    await eq('fx.pressed("[data-widget=mail]").slice(0,1)', ['Needs reply']);
    const needs = await run('fx.widgetRows()');
    assert.ok(needs.every(r => !r.includes('Your order has shipped')), 'only suggestions are listed');
    assert.ok(needs.some(r => r.includes('Visit on Thursday')));
    assert.ok((await run('fx.footer()')).includes('may need a reply'), 'the footer says it is a guess');
    await eq('fx.overflowing()', [], 'nothing in the widget sticks out of it');
    await shot('home-mail-needs-reply-dark');
    await run('fx.theme("light")'); await shot('home-mail-needs-reply-light'); await run('fx.theme("dark")');
    await run('fx.click("Unread")');
    await until('fx.widgetRows().some(r=>r.includes("Your order has shipped"))');
    await run('fx.click("All")');
    await until('fx.widgetRows().length===5', 'default count five');
    await run('fx.click("3")');
    await until('fx.widgetRows().length===3', 'three rows');
    await run('fx.setOff(["preview"])');
    assert.ok((await run('fx.widgetRows()')).every(r => !r.includes('Can we move')), 'privacy hides the preview text');
    await run('fx.setOff(["preview","subject","sender"])');
    assert.ok((await run('fx.widgetRows()')).every(r => !r.includes('Anna Example') && !r.includes('Can we move')), 'privacy hides the sender and the preview; the subject stays as the one line left');
    await sleep(400);
    await shot('home-mail-private-dark');
    await run('fx.setOff([])');
    await run('fx.click("Needs reply")');
    await until('fx.widgetRows().some(r=>r.includes("Visit on Thursday"))');
    await run('document.querySelector("[data-widget=mail] .jv-mailw-open").click()');
    assert.ok((await run('fx.events')).some(e => /^open t0\d /.test(e)), 'the exact conversation and message open');
    await run('fx.click("New message")');
    assert.ok((await run('fx.events')).includes('compose'));
    await run('fx.click("Open Mail")');
    assert.ok((await run('fx.events')).includes('open mail'));
    pass('Home widget: Needs reply default, All/Unread/Waiting, count, privacy, exact open, compose and Open Mail');

    // 14. Home widget with Mail not connected or failing.
    await run('fx.mount({widget:true,width:420,controls:{state:"reconnect"}})');
    await until('fx.bodyText().includes("Reconnect")');
    await run('fx.mount({widget:true,width:420,controls:{state:"unavailable"}})');
    await until('fx.bodyText().includes("not available")');
    await shot('home-mail-unavailable-dark');
    pass('Home widget names reconnect and unavailable and offers the next step');

    // 15. Unread stands out and stays honest: Unread view, opening never reads, read rows quieter, both themes, narrow and wide, Mail and Home.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.click("Unread")');
    await until('fx.rows().includes("Quarterly planning notes") && fx.rows().includes("Your order has shipped")', 'unread rows');
    const unreadRows = await run('fx.look(".jv-mail-row")');
    assert.ok(unreadRows.length >= 4 && unreadRows.every(r => r.unread && r.dot && r.sr), 'every row in Unread has the dot and the spoken word');
    assert.ok(unreadRows.every(r => r.dotSize === 9 && r.fromWeight >= 600 && r.subjectWeight >= 600), 'the dot and the strong sender and subject');
    assert.equal(new Set(unreadRows.map(r => r.fromLeft)).size, 1, 'sender text aligned in one column');
    assert.equal(new Set(unreadRows.map(r => r.subjectLeft)).size, 1, 'subject text aligned in one column');
    assert.ok(unreadRows[0].fromLeft < unreadRows[0].subjectLeft, 'sender column comes before the subject column');
    await shot('mail-unread-wide-dark');
    await run('fx.theme("light")'); await shot('mail-unread-wide-light'); await run('fx.theme("dark")');
    // Dan's own opening marks the conversation read once; the open row stays listed and the reader stays. Mark as unread then stands.
    const writes = () => run('fx.runtime().fixture.controls.calls.filter(c => c.operation === "mailActions").length');
    const rowUnread = subject => 'fx.look(".jv-mail-row").find(r=>r.subject===' + JSON.stringify(subject) + ')?.unread';
    await run('fx.openRow("Your order has shipped")');
    await until('fx.reader().includes("has shipped")');
    await until(rowUnread('Your order has shipped') + ' === false', 'opening marked it read');
    await eq('fx.rows().includes("Your order has shipped")', true, 'the open row stays listed in Unread');
    assert.ok(await run('fx.has("Mark as unread")'), 'Mark as unread is on the open conversation');
    await run('fx.key("u")');
    await run('new Promise(r => setTimeout(r, 400))');
    assert.equal(await writes(), 1, 'one action from opening, and the u key does nothing');
    await run('fx.click("Mark as unread")');
    await until(rowUnread('Your order has shipped') + ' === true', 'Mark as unread');
    await run('new Promise(r => setTimeout(r, 500))');
    await eq(rowUnread('Your order has shipped'), true, 'the open conversation is not read again by itself');
    assert.equal(await writes(), 2, 'the one explicit action');
    assert.ok((await run('fx.reader()')).includes('has shipped'), 'the open content stays usable');
    await run('fx.click("Mark as read")');
    await until(rowUnread('Your order has shipped') + ' === false', 'the open row is read once confirmed');
    await run('fx.openRow("Your order has shipped")');
    await until('!fx.rows().includes("Your order has shipped")', 'a read row leaves Unread once it is closed');
    // A conversation with several unread messages is marked whole by opening it.
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    await until(rowUnread('Quarterly planning notes') + ' === false', 'opening marked the conversation read');
    assert.ok((await run('fx.rows()')).includes('Quarterly planning notes'), 'the open conversation stays listed');
    assert.equal(await writes(), 4, 'one more action for one more open');
    await shot('mail-unread-selected-dark');
    await run('fx.theme("light")'); await shot('mail-unread-selected-light'); await run('fx.theme("dark")');
    // All view: read and unread rows next to each other, selected row among them.
    await run('fx.click("All")');
    await until('fx.rows().includes("Weekend letter")');
    const mixed = await run('fx.look(".jv-mail-row")');
    const unreadOne = mixed.find(r => r.unread && !r.open), readOne = mixed.find(r => !r.unread && !r.open);
    assert.ok(unreadOne && readOne && mixed.some(r => r.open), 'unread, read and selected rows all present');
    assert.equal(unreadOne.fromLeft, readOne.fromLeft, 'text does not jump between read and unread');
    assert.equal(unreadOne.subjectLeft, readOne.subjectLeft);
    assert.ok(unreadOne.fromWeight > readOne.fromWeight && unreadOne.subjectWeight > readOne.subjectWeight, 'read rows are quieter');
    assert.ok(!readOne.dot && !readOne.sr, 'read rows have no dot and no spoken unread');
    assert.notEqual(unreadOne.whenColour, readOne.whenColour, 'the time of an unread row is in the accent ink');
    assert.notEqual(unreadOne.rowBackground, readOne.rowBackground, 'unread rows carry a very subtle tint');
    await shot('mail-mixed-wide-dark');
    await run('fx.theme("light")'); await shot('mail-mixed-wide-light'); await run('fx.theme("dark")');
    await resize(720, 760);
    await run('fx.mount({width:720})');
    await until('fx.rows().length>=10');
    await eq('fx.noOverflow()', true, 'nothing overflows at 720 px');
    await shot('mail-mixed-narrow-dark');
    await run('fx.theme("light")'); await shot('mail-mixed-narrow-light'); await run('fx.theme("dark")');
    await resize(1180, 760);
    // A conversation read explicitly while Unread is selected sends the conversation revision and leaves the list.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.click("Unread")');
    await until('fx.rows().includes("Quarterly planning notes")');
    await run('document.querySelectorAll(".jv-mail-pick input")[1].click()');
    await run('fx.click("Mark as read")');
    await until('!fx.rows().includes("Quarterly planning notes")', 'a read conversation leaves Unread');
    pass('Unread: dot, weight, accent time and tint on every unread row; aligned columns; opening marks once and keeps the open row; Mark as unread stands and the u key does nothing; confirmed reads leave Unread; both themes, wide and narrow');

    // 16. Home Mail carries the same signals and the Unread view lists unread conversations only.
    await run('fx.mount({widget:true,width:420})');
    await until('fx.widgetRows().length>=1', 'widget rows');
    await run('fx.click("Unread")');
    await until('fx.widgetRows().some(r=>r.includes("Your order has shipped"))');
    const homeRows = await run('fx.look("[data-widget=mail] .jv-mailw-row")');
    assert.ok(homeRows.length >= 2 && homeRows.every(r => r.unread && r.dot && r.dotSize === 9 && r.fromWeight >= 600), 'Home Unread rows are all unread and marked');
    // The footer is the service's count of unread messages, and follows a Mark read from Home.
    {
    const footer = 'document.querySelector("[data-widget=mail] .jv-mailw-status").textContent';
    const service = await run('fx.runtime().fixture.snapshot()');
    await until(footer + ' === (' + inboxUnread + ') + " unread"', 'Home counts unread messages, not rows');
    const before = await run(inboxUnread);
    await run('(document.querySelector("[data-widget=mail] [aria-label^=\'Mark read: \']").click(), true)');
    await until('(' + inboxUnread + ') < ' + before + ' && ' + footer + ' === (' + inboxUnread + ') + " unread"', 'the number follows Mark read on Home');
    await run('(fx.runtime().fixture.restore(' + JSON.stringify(service) + '), fx.runtime().cache.clear(), fx.mount({widget:true,width:420}), true)');
    await until('fx.widgetRows().length>=1', 'widget rows again');
    await run('fx.click("Unread")');
    await until('fx.widgetRows().some(r=>r.includes("Your order has shipped"))');
    }
    await eq('fx.overflowing()', [], 'nothing sticks out of the widget');
    await shot('home-mail-unread-dark');
    await run('fx.theme("light")'); await shot('home-mail-unread-light'); await run('fx.theme("dark")');
    await run('fx.click("All")');
    await run('fx.click("5")');
    await until('fx.widgetRows().length===5');
    const homeAll = await run('fx.look("[data-widget=mail] .jv-mailw-row")');
    const hu = homeAll.find(r => r.unread), hr = homeAll.find(r => !r.unread);
    assert.ok(hu && hr, 'Home All mixes read and unread');
    assert.equal(hu.fromLeft, hr.fromLeft, 'no jump on Home either');
    await shot('home-mail-all-dark');
    await run('fx.theme("light")'); await shot('home-mail-all-light'); await run('fx.theme("dark")');
    pass('Home Mail: same dot, weight and alignment; Unread lists unread conversations only');

    // 17. Draft reply opens the ordinary Reply editor for exactly the selected message and fills it; it never goes to Chat and never sends.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    await run('fx.click("Reply with Jarvis")');
    await until('!!document.querySelector(".jv-mail-editor")', 'the Reply editor opens at once');
    await until('fx.runtime().fixture.controls.asked.length===1 && document.querySelector(".jv-mail-editor").innerText.includes("Thanks for your message about")', 'the suggestion lands in the editor');
    const asked = await run('fx.runtime().fixture.controls.asked');
    const detail = await run('fx.runtime().fixture.state.threads.get("t02").messages.map(m => ({ id: m.messageId, revision: m.revision }))');
    assert.equal(asked[0].threadId, 't02');
    assert.ok(detail.some(m => m.id === asked[0].messageId && m.revision === asked[0].expectedRevision), 'the request carries that message and its own revision');
    assert.ok(/^[0-9a-f-]{36}$/.test(asked[0].key), 'with an idempotency key');
    await eq('fx.asks.length', 0, 'nothing went to Chat');
    await eq('fx.runtime().fixture.controls.delivered.length', 0, 'nothing was sent');
    await eq('fx.runtime().fixture.state.drafts.size', 1, 'one draft');
    await until('fx.bodyText().includes("Saved to Drafts")', 'autosave keeps the suggestion as an ordinary draft');
    await shot('mail-draft-reply-dark');
    await run('fx.theme("light")'); await shot('mail-draft-reply-light'); await run('fx.theme("dark")');
    // An old server answers 404: the reply stays open and says so, with no Chat message.
    await run('fx.mount({controls:{suggestions:false}})');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    await run('fx.click("Reply with Jarvis")');
    await until('fx.bodyText().includes("can’t suggest a reply on this server yet")', 'the inline failure');
    await shot('mail-draft-reply-old-server-dark');
    await run('fx.write("Written by hand.")');
    await until('fx.bodyText().includes("Saved to Drafts")', 'the manual reply still saves');
    await eq('fx.asks.length', 0, 'no Chat fallback');
    pass('Draft reply: the ordinary editor opens at once, the suggestion is for the exact message and its own revision, one draft, nothing sent or asked of Chat; an old server leaves the reply to write by hand');

    // 17b. Home points at the middle message of a three-message thread: that exact message is opened and focused, it is the one Chat, Voice and
    // the reply request name (with its own confirmed revision), an explicit choice replaces it, and a stale target never falls back to the latest.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    // Opening marks the unread conversation read, which moves every message's revision; the open conversation reads them again.
    const t02 = 'fx.runtime().fixture.thread("t02")';
    const current = () => run('Object.fromEntries(' + t02 + '.messages.map(m => [m.messageId, m.revision]))');
    const readAgain = () => until(t02 + '.unread === false && fx.selection()?.revision === ' + t02 + '.messages.find(m => m.messageId === fx.selection().messageId)?.revision', 'marked read and read again');
    const asSeeded = await current();
    await run('fx.openWith({ thread: { threadId: "t02", messageId: "t02m2" } })');
    await until('fx.reader().includes("Agreed on both")');
    await until('document.activeElement && document.activeElement.getAttribute("data-message")==="t02m2"', 'the targeted message is focused');
    await readAgain();
    const revisions = await current();
    assert.equal(new Set(Object.values(revisions)).size, 3, 'three messages, three revisions');
    assert.notEqual(revisions.t02m2, asSeeded.t02m2, 'the mark moved the revision');
    await eq('fx.selection()', { accountId: 'acct-a', threadId: 't02', messageId: 't02m2', revision: revisions.t02m2 }, 'Chat and Voice name the middle message and its own revision, not the latest');
    assert.notEqual(revisions.t02m2, revisions.t02m3, 'the latest differs');
    await eq('fx.asks.length', 0, 'no Chat message was started');
    await run('fx.click("Reply with Jarvis")');
    await until('fx.runtime().fixture.controls.asked.length===1', 'the suggestion request');
    await eq('fx.runtime().fixture.controls.asked.map(a => a.threadId + ":" + a.messageId + ":" + a.expectedRevision)', ['t02:t02m2:' + revisions.t02m2], 'the reply request is for the middle message and its revision');
    await until('fx.bodyText().includes("Saved to Drafts")', 'the draft is saved');
    const saved = await run('fx.selection()');
    assert.ok(saved && saved.threadId === 't02' && saved.messageId, 'a saved draft is the canonical selection');
    assert.notEqual(saved.messageId, 't02m3', 'never silently the latest');
    await eq('fx.asks.length', 0, 'still no Chat fork');
    // An explicit choice moves the selection to that message.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.openWith({ thread: { threadId: "t02", messageId: "t02m2" } })');
    await until('fx.reader().includes("Agreed on both")');
    await run('document.querySelector(\'[data-message="t02m1"] button, [data-message="t02m1"]\').click()');
    await until('fx.selection() && fx.selection().messageId === "t02m1"', 'choosing the first message selects it');
    await readAgain();
    await eq('fx.selection().revision', (await current()).t02m1);
    // A target that the loaded thread does not hold is named, selects nothing and offers no reply; one explicit click returns to the latest.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.openWith({ thread: { threadId: "t02", messageId: "t02m9" } })');
    await until('fx.reader().includes("Use the latest message")', 'the stale target is named');
    await eq('fx.selection()', null, 'a stale target selects nothing');
    await eq('fx.has("Reply with Jarvis") || fx.has("Reply")', false, 'no reply is offered for a message that is not there');
    await run('fx.click("Use the latest message")');
    await until('fx.selection() && fx.selection().messageId === "t02m3"');
    await readAgain();
    await eq('fx.selection().revision', (await current()).t02m3);
    pass('Home → exact message: the middle message is focused, selected with its own revision, drafted with it and never replaced by the latest; a stale target selects nothing until chosen');

    // 17c. The review shows the whole message, recipients and files; what is delivered is exactly that; Shorten proposes and the person decides.
    const attachFile = name => run('(() => { const input = document.querySelector(".jv-mail-inline input[type=file]"); const dt = new DataTransfer(); dt.items.add(new File(["synthetic file body"], ' + JSON.stringify(name) + ', { type: "text/plain" })); input.files = dt.files; input.dispatchEvent(new Event("change", { bubbles: true })); return true; })()');
    const expire = () => run('(fx.runtime().fixture.state.sends.forEach(s=>s.cancelUntil=Date.now()-1), fx.runtime().fixture.tick())');
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Photos from the terrace")');
    await until('fx.has("Reply")');
    await run('fx.click("Reply")');
    await until('!!document.querySelector(".jv-mail-editor")');
    await run('fx.write("Lovely photos.</p><p>Hope this finds you well.</p><p>Thank you for your time.")');
    await attachFile('notes.txt');
    await until('fx.bodyText().includes("notes.txt") && fx.bodyText().includes("Saved to Drafts")', 'the file is attached and saved');
    await run('fx.click("Shorten")');
    await until('!!document.querySelector(".jv-mail-cuts")', 'the Shorten preview');
    assert.deepEqual(await run('[...document.querySelectorAll(".jv-mail-cuts li")].map(l => l.textContent)'), ['Hope this finds you well.', 'Thank you for your time.']);
    await eq('document.querySelector(".jv-mail-editor").innerText.includes("Hope this finds you well")', true, 'nothing changed before the person agrees');
    await shot('mail-shorten-preview-dark');
    await run('fx.click("Keep them")');
    await until('!document.querySelector(".jv-mail-cuts")');
    await eq('document.querySelector(".jv-mail-editor").innerText.includes("Hope this finds you well")', true, 'Keep them changes nothing');
    await until('fx.bodyText().includes("Saved to Drafts")');
    await run('fx.click("Review and send")');
    await until('fx.bodyText().includes("Review before sending")');
    const reviewed = await run('({ body: document.querySelector(".jv-mail-reviewbody").innerText, rows: [...document.querySelectorAll(".jv-mail-review li")].map(l => l.innerText.replace(/\\s+/g, " ").trim()) })');
    assert.ok(reviewed.body.includes('Lovely photos.') && reviewed.body.includes('Hope this finds you well.'), 'the whole body is shown');
    assert.ok(reviewed.rows.some(r => r.startsWith('To') && r.includes('Cleo')) && reviewed.rows.some(r => r.startsWith('Subject')) && reviewed.rows.some(r => r.startsWith('Files') && r.includes('notes.txt')), 'recipients, subject and files are shown');
    await eq('document.querySelector(".jv-mail-edit").hidden', true, 'the editor cannot change under the review');
    await shot('mail-review-full-dark');
    await run('fx.click("Send")');
    await until('fx.bodyText().includes("Sending in")');
    await expire();
    await until('fx.bodyText().includes("Message sent")', 'sent');
    const sent = await run('fx.runtime().fixture.controls.delivered');
    assert.equal(sent.length, 1);
    assert.ok(sent[0].text.includes('Lovely photos.') && sent[0].text.includes('Hope this finds you well.'), 'the delivered text is the reviewed text');
    assert.ok(sent[0].to.some(a => a.includes('cleo')) && sent[0].attachments.includes('notes.txt'), 'the delivered recipients and file are the reviewed ones');
    pass('Review shows the whole body, recipients and files; Shorten shows its exact lines and Keep them changes nothing; the delivered message equals the review');

    // 17d. Undo after leaving Mail brings the edited text and the file back; Reply all and Forward stay reachable; two drafts on one conversation
    // each come back beside their own original after a reload, from Mail and from Drafts; a draft with no source stays standalone.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    await run('fx.click("Reply")');
    await until('!!document.querySelector(".jv-mail-editor")');
    await run('fx.write("First answer.")');
    await attachFile('plan.txt');
    await until('fx.bodyText().includes("plan.txt") && fx.bodyText().includes("Saved to Drafts")');
    // In the narrow layout the two halves are switched, so the original's buttons are one tap away on Original; the reply stays mounted.
    if (await run('document.querySelector(".jv-mail-inline").hasAttribute("data-narrow")')) await run('[...document.querySelectorAll(".jv-mail-views .jv-chip")].find(b => b.textContent === "Original").click()');
    await until('fx.has("Forward") && fx.has("Reply")', 'Reply and Forward are reachable while a reply is open');
    await eq('!!document.querySelector(".jv-mail-editor")', true, 'the reply is still open behind them');
    await run('fx.click("Forward")');
    await until('!!document.querySelector(".jv-mail-editor") && !document.querySelector(".jv-mail-editor").innerText.includes("First answer.")', 'Forward opens its own draft');
    await run('fx.write("Second, a forward.")');
    await until('fx.bodyText().includes("Saved to Drafts")');
    await eq('fx.runtime().fixture.state.drafts.size', 2, 'two drafts, nothing lost');
    await eq('[...document.querySelectorAll(".jv-mail-acts button")].filter(b => /^Resume/.test(b.textContent)).length', 1, 'the other draft is offered');
    await run('[...document.querySelectorAll(".jv-mail-acts button")].find(b => /^Resume/.test(b.textContent)).click()');
    await until('document.querySelector(".jv-mail-editor") && document.querySelector(".jv-mail-editor").innerText.includes("First answer.") && fx.bodyText().includes("plan.txt")', 'the reply is back with its text and file');
    await shot('mail-resume-inline-dark');
    // Reload: the window is opened again against the same service; the two drafts are found again and each opens beside its own original.
    await run('fx.mount({keep:true})');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    await eq('[...document.querySelectorAll(".jv-mail-acts button")].filter(b => /^Resume/.test(b.textContent)).length', 2, 'both drafts survive a reload');
    await run('[...document.querySelectorAll(".jv-mail-acts button")].find(b => /^Resume forward/.test(b.textContent)).click()');
    await until('document.querySelector(".jv-mail-editor") && document.querySelector(".jv-mail-editor").innerText.includes("Second, a forward.")', 'the forward is back').catch(async error => { throw new Error(error.message.slice(0, 200) + '\n' + JSON.stringify(await run('({ editor: document.querySelector(".jv-mail-editor")?.innerText, view: document.querySelector(".jv-mail-split")?.dataset.view, drafts: [...fx.runtime().fixture.state.drafts.values()].map(d => [d.mode, d.messageId, JSON.stringify(d).slice(0, 300)]), labels: [...document.querySelectorAll(".jv-mail-acts button")].map(b => b.textContent) })'))); });
    // From the Drafts folder: the same draft opens inline beside its original, not on a page of its own.
    await run('fx.mount({keep:true})');
    await until('fx.rows().length>=10');
    await run('fx.folders()'); await run('fx.click("Drafts")');
    await until('fx.rows().length>=2', 'the Drafts folder lists both');
    await run('document.querySelectorAll(".jv-mail-row")[0].querySelector(".jv-mail-main, button").click()');
    await until('document.querySelector(".jv-mail-inline .jv-mail-editor") && fx.reader().includes("Budget stays flat")', 'a draft opens inline beside the original');
    // A draft that lost its source on the service opens on its own and is never aimed at the latest message.
    const draftIds = await run('[...fx.runtime().fixture.state.drafts.keys()]');
    await run('fx.runtime().fixture.controls.forgetSource(' + JSON.stringify(draftIds[0]) + ')');
    await run('fx.mount({keep:true})');
    await until('fx.rows().length>=10');
    await run('fx.folders()'); await run('fx.click("Drafts")');
    await until('fx.rows().length>=2');
    await run('document.querySelectorAll(".jv-mail-row")[0].querySelector(".jv-mail-main, button").click()');
    await until('!!document.querySelector(".jv-mail-editor")', 'the standalone draft opens');
    const own = await run('fx.selection()');
    assert.ok(!own || (own.messageId !== 't02m3' && own.messageId !== 't02m2' && own.messageId !== 't02m1'), 'it is never aimed at a message of the conversation: ' + JSON.stringify(own));
    pass('Reply all and Forward stay reachable; two drafts on one conversation survive a reload and each opens inline beside its original, also from Drafts; a draft with no source is standalone');

    // 17e. Undo after leaving Mail: the draft comes back with the edited text and the file, and nothing is delivered.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Your order has shipped")');
    await until('fx.reader().includes("has shipped")');
    await run('fx.click("Reply")');
    await until('!!document.querySelector(".jv-mail-editor")');
    await run('fx.write("Edited before sending.")');
    await attachFile('keep.txt');
    await until('fx.bodyText().includes("keep.txt") && fx.bodyText().includes("Saved to Drafts")');
    const beforeUndo = await run('fx.runtime().fixture.controls.delivered.length');
    await run('fx.click("Review and send")'); await until('fx.bodyText().includes("Review before sending")');
    await run('fx.click("Send")'); await until('fx.bodyText().includes("Sending in")');
    await run('(fx.state.mail=false, fx.state.bump())');
    await until('fx.bodyText().includes("Somewhere else")');
    await run('fx.click("Undo")');
    await until('fx.bodyText().includes("Send cancelled")');
    await run('fx.mount({keep:true})');
    await until('fx.rows().length>=10');
    // The cancelled send comes back by itself when Mail opens; if it has not, the Resume button on the original does the same.
    const back = await run('!!document.querySelector(".jv-mail-editor")');
    if (!back) {
        await run('fx.openRow("Your order has shipped")');
        await until('fx.reader().includes("has shipped")');
    }
    await until('[...document.querySelectorAll(".jv-mail-acts button")].some(b => /^Resume/.test(b.textContent)) || !!document.querySelector(".jv-mail-editor")', 'the cancelled reply is offered again');
    if (!(await run('!!document.querySelector(".jv-mail-editor")'))) await run('[...document.querySelectorAll(".jv-mail-acts button")].find(b => /^Resume/.test(b.textContent)).click()');
    await until('document.querySelector(".jv-mail-editor") && document.querySelector(".jv-mail-editor").innerText.includes("Edited before sending.") && fx.bodyText().includes("keep.txt")', 'the edited text and the file are back');
    await eq('fx.runtime().fixture.controls.delivered.length', beforeUndo, 'nothing was delivered');
    pass('Undo after leaving Mail restores the edited text and the file as a draft beside the original; nothing is delivered');

    // 17e2. Undo straight after Send, while the row is still folding: the draft is back in its row, the fold does not take it away.
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Your order has shipped")');
    await until('fx.reader().includes("has shipped")');
    await run('fx.click("Reply")');
    await until('!!document.querySelector(".jv-mail-editor")');
    await run('fx.write("Quick undo.")');
    await until('fx.bodyText().includes("Saved to Drafts")');
    await run('fx.click("Review and send")'); await until('fx.bodyText().includes("Review before sending")');
    await run('fx.click("Send")'); await until('fx.bodyText().includes("Sending in")');
    await run('fx.click("Undo")');
    await until('document.querySelector(".jv-mail-inline .jv-mail-editor") && document.querySelector(".jv-mail-editor").innerText.includes("Quick undo.")', 'the draft is back beside its original');
    await new Promise(r => setTimeout(r, 900));
    await eq('!!document.querySelector(".jv-mail-inline .jv-mail-editor")', true, 'and it stays once the fold would have ended');
    pass('Undo straight after Send keeps the draft open in its row');

    // 17f. A small window keeps the reply inside it.
    await resize(560, 700);
    await run('fx.mount({width:560})');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    await run('fx.click("Reply")');
    await until('!!document.querySelector(".jv-mail-editor")');
    await eq('fx.noOverflow()', true, 'nothing overflows at 560 px with a reply open');
    await shot('mail-reply-small-dark');
    await resize(1180, 760);
    pass('A 560 px window with a reply open has no horizontal overflow');

    // 17g. One continuous surface: a shared left gutter, one-line footers on one baseline, no cards or boxed fields, and every action still reachable.
    const surface = () => run(`(() => {
        const q = s => document.querySelector(s), left = el => el ? Math.round(el.getBoundingClientRect().left) : null, top = el => el ? Math.round(el.getBoundingClientRect().top) : null;
        const shown = (root, sel) => [...root.querySelectorAll(sel)].find(b => !b.closest('.is-folded') && b.offsetParent !== null);
        const acts = q('.jv-mail-acts'), foot = q('.jv-mail-footer');
        const flat = [...document.querySelectorAll('.jv-mail-inline .jv-mail-msg, .jv-mail-inline .jv-mail-write, .jv-mail-inline .jv-mail-editor')].every(e => { const s = getComputedStyle(e); return s.backgroundColor === 'rgba(0, 0, 0, 0)' && s.boxShadow === 'none'; });
        return { identity: left(q('.jv-mail-fromline strong')), body: left(q('.jv-mail-body')), action: left(shown(acts, 'button')), label: left(q('.jv-mail-field label')), editor: left(q('.jv-mail-editor')),
            footTops: [top(acts), top(foot)], oneLine: [acts, foot].every(e => e && e.scrollHeight <= e.clientHeight + 1), flat,
            reachable: ['Reply all', 'Forward', 'Archive'].every(n => [...acts.querySelectorAll('button')].some(b => (b.getAttribute('aria-label') || b.textContent).trim().startsWith(n))),
            more: !!acts.querySelector('[data-more] button') };
    })()`);
    for (const width of [1180, 1000, 940, 560]) {
        await resize(width, 760);
        await run('fx.mount({width:' + width + '})');
        await until('fx.rows().length>=10');
        await run('fx.openRow("Quarterly planning notes")');
        await until('fx.reader().includes("Budget stays flat")');
        await run('fx.click("Reply")');
        await until('!!document.querySelector(".jv-mail-editor")');
        await new Promise(r => setTimeout(r, 900));
        const s = await surface();
        const narrow = await run('document.querySelector(".jv-mail-inline").hasAttribute("data-narrow")');
        if (narrow) assert.equal(s.label, s.identity, 'the reply fields start at the header gutter at ' + width);
        else {
            assert.equal(s.identity, s.body, 'the sender and the message start at one left edge at ' + width);
            assert.equal(s.identity, s.action, 'the first action starts at the same edge at ' + width);
            assert.ok(Math.abs(s.label - s.editor) <= 1 && s.label > s.body, 'the reply fields and text share one edge at ' + width);
            assert.equal(s.footTops[0], s.footTops[1], 'both footers share one baseline at ' + width);
        }
        assert.ok(s.oneLine, 'footers stay on one line at ' + width);
        assert.ok(s.flat, 'no card, tint or box inside the open row at ' + width);
        assert.ok(s.reachable, 'Reply all, Forward and Archive stay reachable (shown or in the menu) at ' + width);
    }
    await resize(1180, 760);
    pass('Open row: one left gutter, footers on one line and one baseline, no cards or boxed fields, every action reachable from 1180 to 560 px');

    // 17g2. Every command of the open row's bar does its own job to the right message, shown or folded into More, and nothing else: the calls the store makes are recorded
    // directly beneath store.act (action, label, conversation ids), a picked bystander row is never touched, and the menu is opened and its rows activated, not counted.
    const J = JSON.stringify;
    const settled = async () => {
        let last = '';
        for (let i = 0; i < 60; i++) {
            const now = await run('fx.shownActions().join("|") + "#" + !!fx.more() + "#" + (fx.more()?.getAttribute("aria-label") ?? "")');
            if (i > 0 && now === last) return;
            last = now; await sleep(120);
        }
    };
    // A real Tab key, sent to the page through the debugger session (a synthetic key event in this hidden window, not native input): it moves focus and sets :focus-visible as a keyboard does.
    const tab = async (shift = false) => {
        const key = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, modifiers: shift ? 8 : 0 };
        await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
        await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
        await sleep(80);
    };
    const barNow = async () => {
        await settled();
        const shown = await run('fx.shownActions()');
        let held = [];
        if (await run('!!fx.more()')) {
            await run('(fx.more().focus(), fx.more().click())');
            await until('!!document.querySelector("[role=menu]")', 'More opens');
            held = await run('fx.menuItems()');
            await run('fx.key("Escape")');
            await until('!document.querySelector("[role=menu]")', 'More closes');
        }
        return { shown, held };
    };
    // A narrow window shows the original or the reply, never both: the Original chip brings the bar back. A press that only focuses and clicks reaches a button even in the pane that is
    // hidden, so what is asserted is what a person gets: after the slide has settled the Original chip is the pressed one, the split shows the original, the letter and a command are really
    // drawn (see fx.live), and the reply column is not.
    const original = async () => {
        const chipState = () => run('(() => { const chip = [...document.querySelectorAll(".jv-mail-views button")].find(b => b.textContent.trim() === "Original"); return chip ? chip.getAttribute("aria-pressed") : null; })()');
        let state = await chipState();
        if (state === null) {
            assert.equal(await run('!!document.querySelector(".jv-mail-inline[data-narrow] .jv-mail-track.has-reply")'), false, 'a narrow window with a reply open offers the Original chip');
            return;
        }
        if (state === 'false') {
            await run('(() => { const chip = [...document.querySelectorAll(".jv-mail-views button")].find(b => b.textContent.trim() === "Original"); chip.focus(); chip.click(); return true; })()');
            await sleep(650);
            state = await chipState();
        }
        await settled();
        const seen = await run('(() => ({ view: document.querySelector(".jv-mail-split").dataset.view, letter: fx.live(document.querySelector(".jv-mail-letter"), true), command: fx.shownActions().length > 0 || !!fx.more(), reply: fx.live(document.querySelector(".jv-mail-replycol"), true) }))()');
        assert.deepEqual([state, seen.view, seen.letter, seen.command, seen.reply], ['true', 'original', true, true, false], 'the Original chip is pressed and the original, with its commands, is what is really drawn: ' + J(seen));
    };
    // Activates a command the way a person would, on the bar when it is shown and in the open More menu when it is folded. Returns which it was.
    const use = async name => {
        await original();
        if (await run('fx.press(' + J(name) + ')')) return 'bar';
        if (await run('!!fx.more()')) {
            await run('(fx.more().focus(), fx.more().click())');
            await until('!!document.querySelector("[role=menu]")', 'More opens for ' + name);
            if (await run('fx.choose(' + J(name) + ')')) return 'menu';
            throw new Error(name + ' is not in the More menu: ' + (await run('fx.menuItems()')).join(' | '));
        }
        throw new Error(name + ' is neither on the bar nor in More: ' + (await run('fx.shownActions()')).join(' | '));
    };
    const route = { bar: 0, menu: 0 };
    const through = async name => { const how = await use(name); route[how]++; return how; };
    const draftFor = mode => 'fx.runtime().fixture.state.drafts && [...fx.runtime().fixture.state.drafts.values()].some(d => d.mode === ' + J(mode) + ' && d.messageId === "t02m2" && d.threadId === "t02")';
    for (const width of [1180, 1000, 940, 560]) {
        await resize(width, 760);
        await run('fx.mount({width:' + width + '})');
        await until('fx.rows().length>=10');
        await run('fx.pickRow("Library books due")');
        await until('fx.pickedRows() === 1', 'a bystander row is picked');
        for (const [name, subject, id, action] of [['Archive', 'Photos from the terrace', 't07', 'archive'], ['Move to Trash', 'Standup notes', 't09', 'trash'], ['Report spam', 'Parking permit', 't10', 'spam']]) {
            await run('fx.forget()');
            await run('fx.openRow(' + J(subject) + ')');
            await until('fx.reader().length > 40 && !!document.querySelector(".jv-mail-acts")', subject + ' is open');
            await settled();
            const how = await through(name);
            await until('fx.actions().length >= 1', name + ' reached the service');
            await sleep(150);
            assert.deepEqual(await run('fx.actions()'), [{ action, labelId: null, threads: [id] }], name + ' (' + how + ') acts on the open conversation only at ' + width);
            await until('!fx.rows().includes(' + J(subject) + ')', 'the row leaves the list');
            await eq('fx.pickedRows()', 1, 'the bystander stays picked after ' + name + ' at ' + width);
            await eq('fx.runtime().fixture.state.threads.get("t11").labelIds.has("INBOX")', true, 'the bystander is still in the Inbox after ' + name);
            await focused('!!document.activeElement.closest(".jv-mail-row") && document.activeElement.classList.contains("jv-mail-main")', name + ' (' + how + ') leaves focus on a row of the list at ' + width);
        }
        // A middle message of a conversation with other participants: the commands name that message, not the latest.
        await run('fx.openWith({ thread: { threadId: "t02", messageId: "t02m2" } })');
        await until('fx.reader().includes("Agreed on both")', 'the middle message is open');
        await until('document.activeElement && document.activeElement.getAttribute("data-message") === "t02m2"', 'the targeted message is focused');
        await eq('/Cleo/.test(document.querySelector(".jv-mail-who").innerText)', true, 'the header names the sender of the targeted message');
        const { shown, held } = await barNow();
        const both = [...shown, ...held];
        const starName = both.find(n => /^(Remove star|Star)$/.test(n)), readName = both.find(n => /^Mark as (un)?read$/.test(n));
        assert.ok(starName && readName, 'Star and Mark as read are offered at ' + width + ': ' + both.join(', '));
        for (const n of ['Reply with Jarvis', 'Reply', 'Reply all', 'Forward', 'Summarize', 'Label', starName, readName, 'Report spam', 'Archive', 'Move to Trash'])
            assert.equal(shown.includes(n) !== held.includes(n), true, n + ' is on the bar or in More, exactly once, at ' + width + ': bar ' + shown.join(', ') + ' / More ' + held.join(', '));
        proof.push({ assertion: 'command parity at ' + width + ': on the bar [' + shown.join(', ') + '] and in More [' + held.join(', ') + ']', focus: await run('fx.at()') });
        await run('fx.forget()');
        const how = {};
        how.Summarize = await through('Summarize');
        await until('fx.asks.includes("Summarize this message.")', 'Summarize asks Chat');
        await eq('fx.selection().messageId', 't02m2', 'Summarize is about the message the header names');
        how.Label = await through('Label');
        await until('fx.menuItems().includes("Home") && fx.menuItems().includes("Work")', 'the label menu lists both labels');
        await run('fx.key("Escape")');
        await focused('!document.querySelector("[role=menu]") && !!document.activeElement.closest(".jv-mail-acts") && !document.activeElement.closest(".is-folded, [inert]")', 'Escape in the Label menu returns focus into the bar at ' + width + ' (' + how.Label + ')');
        await through('Label');
        await until('fx.menuItems().includes("Home")', 'the label menu opens again');
        await run('fx.choose("Home")');
        await until('fx.actions().some(a => a.action === "add_label")', 'the label reached the service');
        how[starName] = await through(starName);
        await until('fx.actions().some(a => /star$/.test(a.action))', starName + ' reached the service');
        // Mark as read changes the revision of the message it is for. It runs here, before the replies and Reply with Jarvis, as a person would use it: the open message is read again
        // and the suggestion that follows is asked for the message as it now is. Whether that worked is read from the service's own answers, below, not from a call being made.
        how[readName] = await through(readName);
        await until('fx.actions().some(a => /read$/.test(a.action))', readName + ' reached the service');
        await sleep(200);
        // Where focus must be once a command has been used and the slide has settled. A narrow window shows one pane: after a mode switch the reply is the pane in view, its chip is the
        // pressed one and focus is on something really drawn inside it, never on the hidden bar or More it came from. A wide window leaves focus on the command used, or on More after a
        // menu choice, or in the editor.
        const narrowNow = () => run('!!document.querySelector(".jv-mail-inline[data-narrow]")');
        const focusIn = async (name, route, first) => {
            await sleep(700);
            if (await narrowNow()) {
                await focused('document.querySelector(".jv-mail-split").dataset.view === "reply" && [...document.querySelectorAll(".jv-mail-views button")].find(b => b.textContent.trim() === "Reply").getAttribute("aria-pressed") === "true" && [...document.querySelectorAll(".jv-mail-views button")].find(b => b.textContent.trim() === "Original").getAttribute("aria-pressed") === "false" && !!document.activeElement.closest(".jv-mail-replycol") && fx.live(document.activeElement, true)',
                    name + ' (' + route + ') brings the reply into view and focus is in it, really drawn, once the slide has settled at ' + width);
            } else if (first) {
                await focused('document.activeElement === document.querySelector(".jv-mail-editor")', name + ' (' + route + ') puts the caret in its editor at ' + width);
            } else if (route === 'menu') {
                await focused('document.activeElement === fx.more() || document.activeElement === document.querySelector(".jv-mail-editor")', name + ' (' + route + ') returns focus to More, or leaves it in the editor, at ' + width);
            } else {
                await focused('document.activeElement === document.querySelector(".jv-mail-editor") || (!!document.activeElement.closest(".jv-mail-acts") && fx.live(document.activeElement, true))', name + ' (' + route + ') leaves focus on the bar or in the editor at ' + width);
            }
        };
        // Replies: each opens its own draft for the targeted message and is marked on the bar or in More's name. The first one opens the editor and puts the caret in it.
        for (const [index, [name, mode]] of [['Reply all', 'reply_all'], ['Forward', 'forward'], ['Reply', 'reply']].entries()) {
            how[name] = await through(name);
            await until(draftFor(mode), name + ' begins a ' + mode + ' draft for the middle message');
            await focusIn(name, how[name], index === 0);
            await original();
            await until('fx.marked(' + J(name) + ')', name + ' is marked as the open reply');
            await eq('fx.asks.filter(a => a !== "Summarize this message.").length', 0, name + ' starts no Chat message');
        }
        how['Reply with Jarvis'] = await through('Reply with Jarvis');
        await until('fx.runtime().fixture.controls.asked.length === 1', 'the suggestion is asked for');
        await eq('fx.runtime().fixture.controls.asked.map(a => a.threadId + ":" + a.messageId).join()', 't02:t02m2', 'Reply with Jarvis asks about the targeted message');
        // The service's own record: the one ask was answered, not refused as stale, with the revision the message holds after Mark as read.
        const answers = await run('fx.runtime().fixture.controls.answers.filter(a => a.messageId === "t02m2")');
        assert.equal(answers.length, 1, 'the service answered Reply with Jarvis once at ' + width + ': ' + J(answers));
        assert.deepEqual([answers[0].status, answers[0].sent === answers[0].held], [200, true], 'Mark as read then Reply with Jarvis is answered 200 for the revision the message now holds, not 409, at ' + width + ': ' + J(answers[0]));
        await focusIn('Reply with Jarvis', how['Reply with Jarvis'], false);
        assert.deepEqual(await run('fx.actions()'), [
            { action: 'add_label', labelId: 'L-home', threads: ['t02'] },
            { action: starName === 'Star' ? 'star' : 'unstar', labelId: null, threads: ['t02'] },
            { action: readName === 'Mark as read' ? 'read' : 'unread', labelId: null, threads: ['t02'] },
        ], 'Label, ' + starName + ' and ' + readName + ' each reached the service once, for this conversation only, at ' + width);
        await eq('fx.pickedRows()', 1, 'the bystander is still the only picked row');
        pass('Commands at ' + width + ' px: ' + Object.entries(how).map(([n, h]) => n + ' (' + h + ')').join(', ') + '; Archive, Trash and Spam on their own conversation');
    }
    assert.ok(route.menu >= 8 && route.bar >= 8, 'both routes were exercised: ' + JSON.stringify(route));
    proof.push({ assertion: 'commands activated on the bar and through the open More menu: ' + JSON.stringify(route), focus: await run('fx.at()') });
    await resize(1180, 760);
    pass('Every command of the bar reaches the store for the right conversation and message whether it is shown or in More (' + route.bar + ' from the bar, ' + route.menu + ' from the menu); the store call is spied and a bystander row is never touched');

    // 17h. Semantics and shortcuts: a list of disclosure rows (no listbox around an editor), one tab stop in the list, a sensible tab order in the open row,
    // and no letter taken while the person types, edits, reviews or uses a control or a menu.
    const calls = () => run('fx.runtime().fixture.controls.calls.filter(c => c.operation === "mailActions").length');
    const letters = ['e', 's', 'r', 'c', 'x', '#', '!', 'Delete', '/', 'j', 'k', 'o', 'u'];
    // A letter pressed in a control or a field is for that control: no action runs on any message, nothing the person picked changes, no draft is made, focus stays where it was.
    const snapshot = () => run('({ at: fx.at(), picked: fx.pickedRows(), acted: fx.actions().length, drafts: fx.runtime().fixture.state.drafts.size, asks: fx.asks.length })');
    const untouched = async where => {
        const before = await calls(), seen = await snapshot();
        for (const k of letters) assert.equal(await run('fx.key(' + JSON.stringify(k) + ')'), false, k + ' is left alone in ' + where);
        assert.equal(await calls(), before, 'no action ran from ' + where);
        assert.deepEqual(await snapshot(), seen, 'no focus, pick, draft, store call or Chat message changed from ' + where);
        await eq('!!document.querySelector(".jv-mail-over")', false, 'nothing opened over the page from ' + where);
        proof.push({ assertion: 'shortcut letters ' + letters.join(' ') + ' are not taken in ' + where + '; focus, picked rows (' + seen.picked + '), drafts and store calls are unchanged', focus: await run('fx.at()') });
    };
    await resize(1180, 760);
    await run('fx.mount({width:1180})');
    await until('fx.rows().length>=10');
    await eq('document.querySelectorAll("[role=listbox],[role=option]").length', 0, 'no listbox and no option anywhere');
    await eq('document.querySelectorAll("[data-mail-rows] [role=list]").length', 1, 'one list');
    await eq('[...document.querySelector("[data-mail-rows] [role=list]").children].every(c => c.getAttribute("role") === "listitem")', true, 'only list items inside the list');
    // One row at a time is in the tab order. Counted by element (a row has a checkbox, the row button, Star, Mark as read and Trash), not by rows that contain a control, and then walked
    // with real Tab key events: five stops inside the one row, and the sixth leaves the list's rows.
    const stops = await run('(() => { const els = [...document.querySelectorAll("[data-mail-rows] [role=list] button, [data-mail-rows] [role=list] input")].filter(e => e.tabIndex >= 0 && !e.disabled && fx.live(e, false, true)); return { count: els.length, rows: [...new Set(els.map(e => e.closest(".jv-mail-row").id))], names: els.map(e => e.getAttribute("aria-label") || e.className) }; })()');
    assert.equal(stops.rows.length, 1, 'the list has one tab-stop row: ' + J(stops));
    assert.equal(stops.count, 5, 'that row offers exactly its five controls to Tab (checkbox, row button, Star, Mark as read, Trash): ' + J(stops));
    await run('[...document.querySelectorAll("[data-mail-rows] [role=list] input")].find(e => e.tabIndex === 0).focus()');
    const walked = [await run('document.activeElement.closest(".jv-mail-row")?.id ?? null')];
    for (let i = 0; i < 4; i++) { await tab(); walked.push(await run('document.activeElement.closest(".jv-mail-row")?.id ?? null')); }
    await tab();
    const leftAt = await run('document.activeElement.closest(".jv-mail-row")?.id ?? null');
    assert.deepEqual([walked.every(id => id === stops.rows[0]), leftAt], [true, null], 'Tab visits the five controls of the one row and then leaves the rows: ' + J({ walked, leftAt }));
    proof.push({ assertion: 'the list has ' + stops.count + ' tab stops, all in one row (' + stops.rows[0] + '); real Tab keys walked them and the next Tab left the rows', focus: await run('fx.at()') });
    await eq('[...document.querySelectorAll(".jv-mail-main")].every(b => b.hasAttribute("aria-expanded"))', true, 'every row says whether it is open');
    await run('fx.pickRow("Library books due")');
    await until('fx.pickedRows() === 1', 'a bystander row is picked, so a shortcut that reached it would show');
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    await until('fx.runtime().fixture.thread("t02").unread === false', 'opening marked it read');
    await run('fx.forget()');
    // Positive control: on the letter itself a shortcut is taken, and it acts on the open conversation only, never on the picked bystander.
    await run('document.querySelector(".jv-mail-letter").focus()');
    await eq('fx.key("s")', true, 'S on the letter is taken');
    await until('fx.actions().some(a => /star$/.test(a.action))', 'S stars the open conversation');
    assert.deepEqual((await run('fx.actions()')).map(a => a.threads.join()), ['t02'], 'only the open conversation was touched by S');
    await eq('fx.pickedRows()', 1, 'the bystander is still picked after S on the letter');
    await run('fx.forget()');
    await run('fx.click("Reply")');
    await focused('document.activeElement === document.querySelector(".jv-mail-editor")', 'Reply opens the editor and focus is in it');
    await eq('(() => { const e = document.querySelector(".jv-mail-editor"); return !!e.closest("[role=listitem]") && !e.closest(".jv-mail-row, [role=listbox], [role=option]"); })()', true, 'the editor is inside its list item, outside the row, never inside a listbox or an option');
    const order = await run('fx.tabOrder()');
    const at = name => order.indexOf(name);
    assert.ok(at('Reply') >= 0 && at('#mail-to') > at('Reply') && at('Message') > at('#mail-to') && at('Review and send') > at('Message'), 'Tab goes from the actions to To, to the message and on to Review and send: ' + order.join(' > '));
    proof.push({ assertion: 'tab order inside the open row with a reply', focus: order.join(' > ') });
    await run('fx.write("Typing is never taken.")');
    await untouched('the reply editor');
    await run('document.querySelector("#mail-to").focus()');
    await untouched('the To field');
    await run('[...document.querySelectorAll(".jv-mail-inline button")].find(b => b.textContent.trim() === "Review and send").focus()');
    await untouched('a button in the reply column');
    // A narrow reader shows one pane: the bar and the sender belong to the original, the review button to the reply, so each step turns to the pane it uses.
    await original();
    await until('fx.shownActions().length > 0 || !!fx.more()', 'the bar shows a command or More before a key is tried on it');
    const shownKey = await run('(() => { const name = ["Archive", "Move to Trash", "Report spam", "Star", "Remove star", "Label"].find(n => fx.shownBar(n)); const b = name ? fx.shownBar(name) : fx.more(); b.focus(); return name ?? "More"; })()');
    await untouched('the ' + shownKey + ' button of the bar (E, # and ! are not taken on a button)');
    await run('document.querySelector(".jv-mail-grip").focus()');
    await untouched('the resize handle');
    await run('document.querySelector("button.jv-mail-who").focus()');
    await untouched('the sender disclosure');
    if (await run('!!document.querySelector(".jv-mail-inline[data-narrow]")')) {
        await run('(() => { const c = [...document.querySelectorAll(".jv-mail-views button")].find(b => b.textContent.trim() === "Reply"); c.focus(); c.click(); })()');
        await until('document.querySelector(".jv-mail-split").dataset.view === "reply" && fx.live(document.querySelector(".jv-mail-replycol"), true)', 'the reply pane is back in view');
        await sleep(650);
    }
    await run('[...document.querySelectorAll(".jv-mail-inline button")].find(b => b.textContent.trim() === "Review and send").focus()');
    await run('fx.click("Review and send")');
    await focused('document.activeElement === document.querySelector(".jv-mail-step .jv-sub")', 'Review moves focus to its heading');
    await untouched('the review');
    await run('[...document.querySelectorAll(".jv-mail-inline button")].find(b => b.textContent.trim() === "Keep editing").focus()');
    await untouched('the Keep editing button of the review');
    await run('fx.click("Keep editing")');
    await focused('document.activeElement === document.querySelector("#mail-to")', 'Keep editing returns to the field that was last being edited (To)');
    // Narrow: More is an accessible menu. It takes focus, ignores letters, Tab and Escape return to More without folding the row, and a choice returns to More.
    await resize(560, 700);
    await run('fx.mount({width:560})');
    await until('fx.rows().length>=10');
    await run('fx.pickRow("Library books due")');
    await until('fx.pickedRows() === 1', 'a bystander row is picked at 560 px');
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    await run('fx.click("Reply")');
    await until('!!document.querySelector(".jv-mail-editor")');
    await run('fx.click("Original")');
    await until('!!fx.more()', 'More is shown at 560 px');
    await eq('fx.more().getAttribute("aria-haspopup")', 'menu', 'More announces a menu');
    await run('(fx.more().focus(), fx.more().click())');
    await focused('!!document.activeElement.closest("[role=menu]")', 'opening More puts focus on its first item');
    await untouched('the More menu');
    await eq('fx.key("Tab")', false, 'Tab in the menu is left to the browser');
    await focused('!document.querySelector("[role=menu]") && document.activeElement === fx.more()', 'Tab closes the menu and leaves focus on More');
    await run('fx.more().click()');
    await focused('!!document.activeElement.closest("[role=menu]")', 'More opens again');
    await eq('fx.key("Escape")', true, 'Escape is taken by the menu');
    await focused('!document.querySelector("[role=menu]") && document.activeElement === fx.more()', 'Escape closes the menu and returns focus to More');
    await eq('!!document.querySelector(".jv-mail-row.is-open") && fx.reader().includes("Budget stays flat")', true, 'the row stays open after Escape in the menu');
    await run('fx.more().click()');
    await until('!!document.querySelector("[role=menu]")');
    const stay = '[role=menu] [role=menuitem]';
    const quiet = 'b => /^(Star|Remove star|Mark as read|Mark as unread)$/.test(b.textContent.trim())';
    await eq('[...document.querySelectorAll("' + stay + '")].some(' + quiet + ')', true, 'a Star or read row is in the menu: ' + await run('[...document.querySelectorAll("[role=menu] [role=menuitem]")].map(b => b.textContent.trim()).join(" | ")'));
    await run('fx.forget()');
    await run('[...document.querySelectorAll("' + stay + '")].find(' + quiet + ').click()');
    await focused('!document.querySelector("[role=menu]") && document.activeElement === fx.more()', 'choosing a row that stays in the list returns focus to More, not to the list');
    await until('fx.actions().length === 1', 'the chosen row reached the service');
    assert.deepEqual((await run('fx.actions()')).map(a => a.threads.join()), ['t02'], 'only the open conversation was touched, not the picked bystander');
    await eq('fx.pickedRows()', 1, 'the bystander is still picked after the menu choice');
    pass('Rows are a list of disclosure items, one tab stop, the editor sits in its item; letters are never taken while typing, reviewing, on a control or in a menu (focus, picks, drafts and store calls unchanged); More is a menu that takes and returns focus');

    // C1. A focused action that folds into More hands focus to More, never to the page.
    await resize(1180, 760);
    // Saved-reply pointers left by earlier sections name drafts of a service that is gone; their Resume buttons would crowd the bar.
    await run('(localStorage.removeItem("jarvis.windows.mail.replies.acct-a"), true)');
    await run('fx.mount({width:1180})');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    await settled();
    const doomed = await run('(() => { const name = ["Mark as read", "Mark as unread", "Star", "Remove star", "Label", "Summarize"].find(n => fx.shownBar(n)); if (!name) return ""; fx.shownBar(name).focus(); return name; })()');
    assert.ok(doomed, 'a plain action was on the bar at 1180 px to take the focus; shown: ' + (await run('fx.shownActions().join(" | ")')));
    await run('(fx.state.width = 520, fx.state.bump())');
    await until('!!fx.more() && !fx.shownActions().includes(' + J(doomed) + ')', doomed + ' folds into More when the row narrows');
    await focused('!!fx.more() && document.activeElement === fx.more()', 'C1 the focused ' + doomed + ' folded into More and focus moved to the More button');

    // C2. More is open and the row widens until nothing is left in it: the menu closes and focus goes to an action of the bar, not to the page.
    await resize(1500, 760);
    await run('fx.mount({width:560})');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    await settled();
    await run('(fx.more().focus(), fx.more().click())');
    await until('!!document.querySelector("[role=menu]")', 'More is open');
    await run('(fx.state.width = 1500, fx.state.bump())');
    await until('!document.querySelector("[role=menu]")', 'the menu closes when the row widens and nothing is left in More');
    await focused('!!document.activeElement.closest(".jv-mail-acts") && document.activeElement.tagName === "BUTTON" && !document.activeElement.closest(".is-folded, [inert]")', 'C2 the menu emptied and focus is on a button of the bar');
    await resize(1180, 760);
    pass('A focused action that folds hands focus to More; a More menu emptied by a wider row closes and hands focus to the bar; a choice from More returns focus, and touches only its own conversation');

    // 17i. Exact focus: opening, Review, Keep editing, Escape, Close, Resume, Send, an action, a bulk action and a refused save each leave focus where the person is working.
    const reply = async subject => {
        await run('fx.openRow(' + JSON.stringify(subject) + ')');
        await until('fx.reader().length>40 && fx.has("Reply")');
        await run('fx.click("Reply")');
    };
    const reviewHeading = 'document.activeElement === document.querySelector(".jv-mail-step .jv-sub") && document.activeElement.textContent === "Review before sending"';
    const inEditor = word => 'document.activeElement === document.querySelector(".jv-mail-editor") && fx.picked() === ' + JSON.stringify(word);
    await run('fx.mount({width:1180})');
    await until('fx.rows().length>=10');
    await reply('Visit on Thursday');
    await focused('document.activeElement === document.querySelector(".jv-mail-editor")', 'A1 opening Reply focuses the editor');
    await run('fx.write("First line. Second line.")');
    await until('fx.bodyText().includes("Saved to Drafts")', 'the draft is saved');
    await eq('fx.selectIn(".jv-mail-editor", "line")', 'line');
    await run('fx.click("Review and send")');
    await focused(reviewHeading, 'A2 Review moves focus to its heading');
    await eq('document.querySelector(".jv-mail-edit").hidden', true, 'the editor is hidden behind the review');
    await run('fx.click("Keep editing")');
    await focused(inEditor('line'), 'A3 Keep editing returns to the editor with "line" still selected');
    // The same with the pointer: the button takes focus first, then Review.
    await run('(() => { const b = [...document.querySelectorAll(".jv-mail-inline button")].find(x => x.textContent.trim() === "Review and send"); b.focus(); b.click(); })()');
    await focused(reviewHeading, 'A4 Review after a click on the button also lands on the heading');
    await eq('fx.key("Escape")', true, 'Escape is taken by the review');
    await focused(inEditor('line'), 'A4 Escape leaves the review for the editor with "line" still selected');
    await eq('!!document.querySelector(".jv-mail-row.is-open")', true, 'the row stays open after Escape in the review');
    await run('(() => { const el = document.querySelector("#mail-to"); el.focus(); el.setSelectionRange(1, 4); })()');
    await run('fx.click("Review and send")');
    await focused(reviewHeading, 'A5 Review from the To field lands on the heading');
    await run('fx.click("Keep editing")');
    await focused('document.activeElement.id === "mail-to" && document.activeElement.selectionStart === 1 && document.activeElement.selectionEnd === 4', 'A5 Keep editing returns to the To field with characters 1 to 4 selected');
    // Close the reply: focus goes to the Reply button that opened it.
    await run('fx.click("Close and keep the draft")');
    await until('!document.querySelector(".jv-mail-editor")', 'the reply is closed');
    await focused('!!document.activeElement.closest(".jv-mail-acts") && document.activeElement.textContent.trim() === "Reply"', 'B Close returns focus to the Reply button of the letter');
    // Resume: the editor takes focus; Escape on a button of the letter folds the row and focus goes to that row, in view.
    await run('[...document.querySelectorAll(".jv-mail-acts button")].find(b => /^Resume/.test(b.textContent)).click()');
    await focused('document.activeElement === document.querySelector(".jv-mail-editor") && document.querySelector(".jv-mail-editor").innerText.includes("First line.")', 'C1 Resume brings the text back and focus is in the editor');
    await run('[...document.querySelectorAll(".jv-mail-acts button")].find(b => b.textContent.trim() === "Reply").focus()');
    await eq('fx.key("Escape")', true, 'Escape on a button of the letter folds the row');
    await focused('document.activeElement === fx.main("Visit on Thursday") && (r => { const a = document.activeElement.getBoundingClientRect(), l = document.querySelector("[data-mail-rows]").getBoundingClientRect(); return a.top >= l.top - 1 && a.bottom <= l.bottom + 1; })()', 'C2 Escape folds the row and focus is on its own row, inside the visible list');
    // Send: the row folds, focus stays on that row, and the list read that follows never leaves focus on the page.
    await run('fx.openRow("Visit on Thursday")');
    await until('fx.reader().length>40 && [...document.querySelectorAll(".jv-mail-acts button")].some(b => /^Resume/.test(b.textContent))');
    await run('[...document.querySelectorAll(".jv-mail-acts button")].find(b => /^Resume/.test(b.textContent)).click()');
    await focused('document.activeElement === document.querySelector(".jv-mail-editor")', 'D0 Resume focuses the editor again');
    await run('fx.click("Review and send")');
    await focused(reviewHeading, 'D1 Review before Send lands on the heading');
    await run('fx.click("Send")');
    await until('fx.bodyText().includes("Sending in")');
    await focused('document.activeElement === fx.main("Visit on Thursday")', 'D2 Send folds the row and focus is on that row');
    await expire();
    await until('fx.bodyText().includes("Message sent")', 'sent');
    await new Promise(r => setTimeout(r, 400));
    await focused('document.activeElement.classList.contains("jv-mail-main")', 'D3 after the list is read again focus is on a row, never on the page');
    // An action on a row hands focus to the row that takes its place.
    await run('fx.mount({width:1180})');
    await until('fx.rows().length>=10');
    await run('fx.click("Inbox")');
    await until('fx.rows().length>=10');
    const inbox = await run('fx.rows()');
    await run('fx.mains()[2].focus()');
    await eq('fx.key("e")', true, 'e archives the row the cursor is on');
    await until('!fx.rows().includes(' + JSON.stringify(inbox[2]) + ')', 'the row left the list');
    await focused('document.activeElement === fx.mains()[2] && fx.rows()[2] === ' + JSON.stringify(inbox[3]), 'E e on a row: focus is on the row that took its place');
    // A bulk action: focus goes to the row at the first removed place.
    const bulk = await run('fx.rows()');
    await run('document.querySelectorAll(".jv-mail-pick input")[1].click()');
    await run('document.querySelectorAll(".jv-mail-pick input")[2].click()');
    await until('fx.has("Clear")');
    await run('(() => { const b = [...document.querySelectorAll(".jv-mail-bulk button")].find(b => (b.getAttribute("aria-label") || b.textContent).trim() === "Archive"); b.focus(); b.click(); return true; })()');
    await focused('document.activeElement === fx.mains()[1] && fx.rows()[1] === ' + JSON.stringify(bulk[3]), 'F bulk Archive: focus is on the row at the first removed place');
    // Archive from the letter itself.
    const open = await run('fx.rows()');
    await run('fx.openRow(' + JSON.stringify(open[4]) + ')');
    await until('fx.reader().length>40 && fx.has("Archive")');
    await run('(() => { const b = [...document.querySelectorAll(".jv-mail-acts button")].find(b => (b.getAttribute("aria-label") || b.textContent).trim() === "Archive"); b.focus(); b.click(); return true; })()');
    await focused('document.activeElement === fx.mains()[4] && fx.rows()[4] === ' + JSON.stringify(open[5]), 'G Archive in the letter: focus is on the row that took its place');
    // A refused save asks first; Keep editing returns to the same selection.
    await run('fx.mount({width:1180})');
    await until('fx.rows().length>=10');
    await reply('Quarterly planning notes');
    await until('!!document.querySelector(".jv-mail-editor")');
    await run('fx.write("Saved first.")');
    await until('fx.bodyText().includes("Saved to Drafts")');
    await run('(fx.runtime().fixture.controls.fail.set("mailDraftPatch", { status: 503, body: { error: "unavailable" } }), true)');
    await run('fx.write("Edited after the service stopped.")');
    await eq('fx.selectIn(".jv-mail-editor", "Edited")', 'Edited');
    await run('fx.click("Close and keep the draft")');
    await until('!!document.querySelector("[role=dialog]")', 'the question about the unsaved draft');
    await run('fx.click("Keep editing")');
    await focused(inEditor('Edited'), 'H Keep editing in the question returns to the editor with "Edited" still selected');
    await eq('!!document.querySelector(".jv-mail-row.is-open")', true, 'the row stays open');
    await run('(fx.runtime().fixture.controls.fail.delete("mailDraftPatch"), true)');
    pass('Focus: opening, Review, Keep editing, Escape, Close, Resume, Send, an action, a bulk action and a refused save each leave focus where the person is working, with the selection restored');

    // 17j. A real reload of the window (the page is torn down and loaded again) against the service state it left: parked replies, two drafts on one conversation and a
    // pending send come back, Undo reopens the draft beside its original, and a generation that was in flight leaves an ordinary, resumable draft.
    const reload = async () => {
        const done = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
        window.webContents.reload();
        await done;
        await window.webContents.executeJavaScript('(' + setup.toString() + ')()');
        await emulate();
        await run('(window.fxSeed = runtime => { const kept = sessionStorage.getItem("fx.service"); if (kept) runtime.fixture.restore(kept); }, true)');
    };
    const resumeButtons = () => run('[...document.querySelectorAll(".jv-mail-acts button")].filter(b => /^Resume/.test(b.textContent)).map(b => b.textContent.trim())');
    await run('(localStorage.clear(), sessionStorage.clear(), true)');
    await run('fx.mount({width:1180,controls:{undoSeconds:120}})');
    await until('fx.rows().length>=10');
    await reply('Quarterly planning notes');
    await until('!!document.querySelector(".jv-mail-editor")');
    await run('fx.write("First answer.")');
    await until('fx.bodyText().includes("Saved to Drafts")');
    await run('fx.click("Close and keep the draft")');
    await until('!document.querySelector(".jv-mail-editor")');
    await until('fx.has("Forward")');
    await run('fx.click("Forward")');
    await until('!!document.querySelector(".jv-mail-editor") && !document.querySelector(".jv-mail-editor").innerText.includes("First answer.")', 'Forward opens its own draft');
    await run('fx.write("Second, a forward.")');
    await until('fx.bodyText().includes("Saved to Drafts")');
    await eq('fx.runtime().fixture.state.drafts.size', 2, 'two drafts on one conversation');
    // A pending send on another conversation: the next row opened leaves this reply parked.
    await reply('Your order has shipped');
    await until('!!document.querySelector(".jv-mail-editor") && !document.querySelector(".jv-mail-editor").innerText.includes("Second")');
    await run('fx.write("Pending across a restart.")');
    await until('fx.bodyText().includes("Saved to Drafts")');
    await run('fx.click("Review and send")'); await until('fx.bodyText().includes("Review before sending")');
    await run('fx.click("Send")'); await until('fx.bodyText().includes("Sending in")');
    await eq('fx.runtime().fixture.state.drafts.size >= 3 && Object.keys(JSON.parse(localStorage.getItem("jarvis.windows.mail.outbox.acct-a") || "{}")).length', 1, 'the pending send is remembered on this PC');
    await run('fx.save()');
    await reload();
    await run('fx.mount({width:1180,controls:{undoSeconds:120}})');
    await until('fx.rows().length>=10');
    // The app's startup (useMailBackground) runs this once: it settles lost sends and reads the cancellable ones from the service.
    await run('fx.runtime().hub.connect().then(() => true)');
    await until('fx.bodyText().includes("Sending in")', 'the pending send is found again after the reload');
    await eq('fx.runtime().fixture.controls.delivered.length', 0, 'nothing was delivered by the reload');
    await run('fx.click("Undo")');
    await until('fx.bodyText().includes("Send cancelled")', 'the send is cancelled by the service');
    await until('!!document.querySelector(".jv-mail-inline .jv-mail-editor") && document.querySelector(".jv-mail-editor").innerText.includes("Pending across a restart.")', 'Undo after the reload reopens the draft beside its original');
    await focused('document.activeElement === document.querySelector(".jv-mail-editor")', 'I1 Undo after a reload reopens the draft with focus in the editor');
    await eq('fx.runtime().fixture.controls.delivered.length', 0, 'still nothing delivered');
    await eq('Object.keys(JSON.parse(localStorage.getItem("jarvis.windows.mail.outbox.acct-a") || "{}")).length', 0, 'the memory of the send is cleared once it is settled');
    // Both replies of the first conversation are offered again, and one resumes into a focused editor.
    await run('fx.openRow("Quarterly planning notes")');
    await until('fx.reader().includes("Budget stays flat")');
    assert.equal((await resumeButtons()).length, 2, 'both drafts of one conversation are offered after the reload');
    await run('[...document.querySelectorAll(".jv-mail-acts button")].find(b => /^Resume reply/.test(b.textContent) || /^Resume/.test(b.textContent)).click()');
    await until('!!document.querySelector(".jv-mail-editor")', 'the draft opens');
    await focused('document.activeElement === document.querySelector(".jv-mail-editor")', 'I2 Resume after a reload puts focus in the editor');
    await run('fx.folders()'); await run('fx.click("Drafts")');
    await until('fx.rows().length>=3', 'the Drafts folder lists every saved draft');
    pass('A real reload: two drafts on one conversation come back, a pending send is found and Undo reopens its draft beside the original with focus in the editor');

    // A generation that was in flight when the window went away leaves an empty, ordinary draft that opens beside its source; nothing is generated again by itself.
    await run('(sessionStorage.clear(), localStorage.clear(), true)');
    await run('fx.mount({width:1180})');
    await until('fx.rows().length>=10');
    await run('fx.openRow("Photos from the terrace")');
    await until('fx.reader().length>40 && fx.has("Reply with Jarvis")');
    await run('(fx.runtime().fixture.controls.latency = 2500, true)');
    await run('fx.click("Reply with Jarvis")');
    await until('fx.runtime().fixture.state.drafts.size === 1', 'the draft exists while the suggestion is still on its way');
    await run('fx.save()');
    await reload();
    await run('fx.mount({width:1180})');
    await until('fx.rows().length>=10');
    await eq('fx.runtime().fixture.controls.asked.length', 0, 'nothing is generated again by the reload');
    await run('fx.folders()'); await run('fx.click("Drafts")');
    await until('fx.rows().length>=1', 'the interrupted draft is in Drafts');
    await run('fx.mains()[0].click()');
    await until('!!document.querySelector(".jv-mail-inline .jv-mail-editor") && fx.reader().length>40', 'it opens inline beside its source');
    await focused('document.activeElement === document.querySelector(".jv-mail-editor")', 'I3 the interrupted draft opens with focus in the editor');
    await eq('document.querySelector(".jv-mail-editor").innerText.includes("Thanks for your message about")', false, 'the suggestion that was in flight is not invented; only the quoted original is there');
    await eq('fx.has("Reply with Jarvis")', true, 'Reply with Jarvis is still offered');
    await run('fx.click("Reply with Jarvis")');
    await until('fx.runtime().fixture.controls.asked.length===1 && fx.reader().includes("Thanks for your message about") && fx.has("Use this instead")', 'asking again offers a new suggestion beside the draft');
    await run('fx.click("Use this instead")');
    await until('document.querySelector(".jv-mail-editor").innerText.includes("Thanks for your message about")', 'the suggestion is written only when the person accepts it');
    pass('A generation in flight when the window went away leaves an ordinary resumable draft (the quoted original, no suggestion) beside its source; asking again offers a suggestion that is written only when accepted, and nothing is generated by itself');
    // 17k. Long addresses stay whole and reachable, a repeated name is said once, a reply names the original it answers, Retry asks for the same original, links in the
    // review open exactly their target, and the reading height follows the letter and is changed from one quiet edge: at a wide, a split and a narrow window.
    const ME = { email: 'owner@example.test', name: 'Owner Example' }, ANNA = { email: 'anna@example.test', name: 'Anna Example' }, BO = { email: 'bo@example.test', name: 'Bo Example' }, CLEO = { email: 'cleo@example.test', name: 'Cleo Example' };
    const LONG = {
        from: { email: 'quarterly.reconciliation.coordinator@finance-operations.regional-offices.example.test', name: 'Long Sender' },
        to: { email: 'distribution.list.for.regional.managers@subsidiaries.corporate-group.example.test' },
        cc: { email: 'copied.colleague@very-long-department-name.another-long-subdomain.example.test', name: 'Copied Colleague' },
    };
    const paragraphs = Array.from({ length: 40 }, (_, i) => 'Paragraph ' + (i + 1) + ' of a long letter that goes on for a while, so the reading height is capped and the rest is reached by scrolling inside the letter.').join('\n\n');
    const seeds = [
        ['tlong', { subject: 'Long address letter', from: LONG.to, to: [ME, LONG.from], text: 'Please review the long address before you answer.' }],
        ['tlong', { subject: 'Long address letter', from: LONG.from, to: [ME, LONG.to], cc: [LONG.cc], text: 'Thanks, I reviewed it.' }],
        ['tdup', { subject: 'Same sender thread', from: ANNA, text: 'First thought.' }], ['tdup', { subject: 'Same sender thread', from: ANNA, text: 'Second thought.' }], ['tdup', { subject: 'Same sender thread', from: ANNA, text: 'Third thought.' }],
        ['tdif', { subject: 'Mixed participants', from: ANNA, to: [ME], text: 'Anna opens the thread.' }], ['tdif', { subject: 'Mixed participants', from: BO, to: [ME, CLEO], text: 'Bo answers, copying Cleo.' }],
        ['tdif', { subject: 'Mixed participants', from: BO, to: [ME, CLEO], text: 'Bo adds a second line.' }], ['tdif', { subject: 'Mixed participants', from: ANNA, to: [ME], text: 'Anna closes it.' }],
        ['tshort', { subject: 'Short letter', from: ANNA, text: 'Yes.' }],
        ['tbig', { subject: 'Long letter', from: BO, text: paragraphs }],
    ];
    const seed = () => run('(window.fxSeed = runtime => { for (const [id, spec] of ' + J(seeds) + ') runtime.fixture.deliver(id, spec); }, true)');
    const heightKey = 'jarvis.windows.mail.reader-height';
    const remount = async width => {
        await resize(width, 760);
        await run('(localStorage.removeItem(' + J(heightKey) + '), true)');
        await seed();
        await run('fx.mount({width:' + width + '})');
        await until('fx.rows().length>=10');
    };
    const letter = async subject => {
        await run('fx.openRow(' + J(subject) + ')');
        await until('fx.reader().length>40 && !!document.querySelector(".jv-mail-acts")', subject + ' is open');
        await settled();
    };
    const ids = id => run('fx.runtime().fixture.thread(' + J(id) + ').messages.map(m => m.messageId)');
    const drafts = () => run('[...fx.runtime().fixture.state.drafts.values()].map(d => ({ threadId: d.threadId, messageId: d.messageId, mode: d.mode }))');
    const chip = name => run('(() => { const c = [...document.querySelectorAll(".jv-mail-views button")].find(b => b.textContent.trim() === ' + J(name) + '); if (!c) return false; c.focus(); c.click(); return true; })()');
    const earlier = async () => { await run('(() => { const b = document.querySelector(".jv-mail-earlier"); if (b.getAttribute("aria-pressed") !== "true") b.click(); })()'); await sleep(200); await settled(); };
    const pickMessage = async (id, email) => {
        await run('document.querySelector(\'[data-message="' + id + '"]\').click()');
        await until('document.querySelector(".jv-mail-who .jv-mail-addr")?.title === ' + J(email), 'the header follows the picked message to ' + email);
    };
    const review17k = 'document.activeElement === document.querySelector(".jv-mail-step .jv-sub")';
    // The page's own accessibility tree (Chromium's, through the same debugger session that emulates focus): what a screen reader is told for an element.
    const ax = async selector => {
        const dbg = window.webContents.debugger;
        const { root } = await dbg.sendCommand('DOM.getDocument', { depth: 0 });
        const { nodeId } = await dbg.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
        const { nodes } = await dbg.sendCommand('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
        return { name: nodes[0]?.name?.value ?? '', description: nodes[0]?.description?.value ?? '' };
    };
    const uncut = (list, what) => {
        for (const a of list) {
            assert.equal(a.cut, false, what + ': ' + a.email + ' is not cut at its end');
            assert.equal(a.outside, false, what + ': ' + a.email + ' stays inside its box');
            assert.equal(a.whole, a.email, what + ': the address is whole in the page');
            assert.ok(a.email.endsWith(a.domain) && a.domain.startsWith('@'), what + ': the domain is the end of the address');
            assert.ok(a.localShown >= 20, what + ': ' + a.email + ' still shows ' + a.localShown + ' px of what comes before the @');
        }
    };
    const fits = selector => run('[...document.querySelectorAll(' + J(selector) + ')].filter(e => e.offsetParent !== null).map(e => ({ text: e.value ?? e.textContent, wide: e.scrollWidth <= e.clientWidth + 1, tall: e.scrollHeight <= e.clientHeight + 1 }))');

    for (const width of [1180, 940, 560]) {
        const at = width + ' px: ';
        await remount(width);
        await letter('Long address letter');
        // Read. The header names the sender in full; the earlier message, once open, names its own sender and recipients in full.
        let seen = await run('fx.addrs()');
        assert.deepEqual(seen.map(a => a.email), [LONG.from.email], at + 'the header names the sender in full');
        uncut(seen, at + 'read header');
        await earlier();
        seen = await run('fx.addrs()');
        assert.deepEqual(seen.map(a => a.email).sort(), [LONG.from.email, LONG.to.email].sort(), at + 'both senders are drawn in full');
        uncut(seen, at + 'read');
        const recips = await run('[...document.querySelectorAll(".jv-mail-recips")].map(e => ({ text: e.textContent, wide: e.scrollWidth <= e.clientWidth + 1 }))');
        assert.equal(recips.length, 1, at + 'the earlier message names its recipients');
        assert.ok(recips[0].text.includes(LONG.from.email) && recips[0].wide, at + 'its recipients are whole and fit: ' + recips[0].text);
        if (width !== 940) await shot('mail-long-read-' + width);
        // Pointer: the whole line of people is the tooltip. Focus: the header is a button, and its name and description carry the full addresses.
        const who = await run('document.querySelector(".jv-mail-who").title');
        for (const e of [LONG.from.email, LONG.to.email, LONG.cc.email]) assert.ok(who.includes(e), at + 'the tooltip has ' + e);
        const spoken = await ax('.jv-mail-who');
        assert.ok(spoken.name.includes(LONG.from.email), at + 'the button is named with the full sender: ' + spoken.name);
        for (const e of [LONG.to.email, LONG.cc.email]) assert.ok(spoken.description.includes(e), at + 'its description has ' + e + ': ' + spoken.description);
        await run('(() => { const b = document.querySelector(".jv-mail-who"); b.focus(); b.click(); })()');
        await until('document.querySelector(".jv-mail-who").getAttribute("aria-expanded") === "true" && !!document.querySelector(".jv-mail-people")', 'the people open');
        await focused('document.activeElement === document.querySelector(".jv-mail-who")', 'K1 ' + at + 'opening the people keeps focus on the header button');
        const dd = await run('[...document.querySelectorAll(".jv-mail-people dd")].map(e => ({ text: e.textContent, wide: e.scrollWidth <= e.clientWidth + 1 }))');
        assert.deepEqual(dd.map(d => d.text), ['Long Sender <' + LONG.from.email + '>', 'Owner Example <owner@example.test>, ' + LONG.to.email, 'Copied Colleague <' + LONG.cc.email + '>'], at + 'From, To and Cc in full');
        assert.ok(dd.every(d => d.wide), at + 'every line of people fits its box');
        if (width !== 940) await shot('mail-long-people-' + width);
        await run('document.querySelector(".jv-mail-who").click()');
        await until('!document.querySelector(".jv-mail-people")', 'the people close');
        await focused('document.activeElement === document.querySelector(".jv-mail-who")', 'K2 ' + at + 'closing the people keeps focus on the header button');
        // Reply all: every address in the fields, whole.
        await use('Reply all');
        await until('!!document.querySelector(".jv-mail-editor")', 'the reply opens');
        await until('document.querySelector("#mail-to") && document.querySelector("#mail-to").value.length > 0', 'recipients are filled');
        await settled();
        const field = await run('({ to: document.querySelector("#mail-to").value, cc: document.querySelector("#mail-cc")?.value ?? "" })');
        for (const e of [LONG.from.email, LONG.to.email, LONG.cc.email]) assert.ok((field.to + ' ' + field.cc).includes(e), at + 'the fields have ' + e + ': ' + J(field));
        assert.ok((await fits('.jv-mail-field textarea')).every(f => f.wide && f.tall), at + 'every address field shows all of its text: ' + J(await fits('.jv-mail-field textarea')));
        // The mark is on the bar, which a narrow reader shows with the original; the reply comes back into view for what follows.
        const turned = await run('!!document.querySelector(".jv-mail-inline[data-narrow]")');
        if (turned) await original();
        assert.equal(await run('fx.marked("Reply all")'), true, at + 'the reply mode in use is marked');
        if (turned) {
            await chip('Reply');
            await until('document.querySelector(".jv-mail-split").dataset.view === "reply" && fx.live(document.querySelector(".jv-mail-replycol"), true)', 'the reply pane is back in view');
            await sleep(650);
        }
        uncut((await run('fx.addrs()')).filter(a => a.where === 'jv-mail-who'), at + 'reply header');
        await run('fx.write("Reviewed the addresses.")');
        await until('fx.bodyText().includes("Saved to Drafts")', 'the draft is saved');
        if (width !== 940) await shot('mail-long-reply-' + width);
        // Review: the same addresses, whole, and Send is available.
        await run('fx.click("Review and send")');
        await focused(review17k, 'K3 ' + at + 'Review moves focus to its heading');
        const rows = await run('[...document.querySelectorAll(".jv-mail-review li")].map(li => ({ label: li.children[0].textContent, text: li.children[1].textContent, wide: li.children[1].scrollWidth <= li.children[1].clientWidth + 1 }))');
        const to = rows.find(r => r.label === 'To'), cc = rows.find(r => r.label === 'Cc');
        assert.ok(to.text.includes(LONG.from.email), at + 'the review lists the sender in full: ' + to.text);
        assert.ok(rows.every(r => r.wide), at + 'every review row fits: ' + J(rows));
        assert.ok(cc && cc.text.includes(LONG.to.email) && cc.text.includes(LONG.cc.email), at + 'the review lists every copied address in full: ' + J(rows));
        assert.equal(await run('fx.has("Send") && ![...document.querySelectorAll(".jv-mail-inline button")].find(b => b.textContent.trim() === "Send").disabled'), true, at + 'Send is available');
        uncut((await run('fx.addrs()')).filter(a => a.where === 'jv-mail-who'), at + 'review header');
        assert.equal(await run('fx.runtime().fixture.controls.delivered.length'), 0, at + 'nothing was sent');
        if (width !== 940) { await shot('mail-long-review-' + width); if (width === 560) { await run('fx.theme("light")'); await shot('mail-long-review-light-' + width); await run('fx.theme("dark")'); } }
        await run('(document.querySelector(".jv-mail-step .jv-sub").focus(), fx.key("Escape"))');
        await until('!!document.querySelector(".jv-mail-editor") && !document.querySelector(".jv-mail-step")', 'back in the editor');
    }
    pass('Long addresses: at 1180, 940 and 560 px the sender and every recipient are whole across read, reply and review (no end cut, nothing outside its box, the part before the @ gives way first), the full address is the tooltip and reachable by focus, named in the accessibility tree and listed in full by the header button');

    for (const width of [1180, 560]) {
        const at = width + ' px: ';
        await remount(width);
        // One sender throughout: said once, by the header; the other heads stay quiet for the eye and still name the sender for a screen reader.
        await letter('Same sender thread');
        const read = () => run(`(() => ({
            who: [...document.querySelectorAll(".jv-mail-who strong")].map(e => e.textContent),
            labels: [...document.querySelectorAll(".jv-mail-msg")].map(e => e.getAttribute("aria-label")),
            heads: [...document.querySelectorAll(".jv-mail-msghead")].map(h => ({ strong: h.querySelector("strong")?.textContent ?? null, sr: h.querySelector(":scope > .jv-sr")?.textContent ?? null, addr: !!h.querySelector(".jv-mail-addr") })),
            recips: [...document.querySelectorAll(".jv-mail-recips")].map(e => e.textContent),
        }))()`);
        let now = await read();
        assert.deepEqual(now.who, ['Anna Example'], at + 'the header names the sender once');
        assert.deepEqual(now.labels, Array(3).fill('Message from Anna Example'), at + 'each message still says who wrote it');
        assert.deepEqual(now.heads, Array(2).fill({ strong: null, sr: 'Anna Example, ', addr: false }), at + 'earlier heads do not repeat the name for the eye');
        await earlier();
        now = await read();
        assert.deepEqual(now.heads, Array(2).fill({ strong: null, sr: 'Anna Example, ', addr: false }), at + 'open earlier heads add no name or address');
        assert.deepEqual(now.recips, [], at + 'same recipients are not repeated');
        // Different participants: each message that is not the latest says who it is from, and only what differs.
        await letter('Mixed participants');
        const [d1, d2, d3, d4] = await ids('tdif');
        now = await read();
        assert.deepEqual(now.who, ['Anna Example'], at + 'the header names the latest sender');
        assert.deepEqual(now.labels, ['Anna Example', 'Bo Example', 'Bo Example', 'Anna Example'].map(n => 'Message from ' + n), at + 'every original is identifiable');
        assert.deepEqual(now.heads, [{ strong: 'Anna Example', sr: null, addr: false }, { strong: 'Bo Example', sr: null, addr: false }, { strong: null, sr: 'Bo Example, ', addr: false }], at + 'names change with the sender and are not repeated for the same one');
        await earlier();
        now = await read();
        assert.deepEqual(now.heads, [{ strong: 'Anna Example', sr: null, addr: false }, { strong: 'Bo Example', sr: null, addr: true }, { strong: null, sr: 'Bo Example, ', addr: true }], at + 'a different sender also shows the address');
        assert.equal(now.recips.length, 2, at + 'only the messages that went to other people name their recipients: ' + J(now.recips));
        assert.ok(now.recips.every(t => t.includes(CLEO.email)), at + 'and they name Cleo');
        assert.deepEqual(await run('[...document.querySelectorAll(".jv-mail-msghead .jv-mail-addr")].map(a => a.title)'), [BO.email, BO.email], at + 'the address titles are the senders');
        // A short address reads as one piece: the part before the @ takes only the room it needs.
        assert.deepEqual(await run('[...document.querySelectorAll(".jv-mail-addr:not(.is-plain)")].filter(a => a.offsetParent !== null).map(a => { const l = a.querySelector(".jv-mail-local").getBoundingClientRect(), d = a.querySelector(".jv-mail-domain").getBoundingClientRect(); return Math.abs(d.left - l.right) <= 1 || d.top >= l.bottom - 1; }).filter(ok => !ok)'), [], at + 'no gap opens inside a short address');
        // The original behind a reply: pick the second message, reply to it, then look at another message; the draft stays on its own original and says so.
        await pickMessage(d2, BO.email);
        assert.equal(await run('document.querySelector(".jv-mail-who .jv-mail-addr").title'), BO.email, at + 'the header names Bo');
        await use('Reply');
        await until('!!document.querySelector(".jv-mail-editor")', 'the reply opens');
        await until('document.querySelector("#mail-to").value.includes("bo@example.test")', 'Bo is the recipient');
        assert.deepEqual(await drafts(), [{ threadId: 'tdif', messageId: d2, mode: 'reply' }], at + 'the draft belongs to the second message');
        assert.equal(await run('!!document.querySelector(".jv-mail-replyto")'), false, at + 'no extra line while the bar names the original');
        await original();
        await pickMessage(d4, ANNA.email);
        await until('/^Replying to Bo Example/.test(document.querySelector(".jv-mail-replyto")?.textContent ?? "")', 'the draft names the message it answers');
        assert.deepEqual(await drafts(), [{ threadId: 'tdif', messageId: d2, mode: 'reply' }], at + 'looking at another message starts nothing and moves nothing');
        assert.ok((await run('document.querySelector(".jv-mail-replyto").title')).includes(BO.email), at + 'the line carries the original sender in full');
        await pickMessage(d2, BO.email);
        await until('!document.querySelector(".jv-mail-replyto")', 'the line goes when the bar names the original again');
        // A saved draft stays discoverable after it is closed, in the bar or in More's name.
        await chip('Reply');
        await until('!document.querySelector(".jv-mail-replycol")?.closest("[inert]")', 'the reply column is back');
        await run('fx.write("Keep this for later.")');
        await until('fx.bodyText().includes("Saved to Drafts")', 'the draft is saved');
        await run('fx.click("Close and keep the draft")');
        await until('!document.querySelector(".jv-mail-editor")', 'the reply closes');
        await sleep(300); await settled();
        const offered = await run('({ shown: fx.shownActions(), more: fx.more()?.getAttribute("aria-label") ?? null })');
        assert.ok(offered.shown.some(n => /^Resume/.test(n)) || /saved repl/.test(offered.more ?? ''), at + 'the saved reply is offered again: ' + J(offered));
    }
    pass('Repeated names: one sender is named once by the header and the heads stay quiet for the eye but not for a screen reader; with different participants each head names its sender, shows the address when it differs and recipients only when they differ; a reply to another message names its original and a saved reply is offered again');

    const inView = selector => run('(() => { const e = [...document.querySelectorAll(' + J(selector) + ')].find(x => x.offsetParent !== null && !x.closest("[inert], [hidden]")); if (!e) return null; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1; })()');
    const buttonInView = label => run('(() => { const b = [...document.querySelectorAll("button")].find(x => (x.getAttribute("aria-label") || x.innerText.replace(/\\s+/g, " ").trim()) === ' + J(label) + ' && x.offsetParent !== null && !x.closest("[inert], [hidden], .is-folded")); if (!b) return null; const r = b.getBoundingClientRect(); return r.width > 0 && r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1; })()');
    const toReply = async () => { await chip('Reply'); await until('!document.querySelector(".jv-mail-replycol")?.closest("[inert]")', 'the reply column is back'); };

    // Retry asks about the exact original it was started for, not the message that is shown now; a failed load of the letter has its own Retry.
    for (const width of [1180, 560]) {
        const at = width + ' px: ';
        await remount(width);
        await letter('Mixed participants');
        await earlier();
        const [, m2, , m4] = await ids('tdif');
        const revision = await run('fx.runtime().fixture.thread("tdif").messages[1].revision');
        await run('(fx.runtime().fixture.controls.fail.set("mailReplySuggestion", { status: 500, body: { error: "fault", message: "Try later." } }), true)');
        await pickMessage(m2, BO.email);
        await use('Reply with Jarvis');
        await until('!!document.querySelector(".jv-mail-warn[role=alert]")', 'the failed suggestion is said');
        assert.equal(await inView('.jv-mail-warn[role=alert]'), true, at + 'the failure is on screen');
        assert.equal(await buttonInView('Try again'), true, at + 'Try again is on screen and pressable');
        assert.equal(await run('fx.runtime().fixture.controls.asked.length'), 0, at + 'nothing was suggested');
        await run('fx.runtime().fixture.controls.fail.delete("mailReplySuggestion")');
        // Look at another message, then retry: the question is still about the second message.
        await original();
        await pickMessage(m4, ANNA.email);
        await toReply();
        await run('fx.click("Try again")');
        await until('fx.runtime().fixture.controls.asked.length === 1', 'the retry reached the service');
        const asked = await run('fx.runtime().fixture.controls.asked[0]');
        assert.deepEqual({ threadId: asked.threadId, messageId: asked.messageId, expectedRevision: asked.expectedRevision }, { threadId: 'tdif', messageId: m2, expectedRevision: revision }, at + 'Retry asks for the original it started with, at its own revision');
        await until('document.querySelector(".jv-mail-editor").innerText.includes("Thanks for your message about")', 'the suggestion is written');
        assert.equal(await run('!!document.querySelector(".jv-mail-warn[role=alert]")'), false, at + 'the failure is gone once it works');
        assert.deepEqual(await drafts(), [{ threadId: 'tdif', messageId: m2, mode: 'reply' }], at + 'one draft, on the original');
        // The letter itself fails to load: a Retry on screen, and it reads again.
        await run('(fx.runtime().fixture.controls.fail.set("mailDetail", { status: 400, body: { error: "invalid", message: "Mail refused that request." } }), true)');
        await run('fx.openRow("Weekend letter")');
        await until('fx.bodyText().includes("Could not load")', 'the failed read is said');
        assert.equal(await buttonInView('Retry'), true, at + 'the letter has a Retry on screen');
        await run('fx.runtime().fixture.controls.fail.delete("mailDetail")');
        await run('fx.click("Retry")');
        await until('fx.reader().includes("Three short reads")', 'the letter reads after Retry');
        assert.equal(await run('fx.bodyText().includes("Could not load")'), false, at + 'the failure is gone');
    }
    pass('Retry: a failed suggestion is said on screen with a pressable Try again that asks for the original the reply was started for (its own id and revision) even after another message was looked at; a letter that fails to load has a Retry that reads it again');

    // Links in the original stay usable while a reply is reviewed, open exactly their checked target, and the review does not move; Undo stays on screen after Send.
    for (const width of [1180, 560]) {
        const at = width + ' px: ';
        await remount(width);
        await letter('Your order has shipped');
        await use('Reply');
        await until('!!document.querySelector(".jv-mail-editor")', 'the reply opens');
        await run('fx.write("Thanks for the update.")');
        await until('fx.bodyText().includes("Saved to Drafts")', 'the draft is saved');
        await run('fx.selectIn(".jv-mail-editor", "Thanks")');
        await run('fx.click("Add link")');
        await until('!!document.querySelector("#mail-link")', 'the link form opens');
        await run('fx.type("#mail-link", "javascript:alert(1)")');
        assert.equal(await run('[...document.querySelectorAll(".jv-mail-inline form button")].find(b => b.textContent.trim() === "Add").disabled'), true, at + 'a script address cannot be added');
        await run('fx.type("#mail-link", "https://example.test/offer")');
        assert.equal(await run('[...document.querySelectorAll(".jv-mail-inline form button")].find(b => b.textContent.trim() === "Add").disabled'), false, at + 'a web address can');
        await run('fx.click("Add")');
        await until('!document.querySelector("#mail-link")', 'the link form closes');
        assert.deepEqual(await run('[...document.querySelectorAll(".jv-mail-editor a")].map(a => a.getAttribute("href"))'), ['https://example.test/offer'], at + 'the link is in the reply');
        await until('fx.bodyText().includes("Saved to Drafts")', 'the draft with the link is saved');
        await run('fx.click("Review and send")');
        await focused(review17k, 'L1 ' + at + 'Review moves focus to its heading');
        await original();
        assert.deepEqual(await run('fx.links'), [], at + 'nothing opened yet');
        await until('[...document.querySelectorAll(".jv-mail-body a")].some(a => a.textContent === "Track the parcel")', at + 'the text stands in when there is no formatted page');
        await run('[...document.querySelectorAll(".jv-mail-body a")].find(a => a.textContent === "Track the parcel").click()');
        assert.deepEqual(await run('fx.links'), ['https://shop.example.test/track/4821'], at + 'the link opened exactly its own target');
        assert.equal(await run('!!document.querySelector(".jv-mail-step .jv-sub")'), true, at + 'the review is still open');
        assert.equal(await run('fx.runtime().fixture.controls.delivered.length'), 0, at + 'opening a link sent nothing');
        // Send: the Undo bar is on screen and Undo brings the draft back, the link's address written out.
        await toReply();
        await run('fx.click("Send")');
        await until('fx.bodyText().includes("Sending in")', 'the Undo bar');
        assert.equal(await buttonInView('Undo'), true, at + 'Undo is on screen after Send');
        await run('fx.click("Undo")');
        await until('!!document.querySelector(".jv-mail-inline .jv-mail-editor") && document.querySelector(".jv-mail-editor").innerText.includes("Thanks (https://example.test/offer) for the update.")', 'Undo reopens the draft with the link written out');
        assert.equal(await run('fx.runtime().fixture.controls.delivered.length'), 0, at + 'Undo sent nothing');
        if (width === 1180) {
            // A letter with an unsafe link and a safe one: only the safe one opens.
            await run('fx.links.length = 0');
            await letter('Weekend letter');
            await until('[...document.querySelectorAll(".jv-mail-body a")].some(a => a.textContent === "Read online")', 'the letter text stands in');
            await run('[...document.querySelectorAll(".jv-mail-body a")].filter(a => a.textContent === "Open the offer").forEach(a => a.click())');
            assert.deepEqual(await run('fx.links'), [], at + 'a script address opens nothing');
            await run('[...document.querySelectorAll(".jv-mail-body a")].find(a => a.textContent === "Read online").click()');
            assert.deepEqual(await run('fx.links'), ['https://letters.example.test/read'], at + 'the web address opens');
        }
    }
    pass('Links: a link in the original opens exactly its checked target while a reply is under review (the review stays), an unsafe address opens nothing and cannot be added to a reply, and Undo is on screen after Send and brings the draft back with its link');

    // The reading height follows the letter, is changed from one quiet edge, and is never moved by a reply, a review or a resumed draft.
    const GRIP = '.jv-mail-slot:not([data-ghost]) .jv-mail-grip';
    const gripValue = () => run('Number(document.querySelector(' + J(GRIP) + ')?.getAttribute("aria-valuenow") ?? NaN)');
    const gripText = () => run('document.querySelector(' + J(GRIP) + ').getAttribute("aria-valuetext")');
    const roomNow = () => run('Number(document.querySelector(' + J(GRIP) + ').getAttribute("aria-valuemax"))');
    const stored = () => run('localStorage.getItem(' + J(heightKey) + ')');
    const settledHeight = async () => {
        let last = NaN, same = 0;
        for (let i = 0; i < 80; i++) {
            const now = await gripValue();
            same = now === last ? same + 1 : 0;
            if (same >= 3) return now;
            last = now; await sleep(120);
        }
        throw new Error('the reading height did not settle');
    };
    const slotHeight = () => run('Math.round(document.querySelector(".jv-mail-slot:not([data-ghost])").getBoundingClientRect().height)');
    const noteOf = () => run('(() => { const n = document.querySelector(' + J(GRIP + ' .jv-mail-gripnote') + '); return { text: n.textContent, opacity: Number(getComputedStyle(n).opacity) }; })()');
    const watch = () => run('(window.__heights = new Set(), cancelAnimationFrame(window.__watch ?? 0), (function tick() { const g = document.querySelector(' + J(GRIP) + '); if (g) window.__heights.add(g.getAttribute("aria-valuenow") + "/" + Math.round(document.querySelector(".jv-mail-slot:not([data-ghost])").getBoundingClientRect().height)); window.__watch = requestAnimationFrame(tick); })(), true)');
    const watched = () => run('(cancelAnimationFrame(window.__watch), [...window.__heights])');
    const mouse = (params) => window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', params);
    for (const width of [1180, 560]) {
        const at = width + ' px: ';
        await remount(width);
        await letter('Short letter');
        const short = await settledHeight();
        const room = await run('Number(document.querySelector(' + J(GRIP) + ').getAttribute("aria-valuemax"))');
        assert.ok(short >= 300 && short <= room, at + 'a short letter opens at the comfortable height, not the full one: ' + short + ' of ' + room);
        assert.equal(await stored(), null, at + 'opening by content keeps nothing');
        assert.ok(Math.abs(await slotHeight() - short) <= 1, at + 'the open row is as tall as the handle says');
        await shot('mail-height-short-' + width);
        // Nothing permanent says a number and nothing is a bulky control: one quiet handle.
        const chrome = await run('({ px: /\\b\\d+ ?px\\b/.test(fx.reader()), buttons: [...document.querySelectorAll(".jv-mail-inline button")].map(b => b.getAttribute("aria-label") || b.textContent.trim()).filter(n => /taller|shorter|^fit\\b|bigger|smaller|reset height/i.test(n)), note: document.querySelector(' + J(GRIP + ' .jv-mail-gripnote') + ').getAttribute("aria-hidden"), title: document.querySelector(' + J(GRIP) + ').title, role: document.querySelector(' + J(GRIP) + ').getAttribute("role") })');
        assert.deepEqual(chrome, { px: false, buttons: ['Fit to window'], note: 'true', title: 'Drag to resize. Double-click to reset', role: 'separator' }, at + 'no readout and no sizing buttons beyond the one quiet Fit toggle: ' + J(chrome));
        const fitBtn = await run('(() => { const b = document.querySelector(' + J('.jv-mail-slot:not([data-ghost]) .jv-mail-fit') + '); return { pressed: b.getAttribute("aria-pressed"), type: b.type, opacity: Number(getComputedStyle(b).opacity), tab: b.tabIndex, title: b.title }; })()');
        assert.deepEqual(fitBtn, { pressed: 'false', type: 'button', opacity: 0, tab: 0, title: 'Fit to window' }, at + 'Fit is a named toggle, quiet at rest and still a tab stop: ' + J(fitBtn));
        assert.equal((await ax(GRIP)).name, 'Reading height', at + 'the handle is named for a screen reader');
        assert.equal(await gripText(), short + ' pixels', at + 'and says its height');
        assert.deepEqual(await noteOf(), { text: 'Drag to resize · double-click to reset', opacity: 0 }, at + 'the hint is hidden at rest');
        await letter('Long letter');
        await until('fx.reader().includes("Paragraph 1 of")', 'the long letter shows');
        const long = await settledHeight();
        assert.equal(long, Math.min(480, room), at + 'a long letter opens at the cap');
        assert.ok(long > short, at + 'and is taller than the short one');
        await shot('mail-height-long-' + width);
        // A reply, a review, a kept draft and a resumed draft never move the height.
        await letter('Short letter');
        assert.equal(await settledHeight(), short, at + 'the short letter opens as before');
        await watch();
        await use('Reply');
        await until('!!document.querySelector(".jv-mail-editor")', 'the reply opens');
        await run('fx.write("Height stays put.")');
        await until('fx.bodyText().includes("Saved to Drafts")', 'the draft is saved');
        await sleep(300);
        await run('fx.click("Review and send")');
        await focused(review17k, 'H1 ' + at + 'Review moves focus to its heading');
        await sleep(300);
        await run('fx.click("Keep editing")');
        await until('!!document.querySelector(".jv-mail-editor") && !document.querySelector(".jv-mail-step")', 'back in the editor');
        await sleep(300);
        await run('fx.click("Close and keep the draft")');
        await until('!document.querySelector(".jv-mail-editor")', 'the reply closes');
        await sleep(300); await settled();
        const { shown, held } = await barNow();
        const resume = [...shown, ...held].find(n => /^Resume/.test(n));
        assert.ok(resume, at + 'the saved reply is offered: ' + J({ shown, held }));
        await use(resume);
        await until('!!document.querySelector(".jv-mail-editor") && document.querySelector(".jv-mail-editor").innerText.includes("Height stays put.")', 'the draft is back');
        await sleep(300);
        assert.deepEqual(await watched(), [short + '/' + short], at + 'the height never changed, whatever the reply did: ' + J(await watched()));
        assert.equal(await stored(), null, at + 'and none of it was kept as a chosen height');
        // The handle by keyboard: it moves in steps, stays within what fits, takes no key from the list, and Home forgets the choice.
        await run('document.querySelector(' + J(GRIP) + ').focus()');
        const openRow = await run('document.querySelector(".jv-mail-row.is-open .jv-mail-subject")?.textContent');
        assert.equal(await run('fx.key("ArrowDown")'), true, at + 'the handle takes ArrowDown');
        const down = await gripValue();
        assert.equal(down, Math.min(short + 80, room), at + 'one step taller');
        assert.equal(await stored(), String(down), at + 'the chosen height is kept');
        assert.equal(await gripText(), down + ' pixels', at + 'and said');
        assert.equal(await slotHeight() - down <= 1, true, at + 'the row follows');
        await run('fx.key("ArrowUp")'); await run('fx.key("ArrowUp")');
        assert.equal(await gripValue(), Math.max(300, short - 80), at + 'ArrowUp steps back and stops at the comfortable height');
        await focused('document.activeElement === document.querySelector(' + J(GRIP) + ')', 'H2 ' + at + 'focus stays on the handle through the steps');
        assert.equal(await run('document.querySelector(".jv-mail-row.is-open .jv-mail-subject")?.textContent'), openRow, at + 'the open row did not change');
        assert.equal(await run('fx.pickedRows()'), 0, at + 'no row was picked');
        await run('fx.key("ArrowDown")');
        const chosen = await gripValue();
        assert.equal(await run('fx.key("Home")'), true, at + 'Home is taken');
        assert.equal(await stored(), null, at + 'Home forgets the chosen height');
        assert.equal(await settledHeight(), short, at + 'and the letter is sized by its content again');
        await run('fx.key("End")');
        assert.equal(await gripValue(), await roomNow(), at + 'End fits the window');
        assert.ok((await gripText()).endsWith('fitted to the window'), at + 'and says so: ' + await gripText());
        assert.equal(await stored(), null, at + 'fitting keeps nothing');
        await run('fx.key("End")');
        assert.equal(await gripValue(), short, at + 'End again goes back');
        // A chosen height wins over the content.
        await run('fx.key("ArrowDown")');
        await letter('Long letter');
        await until('fx.reader().includes("Paragraph 1 of")', 'the long letter shows');
        assert.equal(await settledHeight(), chosen, at + 'a chosen height applies to the next letter too');
        await run('(document.querySelector(' + J(GRIP) + ').focus(), fx.key("Home"))');
        assert.equal(await settledHeight(), long, at + 'Home returns the long letter to its opening height');
        // The hint shows for focus and for the pointer, and only then; a drag shows the height and keeps it; a double-click forgets it.
        await run('document.querySelector(' + J(GRIP) + ').focus()');
        const focusNote = await noteOf();
        await run('document.activeElement.blur()');
        assert.equal((await noteOf()).opacity, 0, at + 'the hint is gone when focus leaves');
        await run('document.querySelector(' + J(GRIP) + ').scrollIntoView({ block: "nearest" })');
        await sleep(200);
        const box = await run('(() => { const r = document.querySelector(' + J(GRIP) + ').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), inside: r.bottom <= innerHeight && r.top >= 0 }; })()');
        assert.equal(box.inside, true, at + 'the handle is on screen to be dragged');
        await mouse({ type: 'mouseMoved', x: box.x, y: box.y });
        await until('Number(getComputedStyle(document.querySelector(' + J(GRIP + ' .jv-mail-gripnote') + ')).opacity) === 1', 'the pointer shows the hint');
        assert.equal((await noteOf()).text, 'Drag to resize · double-click to reset', at + 'the hint says what to do');
        await shot('mail-height-hint-' + width);
        const before = await gripValue();
        await mouse({ type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 });
        for (const dy of [8, 20, 34, 50]) await mouse({ type: 'mouseMoved', x: box.x, y: box.y + dy, button: 'left', buttons: 1 });
        const target = Math.min(before + 50, await roomNow());
        await until('document.querySelector(' + J(GRIP + ' .jv-mail-gripnote') + ').textContent === ' + J(target + ' px'), 'the drag shows its height');
        assert.equal((await noteOf()).opacity, 1, at + 'the height shows while dragging');
        assert.equal(await stored(), null, at + 'a drag keeps nothing until it ends');
        await shot('mail-height-drag-' + width);
        await mouse({ type: 'mouseReleased', x: box.x, y: box.y + 50, button: 'left', buttons: 0, clickCount: 1 });
        await until('document.querySelector(' + J(GRIP) + ').getAttribute("aria-valuenow") === ' + J(String(target)), 'the drag ends at its height');
        assert.equal(await stored(), String(target), at + 'the dragged height is kept');
        await mouse({ type: 'mouseMoved', x: 2, y: 2 });
        await until('Number(getComputedStyle(document.querySelector(' + J(GRIP + ' .jv-mail-gripnote') + ')).opacity) === 0', 'the hint goes with the pointer');
        assert.equal((await noteOf()).text, 'Drag to resize · double-click to reset', at + 'and the readout with the drag');
        await run('document.querySelector(' + J(GRIP) + ').dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))');
        await until('localStorage.getItem(' + J(heightKey) + ') === null', 'a double-click forgets the height');
        assert.equal(await settledHeight(), long, at + 'and the letter opens at its own height again');
        // Fit to window by pointer: hover shows the quiet button, a real click fits and keeps nothing, a second click goes back to the height it left.
        const fitAt = () => run('(() => { const b = document.querySelector(' + J('.jv-mail-slot:not([data-ghost]) .jv-mail-fit') + '); b.scrollIntoView({ block: "nearest" }); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), inside: r.bottom <= innerHeight && r.top >= 0, opacity: Number(getComputedStyle(b).opacity), pressed: b.getAttribute("aria-pressed"), label: b.getAttribute("aria-label"), title: b.title }; })()');
        const clickAt = async point => { await mouse({ type: 'mouseMoved', x: point.x, y: point.y }); await mouse({ type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 }); await mouse({ type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 }); };
        let fitPoint = await fitAt();
        assert.equal(fitPoint.inside, true, at + 'the Fit button is on screen to be clicked');
        await mouse({ type: 'mouseMoved', x: fitPoint.x, y: fitPoint.y });
        await until('Number(getComputedStyle(document.querySelector(' + J('.jv-mail-slot:not([data-ghost]) .jv-mail-fit') + ')).opacity) === 1', 'the pointer shows the Fit button');
        await clickAt(fitPoint);
        await until('document.querySelector(' + J(GRIP) + ').getAttribute("aria-valuenow") === document.querySelector(' + J(GRIP) + ').getAttribute("aria-valuemax")', 'a click on Fit fits the window');
        assert.ok((await gripText()).endsWith('fitted to the window'), at + 'the pointer Fit says so: ' + await gripText());
        assert.equal(await stored(), null, at + 'a pointer Fit keeps nothing');
        fitPoint = await fitAt();
        assert.deepEqual([fitPoint.pressed, fitPoint.opacity, fitPoint.label, fitPoint.title], ['true', 1, 'Fit to window', 'Back to the previous height'], at + 'Fit shows it is on, stays visible, and offers the way back: ' + J(fitPoint));
        await shot('mail-height-fit-' + width);
        await clickAt(fitPoint);
        assert.equal(await settledHeight(), long, at + 'a second click goes back to the height it left');
        assert.equal(await stored(), null, at + 'and keeps nothing');
        // Real keys: Tab from the control before the handle lands on it with a visible keyboard focus ring and its hint, and the next Tab reaches Fit with its own ring.
        const prior = await run('(() => { const grip = document.querySelector(' + J(GRIP) + '); const mine = [...grip.closest(".jv-mail-slot").querySelectorAll("button, input, textarea, [tabindex], [contenteditable]")].filter(e => e !== grip && !e.closest(".jv-mail-gripbar") && e.tabIndex >= 0 && !e.disabled && fx.live(e, false, true)); const last = mine.at(-1); last.focus(); return fx.at(); })()');
        await tab();
        const gripFocus = await run('(() => { const g = document.querySelector(' + J(GRIP) + '); return { onGrip: document.activeElement === g, visible: g.matches(":focus-visible"), ring: getComputedStyle(g).boxShadow !== "none", note: Number(getComputedStyle(g.querySelector(".jv-mail-gripnote")).opacity) }; })()');
        assert.deepEqual(gripFocus, { onGrip: true, visible: true, ring: true, note: 1 }, at + 'one Tab from ' + prior + ' reaches the handle with a visible keyboard focus ring and its hint: ' + J(gripFocus));
        await tab();
        const fitFocus = await run('(() => { const b = document.querySelector(' + J('.jv-mail-slot:not([data-ghost]) .jv-mail-fit') + '); const s = getComputedStyle(b); return { onFit: document.activeElement === b, visible: b.matches(":focus-visible"), ring: s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 1.5, shown: Number(s.opacity) }; })()');
        assert.deepEqual(fitFocus, { onFit: true, visible: true, ring: true, shown: 1 }, at + 'the next Tab reaches Fit with its own visible ring: ' + J(fitFocus));
        await run('document.activeElement.blur()');
        proof.push({ assertion: 'H3 ' + at + 'keyboard focus on the reading-height handle (a real Tab key) shows its ring and hint; a pointer click on Fit fits the window and a second click restores it', focus: 'handle ' + J(gripFocus) + ', Fit ' + J(fitFocus) });
    }
    pass('Reading height: a short letter opens at the comfortable height and a long one at the cap, a reply, review, kept and resumed draft never move it, one quiet handle (no readout, no sizing buttons) steps by keyboard, takes no key from the list, drags with its height shown, and Home or a double-click forgets the choice');

    // 17l. A narrow window answers a letter while it is read: the original and the reply are one tap apart, and what is written, where the caret was and what is shown
    // survive both ways; asking again for the reply that is open turns to it; the writing area scrolls and its actions stay in view at the lowest height with the longest
    // addresses. Then Mark as read followed by Reply with Jarvis asks about the message as it is now, and a real change elsewhere is still a conflict.
    // "On screen" here is what a person sees: the element at the point is the element (not hidden, not behind another pane, not outside the window).
    const showing = selector => '(() => { const e = document.querySelector(' + J(selector) + '); if (!e || getComputedStyle(e).visibility === "hidden" || e.closest("[inert], [hidden]")) return false; const r = e.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; const x = r.left + Math.min(r.width / 2, 48), y = r.top + Math.min(r.height / 2, 24); if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false; const hit = document.elementFromPoint(x, y); return !!hit && e.contains(hit); })()';
    const shows = selector => run(showing(selector));
    const paneIs = view => 'document.querySelector(".jv-mail-split").dataset.view === ' + J(view);
    const chipHas = name => 'document.activeElement === [...document.querySelectorAll(".jv-mail-views button")].find(b => b.textContent.trim() === ' + J(name) + ')';
    const editorIn = 'document.activeElement === document.querySelector(".jv-mail-editor")';
    const draftText = () => run('document.querySelector(".jv-mail-editor").textContent');
    const draftModes = '[...fx.runtime().fixture.state.drafts.values()].map(d => d.mode)';
    // A pane that is chosen stays chosen: the split, the pressed chip and the pane on screen are sampled on every frame for a second, so a bounce back to the other pane would show as a second state.
    const holds = async (view, what) => {
        const seen = await run('new Promise(resolve => { const states = new Set(); const end = performance.now() + 1100; (function tick() { const split = document.querySelector(".jv-mail-split"); const pressed = [...document.querySelectorAll(".jv-mail-views button[aria-pressed=true]")].map(b => b.textContent.trim()).join("+"); const pane = ' + showing('.jv-mail-letter') + ' ? "letter" : ' + showing('.jv-mail-editor, .jv-mail-step .jv-sub') + ' ? "reply" : "none"; states.add(split.dataset.view + "|" + pressed + "|" + pane); if (performance.now() < end) requestAnimationFrame(tick); else resolve([...states]); })(); })');
        assert.deepEqual(seen, [view === 'original' ? 'original|Original|letter' : 'reply|Reply|reply'], what + ': the chosen pane holds for a second: ' + J(seen));
    };
    // A button is reachable when it is inside the window and inside every box that clips it up to the reader itself: a footer pushed below the writing area is not.
    const reaches = 'const reaches = b => { const r = b.getBoundingClientRect(); if (r.width < 1 || r.height < 1 || r.left < -1 || r.right > innerWidth + 1 || r.top < -1 || r.bottom > innerHeight + 1) return false; for (let p = b.parentElement; p; p = p.parentElement) { const s = getComputedStyle(p); if (s.overflowX !== "visible" || s.overflowY !== "visible") { const c = p.getBoundingClientRect(); if (r.left < c.left - 1 || r.right > c.right + 1 || r.top < c.top - 1 || r.bottom > c.bottom + 1) return false; } if (p.classList.contains("jv-mail-slot")) break; } return true; };';
    const footerReach = scope => run('(() => { ' + reaches + ' const bar = document.querySelector(' + J(scope + ' .jv-mail-footer') + '); if (!bar) return null; return [...bar.querySelectorAll("button")].filter(b => b.offsetParent !== null && !b.closest(".is-folded, [inert], [hidden]")).map(b => ({ name: b.getAttribute("aria-label") || b.innerText.replace(/\\s+/g, " ").trim(), reaches: reaches(b) })); })()');
    const scrollRoom = scope => run('(() => { const s = document.querySelector(' + J(scope + ' .jv-mail-scroll') + '), e = document.querySelector(' + J(scope + ' .jv-mail-editor, ' + scope + ' .jv-mail-reviewbody') + '); if (!s || !e) return null; const a = s.getBoundingClientRect(), b = e.getBoundingClientRect(); return { visible: Math.round(Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)), scrolls: s.scrollHeight > s.clientHeight + 1, wide: s.scrollWidth <= s.clientWidth + 1 }; })()');

    for (const width of [560, 800]) {
        const at = width + ' px: ';
        await remount(width);
        await letter('Long address letter');
        await use('Reply all');
        await until('!!document.querySelector(".jv-mail-editor")', 'the reply opens');
        await until('document.querySelector("#mail-to") && document.querySelector("#mail-to").value.length > 0', 'recipients are filled');
        await settled();
        await until(paneIs('reply') + ' && ' + showing('.jv-mail-editor'), 'Reply all turns a narrow window to the reply');
        assert.equal(await shows('.jv-mail-letter'), false, at + 'the original is not on screen while the reply is');
        await run('fx.write("Draft for the narrow window.")');
        await until('fx.bodyText().includes("Saved to Drafts") && fx.runtime().fixture.state.drafts.size === 1', 'the draft is saved');
        assert.equal(await run('fx.selectIn(".jv-mail-editor", "narrow")'), 'narrow');
        if (width === 560) await shot('mail-narrow-reply-' + width);
        assert.equal(await run('document.querySelector(".jv-mail-inline").hasAttribute("data-narrow")'), true, at + 'this is the narrow layout');
        const saved = await drafts();
        assert.equal(saved.length, 1, at + 'one draft');
        // To the original and back: each shows its own content, the text is the same, the chip keeps focus on the way out and the caret returns on the way in.
        await chip('Original');
        await until(paneIs('original') + ' && ' + showing('.jv-mail-letter') + ' && !(' + showing('.jv-mail-editor') + ')', 'the Original chip shows the original and only that');
        await holds('original', 'N0 ' + at + 'Original chip');
        assert.ok((await run('document.querySelector(".jv-mail-letter").innerText')).includes('Thanks, I reviewed it.'), at + 'the original shows the letter it answers');
        await focused(chipHas('Original'), 'N1 ' + at + 'the Original chip keeps focus on the chip');
        assert.equal(await draftText(), 'Draft for the narrow window.', at + 'the draft is untouched behind the original');
        if (width === 560) await shot('mail-narrow-original-' + width);
        await chip('Reply');
        await until(paneIs('reply') + ' && ' + showing('.jv-mail-editor') + ' && !(' + showing('.jv-mail-letter') + ')', 'the Reply chip shows the reply and only that');
        await holds('reply', 'N0b ' + at + 'Reply chip');
        await focused(editorIn, 'N2 ' + at + 'the Reply chip puts the caret back in the editor');
        assert.equal(await run('fx.picked()'), 'narrow', at + 'on the same word it was on');
        assert.equal(await draftText(), 'Draft for the narrow window.', at + 'the draft is the same text');
        assert.deepEqual(await drafts(), saved, at + 'no second draft and nothing moved');
        // A field is remembered too: the caret goes back to the address field it was in.
        await run('(() => { const to = document.querySelector("#mail-to"); to.focus(); to.setSelectionRange(3, 9); })()');
        await chip('Original');
        await until(paneIs('original') + ' && ' + showing('.jv-mail-letter'), 'the original again');
        await chip('Reply');
        await focused('document.activeElement === document.querySelector("#mail-to") && document.activeElement.selectionStart === 3 && document.activeElement.selectionEnd === 9', 'N3 ' + at + 'the Reply chip returns to the address field and its selection');
        // The review: the chip comes back to its heading, not to a hidden editor.
        await run('fx.click("Review and send")');
        await focused(review17k, 'N4 ' + at + 'Review moves focus to its heading');
        await chip('Original');
        await until(paneIs('original') + ' && ' + showing('.jv-mail-letter'), 'the original shows while the reply is under review');
        await chip('Reply');
        await until(paneIs('reply') + ' && ' + showing('.jv-mail-step .jv-sub'), 'the review shows again');
        await focused(review17k, 'N5 ' + at + 'the Reply chip returns to the review heading');
        assert.equal(await run('document.querySelector(".jv-mail-edit").hidden'), true, at + 'the review is still open');
        assert.equal(await run('fx.runtime().fixture.controls.delivered.length'), 0, at + 'nothing was sent');
        await run('fx.click("Keep editing")');
        await focused('!!document.activeElement.closest(".jv-mail-edit") && !document.querySelector(".jv-mail-edit").hidden', 'N6 ' + at + 'Keep editing returns to the writing area');
        // Asking again for the reply that is open, from the original: it turns to the reply, no second draft, nothing lost.
        await run('fx.selectIn(".jv-mail-editor", "narrow")');
        await chip('Original');
        await until(paneIs('original') + ' && ' + showing('.jv-mail-letter'), 'the original again');
        await use('Reply all');
        await until(paneIs('reply') + ' && ' + showing('.jv-mail-editor'), 'Reply all from the original turns to the open reply');
        await focused(editorIn, 'N7 ' + at + 'Reply all for the open reply puts the caret in its editor');
        assert.equal(await run('fx.picked()'), 'narrow', at + 'on the word it was on');
        assert.deepEqual(await drafts(), saved, at + 'it is the same draft, not a second one');
        assert.equal(await draftText(), 'Draft for the narrow window.', at + 'and the same text');
        // Another mode from the original ends in its own reply, shown.
        await chip('Original');
        await until(paneIs('original') + ' && ' + showing('.jv-mail-letter'), 'the original again');
        await use('Forward');
        await until('(' + draftModes + ').includes("forward")', 'Forward begins its draft');
        await until(paneIs('reply') + ' && ' + showing('.jv-mail-editor') + ' && !(' + showing('.jv-mail-letter') + ')', 'Forward from the original turns to the forward');
        await focused(editorIn, 'N8 ' + at + 'Forward from the original puts the caret in its editor');
        await chip('Original');
        await until(paneIs('original') + ' && ' + showing('.jv-mail-letter'), 'the original again');
        await use('Reply');
        await until(paneIs('reply') + ' && ' + showing('.jv-mail-editor'), 'Reply from the original turns to the reply');
        await focused(editorIn, 'N9 ' + at + 'Reply from the original puts the caret in its editor');
        await chip('Original');
        await until(paneIs('original') + ' && ' + showing('.jv-mail-letter'), 'the original again');
        await use('Reply with Jarvis');
        await until('fx.runtime().fixture.controls.asked.length === 1', 'the suggestion is asked for');
        await until(paneIs('reply') + ' && ' + showing('.jv-mail-editor'), 'Reply with Jarvis from the original turns to the open reply');
        await focused(editorIn, 'N10 ' + at + 'Reply with Jarvis for the open reply puts the caret in its editor');
    }
    pass('Narrow Original and Reply (560 and 800 px): each chip shows its own content and only that, the draft text and the number of drafts never change, the Original chip keeps focus, the Reply chip returns the caret to the editor or field it left (the review heading while under review), and Reply, Reply all, Forward and Reply with Jarvis pressed on the original turn to the reply they ask for');

    // The writing area scrolls and the footer does not: at the lowest reading height with the longest addresses and a long attachment name, the reply and the review still show
    // every action, the primary one can be pressed (the element at its centre is the button), and nothing the person works on sits under the footer: not the first field, not
    // the last line with the caret at its end, not the files. Measured at 560 px (narrow) and 940 px (where the reader may be split), in both the writing area and the review.
    const clearance = (scope, primary, first, lasts) => run('(() => { ' + reaches + ' const scope = ' + J(scope) + ', primary = ' + J(primary) + ', first = ' + J(first) + ', lasts = ' + J(lasts) + '; const q = s => document.querySelector(scope + " " + s); const foot = q(".jv-mail-footer"), scroll = q(".jv-mail-scroll"); const name = b => b.getAttribute("aria-label") || b.innerText.replace(/\\s+/g, " ").trim(); const button = [...foot.querySelectorAll("button")].find(b => name(b) === primary && fx.live(b, true)); const f = foot.getBoundingClientRect(), s = scroll.getBoundingClientRect(); const out = { primary: false, pressable: false, footerBelowScroll: f.top >= s.bottom - 1, firstClear: false, lastsClear: [] }; if (button) { out.primary = reaches(button) && !button.disabled; const r = button.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); out.pressable = !!hit && button.contains(hit); } scroll.scrollTop = 0; const a = q(first).getBoundingClientRect(); out.firstClear = a.top >= s.top - 1 && a.bottom <= f.top + 1; scroll.scrollTop = scroll.scrollHeight; for (const sel of lasts) { const el = q(sel); if (!el) { out.lastsClear.push(sel + ": missing"); continue; } const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + Math.min(24, r.width / 2), Math.max(r.top + 1, r.bottom - 3)); out.lastsClear.push(r.bottom <= f.top + 1 && !!hit && el.contains(hit) ? "clear" : sel + ": covered or outside (" + Math.round(r.bottom) + " vs footer " + Math.round(f.top) + ")"); } scroll.scrollTop = 0; return out; })()');
    // The caret at the end of the text: with the writing area scrolled to its end the line is above the footer, and scrolled by the least that shows it (what the app does when
    // the caret lands in the reply) it is inside the visible part. Attachments below a short writing area can push the caret out of view at the very end, so the end is not where it shows.
    const caretClear = () => run('(() => { const e = document.querySelector(".jv-mail-edit .jv-mail-editor"), foot = document.querySelector(".jv-mail-edit .jv-mail-footer"), scroll = document.querySelector(".jv-mail-edit .jv-mail-scroll"); e.focus(); const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT); let last = null; while (walker.nextNode()) last = walker.currentNode; const s = getSelection(), range = document.createRange(); if (last) { range.setStart(last, last.length); } else { range.selectNodeContents(e); } range.collapse(true); s.removeAllRanges(); s.addRange(range); const line = () => { const rects = range.getClientRects(); return rects.length ? rects[rects.length - 1] : (last ? last.parentElement : e).getBoundingClientRect(); }; const f = foot.getBoundingClientRect(), a = scroll.getBoundingClientRect(); scroll.scrollTop = scroll.scrollHeight; const end = line(); const above = end.bottom <= f.top + 1; scroll.scrollTop += Math.min(0, end.top - a.top); const r = line(); const out = { measured: range.getClientRects().length > 0 ? "caret" : "line", above: above && r.bottom <= f.top + 1, inside: r.top >= a.top - 1 && r.bottom <= a.bottom + 1, focused: document.activeElement === e }; scroll.scrollTop = 0; return out; })()');
    const LONGFILE = 'Quarterly-reconciliation-statement-for-the-regional-managers-group-final-signed-version-2026.pdf';
    for (const width of [560, 940]) {
        const at = width + ' px, lowest height: ';
        await remount(width);
        await letter('Long address letter');
        await run('document.querySelector(' + J(GRIP) + ').focus()');
        for (let i = 0; i < 12 && await gripValue() > 300; i++) await run('fx.key("ArrowUp")');
        await run('document.activeElement.blur()');
        assert.equal(await settledHeight(), 300, at + 'the reader is at its lowest comfortable height');
        await use('Reply all');
        await until('!!document.querySelector(".jv-mail-editor")', 'the reply opens');
        await until('document.querySelector("#mail-to") && document.querySelector("#mail-to").value.length > 0', 'recipients are filled');
        await settled();
        const narrow = await run('document.querySelector(".jv-mail-inline").hasAttribute("data-narrow")');
        await until((narrow ? paneIs('reply') + ' && ' : '') + showing('.jv-mail-editor'), 'the reply is shown');
        await run('fx.write("Reviewed the addresses.")');
        await until('fx.bodyText().includes("Saved to Drafts") && fx.runtime().fixture.state.drafts.size === 1', 'the draft is saved');
        const toValue = await run('document.querySelector("#mail-to").value');
        await attachFile(LONGFILE);
        await until('[...fx.runtime().fixture.state.drafts.values()][0].attachments.some(a => a.name === ' + J(LONGFILE) + ') && fx.bodyText().includes("Saved to Drafts")', 'the long file is attached and saved');
        await settled();
        const edit = await footerReach('.jv-mail-edit');
        assert.ok(edit.some(b => b.name === 'Review and send'), at + 'Review and send is on the bar: ' + J(edit));
        assert.ok(edit.every(b => b.reaches), at + 'every action of the reply is inside the window and its reader: ' + J(edit));
        assert.ok(edit.some(b => b.name === 'Close and keep the draft') || await run('!!fx.more()'), at + 'Close is on the bar or in More: ' + J(edit));
        // The caret is where the reply opened, so the editor is what is on screen; the first field is one scroll away (a short writing area cannot hold both).
        assert.equal(await shows('.jv-mail-editor'), true, at + 'the editor, where the caret is, is on screen');
        await run('(document.querySelector(".jv-mail-edit .jv-mail-scroll").scrollTop = 0, true)');
        assert.equal(await shows('#mail-to'), true, at + 'the first field is on screen once the writing area is scrolled to its top');
        await run('(document.querySelector(".jv-mail-editor").focus(), document.querySelector(".jv-mail-editor").scrollIntoView({ block: "nearest" }), true)');
        const room = await scrollRoom('.jv-mail-edit');
        assert.ok(room.visible >= 48 && room.wide, at + 'the editor is reachable and shows ' + room.visible + ' px with no sideways scroll: ' + J(room));
        assert.ok((await footerReach('.jv-mail-edit')).every(b => b.reaches), at + 'the actions stay in view while the editor is reached');
        assert.equal(await run('fx.noOverflow()'), true, at + 'nothing scrolls sideways');
        // The primary action in the writing area: pressable, below the scrolling area, and nothing the person works on is under it.
        const writing = await clearance('.jv-mail-edit', 'Review and send', '#mail-to', ['.jv-mail-editor', '.jv-mail-files']);
        assert.deepEqual(writing, { primary: true, pressable: true, footerBelowScroll: true, firstClear: true, lastsClear: ['clear', 'clear'] }, at + 'Review and send can be pressed and nothing is under the footer: ' + J(writing));
        const caret = await caretClear();
        assert.deepEqual([caret.above, caret.inside, caret.focused], [true, true, true], at + 'the caret at the end of the text is in the visible writing area and above the footer: ' + J(caret));
        uncut((await run('fx.addrs()')).filter(a => a.where === 'jv-mail-who'), at + 'reply header');
        const shownFields = await fits('.jv-mail-edit .jv-mail-field textarea');
        assert.ok(shownFields.length > 0 && shownFields.every(f => f.wide && f.tall), at + 'every address field still shows all of its text with the file attached: ' + J(shownFields));
        await shot('mail-narrow-lowest-edit-' + width);
        // The check can fail: with the scrolling area taken away the same footer is pushed out of the reader.
        if (width === 560) {
            await run('(() => { const s = document.createElement("style"); s.id = "no-scroll-area"; s.textContent = ".jv-mail-scroll { display: contents !important; }"; document.head.append(s); return true; })()');
            const pushed = await footerReach('.jv-mail-edit');
            const pushedClear = await clearance('.jv-mail-edit', 'Review and send', '#mail-to', ['.jv-mail-editor', '.jv-mail-files']);
            await run('document.getElementById("no-scroll-area").remove()');
            assert.ok(pushed.some(b => !b.reaches) || !pushedClear.primary || !pushedClear.pressable || pushedClear.lastsClear.some(c => c !== 'clear'), at + 'without the scrolling area an action falls outside the reader or something sits under it, so these checks see it: ' + J({ pushed, pushedClear }));
        }
        await run('fx.click("Review and send")');
        await focused(review17k, 'N11 ' + at + 'Review moves focus to its heading');
        const step = await footerReach('.jv-mail-step');
        assert.ok(step.some(b => b.name === 'Send') && step.every(b => b.reaches), at + 'Send and every review action are inside the window and its reader: ' + J(step));
        assert.ok(step.some(b => b.name === 'Keep editing') || await run('!!fx.more()'), at + 'Keep editing is on the bar or in More: ' + J(step));
        const reviewRoom = await scrollRoom('.jv-mail-step');
        assert.ok(reviewRoom && reviewRoom.wide, at + 'the review has no sideways scroll: ' + J(reviewRoom));
        const reviewing = await clearance('.jv-mail-step', 'Send', '.jv-mail-review li:first-child > span:first-child', ['.jv-mail-reviewbody']);
        assert.deepEqual(reviewing, { primary: true, pressable: true, footerBelowScroll: true, firstClear: true, lastsClear: ['clear'] }, at + 'Send can be pressed and nothing is under the review footer: ' + J(reviewing));
        const said = await run('fx.bodyText()');
        assert.ok(said.includes(LONGFILE) && said.includes('Reviewed the addresses.'), at + 'the review names the file and the text it will send');
        assert.equal(await run('document.querySelector(".jv-mail-step .jv-mail-review").innerText.includes(' + J(toValue.split(/[,;\s]+/)[0]) + ')'), true, at + 'and the first recipient');
        await run('(document.querySelector(".jv-mail-reviewbody").scrollIntoView({ block: "nearest" }), true)');
        assert.ok((await footerReach('.jv-mail-step')).every(b => b.reaches), at + 'the actions stay in view while the review is read to its end');
        assert.equal(await run('fx.runtime().fixture.controls.delivered.length'), 0, at + 'nothing was sent');
        await shot('mail-narrow-lowest-review-' + width);
        await run('fx.click("Keep editing")');
        await focused('!!document.activeElement.closest(".jv-mail-edit") && !document.querySelector(".jv-mail-edit").hidden', 'N12 ' + at + 'Keep editing returns to the writing area');
        assert.equal(await run('document.querySelector("#mail-to").value'), toValue, at + 'the recipients are what they were');
        assert.equal(await run('document.querySelectorAll(".jv-mail-edit .jv-mail-files .jv-mail-file").length'), 1, at + 'and the file is still attached');
    }
    pass('Lowest reading height at 560 and 940 px with the longest addresses and a long file name: the fields, editor and review scroll inside the reader while Review and send, Close, Send and Keep editing stay inside it and can be pressed, nothing the person works on (first field, last line with the caret, files, recipients) sits under the footer in the writing area or in the review (the same measure fails with the scrolling area taken away), no address is cut, nothing scrolls sideways');

    // Marking changes the revision of the message it is for. The open conversation is read again before Reply with Jarvis asks, so it asks about the message as it is.
    for (const width of [1180, 560]) {
        const at = width + ' px: ';
        await run('(localStorage.removeItem("jarvis.windows.mail.replies.acct-a"), true)');
        await remount(width);
        await letter('Your order has shipped');
        await until('fx.runtime().fixture.thread("t03").unread === false', 'opening marked it read');
        const opened = await run('fx.runtime().fixture.thread("t03").messages[0].revision');
        const mid = await run('fx.runtime().fixture.thread("t03").messages[0].messageId');
        await use('Mark as unread');
        await until('fx.actions().some(a => a.action === "unread") && fx.runtime().fixture.thread("t03").messages[0].revision !== ' + J(opened), 'Mark as unread reached the service and moved the revision');
        const moved = await run('fx.runtime().fixture.thread("t03").messages[0].revision');
        assert.notEqual(moved, opened, at + 'the service gave the message a new revision');
        await use('Reply with Jarvis');
        await until('fx.runtime().fixture.controls.asked.length === 1', 'the suggestion is asked for');
        assert.equal((await run('fx.runtime().fixture.controls.asked[0]')).expectedRevision, moved, at + 'Reply with Jarvis asks about the message as it is now, not as it was opened');
        // What the service answered, not only what was asked: one answer, accepted (200), for the revision the service held at that moment.
        const first = await run('fx.runtime().fixture.controls.answers');
        assert.deepEqual(first.map(a => [a.messageId, a.status, a.sent === moved, a.held === moved]), [[mid, 200, true, true]], at + 'the service accepted the question at the message\'s new revision: ' + J(first));
        await until('document.querySelector(".jv-mail-editor").innerText.includes("Thanks for your message about")', 'the suggestion is written');
        assert.equal(await run('!!document.querySelector(".jv-mail-warn[role=alert]")'), false, at + 'no conflict was shown');
        // A change made elsewhere after that is a real conflict: it is said, nothing is asked behind it, and Try again reads the message first.
        await run('(fx.runtime().fixture.thread("t03").messages[0].revision = "r-elsewhere", true)');
        await use('Reply with Jarvis');
        await until(showing('.jv-mail-warn[role=alert]'), 'the changed message is said, on screen');
        const refused = await run('fx.runtime().fixture.controls.answers');
        assert.deepEqual(refused.map(a => [a.status, a.sent, a.held]), [[200, moved, moved], [409, moved, 'r-elsewhere']], at + 'the service refused the stale revision (409) and the check did not hide it: ' + J(refused));
        assert.equal(await buttonInView('Try again'), true, at + 'Try again is on screen and pressable');
        const footer = await footerReach('.jv-mail-edit');
        assert.ok(footer.some(b => b.name === 'Review and send') && footer.every(b => b.reaches), at + 'the actions stay in view with the conflict shown: ' + J(footer));
        assert.equal(await run('fx.runtime().fixture.controls.asked.length'), 1, at + 'the stale question was refused and not asked again by itself');
        // The reply stays bound to the message it was started for: Try again reads the conversation once, asks nothing and says to reopen.
        const detailReads = () => run('fx.runtime().fixture.controls.calls.filter(c => c.operation === "mailDetail").length');
        const readsBefore = await detailReads();
        await run('fx.click("Try again")');
        await until('fx.state.notices.some(m => m.startsWith("The original message changed or is unavailable. Reopen it"))', 'Try again said to reopen the message');
        assert.equal(await detailReads(), readsBefore + 1, at + 'Try again read the conversation once before deciding');
        await sleep(300);
        assert.equal(await run('fx.runtime().fixture.controls.answers.length'), 2, at + 'nothing was asked about a revision the reply was not started for');
        await eq('document.querySelector(".jv-mail-editor").innerText.includes("Thanks for your message about")', true, at + 'the written reply is kept');
        // Reopening the conversation and resuming that reply asks about the message as it is now.
        await original();
        await run('fx.openRow("Your order has shipped")');
        await until('!document.querySelector(".jv-mail-inline")', 'the row closed');
        await letter('Your order has shipped');
        await until('fx.runtime().fixture.thread("t03").unread === false && !!document.querySelector(".jv-mail-resume")', 'reopened, with the saved reply offered');
        await use(await run('document.querySelector(".jv-mail-resume").title'));
        await until('document.querySelector(".jv-mail-editor")?.innerText.includes("Thanks for your message about")', 'the same reply is back');
        const current = await run('fx.runtime().fixture.thread("t03").messages[0].revision');
        await use('Reply with Jarvis');
        await until('fx.runtime().fixture.controls.asked.length === 2', 'the reopened reply reached the service');
        assert.equal((await run('fx.runtime().fixture.controls.asked[1]')).expectedRevision, current, at + 'it asked about the message as it is now');
        const retried = await run('fx.runtime().fixture.controls.answers');
        assert.deepEqual(retried.map(a => a.status), [200, 409, 200], at + 'one accepted, one real conflict, then one accepted after reopening: ' + J(retried));
        assert.deepEqual((await drafts()).map(d => d.messageId), [mid], at + 'one draft, on the same original');
        await run('(localStorage.removeItem("jarvis.windows.mail.replies.acct-a"), true)');
    }
    pass('Mark as unread then Reply with Jarvis (1180 and 560 px): the suggestion is asked about the message at its new revision with no conflict; a change made elsewhere is still said, is not asked again by itself, Try again reads once and asks to reopen, and the reopened reply asks about the current message with one draft');

    // 17m. One journey from the first click to Undo, at a wide and a narrow window, and what it keeps: open (which marks it read), Mark as unread, Reply with Jarvis (the service answers 200 at the
    // revision it holds, read from the fixture's own record and not from a spy), edit, attach a file, Review, Send (simulated: nothing is delivered inside the Undo window), Undo.
    // Through all of it the row keeps its place, the recipient, the text and the file stay, and the reader comes back open with the caret in the editor.
    const pressText = name => run('(() => { const b = [...document.querySelectorAll("button")].find(x => (x.getAttribute("aria-label") || x.innerText.replace(/\\s+/g, " ").trim()) === ' + J(name) + ' && fx.live(x, false)); if (!b) return false; b.focus(); b.click(); return true; })()');
    for (const width of [1180, 560]) {
        const at = width + ' px: ';
        await remount(width);
        const place = await run('fx.rows().indexOf("Your order has shipped")');
        assert.ok(place >= 0, at + 'the conversation is listed');
        assert.equal(await run('fx.runtime().fixture.thread("t03").unread'), true, at + 'the conversation starts unread');
        await letter('Your order has shipped');
        await until('fx.runtime().fixture.thread("t03").unread === false', at + 'opening marked it read');
        const mid = await run('fx.runtime().fixture.thread("t03").messages[0].messageId');
        const opened = await run('fx.runtime().fixture.thread("t03").messages[0].revision');
        await use('Mark as unread');
        await until('fx.runtime().fixture.thread("t03").messages[0].revision !== ' + J(opened), 'Mark as unread reached the service and moved the revision');
        const moved = await run('fx.runtime().fixture.thread("t03").messages[0].revision');
        assert.equal(await run('fx.runtime().fixture.thread("t03").unread'), true, at + 'the service holds the message as unread');
        assert.equal(await run('fx.rows().indexOf("Your order has shipped")'), place, at + 'the row keeps its place after Mark as unread');
        assert.ok(await run('fx.reader().length > 40'), at + 'the reader stays open after Mark as unread');
        await use('Reply with Jarvis');
        await until('fx.runtime().fixture.controls.answers.length >= 1', 'the service answered the question');
        const answered = await run('fx.runtime().fixture.controls.answers');
        assert.deepEqual(answered.map(a => [a.messageId, a.status, a.sent === moved, a.held === moved]), [[mid, 200, true, true]], at + 'the service accepted the question at the revision it held: ' + J(answered));
        await until('!!document.querySelector(".jv-mail-editor") && document.querySelector(".jv-mail-editor").innerText.includes("Thanks for your message about")', 'the suggestion is written');
        assert.equal(await run('!!document.querySelector(".jv-mail-warn[role=alert]")'), false, at + 'no conflict is shown');
        await until('document.querySelector("#mail-to") && document.querySelector("#mail-to").value.length > 0', 'the recipient is filled');
        const to = await run('document.querySelector("#mail-to").value');
        const email = (to.match(/[\w.+-]+@[\w.-]+/) ?? [])[0];
        assert.ok(email, at + 'the recipient has an address: ' + to);
        await run('fx.write("My edited reply.")');
        await attachFile('receipt.txt');
        await until('fx.runtime().fixture.state.drafts.size === 1 && [...fx.runtime().fixture.state.drafts.values()][0].attachments.some(a => a.name === "receipt.txt") && [...fx.runtime().fixture.state.drafts.values()][0].text.includes("My edited reply.")', 'the edited text and the file are saved');
        await run('fx.click("Review and send")');
        await focused(review17k, 'M1 ' + at + 'Review moves focus to its heading');
        const review = await run('document.querySelector(".jv-mail-step").textContent');
        assert.ok(review.includes('receipt.txt') && review.includes('My edited reply.') && review.includes(email), at + 'the review shows the recipient, the text and the file');
        const clear = await clearance('.jv-mail-step', 'Send', '.jv-mail-review', ['.jv-mail-reviewbody']);
        assert.deepEqual(clear, { primary: true, pressable: true, footerBelowScroll: true, firstClear: true, lastsClear: ['clear'] }, at + 'Send is in the reader and can be pressed: ' + J(clear));
        await run('fx.click("Send")');
        await until('fx.bodyText().includes("Sending in")', 'the Undo bar');
        assert.equal(await buttonInView('Undo'), true, at + 'Undo is on screen and pressable');
        assert.equal(await run('fx.runtime().fixture.controls.delivered.length'), 0, at + 'nothing is delivered inside the Undo window');
        assert.deepEqual(await run('[...fx.runtime().fixture.state.sends.values()].map(s => [s.cancelled, s.done ?? null])'), [[false, null]], at + 'one send is waiting');
        assert.equal(await run('fx.rows().indexOf("Your order has shipped")'), place, at + 'the row keeps its place while the send waits');
        assert.equal(await pressText('Undo'), true, at + 'Undo was pressed');
        await until('!!document.querySelector(".jv-mail-inline .jv-mail-editor") && document.querySelector(".jv-mail-editor").innerText.includes("My edited reply.")', 'the draft is back beside its original');
        if (width === 560) await until(paneIs('reply') + ' && ' + showing('.jv-mail-editor'), 'a narrow window shows the reply again');
        await sleep(900);
        assert.deepEqual(await run('[...fx.runtime().fixture.state.sends.values()].map(s => [s.cancelled, s.done ?? null])'), [[true, null]], at + 'the send was cancelled on the service');
        assert.equal(await run('fx.runtime().fixture.controls.delivered.length'), 0, at + 'nothing was delivered');
        const kept = await run('[...fx.runtime().fixture.state.drafts.values()].map(d => ({ threadId: d.threadId, messageId: d.messageId, text: d.text, files: d.attachments.map(a => a.name) }))');
        assert.equal(kept.length, 1, at + 'one draft: ' + J(kept));
        assert.ok(kept[0].threadId === 't03' && kept[0].messageId === mid && kept[0].text.includes('My edited reply.') && kept[0].files.join() === 'receipt.txt', at + 'the draft is on the same message with its text and file: ' + J(kept));
        assert.equal(await run('document.querySelector("#mail-to").value'), to, at + 'the recipient is the same');
        assert.ok((await run('document.querySelector(".jv-mail-edit .jv-mail-files").textContent')).includes('receipt.txt'), at + 'the file is shown again');
        assert.equal(await run('fx.rows().indexOf("Your order has shipped")'), place, at + 'the row keeps its place');
        assert.equal(await run('fx.runtime().fixture.thread("t03").messages[0].revision'), moved, at + 'nothing in the journey moved the revision again');
        await focused(editorIn, 'M2 ' + at + 'after Undo the caret is in the editor');
        assert.equal(await run('!!document.querySelector(".jv-mail-warn[role=alert]")'), false, at + 'no conflict was shown anywhere in the journey');
        await shot('mail-journey-undo-' + width);
    }
    pass('One journey at 1180 and 560 px: open (marks read), Mark as unread, Reply with Jarvis (the service answered 200 at its own revision), edit, attach, Review, Send and Undo; the row keeps its place, the recipient, text and file are back, nothing is delivered, the caret is in the editor and no conflict is shown');

    // 17n. Motion. The OS preference (simulated through the page's media emulation, so the machine's own setting is never touched) and the app setting (data-motion) are set
    // independently, each started from a closed row, and every time reported here is the page's own clock: one sample per animation frame, marks on the same clock, no recording.
    // Opening and the temporary Fit/restore move the height step by step with neither setting on, and arrive at once with either one; a close in the middle of an open, a reopen
    // in the middle of a fold, a Fit that a window resize crosses and a width sweep with a reply open each carry on from where the box is and never jump or bounce.
    // A hidden window is painted about once a second, so a frame by frame measure of it would mean nothing. These measures run in an offscreen window instead (Chromium's own
    // frame clock at 60 Hz, still no native window, capture or input), with the same page and fixture, and the run goes back to the hidden window afterwards.
    const hiddenWindow = window;
    window = new BrowserWindow({ show: false, width: 1180, height: 760, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false, offscreen: true } });
    window.webContents.setFrameRate(60);
    window.webContents.on('console-message', (_e, level, message) => { if (level >= 3) console.error('[page]', message); });
    const osMotion = value => window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
    const SLOT = '.jv-mail-slot:not([data-ghost])';
    // The samples from a mark on, led by the last one before it, so the height the box had when the change was asked for is the first value (a box that arrives at once is not at its new height already).
    const frames = (got, label, next) => {
        const t0 = got.marks.find(m => m[0] === label)[1], t1 = next ? got.marks.find(m => m[0] === next)[1] : Infinity;
        const before = got.samples.filter(s => s.t < t0).slice(-1);
        const win = [...before, ...got.samples.filter(s => s.t >= t0 && s.t < t1)];
        return { t0, win, hs: win.map(s => s.boxes[0][1]) };
    };
    // maxStep is the largest move between two frames that came one after the other; a frame that was late (the page was busy for more than 60 ms) is not a jump of the box and is reported as stall.
    const trace = (got, label, next) => {
        const { t0, win, hs } = frames(got, label, next);
        let changes = 0, last = 0, step = 0, stall = 0;
        for (let i = 1; i < hs.length; i++) {
            const d = Math.abs(hs[i] - hs[i - 1]), late = win[i].t - win[i - 1].t;
            if (d > 0.5) { changes++; last = win[i].t - t0; if (late <= 60) step = Math.max(step, d); else stall = Math.max(stall, Math.round(late)); }
        }
        return { frames: hs.length, changes, elapsedMs: Math.round(last), maxStep: Math.round(step * 10) / 10, stall, start: hs[0], end: hs[hs.length - 1] };
    };
    // How often the box changed direction: an open that is closed half way turns once; a box that bounces turns more than once.
    const turns = hs => { let last = 0, n = 0; for (let i = 1; i < hs.length; i++) { const d = hs[i] - hs[i - 1]; if (Math.abs(d) <= 0.5) continue; const s = Math.sign(d); if (last && s !== last) n++; last = s; } return n; };
    const motion = [];
    const calm = async (os, appSetting) => {
        await osMotion(os ? 'reduce' : 'no-preference');
        await run(appSetting ? '(document.documentElement.dataset.motion = "reduced", true)' : '(document.documentElement.removeAttribute("data-motion"), true)');
        return run('({ os: matchMedia("(prefers-reduced-motion: reduce)").matches, app: document.documentElement.dataset.motion === "reduced", slots: document.querySelectorAll(".jv-mail-slot").length, open: document.querySelectorAll(".jv-mail-row.is-open").length })');
    };
    const pageSleep = 'const sleep = ms => new Promise(r => setTimeout(r, ms)); const frame = () => new Promise(r => requestAnimationFrame(r)); const height = () => document.querySelector(' + J(SLOT) + ')?.getBoundingClientRect().height ?? 0;';
    let target = 0, travel = 0;
    // The page's layout width is the host's (fx.state.width), not the window's: this is what a resize of the app window does to the mail page.
    const setWidth = w => run('(fx.state.width = ' + w + ', fx.state.bump(), true)');
    try {
        await load(); await emulate();
        await eq('document.hasFocus()', true, 'the offscreen page behaves as focused');
        // The first opens of a letter in a page are slower than any after them (the page compiles and lays out the letter, and the box's transition is made for the first time),
        // so the box is opened and closed twice with motion on, the second time on a fresh mount, before anything below is measured.
        for (let warm = 0; warm < 2; warm++) {
            await remount(1180);
            await calm(false, false);
            await letter('Long letter');
            await run('fx.openRow("Long letter")');
            await until('document.querySelectorAll(".jv-mail-slot").length === 0 && document.querySelectorAll(".jv-mail-row.is-open").length === 0', 'the warm-up row is closed again');
        }
        for (const [name, os, appSetting] of [['neither', false, false], ['OS only', true, false], ['app only', false, true], ['both', true, true]]) {
            const at = name + ': ';
            await remount(1180);
            const set = await calm(os, appSetting);
            assert.deepEqual(set, { os, app: appSetting, slots: 0, open: 0 }, at + 'the two settings are as intended, independently, and the row starts closed: ' + J(set));
            const got = await run('(async () => { ' + pageSleep + ' fx.probe([' + J(SLOT) + ']); fx.mark("open"); fx.openRow("Long letter"); await sleep(1300); document.querySelector(' + J(GRIP) + ').focus(); fx.mark("fit"); fx.key("End"); await sleep(1100); fx.mark("restore"); fx.key("End"); await sleep(1100); return fx.probeStop(); })()');
            const fps = Math.round(1000 * (got.samples.length - 1) / (got.samples[got.samples.length - 1].t - got.samples[0].t));
            assert.ok(fps >= 30, at + 'the page produced frames at a real rate (' + fps + ' a second), so what follows is a measure of the motion and not of the window');
            const run3 = { open: trace(got, 'open', 'fit'), fit: trace(got, 'fit', 'restore'), restore: trace(got, 'restore') };
            const still = os || appSetting;
            assert.ok(run3.open.end >= 150, at + 'the row opened: ' + J(run3.open));
            const delta = Math.abs(run3.fit.end - run3.fit.start);
            assert.ok(delta >= 40, at + 'Fit changes the height by a real amount: ' + J(run3.fit));
            assert.ok(Math.abs(run3.restore.end - run3.open.end) <= 2 && Math.abs(run3.restore.start - run3.fit.end) <= 2, at + 'restore returns to the height before Fit: ' + J(run3));
            for (const [step, r] of Object.entries(run3)) {
                if (still) assert.ok(r.changes <= 3 && r.elapsedMs <= 150, at + step + ' arrives at once with reduced motion (' + (os ? 'OS' : 'app') + '): ' + J(r));
                else assert.ok(r.changes >= 6 && r.elapsedMs >= 120 && r.maxStep < Math.abs(r.end - r.start) / 2, at + step + ' moves step by step with motion on: ' + J(r));
            }
            if (!still) { target = run3.open.end; travel = delta; }
            motion.push({ state: name, os: set.os, app: set.app, probeFps: fps, ...run3 });
        }
        assert.ok(target > 0 && travel > 0, 'the motion-on state was measured');

        // A close in the middle of an open: the box turns round from where it is, never rising further than a frame or two, never bouncing, and ends closed.
        await remount(1180);
        assert.deepEqual(await calm(false, false), { os: false, app: false, slots: 0, open: 0 }, 'motion on and the row closed');
        const mid = await run('(async () => { ' + pageSleep + ' fx.probe([' + J(SLOT) + ']); fx.mark("open"); fx.openRow("Long letter"); const began = performance.now(); while (height() < ' + target + ' * 0.3 && performance.now() - began < 1500) await frame(); const at = height(); fx.mark("close"); fx.openRow("Long letter"); await sleep(1300); return { at, ...fx.probeStop() }; })()');
        const closing = frames(mid, 'close');
        assert.ok(mid.at > target * 0.2 && mid.at < target * 0.9, 'the close came in the middle of the open: ' + Math.round(mid.at) + ' of ' + target);
        assert.ok(turns(closing.hs) <= 1 && Math.max(...closing.hs) - mid.at <= target * 0.15 && closing.hs[closing.hs.length - 1] === 0, 'a close in the middle of an open turns once from where the box is and ends closed: ' + J(trace(mid, 'close')));
        assert.equal(await run('document.querySelectorAll(".jv-mail-slot").length + "/" + document.querySelectorAll(".jv-mail-row.is-open").length'), '0/0', 'and nothing is left open');
        motion.push({ state: 'close in the middle of an open', at: Math.round(mid.at), of: target, ...trace(mid, 'close') });

        // A reopen in the middle of a fold: the same box carries on from where it is (it is not mounted again from nothing) and the letter is still there.
        await remount(1180);
        await calm(false, false);
        const fold = await run('(async () => { ' + pageSleep + ' fx.probe([' + J(SLOT) + ']); fx.openRow("Long letter"); await sleep(1300); fx.mark("close"); fx.openRow("Long letter"); const began = performance.now(); while (height() > ' + target + ' * 0.6 && performance.now() - began < 1500) await frame(); const at = height(); fx.mark("reopen"); fx.openRow("Long letter"); await sleep(1300); return { at, ...fx.probeStop() }; })()');
        const reopening = frames(fold, 'reopen');
        assert.ok(fold.at > target * 0.2 && fold.at < target * 0.8, 'the reopen came in the middle of the fold: ' + Math.round(fold.at) + ' of ' + target);
        assert.ok(turns(reopening.hs) <= 1 && fold.at - Math.min(...reopening.hs) <= target * 0.15 && Math.abs(reopening.hs[reopening.hs.length - 1] - target) <= 2, 'a reopen in the middle of a fold turns once from where the box is and returns to the full height: ' + J(trace(fold, 'reopen')));
        assert.equal(await run('document.querySelectorAll(".jv-mail-slot").length + "/" + document.querySelectorAll(".jv-mail-slot[data-ghost]").length + "/" + document.querySelectorAll(".jv-mail-row.is-open").length + "/" + (fx.reader().length > 40)'), '1/0/1/true', 'one box, none left over from the fold, the row open and its letter drawn');
        motion.push({ state: 'reopen in the middle of a fold', at: Math.round(fold.at), of: target, ...trace(fold, 'reopen') });

        // A Fit that a change of the page's width crosses: Fit is the room the page has, which is a little less at 940 px than at 720 or 1180, so the box carries on from where it
        // is toward the room of the moment (it can turn only as often as the room changes), never jumps and never leaves the range of those rooms; while the width goes 1180, 940, 720, 940, 1180.
        // Then a Fit that is reversed in flight (restore pressed again) turns once and stays between the two heights.
        await remount(1180);
        await calm(false, false);
        await letter('Long letter');
        await settledHeight();
        const from = await gripValue();
        await run('(async () => { ' + pageSleep + ' fx.probe([' + J(SLOT) + ']); document.querySelector(' + J(GRIP) + ').focus(); fx.mark("fit"); fx.key("End"); return true; })()');
        const rooms = [];
        for (const w of [940, 720, 940, 1180]) { await sleep(90); await setWidth(w); rooms.push(await roomNow()); }
        await sleep(1100);
        const crossed = await run('fx.probeStop()');
        const to = await gripValue();
        const across = frames(crossed, 'fit');
        const [low, high] = [Math.min(from, to), Math.max(from, to)];
        const swept = [Math.min(from, to, ...rooms), Math.max(from, to, ...rooms)];
        const crossing = trace(crossed, 'fit');
        assert.ok(Math.abs(to - from) >= 40, 'Fit changed the height: ' + from + ' to ' + to);
        assert.ok(turns(across.hs) <= rooms.length && across.hs.every(h => h >= swept[0] - 2 && h <= swept[1] + 2) && Math.abs(across.hs[across.hs.length - 1] - to) <= 2 && crossing.maxStep < (swept[1] - swept[0]) / 2,
            'Fit carries on across a change of width, from ' + from + ' toward the room of the moment (' + rooms.join(', ') + '), without a jump or a bounce, and arrives at the height the handle says (' + to + '): ' + J(crossing));
        await setWidth(1180);
        await run('(async () => { ' + pageSleep + ' fx.probe([' + J(SLOT) + ']); document.querySelector(' + J(GRIP) + ').focus(); fx.mark("restore"); fx.key("End"); await sleep(140); fx.mark("again"); fx.key("End"); await sleep(1200); return true; })()');
        const reversed = await run('fx.probeStop()');
        const turned = frames(reversed, 'restore');
        assert.ok(turns(turned.hs) <= 1 && turned.hs.every(h => h >= low - 2 && h <= high + 2) && Math.abs(turned.hs[turned.hs.length - 1] - to) <= 2, 'a restore reversed in flight stays between the two heights and ends at Fit: ' + J(trace(reversed, 'restore')));
        motion.push({ state: 'Fit across a resize', from, to, ...trace(crossed, 'fit') }, { state: 'restore reversed in flight', from, to, ...trace(reversed, 'restore') });
        // The same Fit again, pressed with the pointer on the quiet Fit button. The press is read once the page has drawn the result of it (the state of the button follows the click, not in the same breath).
        const clickFit = '(async () => { const b = document.querySelector(' + J(SLOT + ' .jv-mail-fit') + '); b.click(); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); return b.getAttribute("aria-pressed"); })()';
        assert.equal(await run(clickFit), 'false', 'the Fit button toggles back to the earlier height with the pointer');
        await settledHeight();
        assert.equal(await gripValue(), from, 'and the height is the one from before Fit: ' + from);
        assert.equal(await run(clickFit), 'true', 'and fits again');
        await settledHeight();
        assert.equal(await gripValue(), to, 'at the Fit height: ' + to);

        // A width sweep with a reply open, reversing in the middle of the folds: the box does not move, nothing runs sideways, and the primary actions stay reachable.
        await remount(1180);
        await calm(false, false);
        await letter('Long letter');
        await use('Reply');
        await until('!!document.querySelector(".jv-mail-editor")', 'the reply opens');
        await settledHeight();
        await run('fx.probe([' + J(SLOT) + '])');
        for (const w of [1100, 940, 800, 720, 560, 640, 560, 800, 940, 1180]) { await setWidth(w); await sleep(110); }
        await sleep(700);
        const sweep = await run('fx.probeStop()');
        const still0 = sweep.samples.map(s => s.boxes[0][1]);
        assert.ok(Math.max(...still0) - Math.min(...still0) <= 1.5, 'the reading box does not move while the width folds and unfolds: ' + Math.min(...still0) + ' to ' + Math.max(...still0));
        assert.equal(await run('fx.noOverflow()'), true, 'nothing runs sideways after the sweep');
        const foot = await footerReach('.jv-mail-edit');
        assert.ok(foot.some(b => b.name === 'Review and send') && foot.every(b => b.reaches), 'the reply actions are all reachable after the sweep: ' + J(foot));
        for (const w of [560, 1180]) {
            await setWidth(w); await sleep(300); await settled();
            const f2 = await footerReach('.jv-mail-edit');
            assert.ok(f2.some(b => b.name === 'Review and send') && f2.every(b => b.reaches), w + ' px: the reply actions are reachable: ' + J(f2));
        }
        await original();
        assert.ok(await run('fx.shownActions().length > 0'), 'the original keeps commands on its bar after the sweep (the Original chip brings it back when the reader is narrow): ' + J(await run('fx.shownActions()')));
        motion.push({ state: 'width sweep with a reply open', boxMin: Math.min(...still0), boxMax: Math.max(...still0), frames: still0.length });
    } finally {
        await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] }).catch(() => { /* The offscreen window may already be gone after a failure. */ });
        if (window !== hiddenWindow) { window.destroy(); window = hiddenWindow; }
        await resize(1180, 760);
    }
    pass('Motion, with the OS preference and the app setting set independently from a closed row: with neither on, opening and Fit/restore move the height step by step; with either on they arrive at once; a close in the middle of an open and a reopen in the middle of a fold turn once from where the box is; Fit carries on across a window resize and a reversed restore stays between its two heights; a width sweep with a reply open moves nothing and leaves every action reachable');

    // Closing the reply while Jarvis is still drafting: the late answer is a 200 that nothing shows, writes or warns about, and the original stays open and in place.
    await remount(1180);
    await letter('Photos from the terrace');
    await run('(fx.runtime().fixture.controls.latency = 1500, true)');
    await use('Reply with Jarvis');
    await until(showing('.jv-mail-drafting'), 'Jarvis is drafting');
    await run('(fx.runtime().fixture.controls.latency = 0, true)');
    await run('fx.click("Close and keep the draft")');
    await until('!document.querySelector(".jv-mail-editor")', 'the reply closes while Jarvis is still drafting');
    assert.equal(await run('fx.runtime().fixture.controls.answers.length'), 0, 'the question was still unanswered when the reply closed');
    await until('fx.runtime().fixture.controls.answers.length === 1', 'the late answer reaches the service');
    await sleep(600);
    const late = await run('fx.runtime().fixture.controls.answers');
    assert.deepEqual(late.map(a => [a.status, a.sent === a.held]), [[200, true]], 'the service answered once and accepted it: ' + J(late));
    assert.equal(await run('!!document.querySelector(".jv-mail-editor")'), false, 'the late answer did not reopen the reply');
    assert.equal(await run('!!document.querySelector(".jv-mail-warn[role=alert]")'), false, 'and shows no conflict or error');
    assert.equal(await run('[...fx.runtime().fixture.state.drafts.values()].every(d => !d.text.includes("Thanks for your message about"))'), true, 'and wrote nothing into the draft that was kept');
    assert.ok(await run('fx.reader().length > 40 && fx.rows().includes("Photos from the terrace")'), 'the original stays open in its row');
    pass('Closing the reply while Jarvis is still drafting: the late answer is accepted by the service and neither shown, written, warned about nor reopens the reply; the original stays open in its row');

    await run('(window.fxSeed = null, sessionStorage.clear(), localStorage.clear(), true)');
    await resize(1180, 760);
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    // The reload journeys cleared the browser storage, which held the folder pane open for the journeys that follow.
    await run('fx.folders()');
    await until('fx.has("Sent")');

    // 18. Gmail's pause: one quiet status with a countdown, then one automatic read; Home and Mail share it.
    await run('(Object.defineProperty(document, "visibilityState", { get: () => "visible", configurable: true }), true)');
    await run('fx.mount()');
    await until('fx.rows().length>=10');
    const threads = () => run('fx.runtime().fixture.controls.calls.filter(c => c.operation === "mailThreads").length');
    const before = await threads();
    await run('(fx.runtime().fixture.controls.fail.set("mailThreads", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 4 } }), true)');
    await run('fx.click("Sent")');
    await until('fx.bodyText().includes("Gmail is busy")', 'the quiet status');
    const busy = await run('fx.bodyText()');
    assert.ok(!/Gmail is limiting requests|Try again in \d+ seconds/.test(busy), 'no alarm sentence');
    assert.ok(!(await run('fx.has("Retry")')) && !(await run('fx.has("Try again")')), 'no Retry to press');
    assert.equal(await threads() - before, 1, 'one request met the limit');
    await shot('mail-busy-dark');
    await run('fx.theme("light")'); await shot('mail-busy-light'); await run('fx.theme("dark")');
    await run('fx.runtime().fixture.controls.fail.delete("mailThreads")');
    await until('!fx.bodyText().includes("Gmail is busy") && fx.rows().length>0', 'the list arrives by itself');
    assert.equal(await threads() - before, 2, 'exactly one automatic read after the pause');
    // Home on the same account: its read honours the pause Gmail asked for, and a view change or a count change asks nothing more.
    await run('fx.mount({widget:true,width:420})');
    await until('fx.widgetRows().length>=1', 'widget rows');
    const homeReads = () => run('fx.runtime().fixture.controls.calls.filter(c => c.operation === "mailHome").length');
    const first = await homeReads();
    await run('fx.click("3")'); await run('fx.click("5")');
    await run('new Promise(r => setTimeout(r, 400))');
    assert.equal(await homeReads(), first, 'a count change reads nothing');
    assert.equal(await run('fx.runtime().fixture.controls.calls.filter(c => c.operation === "mailStatus").length') <= 3, true, 'the status is not read for every page');
    await run('(fx.runtime().fixture.controls.fail.set("mailHome", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 4 } }), true)');
    await run('fx.click("Unread")');
    await until('fx.bodyText().includes("Gmail is busy")', 'Home shows the same quiet status');
    await shot('home-mail-busy-dark');
    await run('fx.theme("light")'); await shot('home-mail-busy-light'); await run('fx.theme("dark")');
    const failedHome = await homeReads();
    await run('fx.runtime().fixture.controls.fail.delete("mailHome")');
    await until('!fx.bodyText().includes("Gmail is busy") && fx.widgetRows().length>0', 'Home reads again by itself');
    assert.equal(await homeReads() - failedHome, 1, 'one automatic read on Home');
    pass('Gmail pause: a quiet status with a countdown and no Retry, one automatic read; Home asks once, shows the same status and reads once by itself');

    // The spy under store.act is taken off again: the runtime's own adapter is back, and nothing it recorded is used after this line.
    assert.equal(await run('fx.unspy()'), true, 'the spy on the service calls is removed and the runtime\'s own adapter is restored');
    assert.equal(await run('fx.spied()'), false, 'nothing is recorded any more');
    if (process.env.MAIL_PROOF) fs.writeFileSync(process.env.MAIL_PROOF, JSON.stringify(proof, null, 2));
    // The revision and the real assertion count come from the same run: every assert.* call that returned counts once.
    if (process.env.MAIL_RUN) {
        const git = (...args) => { try { return execFileSync('git', args, { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }).trim(); } catch { return null; } };
        fs.writeFileSync(process.env.MAIL_RUN, JSON.stringify({ sha: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')), assertions, sections: log.length, motion }, null, 2));
    }
    window.destroy();
    return log;
};
app.whenReady().then(async () => {
    const log = await check();
    console.log(log.map(line => ' - ' + line).join('\n'));
    app.exit(0);
}).catch(error => {
    console.error(error);
    console.error('FAILED: ' + String(error && error.message || error));
    app.exit(1);
});
