// Run with Electron while the Vite dev server is listening (npx vite --port 5178, or a free port named in MAIL_PORT).
// One focused, synthetic check of the Mail reader when a message has a damaged part, against the sample service (src/mail/fixture.ts): notices, four opens
// (one damaged), reopening, the exact selected message, no countdown, a healthy sibling and the actions that stay available, then the unknown sender of contract 922cbb8b2\n// (mail empty): the list, Home's Mail widget and the reader, the Reply-To or the empty review and a typed recipient, and no read toggle anywhere. The window is created hidden,
// never shown or focused, and takes no native input. Every name and message is made up; nothing reaches a real service.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mail-content-')));

const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    for (const css of ['tokens', 'components', 'polish', 'library']) await import('/src/design/' + css + '.css');
    const { MailView } = await import('/src/mail/MailView.tsx');
    await import('/src/home/home.css');
    const { MailWidget } = await import('/src/home/MailWidget.tsx');
    const { WidgetContext } = await import('/src/design/Widget.tsx');
    const { widgets } = await import('/src/home/home-layout.mjs');
    const { mailRuntime, resetMailRuntime } = await import('/src/mail/runtime.ts');
    const { getMailSelection, onMailAsk } = await import('/src/mail/assist.ts');
    const asks = [], homeEvents = [];
    window.jarvisWindow = { openWebLink: () => Promise.resolve(true), mailSelect: () => Promise.resolve() };
    let root, unask = () => { };
    const all = s => [...document.querySelectorAll(s)];
    const q = s => document.querySelector(s);
    const text = el => (el?.innerText ?? '').replace(/\s+/g, ' ').trim();
    const name = b => b.getAttribute('aria-label') || text(b);
    const bar = () => all('.jv-mail-inline .jv-mail-acts button, .jv-mail-inline [data-more] button');
    window.fx = {
        asks,
        async mount(controls = {}) {
            document.documentElement.dataset.motion = 'reduced';
            document.documentElement.setAttribute('data-theme', 'dark');
            root?.unmount(); unask(); document.body.replaceChildren(); asks.length = 0;
            resetMailRuntime(null);
            const runtime = mailRuntime();
            controls.damaged && Object.entries(controls.damaged).forEach(([k, v]) => runtime.fixture.controls.damaged.set(k, v));
            controls.gap && Object.entries(controls.gap).forEach(([k, v]) => runtime.fixture.controls.gap.set(k, v));
            if (controls.damagedStatus) runtime.fixture.controls.damagedStatus = controls.damagedStatus;
            (controls.deliver ?? []).forEach(([id, spec]) => runtime.fixture.deliver(id, spec));
            homeEvents.length = 0;
            unask = onMailAsk(t => { asks.push(t); return true; });
            root = createRoot(document.body.appendChild(document.createElement('div')));
            const shell = child => R.createElement('div', { className: 'jv', style: { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', background: 'var(--page)' } },
                R.createElement('div', { className: 'desktop-page-content', style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', width: 1180 } }, child));
            const widget = { editing: false, title: 'Mail', defaultTitle: 'Mail', chart: '', charts: [], parts: {}, colours: {}, off: [], view: 'All', pieces: Object.entries(widgets.mail.pieces).map(([id, label]) => ({ id, name: label, on: true })), bare: false, setColour() { }, togglePiece() { }, rename() { }, setChart() { }, edit() { }, remove() { }, grow() { }, move() { } };
            root.render(shell(controls.home
                ? R.createElement('div', { className: 'jv-home-page' }, R.createElement('div', { className: 'jv-home' }, R.createElement('section', { className: 'jv-panel jv-widget', 'data-widget': 'mail', 'aria-label': 'Mail', style: { height: 460, display: 'flex', flexDirection: 'column', margin: 12 } },
                    R.createElement(WidgetContext.Provider, { value: widget }, R.createElement(MailWidget, { account: 'acct', view: 'All', setView() { }, open: t => homeEvents.push('open ' + t.threadId), compose() { }, openMail() { }, openSettings() { } })))))
                : R.createElement(MailView, { account: 'acct' })));
            await runtime.hub.refresh().catch(() => { });
        },
        homeEvents,
        // Home's Mail widget rows: the accessible name, the initials and the visible text of each.
        homeRows: () => all('.jv-mailw-row').map(r => ({ label: r.querySelector('.jv-mailw-open')?.getAttribute('aria-label') ?? '', initials: text(r.querySelector('.jv-mail-avatar')), text: text(r) })),
        homeOpen(subject) { const r = all('.jv-mailw-row').find(x => text(x).includes(subject)); if (!r) throw new Error('No Home row ' + subject); r.querySelector('.jv-mailw-open').click(); },
        mailto: () => all('a[href^="mailto:"]').length,
        // The reply editor: the To field as written, the hint under it, and a typed recipient committed the way Enter does.
        writing: () => !!q('.jv-mail-write'),
        to: () => q('#mail-to')?.value ?? null,
        hint: () => text(q('#mail-to-note')),
        type(value) {
            const area = q('#mail-to');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, value);
            area.dispatchEvent(new Event('input', { bubbles: true }));
            area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        },
        press(label) { const b = all('.jv-mail-write button').find(e => name(e) === label); if (!b) throw new Error('No ' + label); b.click(); },
        reviewing: () => { const r = q('.jv-mail-review'); return r ? { text: text(r), send: !!all('.jv-mail-write button').find(e => name(e) === 'Send' && !e.disabled) } : null; },        reads() { return mailRuntime().fixture.controls.calls.filter(c => /detail|thread/i.test(c.operation) && !/threads$/i.test(c.operation)).length; },
        operations() { return [...new Set(mailRuntime().fixture.controls.calls.map(c => c.operation))]; },
        calls() { return mailRuntime().fixture.controls.calls.map(c => c.operation); },
        row: subject => all('.jv-mail-row').find(r => text(r).includes(subject)),
        open(subject) { const r = fx.row(subject); if (!r) throw new Error('No row ' + subject); r.querySelector('.jv-mail-main, button')?.click(); },
        bodyText: () => text(document.body),
        reader: () => text(q('.jv-mail-inline')),
        notes: () => all('.jv-mail-inline .jv-mail-note[data-body]').map(n => n.dataset.body),
        noteTexts: () => all('.jv-mail-inline .jv-mail-note[data-body]').map(text),
        // Name -> disabled, for the bar as drawn (shown buttons and the More menu button).
        actions: () => Object.fromEntries(all('.jv-mail-inline .jv-mail-acts button').map(b => [name(b), !!b.disabled])),
        openMore() { const b = all('.jv-mail-inline [data-more] button')[0]; b?.click(); return !!b; },
        menu: () => Object.fromEntries(all('[role=menu] [role^=menuitem]').map(e => [text(e).replace(/\s+open$/, ''), e.getAttribute('aria-disabled') === 'true' || e.hasAttribute('disabled')])),
        closeMenu() { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); },
        rowActions: subject => all('.jv-mail-row').filter(r => text(r).includes(subject)).flatMap(r => [...r.querySelectorAll('button')].filter(b => !b.disabled).map(name)).filter(Boolean),
        rowClick: (subject, label) => { const b = all('.jv-mail-row').find(r => text(r).includes(subject))?.querySelectorAll('button'); const t = [...(b ?? [])].find(x => name(x) === label); if (!t) throw new Error('No row button ' + label); t.click(); return true; },
        cards: () => all('.jv-mail-inline .jv-mail-msg').map(c => ({ id: c.dataset.message, open: c.classList.contains('is-open'), active: c.classList.contains('is-active') })),
        // A person's tap on a message: the header opens a folded one, then the card itself is the one the reply names.
        pick(i) { const c = all('.jv-mail-inline .jv-mail-msg')[i]; c.querySelector('.jv-mail-msghead')?.click(); c.click(); return true; },
        click(label) { const b = all('.jv-mail-inline button, [role=menuitem]').find(e => name(e) === label || text(e).replace(/\s+open$/, '') === label); if (!b) throw new Error('No ' + label); b.click(); },
        has: label => all('.jv-mail-inline button').some(e => name(e) === label),
        busy: () => /try again in|retry in|seconds?|countdown|waiting/i.test(text(q('.jv-mail-inline'))) && !!q('.jv-mail-inline [data-busy], .jv-mail-inline [role=timer]'),
        timer: () => !!q('[role=timer], [data-busy]'),
        selection: () => getMailSelection(),
        rows: () => all('.jv-mail-row').map(r => text(r.querySelector('.jv-mail-subject'))),
        unreadOf: subject => fx.row(subject)?.classList.contains('is-unread') ?? null,
    };
});

const check = async () => {
    const assert = require('node:assert/strict');
    const log = [];
    const window = new BrowserWindow({ show: false, width: 1180, height: 760, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const run = code => window.webContents.executeJavaScript('(async()=>{try{return await (' + code + ')}catch(e){throw new Error(e&&e.message||String(e))}})()')
        .catch(error => { error.message += '\n  while running: ' + String(code).replace(/\s+/g, ' ').slice(0, 240); throw error; });
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const until = async (expression, what) => {
        for (let i = 0; i < 160; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
        throw new Error('Timed out: ' + (what ?? expression) + '\n' + (await run('fx.bodyText()')).slice(0, 1200));
    };
    window.webContents.on('console-message', (_e, level, message) => { if (level >= 3) console.error('[page]', message); });
    await window.loadURL('http://127.0.0.1:' + (process.env.MAIL_PORT || 5178) + '/scripts/check-hooks.html');
    await window.webContents.executeJavaScript('(' + setup.toString() + ')()');
    const pass = t => log.push(t);
    const open = async (subject, expected) => { await run('fx.open(' + JSON.stringify(subject) + ')'); await until(expected, 'open ' + subject); };

    // 1. One damaged message inside a readable conversation (the last message, which is the one open, is partial), a damaged whole conversation (t05, 422) and two healthy ones.
    await run('fx.mount({ gap: { "t02:2": { status: "partial", parts: [{ part: "text", reason: "incomplete" }] } }, damaged: { t05: "incomplete_content" }, damagedStatus: 422 })');
    await until('fx.rows().length > 4', 'the list');
    const before = await run('fx.calls().length');

    await open('Visit on Thursday', 'fx.reader().includes("move the visit")');
    pass('open 1 (healthy, single message): readable, no notice');
    assert.deepEqual(await run('fx.notes()'), []);

    await open('Quarterly planning notes', 'fx.reader().includes("Notes from today")');
    const t02 = await run('fx.reader()');
    pass('open 2 (last message damaged): the healthy sibling is shown in the thread');
    assert.ok(t02.includes('Notes from today'), 'the healthy first message is readable');
    assert.deepEqual(await run('fx.notes()'), ['partial'], 'one honest partial notice, nowhere else');
    const noteText = (await run('fx.noteTexts()'))[0];
    assert.match(noteText, /incomplete/i); assert.match(noteText, /plain-text part arrived incomplete/);
    assert.ok(!(await run('fx.timer()')), 'no countdown');
    const actions2 = await run('fx.actions()');
    pass('actions on the partial message: ' + JSON.stringify(actions2));
    const t02Reads = await run('fx.calls().length');

    await open('Your order has shipped', 'fx.reader().includes("has shipped")');
    pass('open 3 (different healthy conversation): readable; the damaged ones did not poison it');
    assert.deepEqual(await run('fx.notes()'), []);

    await open('Invoice for March', 'fx.reader().includes("cannot be shown in full")');
    pass('open 4 (damaged whole conversation, 422 retryable:false): one typed message');
    const damaged = await run('fx.reader()');
    assert.ok(damaged.includes('Retry'), 'manual Retry is offered');
    assert.ok(!(await run('fx.timer()')), 'no countdown on a deterministic content error');
    assert.ok(!/seconds|try again in|retrying/i.test(damaged), 'no timed retry text: ' + damaged);
    pass('actions with the damaged conversation open: the reader has no bar; the row keeps ' + JSON.stringify(await run('fx.rowActions("Invoice for March")')));
    assert.ok((await run('fx.rowActions("Invoice for March")')).length >= 2, 'the row keeps its own actions');
    const readsAfterFour = await run('fx.calls().length');

    // 2. Reopen and scroll back: the damaged conversation is not read again by itself, and a readable one comes from memory.
    await open('Visit on Thursday', 'fx.reader().includes("move the visit")');
    await open('Invoice for March', 'fx.reader().includes("cannot be shown in full")');
    await sleep(800);
    const all = await run('fx.calls()');
    const sinceFour = all.slice(readsAfterFour).filter(o => /detail|thread/i.test(o) && !/list|threads$/i.test(o));
    pass('reopen: detail reads since the fourth open = ' + JSON.stringify(sinceFour) + ' (operations seen: ' + JSON.stringify(await run('fx.operations()')) + ')');
    assert.deepEqual(sinceFour.filter(o => /detail/i.test(o)), [], 'reopening asks for nothing more');
    const damagedReads = all.filter(o => /detail/i.test(o)).length;
    pass('total detail reads: ' + damagedReads + ' for 4 distinct conversations and 2 reopen opens');
    assert.equal(damagedReads, 7, 'each of the four conversations was read once, plus one read after each of the three that were marked read; the damaged one is not read again by opening it');
    assert.equal(all.filter(o => o === 'mailActions').length, 3, 'Dan\'s opens marked the three unread conversations that loaded, never the damaged one');

    // 3. Retry is the person's; one read, and it fails the same way while still damaged, with no countdown.
    const beforeRetry = (await run('fx.calls()')).filter(o => /detail/i.test(o)).length;
    await run('fx.click("Retry")'); await sleep(500);
    const afterRetry = (await run('fx.calls()')).filter(o => /detail/i.test(o)).length;
    assert.equal(afterRetry - beforeRetry, 1, 'Retry makes exactly one read');
    assert.ok((await run('fx.reader()')).includes('cannot be shown in full'));
    assert.ok(!(await run('fx.timer()')));
    pass('Retry: exactly one read, same typed message, no countdown');

    // 4. The mixed conversation again: reopen keeps notice and sibling with no new read.
    const readsBeforeT02 = (await run('fx.calls()')).filter(o => /detail/i.test(o)).length;
    await open('Quarterly planning notes', 'fx.reader().includes("Budget stays flat")');
    await sleep(400);
    const added = (await run('fx.calls()')).filter(o => /detail/i.test(o)).length - readsBeforeT02;
    assert.equal(added, 0, 'reopening the mixed conversation reads nothing again');
    pass('reopen mixed thread: reads added = ' + added);
    await open('Invoice for March', 'fx.reader().includes("cannot be shown in full")');

    // The row of the damaged conversation still acts on it (Star here) without a read of the damaged detail. A write makes every cached conversation stale by design, so this comes last.
    const rowButtons = await run('fx.rowActions("Invoice for March")');
    const starLabel = rowButtons.find(l => /^Star$/.test(l));
    assert.ok(starLabel, 'the row offers Star');
    const readsBeforeStar = (await run('fx.calls()')).filter(o => /detail/i.test(o)).length;
    await run('fx.rowClick("Invoice for March", "Star")'); await sleep(500);
    assert.equal((await run('fx.calls()')).filter(o => /detail/i.test(o)).length, readsBeforeStar, 'acting on the damaged conversation reads no detail');
    assert.ok((await run('fx.rowActions("Invoice for March")')).includes('Remove star'), 'the star is set');
    pass('row action Star on the damaged conversation: acted, no detail read');
    await open('Quarterly planning notes', 'fx.reader().includes("Budget stays flat")');

    // 5. Exact selection and actions. The open message is the partial one: Reply and Reply all stay; Summarize works on verified text and says it is partial;
    // Forward and Reply with Jarvis follow the service, which refuses a body that is not whole. The healthy sibling above it has every action.
    const ids = (await run('fx.cards()')).map(c => c.id);
    assert.equal(ids.length, 3);
    const a = await run('fx.actions()');
    pass('bar on the partial message: ' + JSON.stringify(a));
    assert.equal(a['Reply'], false, 'Reply is available on the partial message');
    assert.equal(a['Reply all'], false, 'Reply all is available on the partial message');
    assert.equal(a['Forward'], true, 'Forward waits (the service refuses a body that is not whole)');
    assert.equal(a['Reply with Jarvis'], true, 'Reply with Jarvis waits (same reason)');
    assert.equal(a['Summarize'], false, 'Summarize works on the verified text');
    await run('fx.click("Summarize")');
    assert.match((await run('fx.asks')).at(-1), /incomplete/, 'the ask says the summary is incomplete');
    assert.equal((await run('fx.selection()'))?.messageId ?? null, ids[2], 'the selection names the partial message');
    await run('fx.pick(0)'); await sleep(300);
    assert.equal((await run('fx.selection()'))?.messageId ?? null, ids[0], 'the selection moves to exactly the healthy sibling');
    const healthy = await run('fx.actions()');
    pass('bar on the healthy sibling: ' + JSON.stringify(healthy));
    assert.equal(healthy['Forward'], false); assert.equal(healthy['Reply with Jarvis'], false); assert.equal(healthy['Summarize'], false);
    await run('fx.click("Summarize")');
    assert.equal((await run('fx.asks')).at(-1), 'Summarize this message.', 'a whole message is asked about plainly');
    await run('fx.pick(2)'); await sleep(300);
    assert.equal((await run('fx.selection()'))?.messageId ?? null, ids[2], 'back on the partial message');
    pass('selection: partial=' + ids[2] + ' healthy=' + ids[0]);
    await run('fx.openMore()'); await sleep(200);
    pass('More menu: ' + JSON.stringify(await run('fx.menu()')));
    await run('fx.closeMenu()');

    // 6. Unknown senders as the service now sends them (contract 922cbb8b2: `email` is an empty string, `unknown` is true). One conversation has a verified first message and an unknown
    // second one with a header name that looks like an address; two have a sender with no name at all (one with a valid Reply-To, one without); one still has the older shape without `email`.
    const unknown = { email: '', unknown: true };
    const seeds = { deliver: [
        ['t01', { subject: 'Re: Visit on Thursday', text: 'From nobody we can verify.', from: { ...unknown, name: 'Anna <anna@example.test>' } }],
        ['tu2', { subject: 'No sender at all', text: 'Hello from nobody.', from: unknown, replyTo: [{ email: 'reply@example.test' }] }],
        ['tu3', { subject: 'No sender and no Reply-To', text: 'Hello again.', from: unknown }],
        ['tu4', { subject: 'Older service shape', text: 'Hello, older.', from: { unknown: true } }],
    ] };
    const noToggle = async what => assert.equal((await run('fx.calls()')).filter(o => o === 'mailActions').length, 0, 'no read toggle: ' + what);
    // Each unread conversation Dan opens is marked read once; nothing else writes.
    const marked = async (count, what) => { await until('fx.calls().filter(o => o === "mailActions").length >= ' + count, what); await sleep(300); assert.equal((await run('fx.calls()')).filter(o => o === 'mailActions').length, count, what); };

    // 6a. The list and the reader.
    await run('fx.mount(' + JSON.stringify(seeds) + ')');
    await until('fx.rows().includes("No sender at all")', 'the list with unknown senders');
    for (const subject of ['No sender at all', 'No sender and no Reply-To', 'Older service shape', 'Re: Visit on Thursday']) {
        const row = await run('(() => { const r = fx.row(' + JSON.stringify(subject) + '); return r ? r.innerText.replace(/\\s+/g, " ") : null; })()');
        assert.match(row, /Unknown sender/, 'list row says Unknown sender: ' + subject);
        assert.ok(!/anna@example\.test/.test(row), 'the header name is not drawn as who wrote it in the list');
    }
    pass('list: four unknown-sender rows say "Unknown sender" (empty email, older shape without email, named and nameless)');
    const unreadBefore = await run('fx.unreadOf("No sender at all")');
    await open('Re: Visit on Thursday', 'fx.reader().includes("From nobody we can verify")');
    const reader = await run('fx.reader()');
    assert.ok(reader.includes('move the visit'), 'the verified sibling in the same conversation stays readable');
    assert.match(reader, /Unknown sender/);
    assert.ok(reader.includes('Anna <anna@example.test>'), 'the header name is shown as plain text');
    assert.equal(await run('fx.mailto()'), 0, 'the name never becomes a mail link');
    assert.deepEqual(await run('fx.notes()'), [], 'an unknown sender is not a damaged message');
    pass('reader: the verified sibling and the unknown sender are both readable; the name is plain text, not a link');
    await open('No sender at all', 'fx.reader().includes("Hello from nobody")');
    assert.match(await run('fx.reader()'), /Unknown sender/);
    assert.equal(unreadBefore, true);
    await until('fx.unreadOf("No sender at all") === false', 'opening marked it read');
    await open('Your order has shipped', 'fx.reader().includes("has shipped")');
    assert.ok(!/Unknown sender/.test(await run('fx.reader()')), 'a healthy conversation elsewhere is untouched');
    await marked(3, 'list and reader: one mark for each of the three unread conversations opened');
    pass('reader, nameless unknown sender: "Unknown sender"; marked read by opening; healthy conversation untouched; one mailActions call per opened unread conversation');

    // 6b. Home's Mail widget, the same synthetic mail.
    await run('fx.mount(' + JSON.stringify({ ...seeds, home: true }) + ')');
    await until('fx.homeRows().length > 3', 'Home rows');
    const rows = await run('fx.homeRows()');
    for (const subject of ['No sender at all', 'Older service shape', 'Re: Visit on Thursday']) {
        const row = rows.find(r => r.text.includes(subject));
        assert.ok(row, 'Home lists ' + subject);
        assert.match(row.label, /Unknown sender: /); assert.equal(row.initials, '?'); assert.ok(!/anna@example\.test/.test(row.text));
    }
    assert.ok(rows.some(r => !/Unknown sender/.test(r.text) && r.initials !== '?' && !r.label.includes('Unknown sender')), 'a healthy row is drawn as before: ' + JSON.stringify(rows.map(r => r.label)));
    await run('fx.homeOpen("No sender at all")');
    assert.deepEqual(await run('fx.homeEvents'), ['open tu2'], 'a row opens its own conversation');
    await noToggle('Home');
    pass('Home: unknown-sender rows read "Unknown sender" with "?" initials, a healthy row is unchanged, a row opens its conversation, no mailActions call');

    // 6c. Reply: a valid Reply-To is used; without one the editor is empty, says review and blocks Send; a typed recipient is kept and unblocks. No read toggle at any point.
    await run('fx.mount(' + JSON.stringify(seeds) + ')');
    await until('fx.rows().includes("No sender at all")', 'the list');
    await open('No sender at all', 'fx.reader().includes("Hello from nobody")');
    await run('fx.click("Reply")');
    await until('fx.writing() && fx.to() !== null', 'the reply editor');
    assert.equal(await run('fx.to()'), 'reply@example.test', 'a valid Reply-To addresses the reply');
    assert.equal(await run('fx.hint()'), '', 'no review hint when the service chose a recipient');
    assert.ok((await run('fx.reader()')).includes('Hello from nobody'), 'the original stays beside the reply editor');
    pass('Reply with a valid Reply-To: To = ' + await run('fx.to()') + ', no hint, the original still beside the editor');
    await marked(1, 'Reply with a Reply-To: only the open marked');

    await run('fx.mount(' + JSON.stringify(seeds) + ')');
    await until('fx.rows().includes("No sender and no Reply-To")', 'the list');
    await open('No sender and no Reply-To', 'fx.reader().includes("Hello again")');
    await run('fx.click("Reply")');
    await until('fx.writing() && fx.to() !== null', 'the reply editor without a recipient');
    assert.equal(await run('fx.to()'), '', 'nobody is guessed from an unknown sender');
    assert.match(await run('fx.hint()'), /Choose recipients\. Jarvis couldn’t verify the reply addresses\./);
    await run('fx.press("Review and send")');
    await until('fx.reviewing()', 'the review');
    let review = await run('fx.reviewing()');
    assert.match(review.text, /No one/); assert.equal(review.send, false, 'Send waits until someone is addressed');
    await run('fx.press("Keep editing")');
    await until('!fx.reviewing() && fx.writing()', 'back to the editor');
    const patchesBefore = (await run('fx.calls()')).filter(o => o === 'mailDraftPatch').length;
    await run('fx.type("friend@example.test")');
    await until('(fx.calls().filter(o => o === "mailDraftPatch").length) > ' + patchesBefore, 'the typed recipient saved');
    await until('fx.hint() === ""', 'the hint withdrawn');
    await run('fx.press("Review and send")');
    await until('fx.reviewing()', 'the review again');
    review = await run('fx.reviewing()');
    assert.match(review.text, /friend@example\.test/); assert.equal(review.send, true, 'the typed recipient unblocks Send');
    assert.ok((await run('fx.reader()')).includes('Hello again'), 'the original is still there');
    await marked(1, 'Reply without a Reply-To, typed recipient and review: only the open marked');
    pass('Reply without a Reply-To: To empty, hint shown, review shows "No one" and blocks Send; typed friend@example.test saved, hint gone, Send enabled; nothing was sent; the only mailActions call is the open\'s mark');

    window.destroy();
    return log;
};

app.whenReady().then(async () => {
    const log = await check();
    console.log(log.map(line => ' - ' + line).join('\n'));
    app.exit(0);
}).catch(error => {
    console.error('FAILED: ' + String(error && error.message || error));
    app.exit(1);
});
