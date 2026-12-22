// Run with Electron while the Vite dev server is listening on port 5178 (npx vite --port 5178).
// Renders Home's briefing widget against a counted synthetic server and checks: the single read, no read on any rotation,
// plain-text rendering with exact highlights, the controls and their hiding, hover / explicit pause / reduced motion,
// confirmed feedback written once, the expire-while-dismissing race, owner isolation, the quiet / unavailable / old / offline
// states, the explicit follow-up, edit mode, and the layout from wide to narrow. Nothing here is product data.
// Set BRIEFING_SHOTS to a folder to also write screenshots there.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-home-briefing-')));
const shots = process.env.BRIEFING_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    for (const css of ['tokens', 'components', 'polish']) await import('/src/design/' + css + '.css');
    await import('/src/home/home.css');
    const { BriefingWidget } = await import('/src/home/BriefingWidget.tsx');
    const { forgetBriefing, currentFollowUp, forgetFollowUp } = await import('/src/home/briefing-store.mjs');
    const { voiceModels } = await import('/src/chat/voice-model.ts');
    // What the device's Voice model is, as the server's profile says it: the same answer Settings publishes and every Voice press reads.
    const voiceProfile = model => ({
        scope: 'windows', revision: '1'.repeat(64), voice: 'marin', turnDetectionEagerness: 'medium', startupGreetingEnabled: true, noiseReduction: 'near_field', interruptResponse: true, speed: 1, englishStyle: 'natural',
        options: { voices: ['marin', 'cedar'], turnDetectionEagerness: ['auto', 'medium'], noiseReduction: ['near_field', 'off'], speed: { min: 0.25, max: 1.5, step: 0.05 }, interruptResponse: true, englishStyle: ['natural', 'british_masculine'], voiceModels: [{ id: 'realtime', available: true }, { id: 'live', available: true }] },
        appliesTo: 'next_session', voiceModel: model,
    });

    const calls = [], events = [];
    const iso = ms => new Date(Date.now() + ms).toISOString();
    const day = 86_400_000;
    const make = (id, headline, body, highlights, over = {}) => ({ id, revision: 'r1', headline, body, highlights, expiresAt: iso(day), feedback: null, ...over });
    const fixtures = () => [
        make('a', 'Saturday has opened up.', 'The rain should clear by lunch, and the afternoon is still free. How about a walk along the water?', ['opened up', 'walk along the water']),
        make('b', 'Mia\u2019s R&D note & the <b>plan</b>', 'It says "tomorrow" &amp; it&#39;s <i>literal</i>: **not bold** [not a link](x).', ['<b>plan</b>', '&amp;']),
        make('c', 'Your sister lands at six.', Array(2).fill('Her flight from Aarhus is on time. The train from the airport takes twenty minutes, so there is room for dinner before the evening gets going, and a table by the window would suit a first night back.').join(' '), ['lands at six']),
    ];
    const srv = { state: 'ready', items: fixtures(), fail: null, gone: false, generatedAt: iso(-60_000), outcome: 'queued', retry: null, owners: {}, delay: 30 };
    const feed = () => ({ state: srv.state, generatedAt: srv.state === 'ready' ? srv.generatedAt : null, items: srv.state === 'ready' ? (srv.owners[state.account] ?? srv.items).map(item => ({ ...item })) : [] });
    const state = { account: 'acct', width: 1100, height: 168, editing: false, reduced: false, voice: false, generation: 0 };
    const nothing = async () => { };
    window.jarvisWindow = {
        publishWorkspace: nothing, acknowledgeWorkspace: nothing, onWorkspaceEvent: () => () => { }, connectWorkspace: nothing, disconnectWorkspace: nothing,
        workspace: async (operation, params) => {
            calls.push({ operation, ...params });
            await new Promise(r => setTimeout(r, srv.delay));
            if (srv.fail) { if (srv.fail.status) return { refused: { status: srv.fail.status, message: 'refused' } }; throw new Error(srv.fail.message); }
            if (operation === 'homeBriefing') return feed();
            if (operation === 'homeBriefingRefresh') return { outcome: srv.outcome, retryAfterSeconds: srv.retry, current: feed() };
            if (operation === 'homeBriefingFeedback') {
                // A message that left the server meanwhile, or a revision that moved on, is answered with the current briefing.
                if (srv.gone) { srv.items = srv.items.filter(item => item.id !== params.id); srv.generatedAt = iso(0); }
                const at = srv.items.findIndex(item => item.id === params.id);
                if (at < 0 || params.expectedRevision !== srv.items[at].revision) return { refused: { status: 409, message: 'stale_briefing', current: feed() } };
                const item = srv.items[at];
                if (params.action === 'dismiss') srv.items.splice(at, 1);
                else srv.items[at] = { ...item, revision: 'r' + (Number(item.revision.slice(1)) + 1), feedback: params.action };
                srv.generatedAt = iso(0);
                return feed();
            }
            throw new Error('Unexpected read ' + operation);
        },
    };
    const controls = () => ({ editing: state.editing, title: 'Home', defaultTitle: 'Home', size: '24 \u00d7 4', move() { events.push('move'); }, grow() { events.push('grow'); }, remove() { events.push('remove'); }, edit() { events.push('edit'); } });
    function Test() {
        const [, bump] = R.useState(0);
        state.bump = () => bump(n => n + 1);
        // In the grid, the widget sits where Home puts it: the page's own padding and rows, with two siblings under it.
        const sibling = (name, rows) => R.createElement('section', { key: name, className: 'jv-panel jv-widget', 'data-widget': name, style: { '--w': 12, '--rows': rows } }, R.createElement('div', { style: { padding: 14 } }, name));
        return R.createElement('div', { className: 'jv', style: { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--page)' } },
            R.createElement('div', { className: 'jv jv-home-page' + (state.editing ? ' is-editing' : ''), style: state.grid ? { width: state.width, flex: 'none' } : { width: state.width, flex: 'none', padding: 16 } },
                R.createElement('div', { className: 'jv-home' }, R.createElement('div', { className: 'jv-widgets jv-layout-grid' + (state.editing ? ' is-editing' : '') },
                    state.hidden ? null : R.createElement('section', { className: 'jv-widget jv-briefing', 'data-widget': 'briefing', 'aria-label': 'Home', style: state.grid ? { '--w': 24, '--rows': 4 } : { '--w': 24, '--rows': 4, height: state.height } },
                        R.createElement(BriefingWidget, {
                            account: state.account, controls: controls(), reduced: state.reduced, voice: state.voice,
                            onChat: () => events.push('chat'), onVoice: ref => events.push('voice:' + ref.id + ':' + ref.revision),
                        })),
                    state.grid ? [sibling('activity', 6), sibling('calendar', 6)] : null))));
    }
    let root;
    const q = selector => document.querySelector(selector);
    // The dwell is 18 to 25 s. Fast mode shortens only timers of that kind, so rotation can be watched in a test.
    const wait = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => wait(fn, window.fx?.fast && ms >= 5000 && ms <= 26000 ? ms / 100 : ms, ...args);
    document.hasFocus = () => true;
    window.fx = {
        calls, events, state, srv, fast: false,
        make, fixtures, iso,
        reset() { forgetBriefing(); voiceModels.reset(); calls.length = 0; events.length = 0; srv.state = 'ready'; srv.items = fixtures(); srv.fail = null; srv.gone = false; srv.outcome = 'queued'; srv.retry = null; srv.owners = {}; srv.delay = 30; srv.generatedAt = iso(-60_000); },
        mount(over = {}) {
            root?.unmount();
            document.body.replaceChildren();
            Object.assign(state, { account: 'acct', width: 1100, height: 168, editing: false, reduced: false, voice: false, hidden: false, grid: false, generation: state.generation + 1 }, over);
            document.documentElement.dataset.motion = state.reduced ? 'reduced' : 'full';
            if (!document.documentElement.hasAttribute('data-theme')) document.documentElement.setAttribute('data-theme', 'dark');
            root = createRoot(document.body.appendChild(document.createElement('div')));
            root.render(R.createElement(Test, { key: state.generation }));
        },
        set(over) { Object.assign(state, over); document.documentElement.dataset.motion = state.reduced ? 'reduced' : 'full'; state.bump(); },
        theme: name => document.documentElement.setAttribute('data-theme', name),
        click: label => {
            const el = [...document.querySelectorAll('button, [role=menuitem]')].find(b => b.getAttribute('aria-label') === label || b.textContent.trim() === label);
            if (!el) throw new Error('No button ' + label);
            el.click();
        },
        has: label => [...document.querySelectorAll('button')].some(b => b.getAttribute('aria-label') === label || b.textContent.trim() === label),
        lead: () => q('.jv-briefing__msg:not(.is-leaving) .jv-briefing__lead')?.textContent ?? null,
        bodyText: () => q('.jv-briefing__msg:not(.is-leaving) .jv-briefing__body')?.textContent ?? null,
        marks: () => [...document.querySelectorAll('.jv-briefing__msg:not(.is-leaving) .jv-briefing__mark')].map(m => m.textContent),
        ops: () => calls.map(c => c.operation),
        hover(on) {
            const el = q('.jv-briefing__in');
            el.dispatchEvent(new PointerEvent(on ? 'pointerover' : 'pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: null }));
        },
        blurWindow() { document.hasFocus = () => false; window.dispatchEvent(new Event('blur')); }, focusWindow() { document.hasFocus = () => true; window.dispatchEvent(new Event('focus')); },
        stage: () => q('.jv-briefing__stage'),
        followUp: () => currentFollowUp(), clearFollowUp: () => forgetFollowUp(),
        voiceModel: model => { voiceModels.bind(state.account, async () => voiceProfile(model)); voiceModels.publish(state.account, voiceProfile(model)); },
        colours() {
            const probe = document.createElement('span');
            probe.style.color = 'var(--accent-ink)';
            q('.jv-briefing__in').appendChild(probe);
            const accent = getComputedStyle(probe).color;
            probe.remove();
            const mark = q('.jv-briefing__mark');
            return { accent, mark: mark && getComputedStyle(mark).color };
        },
        fit() {
            const stage = q('.jv-briefing__stage'), lead = q('.jv-briefing__msg:not(.is-leaving) .jv-briefing__lead'), body = q('.jv-briefing__msg:not(.is-leaving) .jv-briefing__body'), section = q('[data-widget=briefing]');
            const box = section.getBoundingClientRect(), bar = q('.jv-briefing__tools').getBoundingClientRect();
            return {
                lead: parseFloat(getComputedStyle(lead).fontSize), body: body ? parseFloat(getComputedStyle(body).fontSize) : 0,
                leadWeight: getComputedStyle(lead).fontWeight, family: getComputedStyle(lead).fontFamily.slice(0, 20),
                scrolls: stage.scrollHeight > stage.clientHeight + 1, sideScroll: section.scrollWidth > section.clientWidth + 1,
                barInside: bar.left >= box.left - 0.5 && bar.right <= box.right + 0.5 && bar.bottom <= box.bottom + 0.5,
                leadWidth: Math.round(lead.getBoundingClientRect().width), sectionWidth: Math.round(box.width), stageHeight: stage.clientHeight, contentHeight: stage.scrollHeight,
                chrome: !!q('.jv-panel__head, h3, h2, img, canvas, svg:not(button svg)') || getComputedStyle(section).backgroundImage !== 'none' || getComputedStyle(section).boxShadow !== 'none',
                panel: { radius: parseFloat(getComputedStyle(section).borderTopLeftRadius), filled: getComputedStyle(section).backgroundColor !== 'rgba(0, 0, 0, 0)' },
            };
        },
        // Where the message sits in the panel: its inset against the page's panel padding, how much of the width it uses and whether the last control's glyph stands on the same right edge as the text.
        textRoom() {
            const section = q('[data-widget=briefing]'), box = section.getBoundingClientRect(), msgs = q('.jv-briefing__msgs');
            const msg = q('.jv-briefing__msg:not(.is-leaving)'), lead = msg.querySelector('.jv-briefing__lead'), body = msg.querySelector('.jv-briefing__body');
            const probe = document.createElement('div'); probe.style.cssText = 'position:absolute;visibility:hidden;width:var(--jv-pad)'; section.appendChild(probe);
            const pad = probe.getBoundingClientRect().width; probe.remove();
            const border = parseFloat(getComputedStyle(section).borderLeftWidth), glyph = [...document.querySelectorAll('.jv-briefing__tools button svg')].pop();
            const leadBox = lead.getBoundingClientRect(), bodyBox = body && body.getBoundingClientRect(), msgsBox = msgs.getBoundingClientRect(), stage = q('.jv-briefing__stage');
            const lines = el => el ? Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)) : 0;
            // A scrollbar takes its share of the right side only when the message is long enough to scroll.
            const bar = stage.offsetWidth - stage.clientWidth;
            return {
                pad, inset: leadBox.left - box.left - border, rightInset: box.right - border - msgsBox.right - bar,
                glyphRight: glyph ? Math.round((msgsBox.right - glyph.getBoundingClientRect().right) * 10) / 10 : null,
                leadWidth: leadBox.width, bodyWidth: bodyBox ? bodyBox.width : 0, bodyFont: body ? parseFloat(getComputedStyle(body).fontSize) : 0,
                text: msgsBox.width, leadLines: lines(lead), bodyLines: lines(body),
                leadEnd: Math.round(leadBox.right - box.left), card: Math.round(box.width),
            };
        },
        // The card as one message: nothing but the controls and the message in it, and where its first line starts.
        chrome() {
            const section = q('[data-widget=briefing]'), box = section.getBoundingClientRect(), inner = q('.jv-briefing__in'), stage = q('.jv-briefing__stage');
            const lead = q('.jv-briefing__msg:not(.is-leaving) .jv-briefing__lead');
            const rules = [...inner.querySelectorAll('*')].filter(el => !el.closest('button, .jv-panel-tools, .jv-widget__size') && ['Top', 'Right', 'Bottom', 'Left'].some(side => parseFloat(getComputedStyle(el)['border' + side + 'Width']) > 0 && getComputedStyle(el)['border' + side + 'Style'] !== 'none'));
            const first = lead && lead.getBoundingClientRect();
            return {
                head: !!section.querySelector('.jv-briefing__head'),
                headings: section.querySelectorAll('h1, h2, h3, h4, h5, h6, [role=heading], hr, [role=separator]').length,
                rules: rules.map(el => el.className.toString().slice(0, 30)),
                stage: [...stage.children].map(el => el.className.toString().split(' ')[0]),
                top: first ? Math.round((first.top - box.top) * 10) / 10 : null,
            };
        },
        // Every piece of text, placeholder bar and Retry button on the card against every control, caught wherever they stand, a leaving message included.
        reading() {
            const rect = el => el.getBoundingClientRect(), section = q('[data-widget=briefing]');
            const controls = [...section.querySelectorAll('.jv-briefing__tools button, .jv-briefing__tools .jv-briefing__split, .jv-briefing__issue button')].map(el => ({ name: el.getAttribute('aria-label') ?? el.className.toString().slice(0, 24), box: rect(el) }));
            const content = [];
            for (const root of section.querySelectorAll('.jv-briefing__msg, .jv-briefing__quiet p, .jv-briefing__issue span')) {
                const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
                for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                    if (!node.textContent.trim()) continue;
                    const range = document.createRange(); range.selectNodeContents(node);
                    // A text rect is the font's content area, a few pixels taller than the line it sits on, so it is trimmed to the line before it is held against a control.
                    for (const box of range.getClientRects()) if (box.width > 0 && box.height > 0) content.push({ text: node.textContent.trim().slice(0, 18), box: { left: box.left, right: box.right, top: box.top + 3, bottom: box.bottom - 3 }, lead: !!node.parentElement.closest('.jv-briefing__lead'), leaving: !!root.closest('.is-leaving') });
                }
            }
            for (const el of section.querySelectorAll('.jv-briefing__sketch, .jv-briefing__quiet .jv-btn')) content.push({ text: el.className.toString().slice(0, 18), box: rect(el), lead: false, leaving: false });
            const hit = (a, b) => a.left < b.right - .5 && b.left < a.right - .5 && a.top < b.bottom - .5 && b.top < a.bottom - .5;
            const under = content.flatMap(piece => controls.filter(control => hit(piece.box, control.box)).map(control => piece.text + ' under ' + control.name));
            const tools = q('.jv-briefing__tools'), toolsBox = tools && rect(tools), stage = q('.jv-briefing__stage'), notice = q('.jv-briefing__issue');
            const settled = content.filter(piece => !piece.leaving), beside = toolsBox ? settled.filter(piece => piece.box.top < toolsBox.bottom - 1) : [];
            const below = toolsBox ? settled.filter(piece => piece.box.top >= toolsBox.bottom - 1 && !piece.text.startsWith('jv-')) : [];
            return {
                under, pieces: content.length, leaving: content.filter(piece => piece.leaving).length,
                beside: beside.length, besideEnd: beside.length ? Math.round(Math.max(...beside.map(piece => piece.box.right))) : null, toolsLeft: toolsBox ? Math.round(toolsBox.left) : null,
                belowEnd: below.length ? Math.round(Math.max(...below.map(piece => piece.box.right))) : null, toolsBottom: toolsBox ? Math.round(toolsBox.bottom) : null, toolsHeight: toolsBox ? Math.round(toolsBox.height) : 0,
                noticeBelow: notice ? rect(notice).top >= rect(stage).bottom - 1 : null,
            };
        },
        // Selecting the next message and reading the card in the next frames, while the old one is still leaving.
        async crossfade() {
            fx.click('Next message');
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            return fx.reading();
        },
        // A Danish message with long compound words, to read beside the controls at the narrowest and the widest.
        useDanish() {
            srv.items = [
                make('d1', 'Din søster lander klokken seks, og toget kører direkte ind til byen.', 'Hendes fly fra Aarhus lander efter planen, og toget fra lufthavnen tager kun tyve minutter. Jeg har set på Sundhedsforsikringsselskabernes regning og på Landbrugsfagligeuddannelsesinstitutionernes tilmelding. Et bord ved vinduet passer fint til en første aften hjemme, og vejrudsigten lover tørvejr hele vejen fra stationen til døren.', ['lander klokken seks']),
                make('d2', 'Lørdag er blevet åben.', 'Regnen klarer op til frokost, og eftermiddagen er stadig fri. Hvad med en gåtur langs vandet?', ['åben']),
                make('d3', 'Pakken fra Postnord er på vej.', 'Den leveres i morgen mellem otte og tolv.', ['Postnord']),
            ];
        },
        // The whole widget as the owner sees it: where each control is, whether anything covers or clips it, and how readable it is at rest.
        layout() {
            const section = q('[data-widget=briefing]'), box = section.getBoundingClientRect();
            const rgb = value => { const m = value.match(/[\d.]+/g).map(Number); return m.slice(0, 3).map(n => (value.startsWith('color(') ? n * 255 : n)); };
            const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }; return .2126 * f(r) + .7152 * f(g) + .0722 * f(b); };
            const ratio = (a, b) => { const [x, y] = [lum(rgb(a)), lum(rgb(b))].sort((m, n) => n - m); return (x + .05) / (y + .05); };
            const surface = getComputedStyle(section).backgroundColor;
            const controls = [...document.querySelectorAll('.jv-briefing__tools button')].map(button => {
                const r = button.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return { label: button.getAttribute('aria-label'), inside: r.left >= box.left + 1 - .5 && r.right <= box.right - 1 + .5 && r.top >= box.top && r.bottom <= box.bottom - 1 + .5, reachable: !!hit && button.contains(hit), width: r.width, height: r.height, ratio: ratio(getComputedStyle(button).color, surface), rect: [r.left, r.top, r.right, r.bottom] };
            });
            // Two controls that share any area are overlapping, however each one looks on its own.
            const overlap = controls.flatMap((a, i) => controls.slice(i + 1).filter(b => a.rect[0] < b.rect[2] - .5 && b.rect[0] < a.rect[2] - .5 && a.rect[1] < b.rect[3] - .5 && b.rect[1] < a.rect[3] - .5).map(b => a.label + '/' + b.label));
            const dots = [...document.querySelectorAll('.jv-briefing__dot')];
            const active = dots.find(dot => dot.hasAttribute('aria-current'));
            const pill = active && getComputedStyle(active, '::before');
            const quiet = dots.find(dot => !dot.hasAttribute('aria-current'));
            const bar = q('.jv-briefing__tools'), barBox = bar.getBoundingClientRect(), stage = q('.jv-briefing__stage'), stageBox = stage.getBoundingClientRect();
            const others = [...document.querySelectorAll('.jv-widget:not(.jv-briefing)')].map(el => el.getBoundingClientRect());
            const spill = [...section.querySelectorAll('*')].filter(el => el.getBoundingClientRect().right > box.right + .5 && getComputedStyle(el).position !== 'absolute').map(el => el.className.toString().slice(0, 40) + ':' + Math.round(el.getBoundingClientRect().right - box.right)).slice(0, 6);
            const headline = q('.jv-briefing__msg:not(.is-leaving) .jv-briefing__lead');
            stage.scrollTop = 0;
            const top = headline.getBoundingClientRect().top >= stage.getBoundingClientRect().top - 1;
            let opacity = 1; for (let el = bar; el; el = el.parentElement) opacity *= parseFloat(getComputedStyle(el).opacity);
            // A control's hint is a pseudo-element, so measure it from its computed box: it must open inside the stage, where nothing clips it.
            const tipsOut = [...document.querySelectorAll('.jv-briefing__tools [data-tip]')].flatMap(button => {
                const cs = getComputedStyle(button, '::after'), r = button.getBoundingClientRect(), m = new DOMMatrixReadOnly(cs.transform === 'none' ? undefined : cs.transform);
                const pad = cs.boxSizing === 'border-box' ? () => 0 : key => parseFloat(cs[key]) || 0;
                const num = key => parseFloat(cs[key]) || 0, w = num('width') + pad('paddingLeft') + pad('paddingRight'), h = num('height') + pad('paddingTop') + pad('paddingBottom');
                const left = r.left + (cs.left === 'auto' ? r.width - num('right') - w : num('left')) + m.m41, top = r.top + (cs.top === 'auto' ? r.height - num('bottom') - h : num('top')) + m.m42;
                const inside = left >= stageBox.left - .5 && left + w <= stageBox.left + stage.clientWidth + .5 && top >= stageBox.top - .5 && top + h <= stageBox.bottom + .5;
                return inside ? [] : [button.getAttribute('aria-label') + ':' + [left, top, left + w, top + h].map(Math.round).join(',') + ' in ' + [stageBox.left, stageBox.top, stageBox.left + stage.clientWidth, stageBox.bottom].map(Math.round).join(',')];
            });
            return {
                tipsOut,
                controls, overlap, labels: controls.map(c => c.label), opacity, spill, top, scrolls: stage.scrollHeight > stage.clientHeight + 1,
                sideScroll: (q('.jv-home').scrollWidth > q('.jv-home').clientWidth + 1) || spill.length > 0 || stage.scrollWidth > stage.clientWidth + 1,
                stageOver: [...stage.querySelectorAll('*')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > stageBox.left + stage.clientWidth + .5 || r.left < stageBox.left - 1); }).map(el => el.tagName + '.' + el.className.toString().slice(0, 30) + ':' + Math.round(el.getBoundingClientRect().left - stageBox.left) + '/' + Math.round(el.getBoundingClientRect().right - stageBox.left - stage.clientWidth)).slice(0, 6), stageSide: stage.scrollWidth - stage.clientWidth,
                barInside: tipsOut.length === 0 && barBox.left >= box.left && barBox.right <= box.right && barBox.bottom <= box.bottom,
                stageHeight: Math.round(stageBox.height), toolsHeight: Math.round(barBox.height), toolsInStage: barBox.top >= stageBox.top - .5 && barBox.top <= stageBox.top + 6, gapBelow: Math.round((box.bottom - stageBox.bottom) * 10) / 10, gapAbove: Math.round((barBox.top - box.top) * 10) / 10,
                dots: dots.length, pillWidth: pill ? parseFloat(pill.width) : 0, pillHeight: pill ? parseFloat(pill.height) : 0, dotWidth: quiet ? parseFloat(getComputedStyle(quiet, '::before').width) : 0,
                dotRatio: quiet ? ratio(getComputedStyle(quiet, '::before').backgroundColor, surface) : 0,
                apart: others.every(o => o.left >= box.right || o.right <= box.left || o.top >= box.bottom - .5 || o.bottom <= box.top + .5), siblings: others.length,
                width: Math.round(box.width), height: Math.round(box.height), page: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
                talk: (() => { const t = q('.jv-briefing__talk'); return t ? { round: parseFloat(getComputedStyle(t).borderTopLeftRadius) >= t.getBoundingClientRect().width / 2 - .5, ring: getComputedStyle(t).boxShadow !== 'none' } : null; })(),
            };
        },
        // Words of one owner that are on screen at any instant, caught as the page changes and every frame.
        watch(words) {
            const hits = new Set(), sample = () => { const text = document.body.innerText; for (const word of words) if (text.includes(word)) hits.add(word); };
            const observer = new MutationObserver(() => { if (!arming) sample(); }); let arming = true; setTimeout(() => { arming = false; }, 0); observer.observe(document.body, { subtree: true, childList: true, characterData: true });
            let on = true, first = true; const tick = () => { if (on) { if (!first) sample(); first = false; requestAnimationFrame(tick); } }; tick();
            window.fxWatch = () => { on = false; observer.disconnect(); return [...hits]; };
        },
        many(count) {
            const more = ['Dinner is booked.', 'The car is ready.', 'Rain tomorrow.', 'A parcel arrives.'].map((text, at) => make('m' + at, text, 'A short line of detail for this one.', [text.split(' ')[0]]));
            srv.items = fixtures().concat(more).slice(0, count);
        },
        fitWidth(target) {
            const section = q('[data-widget=briefing]'); state.width += target - section.clientWidth; state.bump();
        },
        settle() { document.getAnimations().forEach(a => { try { a.finish(); } catch { } }); return !document.querySelector('.jv-briefing__msg.is-leaving'); },
        active: () => document.activeElement?.getAttribute('aria-label') ?? null,
        focusLabel(label) { const el = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label); el.focus(); return document.activeElement === el; },
        pressed: label => [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label)?.getAttribute('aria-pressed') ?? null,
        disabledOf: labels => labels.map(label => [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label)?.disabled),
        // What the panel is made of, top to bottom, apart from the edit handles: the message with its controls, and the notice when there is one.
        parts: () => [...q('.jv-briefing__in').children].map(el => el.className.toString().split(' ')[0]).filter(name => name && !/^jv-(panel-tools|widget__size)$/.test(name)),
        // In edit mode the handles and the controls must not share any area.
        editOverlap() {
            const rect = el => el.getBoundingClientRect(), mine = [...document.querySelectorAll('.jv-briefing__tools button')];
            const handles = [...document.querySelectorAll('[data-widget=briefing] .jv-panel-tools button, [data-widget=briefing] .jv-widget__size, [data-widget=briefing] .jv-widget__dim')];
            const hit = (a, b) => a.left < b.right - .5 && b.left < a.right - .5 && a.top < b.bottom - .5 && b.top < a.bottom - .5;
            return { controls: mine.length, handles: handles.length, clashes: mine.flatMap(m => handles.filter(h => hit(rect(m), rect(h))).map(h => m.getAttribute('aria-label') + '/' + (h.getAttribute('aria-label') ?? h.className))) };
        },
        body: () => document.body.innerText,
    };
});

const check = async () => {
    const assert = require('node:assert/strict');
    const window = new BrowserWindow({ show: false, width: 1200, height: 420, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const load = async () => { await window.loadURL('http://127.0.0.1:5178/scripts/check-hooks.html'); await window.webContents.executeJavaScript('(' + setup.toString() + ')()'); };
    const run = code => window.webContents.executeJavaScript('(async()=>{try{return await (' + code + ')}catch(e){throw new Error(e&&e.message||String(e))}})()');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(expression, what) {
        for (let i = 0; i < 160; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
        throw new Error('Timed out: ' + (what ?? expression) + '\n' + (await run('fx.body()')).slice(0, 1200));
    }
    const eq = async (code, expected, what) => assert.deepEqual(await run(code), expected, what ?? code);
    // A picture is taken only once the wanted message is the one on screen and its transition has finished.
    const settled = async expected => {
        if (expected) await until('fx.lead()===' + JSON.stringify(expected), 'the message ' + expected);
        await until('fx.settle()', 'the transition to finish');
        await sleep(100);
        if (expected) assert.equal(await run('fx.lead()'), expected, 'the message did not change while settling');
    };
    const shot = async (name, expected) => {
        await settled(expected);
        if (!shots) return;
        // The hidden test window does not tick CSS animations, so settle them for the picture.
        await sleep(300);
        await run('document.getAnimations().forEach(a => { try { a.finish(); } catch {} })');
        window.webContents.invalidate();
        await sleep(300);
        if (expected) assert.equal(await run('fx.lead()'), expected, 'the message did not change before the picture');
        fs.writeFileSync(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG());
    };
    const resize = async (w, h) => {
        // A window the desktop has minimised reports no size at all; bring it back before sizing it.
        if (window.isMinimized()) window.showInactive();
        window.setContentSize(w, h);
        // The window takes a moment to reach its size and the page a moment more to lay itself out at it; measure only once both have.
        let inner = 0;
        for (let i = 0; i < 80; i++) {
            inner = await run('window.innerWidth');
            if (Math.abs(inner - w / window.webContents.getZoomFactor()) <= 3) break;
            await sleep(50);
        }
        assert.ok(Math.abs(inner - w / window.webContents.getZoomFactor()) <= 3, 'the window did not reach ' + w + ' px (it is ' + inner + ' px, content ' + JSON.stringify(window.getContentSize()) + ', minimised ' + window.isMinimized() + ', visible ' + window.isVisible() + ')');
        await sleep(250);
    };
    await load();
    if (shots) window.showInactive();
    const log = [], pass = text => log.push(text);
    const lead = () => run('fx.lead()');

    // 1. One read, loading before it, plain text with the server's own words, and exact highlights in the theme colour.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('document.querySelector("[aria-busy=true]")', 'loading outline');
    await until('fx.lead()');
    await eq('fx.ops()', ['homeBriefing']);
    assert.equal(await lead(), 'Saturday has opened up.');
    await eq('fx.marks()', ['opened up', 'walk along the water']);
    await eq('fx.has("Next message")', true);
    const colours = await run('fx.colours()');
    assert.equal(colours.mark, colours.accent, 'the highlight is the theme primary');
    const fit = await run('fx.fit()');
    assert.ok(!fit.scrolls && !fit.sideScroll && fit.barInside && !fit.chrome, 'wide: nothing is clipped and the panel is flat, with no heading, picture, gradient or shadow: ' + JSON.stringify(fit));
    assert.ok(fit.panel.filled && fit.panel.radius >= 10, 'the panel is a filled, rounded surface: ' + JSON.stringify(fit.panel));
    assert.ok(fit.lead >= 26 && fit.lead <= 32 && fit.body >= 16 && fit.body <= 19 && fit.leadWeight === '500' && /Geist/.test(fit.family), 'wide sizes: ' + JSON.stringify(fit));
    await shot('briefing-wide-dark');
    pass('One read on mount; the message is plain text with the server\'s two phrases in theme primary; wide sizes ' + fit.lead + '/' + fit.body + ' px');

    // 2. Rotation by hand never reads, wraps, and the dots follow.
    await run('fx.click("Next message")');
    assert.equal(await lead(), 'Mia\u2019s R&D note & the <b>plan</b>');
    await eq('document.querySelectorAll(".jv-briefing__msg b, .jv-briefing__msg i, .jv-briefing__msg a, .jv-briefing__msg strong").length', 0, 'markup-like text stays text');
    assert.equal(await run('fx.bodyText()'), 'It says "tomorrow" &amp; it&#39;s <i>literal</i>: **not bold** [not a link](x).');
    await eq('fx.marks()', ['<b>plan</b>', '&amp;'], 'phrases are lit by exact text, in the headline and then the body, and are not decoded');
    await run('fx.click("Next message")');
    await run('fx.click("Next message")');
    assert.equal(await lead(), 'Saturday has opened up.', 'next wraps');
    await run('fx.click("Previous message")');
    assert.equal(await lead(), 'Your sister lands at six.', 'previous wraps');
    await run('fx.click("Message 2 of 3")');
    assert.equal(await lead(), 'Mia\u2019s R&D note & the <b>plan</b>');
    await eq('document.querySelector(".jv-briefing__dot[aria-current]")===document.querySelectorAll(".jv-briefing__dot")[1]', true);
    await sleep(300);
    await eq('fx.ops()', ['homeBriefing'], 'six manual moves made no request');
    pass('Next, previous and the dots wrap and made no request; apostrophe, ampersand and markup-like text stay plain');

    // 3. Automatic rotation, hover and focus holds, explicit pause (kept), inactive window.
    await run('fx.fast=true');
    await run('fx.mount()');
    await until('fx.lead()');
    await until('fx.lead()==="Mia\u2019s R&D note & the <b>plan</b>"', 'automatic rotation');
    await run('fx.hover(true)');
    const held = await lead();
    await sleep(700);
    assert.equal(await lead(), held, 'hover holds the message');
    await run('fx.hover(false)');
    await until('fx.lead()!==' + JSON.stringify(held), 'resumes after hover');
    await run('fx.blurWindow()');
    const still = await lead();
    await sleep(700);
    assert.equal(await lead(), still, 'an inactive window holds the message');
    await run('fx.focusWindow()');
    await until('fx.lead()!==' + JSON.stringify(still), 'resumes when the window returns');
    await run('fx.click("Pause rotation")');
    const paused = await lead();
    await sleep(700);
    assert.equal(await lead(), paused, 'explicit pause holds');
    await run('fx.mount()');
    await until('fx.lead()');
    await eq('fx.has("Play rotation")', true, 'the explicit pause is kept when Home is shown again');
    await run('fx.click("Next message")');
    const manual = await lead();
    await sleep(700);
    assert.equal(await lead(), manual, 'still paused after a manual move');
    await run('fx.click("Play rotation")');
    await until('fx.lead()!==' + JSON.stringify(manual), 'play resumes');
    await eq('fx.ops()', ['homeBriefing'], 'rotation never read: one read in all');
    await run('fx.fast=false');
    pass('Rotation turns by itself, holds on hover, an inactive window and explicit pause (kept), and read nothing');

    // 4. Reduced motion: no automatic rotation, no animation, manual works, explicit play is honoured.
    await run('fx.fast=true');
    await run('fx.reset()');
    await run('fx.mount({reduced:true})');
    await until('fx.lead()');
    const first = await lead();
    await sleep(900);
    assert.equal(await lead(), first, 'reduced motion does not rotate by itself');
    await eq('fx.has("Play rotation")', true);
    await eq('getComputedStyle(document.querySelector(".jv-briefing__msg")).animationName', 'none', 'no entrance animation');
    await run('fx.click("Next message")');
    assert.notEqual(await lead(), first, 'manual rotation works');
    await eq('document.querySelectorAll(".jv-briefing__msg.is-leaving").length', 0, 'no crossfade layer');
    await run('fx.click("Play rotation")');
    const reducedAt = await lead();
    await until('fx.lead()!==' + JSON.stringify(reducedAt), 'explicit play under reduced motion');
    await run('fx.fast=false');
    pass('Reduced motion: manual by default, no animation, and play is an explicit choice');

    // 5. The light: once, only over accent glyphs, never when motion is reduced.
    await run('fx.reset()');
    await run('fx.fast=true');
    await run('fx.mount()');
    await until('document.querySelector(".jv-briefing__in.is-sweeping")', 'the light travels');
    const sweep = await run('(()=>{const m=document.querySelector(".jv-briefing__mark"),s=getComputedStyle(m);return {clip:s.webkitBackgroundClip||s.backgroundClip,anim:s.animationName,plain:getComputedStyle(document.querySelector(".jv-briefing__lead")).animationName}})()');
    assert.equal(sweep.clip, 'text');
    assert.match(sweep.anim, /jv-briefing-glint/);
    assert.equal(sweep.plain, 'none', 'only the accent glyphs move');
    await until('!document.querySelector(".jv-briefing__in.is-sweeping")', 'the light stops');
    await run('fx.fast=false');
    pass('The light crosses only accent glyphs, once, and stops');

    // 6. Controls: feedback is confirmed by the server and written once; dismiss removes only after the answer.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.click("Good message")');
    await run('fx.click("Good message")');
    await until('document.querySelector("[aria-label=\\"Good message\\"][aria-pressed=true]")');
    await eq('fx.calls.filter(c=>c.operation==="homeBriefingFeedback").map(c=>c.id+":"+c.expectedRevision+":"+c.action)', ['a:r1:up'], 'one write for a double click, with the revision');
    await run('fx.click("Good message")');
    await sleep(150);
    await eq('fx.calls.filter(c=>c.operation==="homeBriefingFeedback").length', 1, 'the chosen thumb is not written again');
    await run('fx.click("Not helpful")');
    await until('document.querySelector("[aria-label=\\"Not helpful\\"][aria-pressed=true]")');
    await eq('fx.calls.filter(c=>c.operation==="homeBriefingFeedback").map(c=>c.expectedRevision+":"+c.action).join()', 'r1:up,r2:down');
    await run('fx.click("Dismiss this message")');
    await until('fx.lead()!=="Saturday has opened up."');
    await eq('fx.srv.items.length', 2);
    await eq('fx.has("Next message")', true);
    await eq('fx.ops().filter(o=>o==="homeBriefing").length', 1, 'the confirmed writes returned the briefing: no extra read');
    pass('Thumbs and dismiss are applied from the server\'s answer, written once with the revision, and read nothing more');

    // 7. The message leaves the server while it is being dismissed: the 409 carries the current briefing, so one notice and no re-read.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('(()=>{fx.srv.gone=true;})()');
    await run('fx.click("Dismiss this message")');
    await until('document.body.innerText.includes("That message changed. Showing the latest.")');
    await eq('fx.calls.filter(c=>c.operation==="homeBriefingFeedback").length', 1);
    await eq('fx.ops().filter(o=>o==="homeBriefing").length', 1, 'the 409 carried the current briefing: no re-read');
    await eq('fx.srv.items.some(i=>i.id==="a")', false);
    assert.notEqual(await lead(), 'Saturday has opened up.', 'the message that left is not shown any more');
    pass('A dismissal that races the server is answered with the current briefing, adopted without a re-read, with one notice');

    // 8. Expiry by the clock, also while paused.
    await run('fx.reset()');
    await run('(()=>{fx.srv.items=[fx.make("x","Short lived.","Gone in a moment.",["Short"],{expiresAt:fx.iso(1500)}),fx.make("y","Stays.","Still here.",["Stays"])];})()');
    await run('fx.mount()');
    await until('fx.lead()==="Short lived."');
    await run('fx.click("Pause rotation")');
    await until('fx.lead()==="Stays."', 'the expired item leaves on time while paused');
    await eq('fx.has("Next message")', false, 'one message: no rotation controls');
    pass('An item leaves at its expiry time even while paused, and one message hides the rotation controls');

    // 9. Owners are separate, and a hidden or unmounted widget reads nothing.
    await run('fx.reset()');
    await run('fx.mount({hidden:true})');
    await sleep(500);
    await eq('fx.calls.length', 0, 'a widget that is not on Home reads nothing');
    await run('fx.mount({account:"dan"})');
    await until('fx.lead()');
    await run('fx.set({account:"other"})');
    await until('fx.calls.length===2');
    await eq('fx.calls.map(c=>c.operation)', ['homeBriefing', 'homeBriefing']);
    await run('fx.set({account:null})');
    await until('document.body.innerText.includes("Sign in to see Home.")');
    await eq('fx.calls.length', 2, 'no owner, no read');
    // Even when the next owner's message is already at hand, nothing of the last owner is drawn, not for one frame and not while it would be leaving.
    await run('fx.reset()');
    await run('(()=>{fx.srv.owners={other:[fx.make("z1","Other owner first.","Their own words.",["first"]),fx.make("z2","Other owner second.","More of theirs.",["second"])]};})()');
    await run('fx.mount({account:"dan"})');
    await until('fx.lead()==="Saturday has opened up."');
    await run('fx.set({account:"other"})');
    await until('fx.lead()==="Other owner first."');
    await run('fx.click("Next message")');
    await until('fx.lead()==="Other owner second."');
    await run('fx.watch(["Other owner","Their own words","More of theirs"])');
    await run('fx.set({account:"dan"})');
    await until('fx.lead()==="Saturday has opened up."');
    await sleep(500);
    assert.deepEqual(await run('window.fxWatch()'), [], 'back to the first owner: nothing of the other owner appeared, not even while leaving');
    await run('fx.click("Next message")');
    await until('fx.lead()==="Mia\u2019s R&D note & the <b>plan</b>"');
    await run('fx.watch(["Saturday","Mia","sister","opened up","walk along"])');
    await run('fx.set({account:"other"})');
    await until('fx.lead()==="Other owner first."||fx.lead()==="Other owner second."');
    await sleep(500);
    assert.deepEqual(await run('window.fxWatch()'), [], 'to the other owner: nothing of the first owner appeared, not even while leaving');
    await eq('fx.lead()', 'Other owner first.', 'a new owner starts at the first message');
    await run('fx.reset()');    pass('Hidden or unmounted: no read. A new owner reads for themselves and shows nothing of the last one');

    // 10. States: quiet, unavailable, old server, offline with the last message kept.
    await run('fx.reset()');
    await run('(()=>{fx.srv.state="empty";})()');
    await run('fx.mount()');
    await until('document.body.innerText.includes("Nothing for Home right now.")');
    await eq('fx.has("Next message")||fx.has("Good message")', false);
    await shot('briefing-empty-dark');
    await run('fx.reset()');
    await run('(()=>{fx.srv.state="unavailable";})()');
    await run('fx.mount()');
    await until('document.body.innerText.includes("Home is unavailable right now.")');
    await eq('fx.has("Retry")', true);
    await run('fx.reset()');
    await run('(()=>{fx.srv.fail={status:404};})()');
    await run('fx.mount()');
    await until('document.body.innerText.includes("This server does not offer Home yet.")');
    await eq('fx.has("Retry")', false, 'an old server is not retried');
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('(()=>{fx.srv.fail={message:"Jarvis could not reach the server."};})()');
    await run('fx.click("Look again")');
    await until('document.body.innerText.includes("Jarvis could not look again")||document.body.innerText.includes("Offline")');
    assert.equal(await lead(), 'Saturday has opened up.', 'the last message stays');
    await shot('briefing-offline-dark');
    // A slow answer may still have reached the server, so the look is not claimed to have failed and is not repeated at once.
    await run('(()=>{fx.srv.fail={message:"Jarvis could not reach the server in time."};})()');
    await run('fx.click("Look again")');
    await until('document.body.innerText.includes("Jarvis could not confirm that request")');
    assert.equal(await lead(), 'Saturday has opened up.', 'the last message stays after an unconfirmed look');
    pass('Quiet, unavailable, old server and offline each say so; the last message stays when a refresh fails or is unconfirmed');

    // 11. Look again asks once, adopts the answer it carries (no second read) and follows the server's own wait; "queued" promises no time.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.click("Look again")');
    await eq('document.querySelector("[aria-label=\\"Look again\\"]").disabled', true, 'held while pending');
    await until('document.body.innerText.includes("Jarvis will check at the next opportunity.")');
    await sleep(250);
    await eq('document.querySelector("[aria-label=\\"Look again\\"]").disabled', true, 'and for the wait that follows');
    await eq('fx.ops()', ['homeBriefing', 'homeBriefingRefresh'], 'the answer carried the briefing: no extra read');
    await run('fx.reset()');
    await run('(()=>{fx.srv.outcome="cooldown";fx.srv.retry=3600;})()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.click("Look again")');
    await until('document.body.innerText.includes("Jarvis checked recently. Try again later.")');
    await eq('document.querySelector("[aria-label=\\"Look again\\"]").disabled', true, 'the server\'s own wait is kept');
    pass('Look again asks once, adopts the briefing in the answer with no second read, says what the server said without promising a time, and keeps the server\'s own wait');

    // 12. Follow-up: only on an explicit click and only on a live feed; the exact message and revision are kept, nothing is sent.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.fast=true');
    await eq('fx.followUp()', null, 'nothing is chosen on load');
    await eq('fx.events', [], 'no chat, no microphone on load');
    await run('fx.click("Next message")');
    await run('fx.click("Continue in Chat")');
    await until('fx.events.length===1');
    await eq('fx.events', ['chat']);
    const frozen = await run('fx.followUp()');
    assert.equal(frozen.id, 'b');
    assert.equal(frozen.revision, 'r1');
    assert.equal(frozen.headline, 'Mia\u2019s R&D note & the <b>plan</b>');
    const holding = await lead();
    await sleep(700);
    assert.equal(await lead(), holding, 'a follow-up pauses the rotation');
    await run('fx.click("Next message")');
    await eq('fx.followUp().id', 'b', 'another message is never adopted');
    await run('fx.click("Talk about this")');
    await until('fx.events.length===2');
    await eq('fx.events', ['chat', 'voice:c:r1'], 'Voice is given exactly the message and revision that were open');
    await eq('fx.followUp().id', 'b', 'Voice does not touch the Chat follow-up');
    await eq('fx.ops()', ['homeBriefing'], 'the confirmation read nothing: the briefing on screen is recent');
    await run('fx.clearFollowUp()');
    await run('fx.fast=false');
    await run('fx.set({voice:true})');
    await eq('document.querySelector("[aria-label=\\"Talk about this\\"]").disabled', true, 'no second voice session over an open one');
    await run('fx.fast=true');
    const speaking = await lead();
    await sleep(700);
    assert.equal(await lead(), speaking, 'an active voice session holds the message');
    await run('fx.fast=false');
    // A vote changes the revision; the follow-up carries the canonical one.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.click("Good message")');
    await until('document.querySelector("[aria-label=\\"Good message\\"][aria-pressed=true]")');
    await run('fx.click("Talk about this")');
    await until('fx.events.length===1');
    await eq('fx.events', ['voice:a:r2'], 'the canonical revision after the vote');
    // A failed look keeps the message and says so; the server's own check at send time stays the authority.
    await run('(()=>{fx.srv.fail={message:"Jarvis could not reach the server."};})()');
    await run('fx.click("Look again")');
    await until('document.body.innerText.includes("Offline")');
    assert.equal(await lead(), 'Saturday has opened up.', 'the message stays');
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.click("Next message")');
    await run('document.querySelector(".jv-briefing__msgs").click()');
    await until('fx.events.length===1');
    await eq('fx.events', ['chat'], 'clicking the text continues in Chat');
    await run('fx.clearFollowUp()');
    pass('Follow-up is explicit: the exact message and revision are kept, a vote moves it to the canonical revision, nothing is sent, rotation holds, and a second voice session is refused');

    // 12b. Live 1.2 takes no Home message yet: Talk about this says so, keeps the message, and starts nothing (no voice session, no other call); Chat still works; Realtime 2.1 is unchanged.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    const talk = '(()=>{const b=document.querySelector(".jv-briefing__talk");return b?{label:b.getAttribute("aria-label"),tip:b.dataset.tip,ariaDisabled:b.getAttribute("aria-disabled"),disabled:b.disabled}:null;})()';
    await eq(talk, { label: 'Talk about this', tip: 'Talk about this', ariaDisabled: null, disabled: false }, 'on Realtime 2.1 Talk about this is the ordinary control');
    await run('fx.voiceModel("live")');
    await until('document.querySelector(".jv-briefing__talk").getAttribute("aria-disabled")==="true"');
    await eq(talk, { label: 'Talk about this, not available with Live 1.2', tip: 'Not available with Live 1.2', ariaDisabled: 'true', disabled: false }, 'with Live 1.2 the control is named unavailable, and stays reachable so the reason can be read');
    await eq('Number(getComputedStyle(document.querySelector(".jv-briefing__talk")).opacity)<1', true, 'the unavailable state is drawn, not only named');
    await run('document.querySelector(".jv-briefing__talk").click()');
    await until('document.body.innerText.includes("Live 1.2 cannot talk about a Home message yet. Nothing started.")');
    await eq('fx.events', [], 'no voice session and no microphone: nothing carries the message to another call');
    await eq('fx.followUp()', null, 'the message was not frozen into a follow-up');
    await eq('fx.ops()', ['homeBriefing'], 'no confirmation read for a press that starts nothing');
    await eq('document.body.innerText.includes("Saturday has opened up.")', true, 'the message stays on screen');
    await shot('briefing-live-unavailable-dark', 'Saturday has opened up.');
    await run('fx.click("Continue in Chat")');
    await until('fx.events.length===1');
    await eq('fx.events', ['chat'], 'Continue in Chat still takes the exact message');
    await run('fx.clearFollowUp()');
    await run('fx.voiceModel("realtime")');
    await until('document.querySelector(".jv-briefing__talk").getAttribute("aria-disabled")===null');
    await run('fx.click("Talk about this")');
    await until('fx.events.length===2');
    await eq('fx.events', ['chat', 'voice:a:r1'], 'back on Realtime 2.1, Talk about this gives Voice exactly the message and revision that were open');
    await run('fx.clearFollowUp()');
    pass('Talk about this on a device that uses Live 1.2 says it is not available and starts nothing, Chat still takes the message, and Realtime 2.1 is unchanged');

    // 13. Edit mode: handles, no briefing interaction, no rotation.
    await run('fx.reset()');
    await run('fx.fast=true');
    await run('fx.mount({editing:true,chat:true})');
    await until('fx.lead()');
    await eq('fx.has("Move Home")&&fx.has("Remove Home from Home")', true);
    await eq('document.querySelectorAll("[data-widget=briefing] .jv-widget__size").length', 4);
    await eq('fx.has("Home options")', false, 'the menu belongs to reading mode');
    const edit = await lead();
    await sleep(700);
    assert.equal(await lead(), edit, 'editing holds the message');
    await run('document.querySelector(".jv-briefing__msgs").click()');
    await eq('fx.events', [], 'clicking the text while editing does nothing');
    await eq('document.querySelector(".jv-briefing__in").style.pointerEvents||getComputedStyle(document.querySelector(".jv-briefing__stage")).pointerEvents', 'none');
    await shot('briefing-edit-dark');
    await run('fx.fast=false');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.click("Home options")');
    await until('document.querySelector("[role=menu]")');
    await run('fx.click("Resize and move")');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.click("Home options")');
    await until('document.querySelector("[role=menu]")');
    await run('fx.click("Remove from Home")');
    await eq('fx.events', ['edit', 'remove']);
    pass('Edit mode shows the move, resize and remove handles and holds the message; the menu offers Resize and move and Remove from Home');

    // 14. Layout and look: wide, narrow, both themes, and the long message without lost text.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.theme("light")');
    await shot('briefing-wide-light', 'Saturday has opened up.');
    const light = await run('fx.colours()');
    assert.equal(light.mark, light.accent, 'the highlight follows the light theme');
    await run('fx.theme("dark")');
    await run('fx.mount({width:420,height:260})');
    await until('fx.lead()');
    const narrow = await run('fx.fit()');
    assert.ok(narrow.lead >= 20 && narrow.lead <= 23 && narrow.body >= 16 && narrow.body <= 19 && !narrow.sideScroll && narrow.barInside, 'narrow sizes: ' + JSON.stringify(narrow));
    await shot('briefing-narrow-dark', 'Saturday has opened up.');
    await run('fx.theme("light")');
    await shot('briefing-narrow-light', 'Saturday has opened up.');
    await run('fx.theme("dark")');
    await run('fx.click("Message 3 of 3")');
    await shot('briefing-narrow-long-dark', 'Your sister lands at six.');
    const long = await run('fx.fit()');
    assert.ok(!long.sideScroll && long.barInside, 'long text: no sideways overflow and the controls stay inside: ' + JSON.stringify(long));
    const reach = await run('(()=>{const s=fx.stage();s.scrollTop=s.scrollHeight;const b=document.querySelector(".jv-briefing__body").getBoundingClientRect(),r=s.getBoundingClientRect();return b.bottom<=r.bottom+1;})()');
    assert.ok(reach, 'the end of a long message can be scrolled into view');
    await run('fx.mount({width:420,height:260})');
    await until('fx.lead()');
    await run('document.documentElement.style.setProperty("--accent-ink","#2f8f6b")');
    const custom = await run('fx.colours()');
    assert.equal(custom.mark, custom.accent, 'a custom accent is followed');
    await shot('briefing-narrow-custom-accent');
    await run('document.documentElement.style.removeProperty("--accent-ink")');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.hover(true)');
    await shot('briefing-controls-wide-dark', 'Saturday has opened up.');
    pass('Wide ' + fit.lead + '/' + fit.body + ' px and narrow ' + narrow.lead + '/' + narrow.body + ' px type, no sideways overflow, long text reachable, light, dark and custom accent follow the theme');

    // The actual Home grid, with its two siblings, seven messages, Chat and Voice, at the narrowest and a wide widget, in both themes.
    const order = ['Previous message', 'Message 1 of 7', 'Message 2 of 7', 'Message 3 of 7', 'Message 4 of 7', 'Message 5 of 7', 'Message 6 of 7', 'Message 7 of 7', 'Next message', 'Pause rotation',
        'Good message', 'Not helpful', 'Dismiss this message', 'Continue in Chat', 'Talk about this', 'Look again', 'Home options'];
    const seen = [], roomSeen = [];
    for (const wide of [false, true]) for (const theme of ['dark', 'light']) for (const long of [false, true]) {
        const name = (wide ? 'wide' : '320') + '-' + theme + '-' + (long ? 'long' : 'short');
        await run('fx.reset()');
        await run('fx.many(7)');
        await run('fx.theme(' + JSON.stringify(theme) + ')');
        await resize(wide ? 1400 : 700, 900);
        await run('fx.mount({grid:true,width:' + (wide ? 1300 : 420) + '})');
        await until('fx.lead()');
        await run('fx.fitWidth(' + (wide ? 1200 : 320) + ')');
        await sleep(250);
        if (long) await run('fx.click("Message 3 of 7")');
        const expected = long ? 'Your sister lands at six.' : 'Saturday has opened up.';
        await settled(expected);
        const seven = await run('fx.layout()');
        const words = JSON.stringify(seven);
        assert.deepEqual(seven.labels, order, name + ': previous arrow, then the dots, then next and pause, then the actions: ' + words);
        assert.equal(seven.dots, 7, name);
        assert.ok(seven.pillWidth >= 18 && seven.pillWidth <= 26 && Math.round(seven.pillHeight) === 5 && Math.round(seven.dotWidth) === 5, name + ': a small dot and an elongated accent pill: ' + words);
        assert.ok(seven.dotRatio >= 3, name + ': the resting dots are readable: ' + words);
        assert.ok(seven.opacity === 1, name + ': the controls are at full strength at rest: ' + words);
        for (const control of seven.controls) {
            assert.ok(control.inside && control.reachable, name + ': ' + control.label + ' is inside the panel and not covered: ' + words);
            if (!control.label.startsWith('Message ')) assert.ok(control.ratio >= (control.label === 'Talk about this' ? 3 : 4.5), name + ': ' + control.label + ' is legible at rest (' + control.ratio.toFixed(2) + '): ' + words);
            assert.ok(control.width >= 25.5 && control.height >= 25.5 || control.label.startsWith('Message '), name + ': ' + control.label + ' is easy to hit: ' + words);
        }
        assert.ok(seven.top, name + ': the headline is at the top of the message, never cut off above the scroll: ' + words);
        assert.ok(seven.talk && seven.talk.round && seven.talk.ring, name + ': Voice is the round outlined button: ' + words);
        assert.ok(!seven.sideScroll && seven.barInside && seven.apart && seven.siblings === 2 && seven.page <= (wide ? 1400 : 700), name + ': nothing clips, scrolls sideways or touches the siblings: ' + JSON.stringify({ ...seven, controls: undefined }));
        assert.ok(wide ? seven.width >= 1150 : Math.abs(seven.width - 320) <= 1, name + ': the widget is the intended width: ' + words);
        if (!long) assert.ok(!seven.scrolls, name + ': the short message fits: ' + words);
        else assert.ok(await run('(()=>{const s=fx.stage();s.scrollTop=s.scrollHeight;const b=document.querySelector(".jv-briefing__msg:not(.is-leaving) .jv-briefing__body").getBoundingClientRect(),r=s.getBoundingClientRect();return b.bottom<=r.bottom+1;})()'), name + ': the end of the long message can be reached');
        await run('fx.stage().scrollTop=0');
        const room = await run('fx.textRoom()'), roomWords = name + ': ' + JSON.stringify(room);
        assert.ok(Math.abs(room.inset - room.pad) <= .5 && Math.abs(room.rightInset - room.pad) <= .5, name + ': the message sits on the same panel padding as the other widgets, on both sides: ' + roomWords);
        assert.ok(room.leadWidth >= room.text - 1 && room.bodyWidth >= Math.min(room.text, 64 * room.bodyFont) - 1, name + ': the message uses the width the panel gives it: ' + roomWords);
        assert.ok(room.glyphRight !== null && Math.abs(room.glyphRight) <= 3, name + ': the last control stands on the same right edge as the text: ' + roomWords);
        roomSeen.push(name + ' inset ' + room.inset + ' lead ' + Math.round(room.leadWidth) + ' body ' + Math.round(room.bodyWidth) + ' of ' + Math.round(room.text));
        await shot('grid-' + name, expected);
        seen.push(name + ' ' + seven.width + 'x' + seven.height + ' reading ' + seven.stageHeight);
    }
    await resize(1200, 420);
    await run('fx.theme("dark")');
    pass('The real Home grid with siblings, 7 messages and Chat and Voice (' + seen.join(', ') + '): previous, dots with an elongated accent pill, next, pause, then the actions; every control inside, uncovered, legible at rest and hit-sized; no sideways scroll and no contact with the siblings');
    pass('Text room (' + roomSeen.join(', ') + '): the message starts on the shared panel padding, runs to the padding on the right, spans the panel width up to 64 em for the supporting text, and the first control stands on the same edge');

    // Enlarged text on Windows is the desktop window's zoom (Ctrl and +, up to 200 %), which narrows the page in CSS pixels. The widget at its narrowest and at its widest still reads without clipping.
    for (const zoom of [1.5, 2]) {
        await run('fx.reset()');
        await run('fx.many(3)');
        await run('fx.theme("dark")');
        window.webContents.setZoomFactor(zoom);
        await resize(1400, 900);
        await sleep(250);
        await run('fx.mount({grid:true,width:' + Math.floor(1400 / zoom - 40) + '})');
        await until('fx.lead()');
        await run('fx.click("Message 3 of 3")');
        await settled('Your sister lands at six.');
        const big = await run('fx.layout()'), bigRoom = await run('fx.textRoom()'), bigWords = 'zoom ' + zoom + ': ' + JSON.stringify([big, bigRoom]);
        assert.ok(!big.sideScroll && big.barInside && big.apart && big.top, bigWords + ' nothing clips or scrolls sideways');
        for (const control of big.controls) assert.ok(control.inside && control.reachable, bigWords + ' ' + control.label + ' inside and uncovered');
        assert.ok(Math.abs(bigRoom.inset - bigRoom.pad) <= .5 && bigRoom.leadWidth >= bigRoom.text - 1, bigWords + ' the message keeps the panel padding and the width');
        assert.ok(await run('(()=>{const s=fx.stage();s.scrollTop=s.scrollHeight;const b=document.querySelector(".jv-briefing__msg:not(.is-leaving) .jv-briefing__body").getBoundingClientRect(),r=s.getBoundingClientRect();return b.bottom<=r.bottom+1;})()'), bigWords + ' the end of the long message can be reached');
        await run('fx.stage().scrollTop=0');
        await shot('zoom-' + Math.round(zoom * 100), 'Your sister lands at six.');
        window.webContents.setZoomFactor(1);
        pass('Enlarged text at ' + Math.round(zoom * 100) + ' % zoom: widget ' + big.width + ' px wide, padding kept, nothing clips, the long message reachable');
    }
    window.webContents.setZoomFactor(1);
    await resize(1200, 420);

    // 15. The card is one message: no title, header row or divider, the controls float at the top right, the message starts at the top left and takes the full width beneath them, and no text is ever under a control.
    const oneOrder = ['Good message', 'Not helpful', 'Dismiss this message', 'Continue in Chat', 'Talk about this', 'Look again', 'Home options'];
    const threeOrder = ['Previous message', 'Message 1 of 3', 'Message 2 of 3', 'Message 3 of 3', 'Next message', 'Pause rotation'].concat(oneOrder);
    const headSeen = [];
    for (const wide of [false, true]) for (const theme of ['dark', 'light']) for (const count of [1, 3]) {
        const name = (wide ? 'wide' : '320') + '-' + theme + '-' + (count === 1 ? 'one' : 'three');
        await run('fx.reset()');
        await run('fx.many(' + count + ')');
        await run('fx.theme(' + JSON.stringify(theme) + ')');
        await resize(wide ? 1400 : 700, 900);
        await run('fx.mount({grid:true,width:' + (wide ? 1300 : 420) + '})');
        await until('fx.lead()');
        await run('fx.fitWidth(' + (wide ? 1200 : 320) + ')');
        await sleep(250);
        await settled('Saturday has opened up.');
        const head = await run('fx.layout()'), words = name + ': ' + JSON.stringify(head);
        await eq('fx.parts()', ['jv-briefing__stage'], name + ': the message and its controls are the whole card, and nothing sits under the message');
        const chrome = await run('fx.chrome()'), chromeWords = name + ': ' + JSON.stringify(chrome);
        assert.ok(!chrome.head && chrome.headings === 0 && chrome.rules.length === 0, name + ': no title, header row or divider: ' + chromeWords);
        assert.equal(chrome.stage[0], 'jv-briefing__tools', name + ': the controls come first in the flow and float at the top right: ' + chromeWords);
        assert.ok(chrome.top !== null && chrome.top <= 14 && chrome.top >= 4, name + ': the message starts at the top left, within the slim padding band, with no spacer: ' + chromeWords);
        assert.deepEqual(head.labels, count === 1 ? oneOrder : threeOrder, words);
        assert.deepEqual(head.overlap, [], name + ': no control overlaps another: ' + words);
        for (const control of head.controls) assert.ok(control.inside && control.reachable, name + ': ' + control.label + ' is inside the panel and not covered: ' + words);
        assert.ok(head.toolsInStage && head.top && !head.sideScroll, name + ': the controls open the message and nothing clips or scrolls sideways: ' + words);
        assert.ok(head.gapAbove <= 12, name + ': the controls stay in the slim top padding: ' + words);
        assert.ok(head.toolsHeight < 2 * 26 || (!wide && count > 1 && head.toolsHeight < 3 * 26), name + ': the controls wrap only when the move group and the actions cannot share one row: ' + words);
        if (wide || count === 1) assert.ok(head.toolsHeight < 2 * 26, name + ': the controls are one row: ' + words);
        const reading = await run('fx.reading()'), readingWords = name + ': ' + JSON.stringify(reading);
        await shot('header-' + name, 'Saturday has opened up.');
        if (shots && theme === 'dark' && count === 3) for (const label of ['Previous message', 'Look again']) {
            const at = await run(`(() => { const r = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === ${JSON.stringify(label)}).getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; })()`);
            window.webContents.sendInputEvent({ type: 'mouseMove', x: at[0], y: at[1] });
            await sleep(300);
            await shot('hint-' + (wide ? 'wide' : '320') + '-' + label.split(' ')[0].toLowerCase());
            window.webContents.sendInputEvent({ type: 'mouseMove', x: 2, y: 2 });
        }
        assert.deepEqual(reading.under, [], name + ': no text under a control: ' + readingWords);
        assert.ok(reading.besideEnd === null || reading.besideEnd <= reading.toolsLeft + .5, name + ': lines beside the controls stop before them: ' + readingWords);
        headSeen.push(name + ' controls ' + head.toolsHeight + ' px high, message from ' + chrome.top + ' px');
    }
    await resize(1200, 420);
    await run('fx.theme("dark")');
    pass('The card is one message with no title, header row or divider: the controls for one message and for several float at the top right, wide and at 320 px in both themes, one row except where the groups cannot share one; the first line starts at the top left in the slim padding; nothing overlaps, nothing is covered and no text sits under a control (' + headSeen.join('; ') + ')');

    // 15a. Long text beside the controls: the lines beside them stop short, the lines below take the full width, nothing is under a button, in English and in Danish, with an unbreakable word, a leaving message and the notice, narrow and wide, dark and light.
    const longSeen = [];
    for (const wide of [false, true]) for (const theme of ['dark', 'light']) for (const [kind, count] of [['long', 1], ['long', 3], ['danish', 1], ['danish', 3], ['word', 1], ['word', 3]]) {
        const name = (wide ? 'wide' : '320') + '-' + theme + '-' + kind + '-' + count;
        await run('fx.reset()');
        await run('fx.many(3)');
        if (kind === 'long') await run('(()=>{const all=fx.fixtures();fx.srv.items=[all[2],all[0],all[1]];})()');
        if (kind === 'danish') await run('fx.useDanish()');
        if (kind === 'word') await run('(()=>{fx.srv.items=[fx.make("w","A very long word","Check https://example.invalid/a/really/long/address/that/has/no/spaces/at/all/and/keeps/going/for/a/while/longer?with=parameters&and=more Supercalifragilisticexpialidocious" + " lands.".repeat(8),["lands"]),...fx.fixtures()];})()');
        await run('(()=>{fx.srv.items=fx.srv.items.slice(0,' + count + ');})()');
        await run('fx.theme(' + JSON.stringify(theme) + ')');
        await resize(wide ? 1400 : 700, 900);
        await run('fx.mount({grid:true,width:' + (wide ? 1300 : 420) + '})');
        await until('fx.lead()');
        await run('fx.fitWidth(' + (wide ? 1200 : 320) + ')');
        await sleep(250);
        const expected = await lead();
        await settled(expected);
        const reading = await run('fx.reading()'), words = name + ': ' + JSON.stringify(reading);
        assert.deepEqual(reading.under, [], name + ': no text under a control: ' + words);
        // When the controls take the whole width (several messages at 320 px) they stand in two rows and the text starts below them; otherwise its first lines are beside them.
        const oneRow = reading.toolsHeight < 2 * 26;
        assert.ok(reading.pieces > 0 && (oneRow ? reading.beside > 0 : reading.beside === 0), name + ': the first lines are read beside the controls when they share a row, and below them when they take the width: ' + words);
        assert.ok(reading.besideEnd === null || reading.besideEnd <= reading.toolsLeft + .5, name + ': lines beside the controls stop before them: ' + words);
        if (kind === 'long') assert.ok(reading.belowEnd !== null && reading.belowEnd > reading.toolsLeft + 12, name + ': lines below the controls take the full width, past their left edge: ' + words);
        const fit = await run('fx.layout()');
        assert.ok(!fit.sideScroll && fit.top, name + ': no sideways overflow and the first line is not cut off: ' + JSON.stringify(fit));
        await run('fx.stage().scrollTop=0');
        assert.ok(await run('(()=>{const s=fx.stage();s.scrollTop=s.scrollHeight;const b=document.querySelector(".jv-briefing__msg:not(.is-leaving) .jv-briefing__body").getBoundingClientRect(),r=s.getBoundingClientRect();return b.bottom<=r.bottom+1;})()'), name + ': the end of the message can be reached');
        await run('fx.stage().scrollTop=0');
        await shot('read-' + name, expected);
        longSeen.push(name + ' beside ' + reading.beside + ' below ' + reading.belowEnd + '/' + reading.toolsLeft);
        // The message that is leaving is still read beside the controls while it fades, then the next one takes its place.
        if (kind === 'long' && count === 3) {
            const mid = await run('fx.crossfade()'), midWords = name + ': ' + JSON.stringify(mid);
            assert.deepEqual(mid.under, [], name + ': no text, leaving or entering, under a control during the change: ' + midWords);
            assert.ok(mid.leaving > 0, name + ': the leaving message was caught on screen: ' + midWords);
            await run('fx.settle()');
        }
    }
    await resize(1200, 420);
    await run('fx.theme("dark")');
    pass('Long text beside the controls: lines beside them stop short, lines below take the full width, no text is under a control in English, Danish (long compound words) or with an unbreakable address, narrow and wide, dark and light, and a message that is leaving is read beside them too (' + longSeen.join('; ') + ')');

    // 15a2. The states and the notice: quiet, loading, Retry and the notice stay clear of the controls and below them.
    for (const wide of [false, true]) {
        const name = wide ? 'wide' : '320';
        for (const state of ['empty', 'unavailable', 'loading', 'notice']) {
            await run('fx.reset()');
            if (state === 'empty' || state === 'unavailable') await run('(()=>{fx.srv.state=' + JSON.stringify(state) + ';})()');
            if (state === 'loading') await run('fx.srv.delay=600000');
            await resize(wide ? 1400 : 700, 900);
            await run('fx.mount({grid:true,width:' + (wide ? 1300 : 420) + '})');
            if (state === 'loading') await until('document.querySelector("[aria-busy=true]")', 'the loading outline');
            else if (state === 'notice') {
                await until('fx.lead()');
                await run('(()=>{fx.srv.fail={message:"Jarvis could not reach the server."};})()');
                await run('fx.click("Look again")');
                await until('document.querySelector(".jv-briefing__issue")', 'the notice');
            } else await until('document.body.innerText.includes(' + JSON.stringify(state === 'empty' ? 'Nothing for Home right now.' : 'Home is unavailable right now.') + ')');
            await run('fx.fitWidth(' + (wide ? 1200 : 320) + ')');
            await sleep(250);
            const reading = await run('fx.reading()'), words = name + ' ' + state + ': ' + JSON.stringify(reading);
            assert.deepEqual(reading.under, [], name + ' ' + state + ': nothing under a control: ' + words);
            assert.ok(reading.pieces > 0, name + ' ' + state + ': there is something to read: ' + words);
            if (state === 'notice') assert.ok(reading.noticeBelow === true, name + ': the notice sits below the message and its controls: ' + words);
            assert.ok(!(await run('(()=>{const s=document.querySelector("[data-widget=briefing]"),h=document.querySelector(".jv-home");return s.scrollWidth>s.clientWidth+1||h.scrollWidth>h.clientWidth+1;})()')), name + ' ' + state + ': no sideways overflow');
            await shot('state-' + name + '-' + state);
        }
    }
    await run('fx.reset()');
    await resize(1200, 420);
    pass('Quiet, unavailable, loading and the notice: the text, the placeholder bars, Retry and the notice never sit under a control, narrow and wide; the notice stays below the message');

    // 15a2b. Live 1.2 chosen: the dimmed Talk has the longest hint, and it still opens inside the card with no sideways scroll, narrow and wide.
    for (const wide of [false, true]) {
        const name = wide ? 'wide' : '320';
        await run('fx.reset()');
        await run('fx.many(3)');
        await resize(wide ? 1400 : 700, 900);
        await run('fx.mount({grid:true,width:' + (wide ? 1300 : 420) + '})');
        await until('fx.lead()');
        await run('fx.voiceModel("live")');
        await until('document.querySelector(".jv-briefing__talk").getAttribute("aria-disabled")==="true"');
        await run('fx.fitWidth(' + (wide ? 1200 : 320) + ')');
        await sleep(250);
        const live = await run('fx.layout()');
        assert.ok(!live.sideScroll && live.barInside, name + ': with Live 1.2 the unavailable Talk hint opens inside the card and nothing scrolls sideways: ' + JSON.stringify({ tips: live.tipsOut, side: live.stageSide }));
    }
    await run('fx.reset()');
    await resize(1200, 420);
    pass('Live 1.2 chosen: the dimmed Talk about this keeps its longer hint inside the card and nothing scrolls sideways, narrow and wide');

    // 15a3. Edit mode: the handles and the controls share no area and the message keeps its first line at the top left.
    for (const wide of [false, true]) {
        await run('fx.reset()');
        await run('fx.many(3)');
        await resize(wide ? 1400 : 700, 900);
        await run('fx.mount({grid:true,editing:true,width:' + (wide ? 1300 : 420) + '})');
        await until('fx.lead()');
        await run('fx.fitWidth(' + (wide ? 1200 : 320) + ')');
        await sleep(250);
        const over = await run('fx.editOverlap()'), reading = await run('fx.reading()'), edited = await run('fx.layout()');
        assert.ok(!edited.sideScroll && edited.barInside, (wide ? 'wide' : '320') + ': no sideways scroll while editing and the hints open inside the card: ' + JSON.stringify({ over: edited.stageOver, side: edited.stageSide, tips: edited.tipsOut }));
        assert.deepEqual(over.clashes, [], (wide ? 'wide' : '320') + ': the edit handles and the controls share no area: ' + JSON.stringify(over));
        assert.deepEqual(reading.under, [], (wide ? 'wide' : '320') + ': no text under a control while editing: ' + JSON.stringify(reading));
        await shot('edit-' + (wide ? 'wide' : '320'));
    }
    await run('fx.reset()');
    await resize(1200, 420);
    pass('Edit mode: the move, resize and remove handles and the message controls share no area, and no text is under a control');

    // 15b. A vote on the second message is written for that message and revision only; the selection stays; dismissing advances.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.click("Next message")');
    assert.equal(await lead(), 'Mia\u2019s R&D note & the <b>plan</b>');
    await run('fx.srv.delay=600');
    await run('fx.click("Good message")');
    await until('fx.disabledOf(["Good message","Not helpful","Dismiss this message"]).every(Boolean)', 'all three are held while the answer is awaited');
    await run('fx.srv.delay=30');
    await until('fx.pressed("Good message")==="true"');
    await eq('fx.calls.filter(c=>c.operation==="homeBriefingFeedback").map(c=>c.id+":"+c.expectedRevision+":"+c.action)', ['b:r1:up'], 'the second message, its revision, once');
    assert.equal(await lead(), 'Mia\u2019s R&D note & the <b>plan</b>', 'the selection stays on the message that was voted on');
    await eq('fx.srv.items.map(i=>i.id+":"+i.feedback).join()', 'a:null,b:up,c:null', 'no other message was touched');
    await eq('fx.events', [], 'a vote continues nowhere');
    await run('fx.click("Next message")');
    await until('fx.lead()==="Your sister lands at six."');
    await eq('fx.pressed("Good message")', 'false', 'the next message is not marked');
    await run('fx.click("Previous message")');
    await until('fx.lead()==="Mia\u2019s R&D note & the <b>plan</b>"');
    await eq('fx.pressed("Good message")', 'true', 'and the vote is still there when the message returns');
    await run('document.querySelector(".jv-briefing__tools").click()');
    await eq('fx.events', [], 'the controls are not part of the message: nothing continues in Chat');
    await run('fx.click("Dismiss this message")');
    await until('fx.lead()==="Your sister lands at six."', 'the next message follows the dismissal');
    await eq('fx.calls.filter(c=>c.operation==="homeBriefingFeedback").map(c=>c.id+":"+c.expectedRevision+":"+c.action).join()', 'b:r1:up,b:r2:dismiss', 'dismissed with the revision the vote produced');
    await eq('fx.srv.items.map(i=>i.id).join()', 'a,c');
    await eq('document.querySelectorAll(".jv-briefing__dot").length', 2);
    await eq('fx.ops().filter(o=>o==="homeBriefing").length', 1, 'the answers carried the briefing: no extra read');
    await run('fx.click("Dismiss this message")');
    await until('fx.lead()==="Saturday has opened up."', 'the last of the list falls back to the one before it');
    await eq('fx.has("Next message")', false, 'one message left: the move controls leave, feedback stays');
    await eq('fx.has("Good message")&&fx.has("Not helpful")&&fx.has("Dismiss this message")', true);
    await eq('fx.parts()', ['jv-briefing__stage']);
    pass('A vote on the second message is written for it alone with its revision, the selection and the vote survive moving away and back, nothing is sent to Chat, dismissing advances to the next message, and the last of the list falls back to the one before');

    // 15c. The second message changed on the server meanwhile: the answer carries the current briefing; nothing of the vote is shown, the selection stays, and a second try uses the new revision.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    await run('fx.click("Next message")');
    await until('fx.lead()==="Mia\u2019s R&D note & the <b>plan</b>"');
    await run('(()=>{fx.srv.items[1]={...fx.srv.items[1],revision:"r5",feedback:"down"};})()');
    await run('fx.click("Good message")');
    await until('document.body.innerText.includes("That message changed. Showing the latest.")');
    assert.equal(await lead(), 'Mia\u2019s R&D note & the <b>plan</b>', 'the selection stays on the message');
    await eq('fx.pressed("Good message")+":"+fx.pressed("Not helpful")', 'false:true', 'what the server holds is shown, not the vote that was refused');
    await eq('fx.disabledOf(["Good message","Not helpful","Dismiss this message"])', [false, false, false], 'the controls are free again');
    await eq('fx.ops().filter(o=>o==="homeBriefing").length', 1, 'no re-read');
    await run('fx.click("Good message")');
    await until('fx.pressed("Good message")==="true"');
    await eq('fx.calls.filter(c=>c.operation==="homeBriefingFeedback").map(c=>c.id+":"+c.expectedRevision+":"+c.action).join()', 'b:r1:up,b:r5:up', 'the retry names the revision the server holds');
    pass('A vote on a second message that changed on the server is refused with the current briefing, adopted without a re-read and one notice, the selection stays, the controls are free, and the retry is written once against the new revision');

    // 15d. Keyboard: the header is the first stop, in reading order, and every control works from the keyboard.
    await run('fx.reset()');
    await run('fx.mount()');
    await until('fx.lead()');
    window.webContents.focus();
    const key = async (keyCode, char) => {
        window.webContents.sendInputEvent({ type: 'keyDown', keyCode });
        if (char) window.webContents.sendInputEvent({ type: 'char', keyCode: char });
        window.webContents.sendInputEvent({ type: 'keyUp', keyCode });
        await sleep(120);
    };
    assert.ok(await run('fx.focusLabel("Previous message")'));
    const walk = [await run('fx.active()')];
    for (let i = 0; i < 16 && walk[walk.length - 1] !== 'Home options'; i++) { await key('Tab'); walk.push(await run('fx.active()')); }
    assert.deepEqual(walk, threeOrder, 'Tab walks the header in reading order: ' + JSON.stringify(walk));
    await run('fx.focusLabel("Not helpful")');
    await key('Return', '\r');
    await until('fx.pressed("Not helpful")==="true"');
    await until('fx.disabledOf(["Good message"])[0]===false');
    await run('fx.focusLabel("Good message")');
    await key('Space', ' ');
    await until('fx.pressed("Good message")==="true"');
    await eq('fx.calls.filter(c=>c.operation==="homeBriefingFeedback").map(c=>c.id+":"+c.expectedRevision+":"+c.action).join()', 'a:r1:down,a:r2:up', 'Enter and Space each write once, with the revision the last write produced');
    await run('fx.focusLabel("Next message")');
    await key('Return', '\r');
    await until('fx.lead()==="Mia\u2019s R&D note & the <b>plan</b>"');
    await run('fx.focusLabel("Dismiss this message")');
    await key('Return', '\r');
    await until('fx.lead()==="Your sister lands at six."');
    await eq('fx.events', [], 'no keyboard path to a header control continued in Chat or Voice');
    pass('Tab walks previous, the dots, next, pause, thumbs, dismiss, Chat, Voice, look again and options in that order; Enter and Space vote once each, Enter on next moves and Enter on dismiss dismisses and advances');

    // 15e. Edit mode: the move, resize and remove handles and the header never share an area, wide and at 320 px, in both themes.
    for (const wide of [false, true]) for (const theme of ['dark', 'light']) {
        const name = (wide ? 'wide' : '320') + '-' + theme;
        await run('fx.reset()');
        await run('fx.many(3)');
        await run('fx.theme(' + JSON.stringify(theme) + ')');
        await resize(wide ? 1400 : 700, 900);
        await run('fx.mount({grid:true,editing:true,width:' + (wide ? 1300 : 420) + '})');
        await until('fx.lead()');
        await run('fx.fitWidth(' + (wide ? 1200 : 320) + ')');
        await sleep(250);
        await settled('Saturday has opened up.');
        const edit = await run('fx.editOverlap()'), laid = await run('fx.layout()');
        assert.ok(edit.controls >= 9 && edit.handles >= 6, name + ': the header and the handles are both there: ' + JSON.stringify(edit));
        assert.deepEqual(edit.clashes, [], name + ': no handle shares an area with a header control: ' + JSON.stringify(edit));
        assert.deepEqual(laid.overlap, [], name + ': no header control overlaps another: ' + JSON.stringify(laid.overlap));
        assert.ok(laid.barInside && !laid.sideScroll, name + ': the header stays inside the panel: ' + JSON.stringify(laid));
        await shot('header-edit-' + name, 'Saturday has opened up.');
    }
    await resize(1200, 420);
    await run('fx.theme("dark")');
    pass('In edit mode the move, resize and remove handles and the header share no area, wide and at 320 px, in both themes');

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
