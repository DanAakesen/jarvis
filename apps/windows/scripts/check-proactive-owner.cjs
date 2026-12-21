// Run with Electron while the Vite dev server is listening on port 5178 (npx vite --port 5178).
// Renders the real Proactive page against one synthetic server that stands in for both devices: the requests come from the real
// electron/workspace-request.mjs, the answers from a per-account store, and "the iPhone" is a direct change of that store.
// Checks that the Windows page and the other device carry one set of data: a rating given earlier is in Reviewed after a reload; an
// edit made on the other device shows after the window returns to the front, with one read per panel and no loop; a vote, a note edit
// and a note clearing on Windows are what the other device reads next; a note being typed survives a refresh, a remount and leaving
// the tab, per owner and per message, and a note changed elsewhere is never overwritten by a vote; the Inbox closes with the version
// it was read at, from either device, apart from the ratings; an answer for one account never shows for another; Check now follows
// a check to its end (also an asynchronous one), reads the dependent panels once and stops; the daily limits, briefing and digest
// times, repository events and the X allowance save with the guard the server asks for; a setting changed elsewhere is compared
// field by field and an unsaved one is kept; reminders cancel only as the server allows; a thumb that is saved on one side only (HTTP 503
// linked_feedback_unavailable) is a retryable partial save that keeps the note and the vote, sends nothing by itself, reads the saved
// state before an explicit retry and never overwrites a newer change from the other device (Chat-only messages read their rating from Outreach).
// Set PI_SHOTS to a folder (outside the repository) to also write screenshots there. Nothing here is product data.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-pi-owner-')));
const shots = process.env.PI_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

const setup = (async () => {
    const { React: R, createRoot } = window.testRenderer;
    // Some modules read the bridge once when they load, as the real app has it from the start; the methods are filled in below.
    window.jarvisWindow = {};
    for (const css of ['tokens', 'components', 'polish']) await import('/src/design/' + css + '.css');
    await import('/src/design/settings.css');
    await import('/src/ui/proactive.css');
    const { workspaceRequest, linkedFeedbackRefusal, checkNowRefusal } = await import('/electron/workspace-request.mjs');
    const { DesktopProactive } = await import('/src/ui/ProactiveSettings.tsx');
    const { noteDrafts, outreachPending, findingPending } = await import('/src/ui/proactive-outreach.ts');
    const { PageReadContext } = await import('/src/ui/useWorkspaceRead.ts');
    const { PageReads } = await import('/src/ui/page-reads.ts');

    // Time the page cannot wait for is made short: a foreground is five seconds later, a ten-second poll takes a hundredth of that.
    const realNow = Date.now.bind(Date);
    let skew = 0;
    Date.now = () => realNow() + skew;
    const every = window.setInterval.bind(window);
    window.setInterval = (fn, ms, ...args) => every(fn, ms >= 5000 ? ms / 100 : ms, ...args);
    const later = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => later(fn, ms >= 5000 ? ms / 100 : ms, ...args);
    let hidden = false;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });

    const hex = (n, length) => n.toString(16).padStart(length, '0');
    const u = n => '00000000-0000-4000-8000-' + hex(n, 12);
    const rev = n => hex(n, 64);
    const sha = n => hex(n, 40);
    const at = (daysAgo, h, m = 0) => { const d = new Date(); d.setDate(d.getDate() - daysAgo); d.setHours(h, m, 0, 0); return d.toISOString(); };
    const row = (n, title, over = {}) => ({ id: u(n), eventIds: [], tier: 'medium', title, body: 'Body of ' + title, why: '', category: 'todo', batchId: 'b', itemId: 'i',
        delivery: [{ channel: 'push', status: 'sent', reason: null }], pushedAt: at(0, 8, n), rating: null, ratingNote: null, ratedAt: null, createdAt: at(0, 8, n), ...over });
    const inboxItem = (n, title, over = {}) => ({ id: 'a1b2c3d' + n, path: 'Inbox/note-' + n + '.md', title, excerpt: 'Excerpt of ' + title, closed: false, scope: 'personal',
        createdAt: at(0, 7, n), content: 'Content of ' + title, sha: sha(100 + n), ...over });
    const finding = (n, title, over = {}) => ({ id: u(n), title, body: 'Body of ' + title, dueAt: null, suggestionScope: 'all', category: 'todo', feedback: null, state: 'seen',
        createdAt: at(0, 7, n % 60), todoAdded: false, evidence: [], ...over });
    const voteOf = rating => (rating === 'up' ? 'useful' : rating === 'down' ? 'wrong' : null);
    const reminder = (n, title, over = {}) => ({ id: u(500 + n), revision: rev(500 + n), title, state: 'scheduled',
        schedule: { recurring: false, fireAt: new Date(Date.now() + 3_600_000 * n).toISOString() }, cancelGuard: { canCancel: true, requiresSeriesConfirmation: false, supportedScopes: [] }, ...over });
    const settings = () => ({
        revision: rev(1), paused: false, monthlyBudgetDkk: 30, monthlyBudgetMaxDkk: 100, backgroundTurnsPerDay: 20,
        sources: [{ id: 'todos', enabled: true }, { id: 'mail', enabled: true }], categories: [{ id: 'todo', enabled: true }, { id: 'news', enabled: false }],
        suggestionScope: 'all', newsFeeds: [], newsFeedItems: [], brainInstructions: 'Prioritize timely, actionable updates.',
        dailyOutreachLimit: 6, dailyXWatchChecksLimit: 12, repositoryEvents: false,
        schedule: { timeZone: 'Europe/Copenhagen', briefingTimes: { morning: '07:00', evening: '18:00' }, digestTimes: ['09:00', '13:00'] },
        xDailyPostCap: 200, xDailyPostCapBounds: { minimum: 0, maximum: 1000 }, xDailyPosts: { received: 12, pausedByCap: false },
    });
    // The same shapes the iPhone reads: GET /pi/watches (derived, standing, stopped and the priorities) and GET /pi/brain (quietDiagnostic).
    const derived = (n, title, over = {}) => ({ id: 'w' + n, title, why: 'Why ' + title, checkedAt: at(0, 6, n), nextCheckAt: at(-1, 6, n),
        coverage: { url: 'https://example.invalid/' + n, verified: at(0, 5, n), gap: null }, lastTold: null, ...over });
    const watchesReport = () => ({
        asOf: at(0, 9), paused: false, pictureUnavailable: false, standingUnavailable: false, prioritiesUnavailable: false, priorityCoverageStatus: 'ok',
        derived: [derived(1, 'Flight to Oslo', { lastTold: { at: at(0, 8, 30), kind: 'push' } }), derived(2, 'Rent due', { coverage: { url: null, verified: null, gap: 'No source for the landlord' } }),
            derived(3, 'Court booking', { coverage: 'verified somewhere' }), derived(4, 'Parcel arrival', { coverage: null }), derived(5, 'Gym class'),
            derived(6, 'Train strike'), derived(7, 'Visa renewal')],
        standing: [{ name: 'rain', title: 'Rain on the commute', excerpt: 'Look at the forecast before leaving.', nextLook: at(-1, 7), lastLook: at(0, 7) }],
        stopped: [{ id: 's1', title: 'Old concert tickets', closedAt: at(2, 12), reason: 'The show is over.', byOwner: false }],
        priorities: [{ text: 'Health', coverageStatus: 'covered' }, { text: 'Taxes', coverageStatus: 'uncovered' }, { text: 'Travel', coverageStatus: 'unknown' }, { text: 'Family', coverageStatus: null }],
        totals: { derived: 7, standing: 1, stopped: 1 },
    });
    const brainReport = () => ({ quietDiagnostic: { status: 'quiet', reason: 'no_new_evidence', summary: 'Nothing new was worth sending.', lastSuccessfulCheckAt: at(0, 8, 15), deliveryConfirmed: false,
        sourceHealth: { missing: ['calendar'], stale: ['mail'], failed: [], disabled: ['news'] }, lastUrgentSpacingBypass: { at: at(0, 7, 45) } } });
    const world = account => ({
        account, watches: watchesReport(), brain: brainReport(),
        outreach: account === 'a'
            ? [row(1, 'Flight moved'), row(2, 'Invoice due'), row(3, 'Rain tomorrow'),
                row(4, 'Court free', { rating: 'up', ratingNote: 'Helpful', ratedAt: at(0, 9) }), row(5, 'Old weather', { rating: 'down', ratingNote: null, ratedAt: at(0, 9, 5) })]
            : [row(201, 'Other owner message')],
        settings: settings(), runs: [], runSerial: 0, findings: [],
        inbox: [inboxItem(1, 'First note'), inboxItem(2, 'Second note'), inboxItem(3, 'Third note'), inboxItem(4, 'Already closed', { path: 'Inbox/Closed/note-4.md', closed: true })],
        reminders: [reminder(1, 'Call the dentist'), reminder(2, 'Water the plants', { schedule: { recurring: true, cadence: 'weekly', nextOccurrenceAt: new Date(Date.now() + 7_200_000).toISOString() },
            cancelGuard: { canCancel: true, requiresSeriesConfirmation: true, supportedScopes: ['single', 'series'] } })],
        used: { outreach: 3, xWatchChecks: 5 }, inboxStatus: { nudgesEnabled: true, items: { live: 3, nudgedLast7Days: 2, thumbsUp: 1, thumbsDown: 0 }, spend: { currency: 'DKK', today: 1.5, last30Days: 20, dailyCeiling: 3 }, activity: { recentRatings: [{ ratedAt: at(0, 9) }] } },
    });

    const requests = [];
    const worlds = {};
    // "linked" arms the server to fail the linked half of a thumb: outreach and finding count the failures left; saved says whether the
    // side that was asked is written first (true) or left unchanged (false).
    // "status" overrides parts of GET /proactive/status (background, budget, sources, lastRun); "refuseRun" makes POST /proactive/runs answer with a status and a code.
    // "revisions" turns the server into the 48ed543cb contract: outreach rows and the finding thumb answer carry a revision that hashes rating and
    // note, and both linked thumbs refuse a stale expectedRevision with 409 outreach_rating_changed (a request that already matches what is saved is
    // accepted). "legacyFinding" makes the finding route reject the expectedRevision key with 400 ("legacyOutreach" does the same on the message route): a request that is rejected, which must never be retried without its guard. "unavailable" counts
    // linked writes that roll back with 503 feedback_write_unavailable (nothing saved). "arrive" runs once right after the next write is applied and
    // before its answer is delivered: another device's change during the original POST. "before" runs once just before the next write is applied: a change
    // between the page's read and its write.
    // "hidden" lists message titles the outreach list does not show (older than 90 days, or beyond the latest 50) although they are linked. "itemRev": see the item routes.
    // "revisions" is true by default: Windows never sends a vote without a revision, so every scenario runs against the final contract. false is a server that sends no revision anywhere,
    // "stripRows" removes the revision from the outreach list only and "itemRev:'omit'" from the item read only (mixed versions, both orders).
    const knobs = { delay: 15, slow: {}, runMode: 'async', fail: {}, refuse: {}, unknown: [], linked: { outreach: 0, finding: 0, saved: true, unavailable: 0 }, status: {}, refuseRun: null, revisions: true, stripRows: false, legacyFinding: false, legacyOutreach: false, arrive: null, before: null, hidden: [], itemRev: null };
    class Refusal extends Error { constructor(status, extra = {}) { super('HTTP ' + status); this.status = status; this.extra = extra; } }
    const clone = value => JSON.parse(JSON.stringify(value));
    // A fixture stand-in for sha256(JSON.stringify([rating, ratingNote])): any stable 64-hex digest of the same two fields serves the contract.
    const digest = o => { const text = JSON.stringify([o.rating ?? null, o.ratingNote ?? null]); let out = ''; for (let seed = 0; seed < 8; seed++) { let h = (2166136261 ^ (seed * 16777619)) >>> 0; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0; out += h.toString(16).padStart(8, '0'); } return out; };
    const shown = o => (knobs.revisions && !knobs.stripRows ? { ...clone(o), revision: digest(o) } : clone(o));
    const inboxSummary = ({ content, sha: _sha, ...summary }) => summary;
    const limitsOf = w => ({ resetAt: new Date(Date.now() + 3_600_000).toISOString(), usage: {
        outreach: { used: w.used.outreach, limit: w.settings.dailyOutreachLimit, remaining: Math.max(0, w.settings.dailyOutreachLimit - w.used.outreach), disabledByLimit: w.used.outreach >= w.settings.dailyOutreachLimit && w.settings.dailyOutreachLimit > 0 },
        xWatchChecks: { used: w.used.xWatchChecks, limit: w.settings.dailyXWatchChecksLimit, remaining: Math.max(0, w.settings.dailyXWatchChecksLimit - w.used.xWatchChecks), disabledByLimit: false } } });
    function serve(req, w) {
        const url = new URL(req.path, 'http://x'), route = url.pathname, key = req.method + ' ' + route;
        let m;
        if (knobs.fail[route]) throw new Error('Jarvis is unavailable.');
        switch (true) {
            case key === 'GET /proactive/outreach': return { outreach: w.outreach.filter(o => !knobs.hidden.includes(o.title)).map(shown) };
            case key === 'GET /proactive/wakes': return { wakes: [] };
            case key === 'GET /proactive/runs': return { runs: clone(w.runs) };
            case key === 'GET /proactive/settings': return clone(w.settings);
            case key === 'GET /proactive/status': return { paused: w.settings.paused, nextSlotAt: new Date(Date.now() + 3_600_000).toISOString(),
                budget: { estimatedSpendDkk: 4.8, monthlyLimitDkk: w.settings.monthlyBudgetDkk, state: 'ok' }, background: { available: true, enabled: true, paused: false },
                sources: w.settings.sources.map(s => ({ id: s.id, state: s.enabled ? 'on' : 'disabled' })), lastRun: w.runs[0] ? { id: w.runs[0].id, status: w.runs[0].status } : null,
                ...clone(knobs.status) };
            case key === 'GET /proactive/limits': return limitsOf(w);
            case key === 'GET /proactive/reminders': return { available: true, reminders: clone(w.reminders) };
            case key === 'GET /inbox/status': return clone(w.inboxStatus);
            case key === 'GET /inbox/items': return { items: w.inbox.filter(i => url.searchParams.get('includeClosed') === 'true' || !i.closed).map(inboxSummary), truncated: false };
            case key === 'GET /proactive/items': return { items: url.searchParams.get('state') === 'earlier' ? [] : clone(w.findings) };
            case req.method === 'GET' && !!(m = /^\/proactive\/items\/([^/]+)$/.exec(route)): {
                const found = w.findings.find(f => f.id === m[1]);
                if (!found) throw new Refusal(404);
                // The 48ed543cb item read: outreachRevision is the linked message's revision, null when confirmed unlinked; a failed lookup says outreachRevisionUnavailable:true.
                // "itemRev" overrides it: "omit" (a lookup that said nothing, as a server without the field), "unavailable" (outreachRevisionUnavailable:true), "bad" (a value that is not a revision).
                const linkedMessage = w.outreach.find(o => o.itemId === found.id);
                if (!knobs.revisions || knobs.itemRev === 'omit') return clone(found);
                if (knobs.itemRev === 'unavailable') return { ...clone(found), outreachRevisionUnavailable: true };
                if (knobs.itemRev === 'bad') return { ...clone(found), outreachRevision: 5 };
                return { ...clone(found), outreachRevision: linkedMessage ? digest(linkedMessage) : null };
            }
            case req.method === 'POST' && !!(m = /^\/proactive\/items\/([^/]+)\/feedback$/.exec(route)): {
                const found = w.findings.find(f => f.id === m[1]);
                if (!found) throw new Refusal(404);
                const thumb = req.body.action === 'useful' || req.body.action === 'wrong';
                if ('expectedRevision' in req.body && (knobs.legacyFinding || !thumb)) throw new Refusal(400, { error: 'invalid_request' });
                const linkedRow = w.outreach.find(o => o.itemId === found.id);
                const wanted = req.body.action === 'useful' ? 'up' : 'down';
                // 48ed543cb: a literal null guards "no linked message" and is refused with the current row when one exists with a different rating. A string revision whose link
                // disappeared is refused with a 409 that carries no current row, never written to the finding alone. A confirmed-unlinked success answers outreachRevision null.
                if (thumb && 'expectedRevision' in req.body && req.body.expectedRevision === null && linkedRow && linkedRow.rating !== wanted) throw new Refusal(409, { error: 'outreach_rating_changed', current: shown(linkedRow) });
                if (thumb && typeof req.body.expectedRevision === 'string' && !linkedRow) throw new Refusal(409, { error: 'outreach_rating_changed' });
                if (thumb && typeof req.body.expectedRevision === 'string' && linkedRow && req.body.expectedRevision !== digest(linkedRow) && linkedRow.rating !== wanted) throw new Refusal(409, { error: 'outreach_rating_changed', current: shown(linkedRow) });
                if (thumb && linkedRow && knobs.linked.unavailable > 0) { knobs.linked.unavailable -= 1; throw new Refusal(503, { error: 'feedback_write_unavailable' }); }
                const failing = thumb && knobs.linked.finding > 0;
                const unavailable = () => { knobs.linked.finding -= 1; return new Refusal(503, { error: 'linked_feedback_unavailable' }); };
                if (failing && !knobs.linked.saved) throw unavailable();
                if (thumb) found.feedback = req.body.action;
                if (failing) throw unavailable();
                if (thumb) for (const o of w.outreach) if (o.itemId === found.id) { o.rating = wanted; o.ratedAt = new Date().toISOString(); }
                return knobs.revisions && 'expectedRevision' in req.body ? { ...clone(found), outreachRevision: linkedRow ? digest(linkedRow) : null } : clone(found);
            }
            case key === 'GET /home/briefing' || key === 'GET /home/briefing/status': throw new Refusal(404);
            case key === 'GET /pi/watches': { if (knobs.refuse['/pi/watches']) throw new Refusal(knobs.refuse['/pi/watches']); if (!w.watches) throw new Refusal(404); return clone(w.watches); }
            case key === 'GET /pi/brain': { if (knobs.refuse['/pi/brain']) throw new Refusal(knobs.refuse['/pi/brain']); if (!w.brain) throw new Refusal(404); return clone(w.brain); }
            case req.method === 'GET' && !!(m = /^\/inbox\/items\/([^/]+)$/.exec(route)): {
                const found = w.inbox.find(i => i.id === m[1]);
                if (!found) throw new Refusal(404);
                return { item: clone(found) };
            }
            case req.method === 'POST' && !!(m = /^\/proactive\/outreach\/([^/]+)\/feedback$/.exec(route)): {
                const found = w.outreach.find(o => o.id === m[1]);
                if (!found) throw new Refusal(404);
                const note = typeof req.body.note === 'string' ? req.body.note.trim() : '';
                if ('note' in req.body && typeof req.body.note !== 'string') throw new Refusal(400);
                if ('expectedRevision' in req.body && knobs.legacyOutreach) throw new Refusal(400, { error: 'invalid_request' });
                // A message about a finding is mirrored onto it; one about a Chat message (itemId null) never is.
                if ('expectedRevision' in req.body && req.body.expectedRevision !== digest(found) && !(req.body.rating === found.rating && (note || null) === (found.ratingNote ?? null))) throw new Refusal(409, { error: 'outreach_rating_changed', current: shown(found) });
                if (found.itemId && knobs.linked.unavailable > 0) { knobs.linked.unavailable -= 1; throw new Refusal(503, { error: 'feedback_write_unavailable' }); }
                const failing = !!found.itemId && knobs.linked.outreach > 0;
                const unavailable = () => { knobs.linked.outreach -= 1; return new Refusal(503, { error: 'linked_feedback_unavailable' }); };
                if (failing && !knobs.linked.saved) throw unavailable();
                found.rating = req.body.rating; found.ratingNote = note || null; found.ratedAt = new Date().toISOString();
                if (failing) throw unavailable();
                const linked = w.findings.find(f => f.id === found.itemId);
                if (linked) linked.feedback = voteOf(found.rating);
                return shown(found);
            }
            case key === 'POST /proactive/runs': {
                if (knobs.refuseRun) throw new Refusal(knobs.refuseRun.status, knobs.refuseRun.body ?? {});
                w.runSerial += 1;
                const run = { id: u(900 + w.runSerial), startedAt: new Date().toISOString(), status: knobs.runMode === 'sync' ? 'done' : 'running', findingCount: 0 };
                // A "ghost" check is accepted with an id that the list never shows.
                if (knobs.runMode !== 'ghost') w.runs.unshift(run);
                return { run: { id: run.id, status: run.status } };
            }
            case req.method === 'POST' && !!(m = /^\/inbox\/items\/([^/]+)\/close$/.exec(route)): {
                const found = w.inbox.find(i => i.id === m[1]);
                if (!found) throw new Refusal(404);
                if (req.body.expectedSha !== found.sha) throw new Refusal(409);
                found.closed = true; found.path = 'Inbox/Closed/' + found.path.slice('Inbox/'.length); found.sha = sha(Number.parseInt(found.sha, 16) + 1000);
                return { item: clone(found) };
            }
            case req.method === 'POST' && !!(m = /^\/inbox\/items\/([^/]+)\/feedback$/.exec(route)): {
                const found = w.inbox.find(i => i.id === m[1]);
                if (!found) throw new Refusal(404);
                if (req.body.expectedSha !== found.sha) throw new Refusal(409);
                found.lastFeedback = req.body.rating; found.sha = sha(Number.parseInt(found.sha, 16) + 1000);
                return { item: clone(found) };
            }
            case key === 'PATCH /proactive/settings': {
                const body = req.body;
                if ('expectedXDailyPostCap' in body) {
                    if (body.expectedXDailyPostCap !== w.settings.xDailyPostCap) throw new Refusal(409, { current: { xDailyPostCap: w.settings.xDailyPostCap } });
                    w.settings.xDailyPostCap = body.xDailyPostCap;
                    return { xDailyPostCap: w.settings.xDailyPostCap, xDailyPostCapBounds: w.settings.xDailyPostCapBounds, xDailyPosts: w.settings.xDailyPosts };
                }
                if (body.expectedRevision !== w.settings.revision) throw new Refusal(409);
                const { expectedRevision, ...patch } = body;
                Object.assign(w.settings, patch, patch.schedule ? { schedule: { ...w.settings.schedule, ...patch.schedule } } : {});
                w.settings.revision = rev(Number.parseInt(w.settings.revision, 16) + 1);
                return clone(w.settings);
            }
            case req.method === 'POST' && !!(m = /^\/proactive\/reminders\/([^/]+)\/cancel$/.exec(route)): {
                const found = w.reminders.find(r => r.id === m[1]);
                if (!found) throw new Refusal(404);
                if (req.body.expectedRevision !== found.revision) throw new Refusal(409, { reminder: clone(found) });
                w.reminders = w.reminders.filter(r => r !== found);
                return { cancelled: true };
            }
            default: knobs.unknown.push(key); throw new Refusal(404);
        }
    }
    const refusable = new Set(['saveProactive', 'cancelReminder', 'saveXAllowance', 'piWatches', 'piBrain']);
    const state = { account: 'a', width: 1000, reads: null };
    const nothing = async () => { };
    window.jarvisWindow = Object.assign(window.jarvisWindow ?? {}, {
        publishWorkspace: nothing, acknowledgeWorkspace: nothing, onWorkspaceEvent: () => () => { }, connectWorkspace: nothing, disconnectWorkspace: nothing, openWebLink: nothing,
        workspace: async (operation, params) => {
            const req = workspaceRequest(operation, params);
            const account = state.account;
            requests.push({ account, method: req.method, path: req.path, body: req.body === undefined ? undefined : clone(req.body) });
            let result, error;
            if (req.method !== 'GET' && knobs.before) { const before = knobs.before; knobs.before = null; before(worlds[account]); }
            try { result = serve(req, worlds[account]); } catch (e) { error = e; }
            if (req.method !== 'GET' && knobs.arrive) { const arrive = knobs.arrive; knobs.arrive = null; arrive(worlds[account]); }
            await new Promise(r => setTimeout(r, (knobs.slow[account] && req.method === 'GET') ? knobs.slow[account] : knobs.delay));
            if (error) {
                if (error instanceof Refusal) {
                    // The real classification of a 503 linked_feedback_unavailable, as the main process applies it to a native answer.
                    const linked = linkedFeedbackRefusal(operation, error.status, error.extra, params?.id);
                    if (linked) return linked;
                    // And of a refused Check now (409 and 503 with a code).
                    const checked = checkNowRefusal(operation, error.status, error.extra);
                    if (checked) return checked;
                    if (refusable.has(operation)) return { refused: { status: error.status, message: error.message, ...error.extra } };
                    // The main process words every other status of Check now like this, a 429 as the rate-limit answer.
                    if (operation === 'runProactive') throw new Error(error.status === 429 ? 'Jarvis is limiting requests. Please retry shortly.' : 'Jarvis returned HTTP ' + error.status + '.');
                }
                throw error;
            }
            return result;
        },
    });

    let root, reads = new PageReads('a');
    const render = () => root.render(R.createElement(PageReadContext.Provider, { value: reads },
        R.createElement('div', { className: 'jv', style: { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--page)' } },
            R.createElement('div', { style: { width: state.width, maxWidth: '100%', flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' } },
                R.createElement(DesktopProactive, { account: state.account, openNote() { }, editing: () => false, discuss() { } })))));
    const q = selector => document.querySelector(selector);
    const all = selector => [...document.querySelectorAll(selector)];
    const button = label => all('button').find(b => b.textContent.trim() === label || b.getAttribute('aria-label') === label);
    const typeInto = (el, value) => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const item = title => all('.pa-item').find(a => a.querySelector('.pa-title').textContent === title);
    const finder = title => all('.pi-suggestions article').find(a => a.querySelector('summary').firstChild.textContent.trim() === title);
    const inboxArticle = title => all('.pi-list article').find(a => a.querySelector('.pi-summary strong').textContent === title);
    const pageButton = (group, name) => all('[aria-label="' + group + '"] button').find(b => b.textContent.trim() === name);
    window.fx = {
        requests, worlds, knobs, u, rev, sha, at, state, hex,
        reset() {
            root?.unmount(); root = null; document.body.replaceChildren();
            requests.length = 0; skew = 0; hidden = false; Object.assign(knobs, { delay: 15, slow: {}, runMode: 'async', fail: {}, refuse: {}, unknown: [], linked: { outreach: 0, finding: 0, saved: true, unavailable: 0 }, status: {}, refuseRun: null, revisions: true, stripRows: false, legacyFinding: false, legacyOutreach: false, arrive: null, before: null, hidden: [], itemRev: null });
            noteDrafts.keepOnly('\u0000'); outreachPending.keepOnly('\u0000'); findingPending.keepOnly('\u0000');
            for (const k of Object.keys(worlds)) delete worlds[k];
            worlds.a = world('a'); worlds.b = world('b');
            state.account = 'a'; state.width = 1000;
        },
        mount(over = {}) {
            root?.unmount(); document.body.replaceChildren();
            Object.assign(state, over);
            reads = new PageReads(state.account);
            document.documentElement.setAttribute('data-theme', over.theme ?? 'dark'); document.documentElement.dataset.motion = 'reduced';
            root = createRoot(document.body.appendChild(document.createElement('div')));
            render();
        },
        unmount() { root?.unmount(); root = null; document.body.replaceChildren(); },
        // Changing owner re-renders the same tree with that owner's reads, as the app does.
        switchTo(account) { state.account = account; reads = new PageReads(account); render(); },
        resize(width) { state.width = width; render(); },
        theme: name => document.documentElement.setAttribute('data-theme', name),
        foreground(skewMs = 5000) { skew += skewMs; window.dispatchEvent(new Event('focus')); },
        refocus() { window.dispatchEvent(new Event('focus')); },
        hide(value) { hidden = value; document.dispatchEvent(new Event('visibilitychange')); },
        mark() { return requests.length; },
        since(mark) { return requests.slice(mark); },
        readsSince: (mark, prefix) => requests.slice(mark).filter(r => r.method === 'GET' && r.path.startsWith(prefix)).length,
        pathsSince: mark => requests.slice(mark).filter(r => r.method === 'GET').map(r => r.path.split('?')[0]),
        writes: () => requests.filter(r => r.method !== 'GET'),
        // A body with its guard named, not spelled: a 64-hex expectedRevision reads "<revision>", a literal null stays null.
        shape: body => (body && typeof body.expectedRevision === 'string' && /^[0-9a-f]{64}$/.test(body.expectedRevision) ? { ...body, expectedRevision: '<revision>' } : body),
        body: () => document.body.innerText,
        text: selector => q(selector)?.innerText ?? null,
        press(label) { const el = button(label); if (!el) throw new Error('No button ' + label + ' in ' + document.body.innerText.slice(0, 300)); if (el.disabled) throw new Error('Disabled ' + label); el.click(); },
        has: label => !!button(label),
        disabled: label => button(label)?.disabled ?? null,
        type(label, value) { const el = q('[aria-label="' + label + '"]'); if (!el) throw new Error('No field ' + label); typeInto(el, value); },
        value: label => q('[aria-label="' + label + '"]')?.value ?? null,
        page: name => pageButton('Proactive view', name).click(),
        history: name => pageButton('Check history', name).click(),
        inboxView: name => pageButton('Inbox view', name).click(),
        select(label, value) {
            const el = q('select[aria-label="' + label + '"]');
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, value);
            el.dispatchEvent(new Event('change', { bubbles: true }));
        },
        selected: label => q('select[aria-label="' + label + '"]')?.value ?? null,
        // Outreach
        titles: () => all('.pa-item .pa-title').map(t => t.textContent),
        filters: () => all('.pa-filters button').map(b => b.childNodes[0].textContent + ':' + b.querySelector('.pa-n').textContent + ':' + b.getAttribute('aria-pressed')),
        filter: name => all('.pa-filters button').find(b => b.childNodes[0].textContent === name).click(),
        rate: (title, name) => [...item(title).querySelectorAll('.pa-rate')].find(b => b.textContent.trim() === name).click(),
        hasRate: (title, name) => ![...item(title)?.querySelectorAll('.pa-rate') ?? []].every(b => b.textContent.trim() !== name),
        pressed: title => [...item(title).querySelectorAll('.pa-rate[aria-pressed]')].filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent.trim()),
        noteToggle: title => [...item(title).querySelectorAll('.pa-rate')].find(b => /note/i.test(b.textContent)).click(),
        noteInput: title => item(title)?.querySelector('.pa-noteinput')?.value ?? null,
        setNote: (title, value) => typeInto(item(title).querySelector('.pa-noteinput'), value),
        itemMessage: title => (item(title)?.querySelector('.pa-error[role=alert], .pa-busy') ?? item(title)?.querySelector('.pa-error'))?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        itemAlert: title => item(title)?.querySelector('.pa-error[role=alert], .pa-busy')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        useLatest: title => item(title).querySelector('.pa-error button').click(),
        itemHas: (title, label) => !![...item(title)?.querySelectorAll('button') ?? []].some(b => b.textContent.trim() === label),
        itemText: title => item(title)?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        itemPress(title, label) { const el = [...item(title).querySelectorAll('button')].find(b => b.textContent.trim() === label); if (!el) throw new Error('No ' + label + ' on ' + title + ': ' + item(title).innerText); el.click(); },
        // Linked feedback
        link(account, rowTitle, n, title) { const w = worlds[account]; w.findings.push(finding(n, title)); w.outreach.find(o => o.title === rowTitle).itemId = u(n); },
        // A suggestion with no linked message, a message that gains a link to an existing suggestion, and one that loses it.
        addFinding(account, n, title) { worlds[account].findings.push(finding(n, title)); },
        attach(account, rowTitle, n) { worlds[account].outreach.find(o => o.title === rowTitle).itemId = u(n); },
        detach(account, rowTitle) { worlds[account].outreach.find(o => o.title === rowTitle).itemId = 'i'; },
        addRow(account, n, title, over) { worlds[account].outreach.unshift(row(n, title, over)); },
        linked(outreachFailures, findingFailures, saved = true) { Object.assign(knobs.linked, { outreach: outreachFailures, finding: findingFailures, saved }); },
        digest,
        pending: account => ({ outreach: outreachPending.ids(account), finding: findingPending.ids(account) }),
        findingTitles: () => all('.pi-suggestions article summary').map(s => s.firstChild.textContent.trim()),
        reveal: title => finder(title).scrollIntoView({ block: 'center' }),
        findingPressed: title => [...finder(title).querySelectorAll('footer > button[aria-pressed]')].filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.getAttribute('aria-label')),
        findingVote: (title, label) => finder(title).querySelector('footer > button[aria-label="' + label + '"]').click(),
        findingIdle: title => ![...finder(title).querySelectorAll('footer > button')].some(b => b.disabled),
        findingNote: title => finder(title)?.querySelector('p[role=alert]')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        findingPress(title, label) { const el = [...finder(title).querySelectorAll('p[role=alert] button')].find(b => b.textContent.trim() === label); if (!el) throw new Error('No ' + label + ' on ' + title + ': ' + finder(title).innerText); el.click(); },
        // Inbox
        inboxTitles: () => all('.pi-list article .pi-summary strong').map(t => t.textContent),
        openInbox: title => inboxArticle(title).querySelector('.pi-summary').click(),
        inboxText: title => inboxArticle(title)?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        inboxPress: (title, label) => { const el = [...inboxArticle(title).querySelectorAll('button')].find(b => b.textContent.trim() === label); if (!el) throw new Error('No ' + label + ' in ' + inboxArticle(title).innerText); el.click(); },
        // Check now
        checkNote: () => q('.jv-proactive__note')?.innerText ?? null,
        checkChip: () => q('.jv-proactive__top .jv-status')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        checkGreen: () => !!q('.jv-proactive__top .jv-status--positive'),
        checkReason: () => q('#check-now-reason')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        diagnostic: () => q('[aria-label="Last check result"]')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        watchText: () => q('[aria-label="Watches Jarvis keeps"]')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        watchNotices: () => q('.jv-watch-notices')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        nextCheck: () => /Next check · ([^\n]*)/.exec(document.body.innerText)?.[1] ?? null,
        alerts: () => all('[role=alert]').map(a => a.innerText.replace(/\s+/g, ' ').trim()),
        overflow: () => { const box = document.scrollingElement; return { page: box.scrollWidth > box.clientWidth + 1 }; },
        cut() {
            const bad = [];
            for (const el of all('.jv-proactive-editor:not([hidden]) button, .jv-proactive-editor:not([hidden]) input, .jv-page__body button, .jv-page__body input, .jv-page__body select')) {
                const r = el.getBoundingClientRect(); if (r.width && (r.left < -1 || r.right > window.innerWidth + 1)) bad.push((el.getAttribute('aria-label') || el.textContent).trim().slice(0, 30));
            }
            return bad;
        },
        settle() { document.getAnimations().forEach(a => { try { a.finish(); } catch { } }); return true; },
        // The other device.
        phone: {
            // "mirror: true" also votes the linked suggestion, as the server does for a complete save; by default the other device's vote is a legacy partial save.
            rate(account, title, rating, note, mirror = false) {
                const w = worlds[account], o = w.outreach.find(r => r.title === title); o.rating = rating; o.ratingNote = note || null; o.ratedAt = new Date().toISOString();
                const linked = mirror && w.findings.find(f => f.id === o.itemId); if (linked) linked.feedback = voteOf(rating);
            },
            note(account, title, note) { worlds[account].outreach.find(r => r.title === title).ratingNote = note; },
            add(account, n, title) { worlds[account].outreach.unshift(row(n, title)); },
            settings(account, patch) { const s = worlds[account].settings; Object.assign(s, patch); s.revision = rev(Number.parseInt(s.revision, 16) + 1); },
            closeInbox(account, id) { const i = worlds[account].inbox.find(x => x.id === id); i.closed = true; i.path = 'Inbox/Closed/' + i.path.slice(6); i.sha = sha(Number.parseInt(i.sha, 16) + 1000); },
            editInbox(account, id) { const i = worlds[account].inbox.find(x => x.id === id); i.content += ' (edited)'; i.sha = sha(Number.parseInt(i.sha, 16) + 1000); },
            cap(account, n) { worlds[account].settings.xDailyPostCap = n; },
            brain(account, patch) { Object.assign(worlds[account].brain.quietDiagnostic, patch); },
            watches(account, patch) { Object.assign(worlds[account].watches, patch); },
            finishRun(account) { const w = worlds[account]; for (const r of w.runs) if (r.status === 'running') { r.status = 'done'; r.findingCount = 1; } },
            startRun(account) { const w = worlds[account]; w.runSerial += 1; w.runs.unshift({ id: u(900 + w.runSerial), startedAt: new Date().toISOString(), status: 'running', findingCount: 0 }); },
            finding(account, n, vote) {
                const w = worlds[account]; w.findings.find(f => f.id === u(n)).feedback = vote;
                const linked = w.outreach.find(o => o.itemId === u(n));
                if (linked) linked.rating = vote === 'useful' ? 'up' : vote === 'wrong' ? 'down' : null;
            },
            // A finding thumb whose own mirror onto the message failed: the suggestion is saved, the message is not.
            findingOnly(account, n, vote) { worlds[account].findings.find(f => f.id === u(n)).feedback = vote; },
        },
    };
});

const check = async () => {
    const assert = require('node:assert/strict');
    const window = new BrowserWindow({ show: false, width: 1000, height: 900, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const load = async () => { await window.loadURL('http://127.0.0.1:5178/scripts/check-hooks.html'); await window.webContents.executeJavaScript('(' + setup.toString() + ')()'); };
    window.webContents.on('console-message', (event, ...rest) => { const level = event.level ?? rest[0]; if (level === 'error' || level === 3) console.error('renderer:', event.message ?? rest[1]); });
    const run = code => window.webContents.executeJavaScript('(async()=>{try{const r=await (' + code + ');return typeof r==="function"?null:r}catch(e){throw new Error(e&&e.message||String(e))}})()').catch(error => { throw new Error(String(error && error.message || error) + ' @ ' + code.slice(0, 240)); });
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(expression, what, tries = 120) {
        for (let i = 0; i < tries; i++) { if (await run('(()=>{try{return !!(' + expression + ')}catch{return false}})()')) return; await sleep(50); }
        throw new Error('Timed out: ' + (what ?? expression) + '\n' + (await run('fx.body()')).slice(0, 1600));
    }
    const eq = async (code, expected, what) => assert.deepEqual(await (typeof code === 'string' ? run(code) : code), expected, what ?? String(code));
    const shot = async name => {
        if (!shots) return;
        await sleep(250);
        await run('fx.settle()');
        window.webContents.invalidate();
        await sleep(250);
        fs.writeFileSync(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG());
    };
    await load();
    if (shots) window.showInactive();
    const log = [], pass = text => log.push(text);
    const J = JSON.stringify;
    const start = async (over = {}, tab = 'Outreach') => {
        await run('fx.reset()'); await run('fx.mount(' + J(over) + ')');
        await until('fx.has("Check now")', 'overview');
        if (tab) { await run('fx.history(' + J(tab) + ')'); if (tab === 'Outreach') await until('fx.titles().length>0', 'outreach'); }
    };
    const quiet = async (ms = 400) => { await sleep(ms); await run('fx.settle()'); };
    const server = (account, expression) => run('(()=>{const w=fx.worlds[' + J(account) + '];return ' + expression + '})()');

    // 1. A rating given earlier is in Reviewed after a reload, with its note and without a request that changes anything.
    await start();
    await eq('fx.filters()', ['To review:3:true', 'Reviewed:2:false']);
    await run('fx.filter("Reviewed")');
    await eq('fx.titles().slice().sort()', ['Court free', 'Old weather']);
    await eq('fx.pressed("Court free")', ['Useful']);
    await run('fx.filter("To review")');
    await run('fx.rate("Flight moved","Useful")');
    await until('fx.filters()[1].startsWith("Reviewed:3")', 'first vote moves to Reviewed');
    await run('fx.unmount()'); await run('fx.mount()');
    await until('fx.has("Check now")');
    await run('fx.history("Outreach")');
    await until('fx.titles().length>0');
    await run('fx.filter("Reviewed")');
    await eq('fx.titles().includes("Flight moved")', true, 'a vote given on Windows is in Reviewed after a reload');
    await eq('fx.pressed("Flight moved")', ['Useful']);
    await eq('fx.writes().map(w=>w.path.split("/").slice(1,3).join("/"))', ['proactive/outreach'], 'only the vote was written');
    pass('1. a rating given earlier is in Reviewed after a reload');

    // 2. What the other device did appears when the window returns to the front: one read per panel, no second read for the same return.
    await start();
    await run('fx.phone.rate("a","Invoice due","down","From the phone")');
    let mark = await run('fx.mark()');
    await run('fx.foreground()');
    await until('fx.filters()[1].startsWith("Reviewed:3")', 'phone rating shows after the foreground');
    await quiet();
    await eq('fx.readsSince(' + mark + ',"/proactive/outreach")', 1, 'one outreach read');
    for (const prefix of ['/proactive/status', '/proactive/runs', '/inbox/items?']) await eq('fx.readsSince(' + mark + ',' + J(prefix) + ')', 1, 'one read of ' + prefix);
    const paths = await run('fx.pathsSince(' + mark + ')');
    assert.equal(new Set(paths).size, paths.length, 'no path is read twice: ' + paths.join(', '));
    await run('fx.filter("Reviewed")');
    await eq('fx.titles().includes("Invoice due")', true);
    mark = await run('fx.mark()');
    await run('fx.refocus()'); await run('fx.hide(false)');
    await quiet(300);
    await eq('fx.readsSince(' + mark + ',"/")', 0, 'a second signal within three seconds reads nothing');
    await run('fx.hide(true)'); await run('fx.foreground(5000)');
    await quiet(300);
    await eq('fx.readsSince(' + mark + ',"/")', 0, 'a hidden window reads nothing');
    await run('fx.hide(false)');
    await until('fx.readsSince(' + mark + ',"/proactive/outreach")===1', 'the window shown again reads once');
    await quiet(500);
    await eq('fx.readsSince(' + mark + ',"/proactive/outreach")', 1, 'and only once');
    pass('2. a foreground re-reads each panel once, ignores a second signal and a hidden window, and shows the other device\'s rating');

    // 3. A vote, an edit and a cleared note on Windows are what the other device reads next.
    await start();
    await run('fx.rate("Invoice due","Not useful")');
    await until('fx.filters()[1].startsWith("Reviewed:3")');
    await eq(server('a', 'w.outreach.find(o=>o.title==="Invoice due").rating'), 'down');
    await run('fx.filter("Reviewed")');
    await run('fx.noteToggle("Invoice due")');
    await run('fx.setNote("Invoice due","Pay on Friday")');
    await until('fx.hasRate("Invoice due","Save note")');
    await run('fx.rate("Invoice due","Save note")');
    const invoice = '(()=>{const o=w.outreach.find(o=>o.title==="Invoice due");return [o.rating,o.ratingNote]})()';
    const untilServer = async (account, expression, expected, what) => {
        for (let i = 0; i < 80; i++) { if (JSON.stringify(await server(account, expression)) === JSON.stringify(expected)) return; await sleep(50); }
        assert.deepEqual(await server(account, expression), expected, what);
    };
    await untilServer('a', invoice, ['down', 'Pay on Friday'], 'note saved with the vote kept');
    await until('!document.querySelector(".pa-busy")', 'saving finished');
    await run('fx.rate("Invoice due","Useful")');
    await untilServer('a', invoice, ['up', null], 'the opposite thumb does not carry the old note');
    await until('!document.querySelector(".pa-busy")', 'saving finished');
    await run('fx.setNote("Invoice due","Again")');
    await until('fx.hasRate("Invoice due","Save note")');
    await run('fx.rate("Invoice due","Save note")');
    await untilServer('a', invoice, ['up', 'Again'], 'a note typed after the vote is saved with it');
    await until('!document.querySelector(".pa-busy")', 'saving finished');
    await run('fx.setNote("Invoice due","")');
    await until('fx.hasRate("Invoice due","Save note")');
    await run('fx.rate("Invoice due","Save note")');
    await untilServer('a', invoice, ['up', null], 'clearing the note keeps the rating');
    const writes = await run('fx.writes().map(w=>[w.body.rating,w.body.note,typeof w.body.expectedRevision])');
    assert.deepEqual(writes, [['down', '', 'string'], ['down', 'Pay on Friday', 'string'], ['up', '', 'string'], ['up', 'Again', 'string'], ['up', '', 'string']], 'every write carries both the rating and the note, and a revision');
    pass('3. vote, edit and clearing a note on Windows are what the other device reads, and the opposite thumb carries no old note');

    // 4. A note being typed survives a refresh, a remount and leaving the tab, per owner and per message; a note changed elsewhere is not overwritten.
    await start();
    await run('fx.noteToggle("Flight moved")'); await run('fx.setNote("Flight moved","gate B4 note")');
    await run('fx.noteToggle("Invoice due")'); await run('fx.setNote("Invoice due","pay note")');
    await run('fx.foreground()');
    await sleep(300);
    await eq('fx.noteInput("Flight moved")', 'gate B4 note', 'kept through a foreground refresh');
    await run('fx.press("Refresh outreach")'); await sleep(250);
    await eq('fx.noteInput("Invoice due")', 'pay note', 'kept through the panel refresh');
    await run('fx.history("Checks")'); await run('fx.history("Outreach")'); await until('fx.titles().length>0');
    await eq('[fx.noteInput("Flight moved"),fx.noteInput("Invoice due"),fx.noteInput("Rain tomorrow")]', ['gate B4 note', 'pay note', null], 'kept per message through leaving the tab');
    await run('fx.unmount()'); await run('fx.mount()'); await until('fx.has("Check now")'); await run('fx.history("Outreach")'); await until('fx.titles().length>0');
    await eq('[fx.noteInput("Flight moved"),fx.noteInput("Invoice due")]', ['gate B4 note', 'pay note'], 'kept through a remount');
    await eq('fx.writes().length', 0, 'a draft is never written');
    // Account isolation: the other owner sees none of it, and the first owner's drafts are dropped when the owner changes.
    await run('fx.switchTo("b")'); await until('fx.titles().includes("Other owner message")');
    await eq('fx.titles().every(t=>t==="Other owner message")', true, 'nothing of owner a is shown for b');
    await eq('fx.noteInput("Other owner message")', null);
    await run('fx.switchTo("a")'); await until('fx.titles().includes("Flight moved")');
    await eq('fx.noteInput("Flight moved")', null, 'a draft does not outlive a change of owner');
    // A note changed on the other device while one is typed.
    await run('fx.filter("Reviewed")');
    await run('fx.noteToggle("Court free")'); await run('fx.setNote("Court free","mine")');
    await run('fx.phone.note("a","Court free","from the phone")');
    await run('fx.foreground()');
    await until('/another device/.test(fx.itemMessage("Court free")||"")', 'conflict notice');
    await eq('fx.hasRate("Court free","Save and replace")', true);
    await eq('fx.noteInput("Court free")', 'mine', 'the typed note is not replaced');
    await shot('note-conflict');
    await run('fx.rate("Court free","Not useful")');
    await until('/Use the latest note or save yours first/.test(fx.itemMessage("Court free")||"")', 'the vote waits for the note decision');
    await eq(server('a', '(()=>{const o=w.outreach.find(o=>o.title==="Court free");return [o.rating,o.ratingNote]})()'), ['up', 'from the phone'], 'a vote never overwrites the other device\'s note, and nothing was sent');
    await eq('fx.writes().length', 0, 'no write');
    await eq('fx.noteInput("Court free")', 'mine', 'and the typed note stays');
    await run('fx.noteToggle("Old weather")'); await run('fx.setNote("Old weather","x")');
    await run('fx.phone.note("a","Old weather","y")'); await run('fx.foreground()');
    await until('/another device/.test(fx.itemMessage("Old weather")||"")');
    await run('fx.useLatest("Old weather")');
    await until('fx.noteInput("Old weather")==="y"', 'Use latest shows the server note');
    pass('4. a note being typed survives refresh, remount and re-entry, per owner and message; a note changed elsewhere is never overwritten');

    // 5. Inbox: closing carries the version it was read at, from either device, apart from the ratings.
    await start({}, 'Outreach');
    await until('fx.inboxTitles().length===3', 'inbox list');
    const outreachBefore = await server('a', 'JSON.stringify(w.outreach)');
    await run('fx.openInbox("First note")'); await until('/Content of First note/.test(fx.inboxText("First note"))');
    await run('fx.inboxPress("First note","Close item")'); await run('fx.inboxPress("First note","Move to Closed")');
    await until('!fx.inboxTitles().includes("First note")', 'closed item leaves Open');
    await eq(server('a', 'w.inbox.find(i=>i.id==="a1b2c3d1").closed'), true, 'the other device reads it closed');
    await eq('fx.writes().find(w=>w.path.endsWith("/close")).body', { expectedSha: await run('fx.sha(101)') }, 'the close carries the version that was read');
    await run('fx.phone.closeInbox("a","a1b2c3d2")');
    await run('fx.foreground()');
    await until('!fx.inboxTitles().includes("Second note")', 'a close on the other device shows on Windows');
    await run('fx.select("Inbox status","closed")'); await until('fx.inboxTitles().includes("First note")&&fx.inboxTitles().includes("Second note")', 'closed list');
    await eq('fx.filters()[0]', 'To review:3:true', 'the Outreach view does not follow the Inbox view');
    await run('fx.select("Inbox status","open")'); await until('fx.inboxTitles().includes("Third note")');
    await eq(server('a', 'JSON.stringify(w.outreach)'), outreachBefore, 'closing Inbox items rated no outreach');
    const inboxBefore = await server('a', 'JSON.stringify(w.inbox)');
    await run('fx.rate("Flight moved","Useful")'); await until('fx.filters()[1].startsWith("Reviewed:3")');
    await eq(server('a', 'JSON.stringify(w.inbox)'), inboxBefore, 'rating outreach changed no Inbox item');
    // A version that moved on since it was read: refused, nothing shown as closed, and the reload then closes it.
    await run('fx.openInbox("Third note")'); await until('/Content of Third note/.test(fx.inboxText("Third note"))');
    await run('fx.phone.editInbox("a","a1b2c3d3")');
    await run('fx.inboxPress("Third note","Close item")'); await run('fx.inboxPress("Third note","Move to Closed")');
    await until('/Reload the item/.test(fx.inboxText("Third note"))', 'stale close is refused');
    await eq(server('a', 'w.inbox.find(i=>i.id==="a1b2c3d3").closed'), false, 'a stale close changed nothing');
    await eq('fx.inboxTitles().includes("Third note")', true, 'and the page does not claim it closed');
    await run('fx.inboxPress("Third note","Reload item")'); await until('/\\(edited\\)/.test(fx.inboxText("Third note"))', 'reloaded');
    await run('fx.inboxPress("Third note","Close item")'); await run('fx.inboxPress("Third note","Move to Closed")');
    await until('!fx.inboxTitles().includes("Third note")');
    await eq(server('a', 'w.inbox.find(i=>i.id==="a1b2c3d3").closed'), true);
    pass('5. Inbox closes with the version it was read at, in both directions, apart from ratings; a stale close is refused and says so');

    // 6. A late answer for one account never shows for another.
    await run('fx.reset()');
    await run('fx.knobs.slow={a:500}');
    await run('fx.mount()'); await sleep(100);
    await run('fx.switchTo("b")');
    await until('fx.has("Check now")');
    await run('fx.history("Outreach")'); await until('fx.titles().includes("Other owner message")');
    await sleep(900);
    await eq('fx.titles()', ['Other owner message'], 'the slow answer for a never shows for b');
    await eq('fx.body().includes("Flight moved")', false);
    pass('6. a late answer for another account is dropped');

    // 7. Check now follows a check to its end and reads the dependent panels once; no refresh loop.
    await start({}, 'Outreach');
    await run('fx.press("Check now")');
    await until('/Check requested/.test(fx.checkNote()||"")');
    await until('fx.disabled("Check now")===true', 'Check now is off while a check runs');
    await until('fx.requests.filter(r=>r.path==="/proactive/runs"&&r.method==="GET").length>=3', 'the page follows the run');
    await eq('fx.writes().filter(w=>w.path==="/proactive/runs").length', 1, 'one check was requested');
    await run('fx.phone.add("a",50,"Found while checking")'); mark = await run('fx.mark()');
    await run('fx.phone.finishRun("a")');
    await until('/Check finished/.test(fx.checkNote()||"")', 'the end of the check is announced');
    await until('fx.titles().includes("Found while checking")', 'the new message shows without a manual refresh');
    await quiet(500);
    await eq('fx.readsSince(' + mark + ',"/proactive/outreach")', 1, 'the outreach panel read once after the end');
    await eq('fx.readsSince(' + mark + ',"/inbox/items?")', 1, 'the Inbox read once after the end');
    await eq('fx.readsSince(' + mark + ',"/pi/brain")', 1, 'the last check result read once after the end');
    const loop = await run('fx.mark()'); await sleep(1500);
    await eq('fx.readsSince(' + loop + ',"/")', 0, 'nothing is read after the end: no loop');
    // A check that finishes at once is read once and never polled.
    await run('fx.knobs.runMode="sync"'); mark = await run('fx.mark()');
    await run('fx.press("Check now")');
    await until('/Check requested/.test(fx.checkNote()||"")'); await quiet(1200);
    await eq('fx.readsSince(' + mark + ',"/proactive/runs")', 1, 'a finished check is read once and not polled');
    await eq('fx.writes().filter(w=>w.path==="/proactive/runs").length', 2);
    // A check that never ends is followed for as long as the window is visible, at a steady pace, and never asked for twice.
    await run('fx.knobs.runMode="async"'); mark = await run('fx.mark()');
    await run('fx.press("Check now")');
    await until('/Check requested/.test(fx.checkNote()||"")');
    await until('fx.readsSince(' + mark + ',"/proactive/runs")>25', 'more than eighteen reads: the page does not give up', 200);
    await eq('fx.disabled("Check now")', true, 'Check now stays off while the check runs');
    await eq('/taking longer/.test(fx.checkNote()||"")', false, 'no promise of an automatic update that is not kept');
    await eq('fx.writes().filter(w=>w.path==="/proactive/runs").length', 3, 'still only one request for this check');
    // A hidden window asks nothing. Coming back asks once at once.
    await run('fx.hide(true)'); await sleep(300); mark = await run('fx.mark()'); await sleep(800);
    await eq('fx.readsSince(' + mark + ',"/")', 0, 'hidden: no reads at all');
    await run('fx.hide(false)');
    await until('fx.readsSince(' + mark + ',"/proactive/runs")>=1', 'a prompt read on return');
    await quiet(300);
    // Failed reads back off, then recover without a second request.
    await run('fx.knobs.fail["/proactive/runs"]=true'); mark = await run('fx.mark()'); await sleep(1500);
    const failedReads = await run('fx.readsSince(' + mark + ',"/proactive/runs")');
    if (failedReads < 2 || failedReads > 7) throw new Error('failed reads are backed off, saw ' + failedReads);
    await run('fx.knobs.fail={}');
    await until('fx.requests.filter(r=>r.path==="/proactive/runs"&&r.method==="GET").length>0 && !/unavailable/.test(fx.checkNote()||"")', 'recovers');
    await quiet(600);
    await run('fx.phone.add("a",51,"Found after a long check")'); mark = await run('fx.mark()');
    await run('fx.phone.finishRun("a")');
    await until('/Check finished/.test(fx.checkNote()||"")', 'the end of a long check is announced');
    await until('fx.titles().includes("Found after a long check")', 'dependent panels refreshed');
    await quiet(600);
    await eq('fx.readsSince(' + mark + ',"/proactive/outreach")', 1, 'the outreach panel read exactly once after the long check');
    await eq('fx.readsSince(' + mark + ',"/inbox/items?")', 1, 'the Inbox read exactly once after the long check');
    await eq('fx.readsSince(' + mark + ',"/pi/brain")', 1, 'the last check result read exactly once after the long check');
    await eq('fx.writes().filter(w=>w.path==="/proactive/runs").length', 3, 'one request in total for the long check');
    mark = await run('fx.mark()'); await sleep(1200);
    await eq('fx.readsSince(' + mark + ',"/")', 0, 'nothing is read after the end');
    // A check started on the phone is followed to its end the same way.
    await run('fx.phone.startRun("a")'); await run('fx.foreground()');
    await until('fx.disabled("Check now")===true', 'a running check from another device is followed');
    await run('fx.phone.add("a",52,"Found by the phone check")'); mark = await run('fx.mark()');
    await run('fx.phone.finishRun("a")');
    await until('/Check finished/.test(fx.checkNote()||"")'); await until('fx.titles().includes("Found by the phone check")');
    await quiet(600);
    await eq('fx.readsSince(' + mark + ',"/proactive/outreach")', 1, 'dependent refresh exactly once for a phone check');
    await eq('fx.writes().filter(w=>w.path==="/proactive/runs").length', 3, 'Windows never asked for a check the phone started');
    // A check the list never shows is not waited for forever.
    await run('fx.knobs.runMode="ghost"'); mark = await run('fx.mark()');
    await run('fx.press("Check now")');
    await until('/not showing a running check/.test(fx.checkNote()||"")', 'a missing run ends the wait', 200);
    await eq('fx.writes().filter(w=>w.path==="/proactive/runs").length', 4, 'one more request');
    const gone = await run('fx.mark()'); await sleep(1200);
    await eq('fx.readsSince(' + gone + ',"/proactive/runs")', 0, 'no reads after the missing run was given up');
    await eq('fx.disabled("Check now")', false, 'Check now works again');
    pass('7. Check now follows a check of any length to its end while visible, pauses when hidden, backs off on failures, refreshes dependants exactly once, adopts a phone check and gives up on an absent run; it never repeats the request');

    // 7b. Check now is offered, green and given a next time only when a check can run; a blocked state says why.
    const begin = async status => {
        await run('fx.reset()'); await run('fx.knobs.status=' + J(status)); await run('fx.mount()'); await until('fx.has("Check now")&&fx.checkChip()!=="Status unavailable"', 'the status shows');
        await run('fx.history("Outreach")'); await until('fx.titles().length>0', 'outreach');
    };
    await begin({});
    await eq('fx.checkChip()', 'Checks enabled'); await eq('fx.checkGreen()', true); await eq('fx.disabled("Check now")', false);
    await until('fx.nextCheck()!==null', 'a ready status advertises the next check'); await eq('fx.checkReason()', null);
    await shot('check-ready');
    const blockedStates = [
        [{ paused: true, nextSlotAt: null }, 'Paused', /Resume them in Preferences/],
        [{ background: null }, 'Background unavailable', /does not report its background/],
        [{ background: { available: false, enabled: false, paused: false } }, 'Background unavailable', /not available on this Jarvis server/],
        [{ background: { available: true, enabled: false, paused: false } }, 'Background off', /Switch them on in the Jarvis iPhone app/],
        [{ background: { available: true, enabled: true, paused: true } }, 'Background paused', /background is paused/],
        [{ background: { available: true, enabled: 'yes', paused: false } }, 'Background unknown', /did not report/],
        [{ sources: [{ id: 'todos', state: 'disabled' }, { id: 'mail', state: 'disabled' }] }, 'No sources on', /Every source is switched off/],
        [{ budget: { estimatedSpendDkk: 30, monthlyLimitDkk: 30, state: 'exhausted' } }, 'Budget used up', /budget is used up/],
        [{ budget: { estimatedSpendDkk: 0, monthlyLimitDkk: 0, state: 'ok' } }, 'Budget used up', /budget is used up/],
        [{ lastRun: { id: 'r1', status: 'running' } }, 'Checking now', null],
    ];
    for (const [status, chip, reason] of blockedStates) {
        await begin(status);
        const what = chip + ' ' + J(status);
        await eq('fx.checkChip()', chip, what); await eq('fx.checkGreen()', false, 'not green: ' + what);
        await eq('fx.nextCheck()', null, 'no next check advertised: ' + what); await eq('fx.disabled("Check now")', true, 'Check now is off: ' + what);
        if (reason) assert.match(await run('fx.checkReason()') ?? '', reason, what); else await eq('fx.checkReason()', null, what);
        await eq('fx.writes().length', 0, 'nothing was sent: ' + what);
    }
    await begin({ background: { available: true, enabled: false, paused: false } }); await shot('check-blocked-dark');
    await run('fx.theme("light")'); await shot('check-blocked-light');
    for (const width of [320, 1000]) { await run('fx.resize(' + width + ')'); await window.setContentSize(Math.max(width, 320), 900); await sleep(200); await eq('fx.cut()', [], 'nothing is cut off at ' + width); await eq('fx.overflow()', { page: false }); await eq('(()=>{const p=document.getElementById("check-now-reason");return !!p&&p.scrollWidth<=p.clientWidth+1})()', true, 'the reason wraps at ' + width); await shot('check-blocked-' + width); }
    await run('fx.resize(1000)'); await window.setContentSize(1000, 900);
    // A status that cannot be refreshed keeps what was read but no longer promises a next check.
    await begin({}); await until('fx.nextCheck()!==null');
    await run('fx.knobs.fail["/proactive/status"]=true'); await run('fx.foreground()');
    await until('fx.checkChip()==="Status may be out of date"', 'a failed refresh is marked out of date');
    await eq('fx.checkGreen()', false); await eq('fx.nextCheck()', null, 'no next check from an out-of-date status');
    await run('fx.knobs.fail={}'); await run('fx.foreground()');
    await until('fx.checkChip()==="Checks enabled"&&fx.nextCheck()!==null', 'the next read restores it');
    pass('7b. Check now is green with a next time only when the background, budget and sources let a check run; blocked, unknown and out-of-date states say so and offer nothing');

    // 7c. A server that decides otherwise than the last status said: one plain message, one fresh read, no second request, no raw status.
    const races = [
        [409, 'background_off', /switched off/], [409, 'paused', /paused/], [409, 'no_sources', /Every source/], [409, 'budget_exhausted', /budget is used up/],
        [503, 'not_available', /not available/], [503, 'pricing_unavailable', /cannot price/], [409, 'new_reason', /was not started/], [409, undefined, /was not started/],
    ];
    for (const [code, name, text] of races) {
        await begin({});
        await run('fx.knobs.refuseRun=' + J({ status: code, body: name ? { error: name } : {} })); mark = await run('fx.mark()');
        await run('fx.press("Check now")');
        await until('/./.test(fx.checkNote()||"")', 'a refusal is explained: ' + code + ' ' + name);
        assert.match(await run('fx.checkNote()'), text, code + ' ' + name);
        await until('fx.readsSince(' + mark + ',"/proactive/status")===1&&fx.readsSince(' + mark + ',"/proactive/runs")===1', 'one fresh read of the status and the checks');
        await quiet(600);
        await eq('fx.writes().filter(w=>w.path==="/proactive/runs").length', 1, 'one request, never repeated: ' + code + ' ' + name);
        await eq('fx.readsSince(' + mark + ',"/proactive/status")', 1, 'no loop of reads');
        assert.doesNotMatch(await run('fx.body()'), /HTTP|\b409\b|\b503\b|_/, 'no raw status or code on the page: ' + code + ' ' + name);
        await eq('fx.disabled("Check now")', false, 'the next fresh status decides; Check now is not stuck');
    }
    // The refusal names a check that is already running: it is followed like one started on the phone, with no second request.
    await begin({});
    await run('fx.phone.startRun("a")'); await run('fx.knobs.refuseRun=' + J({ status: 409, body: { error: 'already_running', run: { id: await run('fx.u(901)'), status: 'running' } } }));
    await run('fx.press("Check now")');
    await until('/already running/.test(fx.checkNote()||"")', 'said');
    await until('fx.disabled("Check now")===true', 'the running check is followed');
    await run('fx.knobs.refuseRun=null'); await run('fx.phone.add("a",60,"Found by the check already running")'); mark = await run('fx.mark()');
    await run('fx.phone.finishRun("a")');
    await until('/Check finished/.test(fx.checkNote()||"")', 'followed to its end'); await until('fx.titles().includes("Found by the check already running")', 'dependants refreshed');
    await quiet(600);
    await eq('fx.writes().filter(w=>w.path==="/proactive/runs").length', 1, 'one request in total');
    await eq('fx.readsSince(' + mark + ',"/proactive/outreach")', 1, 'dependants read once after the end');
    // The 429 limit keeps its own wording, one request and a refreshed list.
    await begin({}); await run('fx.knobs.refuseRun=' + J({ status: 429, body: { error: 'rate_limited' } })); mark = await run('fx.mark()');
    await run('fx.press("Check now")');
    await until('/Check limit reached/.test(fx.checkNote()||"")', 'the limit is said');
    await quiet(600);
    await eq('fx.writes().filter(w=>w.path==="/proactive/runs").length', 1, 'a limit is not retried');
    await eq('fx.checkNote()', 'Check limit reached. Try again later.');
    // A failure that is not a refusal is told plainly, not as a raw status.
    await begin({}); await run('fx.knobs.refuseRun=' + J({ status: 500, body: {} })); await run('fx.press("Check now")');
    await until('/was not started/.test(fx.checkNote()||"")', 'a server error is said plainly');
    assert.doesNotMatch(await run('fx.checkNote()'), /HTTP|500/);
    await eq('fx.writes().filter(w=>w.path==="/proactive/runs").length', 1);
    await eq('fx.knobs.unknown', []);
    pass('7c. a refused Check now (409 and 503 codes) says why in plain words, reads fresh once and never repeats; an already running check is followed; the 429 limit keeps its wording');

    // 8. Settings: daily limits, repository events, briefing and digest times, the X allowance; the iPhone reads what Windows saved.
    await start({}, null);
    await run('fx.page("Preferences")');
    await until('fx.value("Messages Jarvis starts per day")!==null', 'preferences');
    await until('/Today: 3 used of 6/.test(fx.body())', 'usage today');
    await eq('[fx.value("Messages Jarvis starts per day"),fx.value("X checks per day"),fx.value("Morning briefing time"),fx.value("Evening briefing time"),fx.value("Digest time 1"),fx.value("Digest time 2")]', ['6', '12', '07:00', '18:00', '09:00', '13:00']);
    await run('fx.type("Messages Jarvis starts per day","9")'); await run('fx.type("Morning briefing time","06:30")');
    await run('fx.press("Add digest time")');
    await eq('fx.value("Digest time 3")', '14:00');
    await run('fx.press("Remove digest time 1")');
    await run('fx.type("X checks per day","18")');
    await run('fx.type("Evening briefing time","06:00")');
    await until('fx.disabled("Save changes")===true', 'a schedule the server would refuse is stopped here');
    await run('fx.type("Evening briefing time","19:00")');
    await until('fx.disabled("Save changes")===false');
    await shot('settings-edited');
    await run('fx.press("Save changes")');
    await until('/No unsaved changes/.test(fx.body())', 'saved');
    const saved = await run('fx.writes().find(w=>w.method==="PATCH")');
    assert.equal(saved.body.expectedRevision, await run('fx.rev(1)'), 'the save carries the revision it was read at');
    assert.deepEqual(saved.body.schedule, { briefingTimes: { morning: '06:30', evening: '19:00' }, digestTimes: ['13:00', '14:00'] }, 'only the two schedule parts are sent');
    assert.equal(saved.body.dailyOutreachLimit, 9); assert.equal(saved.body.dailyXWatchChecksLimit, 18);
    await eq(server('a', '[w.settings.dailyOutreachLimit,w.settings.schedule.briefingTimes.morning,w.settings.schedule.digestTimes]'), [9, '06:30', ['13:00', '14:00']], 'the other device reads what Windows saved');
    // A setting changed elsewhere while another is being edited: compared field by field, the unsaved one is kept, the shared one asks.
    await run('fx.type("X checks per day","20")');
    await run('fx.phone.settings("a",{dailyOutreachLimit:4,dailyXWatchChecksLimit:22})');
    await run('fx.foreground()');
    await until('/changed on another device/.test(fx.body())', 'the conflict shows');
    await eq('fx.value("Messages Jarvis starts per day")', '4', 'a field only the other device changed follows it');
    await eq('fx.value("X checks per day")', '20', 'the unsaved field is kept');
    await eq('fx.disabled("Save changes")', true, 'saving waits for the choice');
    await shot('settings-conflict');
    await run('fx.press("Keep mine")');
    await until('fx.disabled("Save changes")===false');
    await run('fx.press("Save changes")'); await until('/No unsaved changes/.test(fx.body())');
    await eq(server('a', '[w.settings.dailyOutreachLimit,w.settings.dailyXWatchChecksLimit]'), [4, 20]);
    // A save the server refuses as stale keeps the edits and compares again.
    await run('fx.type("Morning briefing time","06:45")');
    await run('fx.phone.settings("a",{repositoryEvents:true})');
    await run('fx.press("Save changes")');
    await until('/Another device updated these settings/.test(fx.body())', 'stale save is said');
    await eq('fx.value("Morning briefing time")', '06:45', 'the edit is kept');
    await until('fx.disabled("Save changes")===false'); await run('fx.press("Save changes")');
    await until('/No unsaved changes/.test(fx.body())');
    await eq(server('a', '[w.settings.schedule.briefingTimes.morning,w.settings.repositoryEvents]'), ['06:45', true], 'the retry keeps the other device\'s change');
    // X allowance: its own guarded write; a change elsewhere keeps the typed number and the next save expects the new value.
    await eq('fx.value("X post allowance per UTC day")', '200');
    await run('fx.type("X post allowance per UTC day","300")');
    await run('fx.phone.cap("a",250)');
    await run('fx.press("Save allowance")');
    await until('/changed elsewhere \\(now 250\\)/.test(fx.body())', 'allowance conflict');
    await eq('fx.value("X post allowance per UTC day")', '300', 'the typed number is kept');
    await run('fx.press("Save allowance")');
    await until('/Allowance saved/.test(fx.body())');
    const xs = await run('fx.writes().filter(w=>"expectedXDailyPostCap" in w.body).map(w=>w.body)');
    assert.deepEqual(xs, [{ expectedXDailyPostCap: 200, xDailyPostCap: 300 }, { expectedXDailyPostCap: 250, xDailyPostCap: 300 }]);
    await eq(server('a', 'w.settings.xDailyPostCap'), 300);
    // An unsaved setting is not dropped by a refresh from elsewhere.
    await run('fx.type("Messages Jarvis starts per day","7")');
    await run('fx.foreground()'); await sleep(400);
    await eq('fx.value("Messages Jarvis starts per day")', '7', 'an unsaved setting survives a foreground refresh');
    // Another owner starts from a clean draft.
    await run('fx.switchTo("b")'); await sleep(500);
    await eq('fx.value("Messages Jarvis starts per day")', '6', 'owner b does not get owner a\'s unsaved value');
    pass('8. limits, repository events, briefing and digest times and the X allowance save with their guards, compare field by field, and keep unsaved work');

    // 9. Reminders and Inbox follow-ups: shown as the server reports them; cancelled only as the server allows.
    await start({}, 'Checks');
    await until('/Call the dentist/.test(fx.body())', 'reminders');
    await run('fx.press("Cancel…")');
    await run('fx.press("Cancel reminder")');
    await until('/Reminder cancelled/.test(fx.body())&&!/Cancel reminder/.test(fx.body())', 'single reminder cancelled');
    await eq('fx.writes().find(w=>w.path.endsWith("/cancel")).body', { expectedRevision: await run('fx.rev(501)') }, 'a plain reminder is cancelled with its revision only');
    await run('fx.press("Cancel…")');
    await eq('fx.has("Cancel only the next one")&&fx.has("Cancel the whole series")', true);
    await run('fx.press("Cancel the whole series")');
    await until('!/Repeats weekly/.test(fx.body())', 'series cancelled');
    const series = await run('fx.writes().filter(w=>w.path.endsWith("/cancel")).pop().body');
    assert.deepEqual(series, { expectedRevision: await run('fx.rev(502)'), scope: 'series', confirmSeries: true });
    // A reminder that changed elsewhere is refused and the list is read again.
    await run('fx.reset()'); await run('fx.mount()'); await until('fx.has("Check now")'); await run('fx.history("Checks")'); await until('/Call the dentist/.test(fx.body())');
    await run('fx.worlds.a.reminders[0].revision=fx.rev(777)');
    await run('fx.press("Cancel…")'); await run('fx.press("Cancel reminder")');
    await until('/changed or can no longer be cancelled/.test(fx.body())', 'conflict said');
    await eq(server('a', 'w.reminders.length'), 2, 'nothing was cancelled');
    await run('fx.inboxView("Follow-ups")');
    await until('/Nudges/.test(fx.body())', 'follow-ups');
    await eq('/Spent today[\\s\\S]*1\\.50 DKK/.test(fx.body())', true);
    await run('(()=>{const spend=fx.worlds.a.inboxStatus.spend;delete spend.dailyCeiling;spend.last30Days="x";})()');
    await run('fx.foreground()');
    await until('/Daily ceiling\\s*Not reported/.test(fx.body())', 'a missing figure is not reported as zero');
    pass('9. reminders cancel only as the server allows, a conflict reads again, and a missing Inbox figure reads "Not reported"');

    // 10. Nothing the server does not offer is invented, and nothing unexpected was requested.
    await start({}, null);
    await run('(()=>{for(const k of ["dailyOutreachLimit","dailyXWatchChecksLimit","repositoryEvents","schedule","xDailyPostCap","xDailyPostCapBounds","xDailyPosts"])delete fx.worlds.a.settings[k];})()');
    await run('fx.page("Preferences")');
    await until('/does not offer daily limits/.test(fx.body())', 'unsupported server');
    await eq('fx.value("Messages Jarvis starts per day")', null);
    await eq('fx.knobs.unknown', [], 'no request outside the known routes');
    pass('10. an older server shows no invented controls');

    // 11. Layout: the new rows and the conflict banner hold from 320 px up in both themes.
    await start({}, 'Outreach');
    await run('fx.page("Preferences")'); await until('fx.value("Messages Jarvis starts per day")!==null');
    await run('fx.type("Messages Jarvis starts per day","8")'); await run('fx.phone.settings("a",{dailyOutreachLimit:2})'); await run('fx.foreground()');
    await until('/changed on another device/.test(fx.body())');
    for (const theme of ['dark', 'light']) {
        await run('fx.theme(' + J(theme) + ')');
        for (const width of [320, 700, 1000]) {
            await run('fx.resize(' + width + ')'); await window.setContentSize(Math.max(width, 320), 900); await sleep(300);
            assert.deepEqual(await run('fx.cut()'), [], 'a control is cut off at ' + width + ' ' + theme);
            await shot('preferences-' + theme + '-' + width);
        }
    }
    await run('fx.page("Overview")'); await run('fx.resize(1000)'); await window.setContentSize(1000, 900); await sleep(300);
    await until('fx.has("Check now")');
    for (const theme of ['dark', 'light']) { await run('fx.theme(' + J(theme) + ')'); await shot('overview-' + theme); }
    pass('11. layout holds from 320 px up');

    // Linked feedback. A thumb on a finding and its message is saved on one side and then the linked write fails (HTTP 503
    // linked_feedback_unavailable). The page says so, keeps the note and the vote, sends nothing by itself, reads the saved state again
    // before an explicit retry and never overwrites what the other device changed in the meantime.
    const order = since => run('fx.since(' + since + ').map(r=>r.method+" "+r.path.split("?")[0].replace(/[0-9a-f]{8}-0000-4000-8000-/,""))');
    const partialMessage = /Saved here, but not yet on the linked suggestion/;
    const outreachRow = '(()=>{const o=w.outreach.find(o=>o.title==="Flight moved");return [o.rating,o.ratingNote,w.findings[0].feedback]})()';

    // 12. A Windows thumb on a message that is saved on the message only: partial, kept, nothing sent by itself; Inbox is unaffected.
    await start({}, 'Outreach');
    await run('fx.link("a","Flight moved",700,"Flight suggestion")'); await run('fx.linked(1,0,true)');
    await run('fx.noteToggle("Flight moved")'); await run('fx.setNote("Flight moved","gate B4 note")');
    await until('fx.hasRate("Flight moved","Useful")');
    await run('fx.rate("Flight moved","Useful")');
    await until('!fx.titles().includes("Flight moved")', 'the saved side reads as Reviewed, so the row has left To review');
    await eq('fx.filters()[0]', 'To review:2:true');
    await until('/not finished/.test(fx.body())', 'the unfinished vote is still announced');
    await run('fx.press("Show Reviewed")');
    await until('/Finish saving/.test(fx.itemMessage("Flight moved")||"")', 'partial save is said');
    assert.match(await run('fx.itemMessage("Flight moved")'), partialMessage);
    await eq('fx.filters()[1]', 'Reviewed:3:true');
    await eq('fx.noteInput("Flight moved")', 'gate B4 note', 'the note is kept');
    await eq('fx.pressed("Flight moved")', ['Useful'], 'the saved vote shows');
    assert.match(await run('fx.itemText("Flight moved")'), /Useful · sync pending/, 'Reviewed with the sync pending, no invented time');
    await eq(server('a', outreachRow), ['up', 'gate B4 note', null], 'the message is saved, the linked suggestion is not');
    await eq('fx.pending("a")', { outreach: [await run('fx.u(1)')], finding: [] }, 'the intended vote is kept per owner and message');
    await shot('outreach-partial');
    // Nothing is sent by itself: not by a refresh, a foreground, leaving the tab or a remount.
    await run('fx.foreground()'); await quiet(500);
    await run('fx.press("Refresh outreach")'); await quiet(300);
    await run('fx.history("Checks")'); await run('fx.history("Outreach")'); await until('fx.titles().length>0'); await quiet(300);
    await eq('fx.writes().length', 1, 'no automatic POST');
    await run('fx.has("Show Reviewed")&&fx.press("Show Reviewed")');
    await eq('fx.itemHas("Flight moved","Finish saving")', true, 'the retry stays on the message');
    await run('fx.unmount()'); await run('fx.mount()'); await until('fx.has("Check now")'); await run('fx.history("Outreach")'); await until('fx.titles().length>0');
    await until('/not finished/.test(fx.body())', 'the unfinished save survives re-entry'); await run('fx.press("Show Reviewed")');
    await eq('fx.itemHas("Flight moved","Finish saving")', true);
    await eq('fx.writes().length', 1, 'still no automatic POST');
    // Inbox is separate: closing a note touches no rating and the unfinished vote stays.
    const outreachBefore12 = await server('a', 'JSON.stringify(w.outreach)');
    await until('fx.inboxTitles().length===3', 'inbox list');
    await run('fx.openInbox("First note")'); await until('/Content of First note/.test(fx.inboxText("First note"))');
    await run('fx.inboxPress("First note","Close item")'); await run('fx.inboxPress("First note","Move to Closed")');
    await until('!fx.inboxTitles().includes("First note")');
    await eq(server('a', 'JSON.stringify(w.outreach)'), outreachBefore12, 'closing an Inbox item changed no rating');
    await eq('fx.pending("a").outreach.length', 1, 'and left the unfinished vote alone');
    // Finish saving: the saved state is read first, the same write goes again once, and only then is it done.
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('!fx.itemHas("Flight moved","Finish saving")&&!fx.itemAlert("Flight moved")', 'finished');
    const sequence = await order(mark);
    const post12 = sequence.findIndex(s => s.startsWith('POST'));
    assert(post12 > 0 && sequence.slice(0, post12).some(s => s.startsWith('GET /proactive/outreach')) && sequence.slice(0, post12).some(s => s.startsWith('GET /proactive/items/')), 'both sides are read before anything is sent: ' + sequence.join(', '));
    assert.equal(sequence.filter(s => s.startsWith('GET /proactive/outreach')).length, 1, 'one read of the messages');
    assert.equal(sequence.filter(s => s.startsWith('GET /proactive/items/')).length, 1, 'one read of the linked suggestion');
    await eq('fx.since(' + mark + ').filter(r=>r.method==="POST").length', 1, 'one POST');
    await eq('fx.shape(fx.since(' + mark + ').find(r=>r.method==="POST").body)', { rating: 'up', note: 'gate B4 note', expectedRevision: '<revision>' }, 'the intended vote and note, never JSON null');
    await eq(server('a', outreachRow), ['up', 'gate B4 note', 'useful'], 'the linked suggestion now carries it');
    await eq('fx.pending("a")', { outreach: [], finding: [] });
    await run('fx.noteToggle("Flight moved")');
    await eq('fx.noteInput("Flight moved")', 'gate B4 note', 'the saved note is the row\'s note');
    await eq('fx.writes().filter(w=>w.path.includes("/outreach/")).length', 2, 'the first write and the one retry');
    pass('12. a thumb saved on one side is a partial save: note and vote kept, no automatic POST, survives re-entry, Inbox separate, and an explicit retry reads first and sends once');

    // 13. The other device changed the message before the retry: nothing is sent; the choice is explicit.
    await start({}, 'Outreach');
    await run('fx.link("a","Flight moved",700,"Flight suggestion")'); await run('fx.linked(1,0,true)');
    await run('fx.noteToggle("Flight moved")'); await run('fx.setNote("Flight moved","mine")');
    await until('fx.hasRate("Flight moved","Useful")'); await run('fx.rate("Flight moved","Useful")');
    await until('/not finished/.test(fx.body())'); await run('fx.press("Show Reviewed")');
    await until('/Finish saving/.test(fx.itemMessage("Flight moved")||"")');
    await run('fx.phone.rate("a","Flight moved","down","From the phone")');
    await run('fx.foreground()'); await until('fx.pressed("Flight moved").includes("Not useful")', 'the phone change is seen');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/changed on another device/.test(fx.itemMessage("Flight moved")||"")', 'the newer change is said');
    await eq('fx.since(' + mark + ').filter(r=>r.method!=="GET").length', 0, 'nothing was sent over the newer change');
    await eq(server('a', outreachRow), ['down', 'From the phone', null], 'the other device\'s change is intact');
    await eq('fx.pressed("Flight moved")', ['Not useful'], 'the row shows what is saved, not the unsent vote');
    await eq('fx.itemHas("Flight moved","Apply my vote")&&fx.itemHas("Flight moved","Keep latest")', true);
    await shot('outreach-newer');
    await run('fx.press("Keep latest")');
    await until('/The message shows Not useful and the linked suggestion shows no vote/.test(fx.itemMessage("Flight moved")||"")', 'keeping the latest rereads both sides and says they still differ');
    await eq('fx.itemHas("Flight moved","Check again")&&!fx.itemHas("Flight moved","Finish saving")', true, 'no repair is offered; the owner can check again or vote again');
    await eq('fx.pending("a")', { outreach: [], finding: [] });
    await eq('fx.since(' + mark + ').filter(r=>r.method!=="GET").length', 0, 'keeping the latest sends nothing');
    // The same, then the owner explicitly applies the vote that was meant: that is a new write on top of what is saved now.
    await run('fx.phone.rate("a","Flight moved","up","From the phone")');
    await run('fx.foreground()'); await until('fx.pressed("Flight moved").includes("Useful")', 'the phone change is seen');
    await run('fx.linked(1,0,true)');
    await run('fx.rate("Flight moved","Not useful")');
    await until('/Finish saving/.test(fx.itemMessage("Flight moved")||"")');
    await run('fx.phone.rate("a","Flight moved","up","Changed again")');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/changed on another device/.test(fx.itemMessage("Flight moved")||"")');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Apply my vote")');
    await until('!fx.itemAlert("Flight moved")&&fx.since(' + mark + ').some(r=>r.method==="POST")', 'applied explicitly');
    await until('!document.querySelector(".pa-busy")');
    await eq(server('a', outreachRow), ['down', null, 'wrong'], 'applying the vote on the opposite verdict carries no old note, and the finding follows');
    pass('13. a newer change from the other device before the retry is never overwritten: nothing is sent, and Keep latest or Apply my vote is the owner\'s choice');

    // 14. The saved side stays saved while the linked write keeps failing: a failed retry stays retryable, reads first and never claims success.
    await start({}, 'Outreach');
    await run('fx.link("a","Flight moved",700,"Flight suggestion")'); await run('fx.linked(2,0,true)');
    await run('fx.rate("Flight moved","Not useful")');
    await until('/not finished/.test(fx.body())'); await run('fx.press("Show Reviewed")');
    await until('/Finish saving/.test(fx.itemMessage("Flight moved")||"")');
    await eq(server('a', outreachRow), ['down', null, null], 'the message is saved, the linked suggestion is not');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('fx.knobs.linked.outreach===0&&fx.since(' + mark + ').filter(r=>r.method==="POST").length===1', 'the second attempt fails too');
    await until('/Finish saving/.test(fx.itemMessage("Flight moved")||"")&&!document.querySelector(".pa-busy")');
    await eq('fx.pending("a").outreach.length', 1, 'a failed retry stays retryable and is never called done');
    await eq('fx.pressed("Flight moved")', ['Not useful'], 'still the saved vote, still sync pending');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('!fx.itemHas("Flight moved","Finish saving")&&!document.querySelector(".pa-busy")', 'the third attempt completes');
    await eq('fx.since(' + mark + ').map(r=>r.method).slice(0,3)', ['GET', 'GET', 'POST'], 'both sides are read, then one write');
    await eq('fx.shape(fx.since(' + mark + ').find(r=>r.method==="POST").body)', { rating: 'down', note: '', expectedRevision: '<revision>' }, 'the intended vote, no note');
    await eq(server('a', outreachRow), ['down', null, 'wrong']);
    await eq('fx.pending("a")', { outreach: [], finding: [] });
    // 503 and then a failed read: the saved side still shows as Reviewed with the sync pending, nothing is sent, and the note survives.
    await start({}, 'Outreach');
    await run('fx.link("a","Flight moved",700,"Flight suggestion")'); await run('fx.linked(1,0,true)');
    // The visible row must already carry the link before the list read starts failing.
    await run('fx.press("Refresh")'); await quiet(400);
    await run('fx.knobs.fail["/proactive/outreach"]=true');
    await run('fx.noteToggle("Flight moved")'); await run('fx.setNote("Flight moved","keep me")');
    await until('fx.hasRate("Flight moved","Useful")'); await run('fx.rate("Flight moved","Useful")');
    await until('fx.pending("a").outreach.length===1', 'the partial save is recorded even though the re-read fails');
    await until('fx.has("Show Reviewed")'); await run('fx.press("Show Reviewed")');
    assert.match(await run('fx.itemText("Flight moved")'), /Useful · sync pending/, 'the saved side reads Reviewed with the sync pending');
    await eq('fx.noteInput("Flight moved")', 'keep me');
    await eq('fx.writes().length', 1, 'no automatic POST after the failed re-read');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/Could not finish/.test(fx.itemText("Flight moved")||"")', 'a failed read is said');
    await eq('fx.since(' + mark + ').filter(r=>r.method!=="GET").length', 0, 'nothing is sent without a fresh read');
    await eq('fx.pending("a").outreach.length', 1);
    await run('fx.knobs.fail={}');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('!fx.itemHas("Flight moved","Finish saving")&&!document.querySelector(".pa-busy")', 'finished once the read works');
    await eq(server('a', outreachRow), ['up', 'keep me', 'useful']);
    await eq('fx.writes().length', 2, 'one retry');
    // A later change of the note, then the retry: nothing is sent over it.
    await start({}, 'Outreach');
    await run('fx.link("a","Flight moved",700,"Flight suggestion")'); await run('fx.linked(1,0,true)');
    await run('fx.noteToggle("Flight moved")'); await run('fx.setNote("Flight moved","mine")');
    await until('fx.hasRate("Flight moved","Useful")'); await run('fx.rate("Flight moved","Useful")');
    await until('/not finished/.test(fx.body())'); await run('fx.press("Show Reviewed")');
    await until('/Finish saving/.test(fx.itemMessage("Flight moved")||"")');
    await run('fx.phone.note("a","Flight moved","Their note")');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/changed on another device/.test(fx.itemMessage("Flight moved")||"")', 'a changed note is a newer change');
    await eq('fx.since(' + mark + ').filter(r=>r.method!=="GET").length', 0, 'no POST over the other device\'s note');
    await eq(server('a', outreachRow), ['up', 'Their note', null]);
    await run('fx.press("Keep latest")');
    await until('/The message shows Useful and the linked suggestion shows no vote/.test(fx.itemMessage("Flight moved")||"")', 'the superseded retry is dropped and the two sides are said to differ');
    await eq('fx.pending("a")', { outreach: [], finding: [] }, 'keeping the latest clears the pending flag');
    await eq('fx.noteInput("Flight moved")', 'Their note', 'and the superseded draft is gone');
    pass('14. the saved side stays Reviewed with sync pending through failed retries and a failed re-read; a retry needs a fresh matching vote and note, and a later change of either is never overwritten');

    // 15. A message about a Chat message (itemId null) reads its rating from Outreach, is never partial, and a note is "" or omitted, never null.
    await start({}, 'Outreach');
    await run('fx.addRow("a",60,"Chat answer",{itemId:null,messageId:"m-60",rating:"up",ratingNote:"Chat note",ratedAt:fx.at(0,9,30)})');
    await run('fx.linked(3,3,true)');
    mark = await run('fx.mark()');
    await run('fx.press("Refresh outreach")'); await until('fx.filters()[1].startsWith("Reviewed:3")', 'the Chat-only message is in Reviewed');
    await run('fx.filter("Reviewed")');
    await eq('fx.pressed("Chat answer")', ['Useful'], 'the rating is read from Outreach');
    await run('fx.rate("Chat answer","Not useful")');
    await untilServer('a', '(()=>{const o=w.outreach.find(o=>o.title==="Chat answer");return [o.rating,o.ratingNote]})()', ['down', null], 'the opposite thumb carries no note from the old verdict');
    await until('!document.querySelector(".pa-busy")');
    await eq('fx.itemAlert("Chat answer")', null, 'no partial save for a Chat-only message');
    await eq('fx.knobs.linked.outreach', 3, 'no linked write was attempted');
    await eq('fx.since(' + mark + ').filter(r=>r.path.startsWith("/proactive/items")).length', 0, 'a Chat-only message never reads a suggestion');
    await run('fx.noteToggle("Chat answer")'); await run('fx.setNote("Chat answer","Fresh")');
    await until('fx.hasRate("Chat answer","Save note")'); await run('fx.rate("Chat answer","Save note")');
    await untilServer('a', '(()=>{const o=w.outreach.find(o=>o.title==="Chat answer");return [o.rating,o.ratingNote]})()', ['down', 'Fresh'], 'a typed note is saved');
    await until('!document.querySelector(".pa-busy")');
    await run('fx.setNote("Chat answer","")');
    await until('fx.hasRate("Chat answer","Save note")'); await run('fx.rate("Chat answer","Save note")');
    await untilServer('a', '(()=>{const o=w.outreach.find(o=>o.title==="Chat answer");return [o.rating,o.ratingNote]})()', ['down', null], 'clearing the note keeps the rating');
    const chatWrites = await run('fx.writes().map(w=>fx.shape(w.body))');
    assert.deepEqual(chatWrites, [{ rating: 'down', note: '', expectedRevision: '<revision>' }, { rating: 'down', note: 'Fresh', expectedRevision: '<revision>' }, { rating: 'down', note: '', expectedRevision: '<revision>' }], 'a cleared note is an empty string');
    assert(chatWrites.every(b => b.note === undefined || typeof b.note === 'string'), 'never JSON null');
    pass('15. a Chat-only message reads its rating from Outreach, never fails as partial, the opposite thumb carries no old note, and a cleared note is an empty string, never null');

    // 15b. Opposite thumb on a linked message: the old note is not carried, a note typed since is kept, and a note that changed elsewhere blocks the vote.
    await start({}, 'Outreach');
    await run('fx.filter("Reviewed")');
    mark = await run('fx.mark()');
    await run('fx.rate("Court free","Not useful")');
    await untilServer('a', '(()=>{const o=w.outreach.find(o=>o.title==="Court free");return [o.rating,o.ratingNote]})()', ['down', null], 'the old note is not carried onto the opposite verdict');
    await eq('fx.shape(fx.since(' + mark + ').find(r=>r.method==="POST").body)', { rating: 'down', note: '', expectedRevision: '<revision>' });
    await until('!document.querySelector(".pa-busy")');
    await run('fx.noteToggle("Court free")'); await run('fx.setNote("Court free","New view")');
    await run('fx.rate("Court free","Useful")');
    await untilServer('a', '(()=>{const o=w.outreach.find(o=>o.title==="Court free");return [o.rating,o.ratingNote]})()', ['up', 'New view'], 'a note typed since is kept with the new vote');
    await until('!document.querySelector(".pa-busy")');
    await run('fx.setNote("Court free","mine")'); await run('fx.phone.note("a","Court free","Theirs")'); await run('fx.foreground()');
    await until('/changed on another device|Use latest/i.test(fx.itemText("Court free")||"")', 'the changed note is shown');
    mark = await run('fx.mark()');
    await run('fx.rate("Court free","Not useful")');
    await until('/changed on another device/.test(fx.itemText("Court free")||"")', 'the vote is stopped by the note conflict');
    await eq('fx.since(' + mark + ').filter(r=>r.method!=="GET").length', 0, 'nothing is sent over the other device\'s note');
    await eq(server('a', '(()=>{const o=w.outreach.find(o=>o.title==="Court free");return [o.rating,o.ratingNote]})()'), ['up', 'Theirs']);
    pass('15b. an opposite thumb carries no old note, keeps a note typed since, and never overwrites a note changed elsewhere');

    // 16. Finding thumbs: the same partial save, with the read of both sides before a retry. The Inbox suggestions view carries them.
    const findingRow = '(()=>{const o=w.outreach.find(o=>o.title==="Invoice due");return [w.findings[0].feedback,o.rating]})()';
    await start({}, 'Outreach');
    await run('fx.link("a","Invoice due",701,"Invoice suggestion")');
    await run('fx.inboxView("PI suggestions")'); await until('fx.findingTitles().includes("Invoice suggestion")', 'the suggestion shows');
    await run('fx.linked(0,1,true)');
    await run('fx.findingVote("Invoice suggestion","Incorrect")');
    await until('/Finish saving/.test(fx.findingNote("Invoice suggestion")||"")', 'partial save said');
    assert.match(await run('fx.findingNote("Invoice suggestion")'), /Saved here, but not yet on the linked message\. Your vote \(Incorrect\) is kept/);
    await eq(server('a', findingRow), ['wrong', null], 'the suggestion is saved, the linked message is not');
    await eq('fx.pending("a")', { outreach: [], finding: [await run('fx.u(701)')] });
    await run('fx.reveal("Invoice suggestion")'); await shot('finding-partial');
    await run('fx.foreground()'); await quiet(500);
    await eq('fx.writes().length', 1, 'no automatic POST');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Invoice suggestion","Finish saving")');
    await until('fx.findingNote("Invoice suggestion")===null', 'finished');
    const reads16 = await order(mark);
    const firstPost = reads16.findIndex(s => s.startsWith('POST'));
    assert(firstPost > 0 && reads16.slice(0, firstPost).some(s => s.startsWith('GET /proactive/items/')) && reads16.slice(0, firstPost).some(s => s.startsWith('GET /proactive/outreach')), 'both sides are read before the write: ' + reads16.join(', '));
    await eq('fx.since(' + mark + ').filter(r=>r.method==="POST").length', 1, 'one POST');
    await eq(server('a', findingRow), ['wrong', 'down'], 'the linked message now carries it');
    await eq('fx.findingPressed("Invoice suggestion")', ['Incorrect']);
    await eq('fx.pending("a")', { outreach: [], finding: [] });
    // A newer change on the other device: a vote was saved here on the suggestion only, then the other device voted the other way.
    // Nothing is sent over it; Apply my vote is a new explicit write and Keep latest sends none.
    const rain = '(()=>{const o=w.outreach.find(o=>o.title==="Rain tomorrow");return [w.findings.find(f=>f.title==="Rain suggestion").feedback,o.rating]})()';
    const weather = '(()=>{const o=w.outreach.find(o=>o.title==="Old weather");return [w.findings.find(f=>f.title==="Weather suggestion").feedback,o.rating]})()';
    await run('fx.link("a","Rain tomorrow",702,"Rain suggestion")'); await run('fx.link("a","Old weather",703,"Weather suggestion")');
    await run('fx.foreground()'); await until('fx.findingTitles().includes("Rain suggestion")&&fx.findingTitles().includes("Weather suggestion")', 'new suggestions show');
    await run('fx.linked(0,1,true)');
    await run('fx.findingVote("Rain suggestion","Useful")');
    await until('/Finish saving/.test(fx.findingNote("Rain suggestion")||"")');
    await eq(server('a', rain), ['useful', null], 'saved on the suggestion only');
    await run('fx.phone.finding("a",702,"wrong")');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Rain suggestion","Finish saving")');
    await until('/changed on another device/.test(fx.findingNote("Rain suggestion")||"")', 'newer change said');
    await eq('fx.since(' + mark + ').filter(r=>r.method==="POST").length', 0, 'nothing was sent over the newer change');
    await eq(server('a', rain), ['wrong', 'down'], 'the other device\'s state is intact');
    await run('fx.reveal("Rain suggestion")'); await shot('finding-newer');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Rain suggestion","Apply my vote")');
    await until('fx.findingNote("Rain suggestion")===null&&fx.since(' + mark + ').some(r=>r.method==="POST")', 'applied explicitly');
    await eq('fx.since(' + mark + ').filter(r=>r.method==="POST").length', 1, 'one explicit POST');
    await eq(server('a', rain), ['useful', 'up'], 'the intended vote, on both sides');
    await until('fx.findingPressed("Rain suggestion").includes("Useful")&&!document.querySelector(".pa-busy")', 'applied vote shown');
    await run('fx.linked(0,1,true)');
    await run('fx.findingVote("Weather suggestion","Useful")');
    await until('/Finish saving/.test(fx.findingNote("Weather suggestion")||"")');
    await run('fx.phone.finding("a",703,"wrong")');
    await run('fx.findingPress("Weather suggestion","Finish saving")');
    await until('/changed on another device/.test(fx.findingNote("Weather suggestion")||"")');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Weather suggestion","Keep latest")');
    await eq('fx.findingNote("Weather suggestion")', null);
    await eq('fx.pending("a").finding.length', 0);
    await eq('fx.since(' + mark + ').filter(r=>r.method!=="GET").length', 0, 'Keep latest sends nothing');
    await until('fx.findingIdle("Weather suggestion")', 'the reread after Keep latest ends');
    await eq(server('a', weather), ['wrong', 'down'], 'the other device\'s state stays');
    // The suggestion is saved and only the linked write needs a retry: the linked message still holds its earlier vote, which is no newer change.
    await run('fx.linked(0,1,true)');
    await run('fx.findingVote("Invoice suggestion","Useful")');
    await until('/Finish saving/.test(fx.findingNote("Invoice suggestion")||"")');
    await eq(server('a', findingRow), ['useful', 'down'], 'the suggestion is saved, the linked message is not');
    await run('fx.findingPress("Invoice suggestion","Finish saving")');
    await until('fx.findingNote("Invoice suggestion")===null&&fx.findingPressed("Invoice suggestion").includes("Useful")', 'retry completes');
    await eq(server('a', findingRow), ['useful', 'up'], 'both sides carry the vote');
    pass('16. finding thumbs: partial save kept, no automatic POST, both sides read before a retry, a newer change is never overwritten');

    // 16b. The linked message is judged against what it held itself before the tap, not against the suggestion's earlier vote.
    const weatherRow = '(()=>{const o=w.outreach.find(o=>o.title==="Old weather");return [w.findings.find(f=>f.title==="Weather suggestion").feedback,o.rating,o.ratingNote]})()';
    const openWeather = async (unreadable = false) => {
        await start({}, 'Outreach');
        // The suggestion was never voted on; its linked message already holds "Not useful" from an earlier vote.
        await run('fx.link("a","Old weather",703,"Weather suggestion")');
        // The list does not show the linked message (as for one older than 90 days) although it shows others; with that there is no earlier state to compare with.
        if (unreadable) await run('fx.knobs.hidden=["Old weather"]');
        const opened = await run('fx.mark()');
        await run('fx.inboxView("PI suggestions")'); await until('fx.findingTitles().includes("Weather suggestion")&&fx.readsSince(' + opened + ',"/proactive/outreach")>0', 'the suggestion shows with the list it was based on');
        await quiet(150);
    };
    await openWeather();
    await run('fx.linked(0,1,true)'); await run('fx.findingVote("Weather suggestion","Useful")');
    await until('/Finish saving/.test(fx.findingNote("Weather suggestion")||"")', 'partial save said');
    await eq(server('a', weatherRow), ['useful', 'down', null], 'the suggestion is saved, the linked message keeps its own earlier vote');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Weather suggestion","Finish saving")');
    await until('fx.findingNote("Weather suggestion")===null&&fx.findingPressed("Weather suggestion").includes("Useful")', 'an unchanged linked message is finished, not taken for a newer change');
    await eq('fx.since(' + mark + ').filter(r=>r.method==="POST").length', 1, 'one explicit POST');
    await eq(server('a', weatherRow), ['useful', 'up', null], 'both sides carry the vote');
    // The other device re-rated the linked message, even with the same vote and a note: that is newer and is never overwritten.
    await openWeather();
    await run('fx.linked(0,1,true)'); await run('fx.findingVote("Weather suggestion","Useful")');
    await until('/Finish saving/.test(fx.findingNote("Weather suggestion")||"")');
    await sleep(30); await run('fx.phone.rate("a","Old weather","down","Not at this airport")');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Weather suggestion","Finish saving")');
    await until('/changed on another device/.test(fx.findingNote("Weather suggestion")||"")', 'a later change to the linked message is said');
    await eq('fx.since(' + mark + ').filter(r=>r.method!=="GET").length', 0, 'nothing is sent over the later change');
    await eq(server('a', weatherRow), ['useful', 'down', 'Not at this airport'], 'the other device\'s vote and note are intact');
    await run('fx.findingPress("Weather suggestion","Keep latest")'); await eq('fx.pending("a").finding.length', 0);
    // The linked message was not readable when the thumb was saved: its earlier state is unknown, so a different vote is never overwritten.
    await openWeather(true);
    await run('fx.linked(0,1,true)'); await run('fx.findingVote("Weather suggestion","Useful")');
    await until('/Finish saving/.test(fx.findingNote("Weather suggestion")||"")', 'the partial save is kept even though the linked message could not be read');
    await eq(server('a', weatherRow), ['useful', 'down', null]);
    await eq('fx.pending("a").finding.length', 1);
    await run('fx.knobs.fail["/proactive/outreach"]=true');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Weather suggestion","Finish saving")');
    await until('/Could not finish the save/.test(fx.findingNote("Weather suggestion")||"")', 'a failed read says so');
    await eq('fx.since(' + mark + ').filter(r=>r.method!=="GET").length', 0, 'no blind replay after a failed read');
    await eq('fx.pending("a").finding.length', 1, 'the unfinished vote is kept');
    await run('fx.knobs.fail={}'); await run('fx.knobs.hidden=[]'); mark = await run('fx.mark()');
    await run('fx.findingPress("Weather suggestion","Finish saving")');
    await until('/changed on another device/.test(fx.findingNote("Weather suggestion")||"")', 'an unknown earlier state keeps a different vote');
    await eq('fx.since(' + mark + ').filter(r=>r.method!=="GET").length', 0, 'nothing was sent');
    await eq(server('a', weatherRow), ['useful', 'down', null], 'the linked message is untouched');
    pass('16b. a finding thumb compares the linked message with its own earlier vote and time: unchanged is finished, a later change or an unknown earlier state is never overwritten, and a failed read sends nothing');

    // 16c. The reverse guard: a message thumb saved on the message only is judged against the linked suggestion as it stood at the tap. A suggestion
    // that another device voted on since is never overwritten; one that still holds what it held, or has no vote, is finished with one write.
    const flightPartial = async () => {
        await start({}, 'Outreach');
        await run('fx.link("a","Flight moved",700,"Flight suggestion")'); await run('fx.linked(1,0,true)');
        await run('fx.press("Refresh")'); await quiet(400);
    };
    const rateFlight = async () => {
        await run('fx.rate("Flight moved","Useful")');
        await until('/not finished/.test(fx.body())', 'the partial save is recorded'); await run('fx.press("Show Reviewed")');
        await until('/Finish saving/.test(fx.itemMessage("Flight moved")||"")', 'partial save said');
    };
    const writes16c = () => run('fx.since(' + mark + ').filter(r=>r.method!=="GET").length');
    await flightPartial(); await rateFlight();
    await eq(server('a', outreachRow), ['up', null, null], 'the message is saved, the suggestion is not');
    await run('fx.phone.findingOnly("a",700,"wrong")');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/linked suggestion changed on another device/.test(fx.itemMessage("Flight moved")||"")', 'a newer suggestion is said');
    const reads16c = await order(mark);
    assert(reads16c.some(s => s.startsWith('GET /proactive/items/')) && reads16c.some(s => s.startsWith('GET /proactive/outreach')), 'both sides were read: ' + reads16c.join(', '));
    await eq(writes16c(), 0, 'nothing was sent over the newer suggestion');
    await eq(server('a', outreachRow), ['up', null, 'wrong'], 'the other device\'s vote on the suggestion is intact');
    await eq('fx.pending("a").outreach.length', 1, 'the unfinished vote is kept');
    await eq('fx.itemHas("Flight moved","Apply my vote")&&fx.itemHas("Flight moved","Keep latest")', true);
    await shot('outreach-linked-newer');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Apply my vote")');
    await until('fx.since(' + mark + ').some(r=>r.method==="POST")&&!document.querySelector(".pa-busy")', 'applied explicitly');
    await eq(writes16c(), 1, 'one explicit write');
    await eq(server('a', outreachRow), ['up', null, 'useful'], 'the suggestion carries the vote that was meant');
    await eq('fx.pending("a")', { outreach: [], finding: [] });
    // Keep latest sends nothing.
    await flightPartial(); await rateFlight();
    await run('fx.phone.findingOnly("a",700,"wrong")');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/linked suggestion changed on another device/.test(fx.itemMessage("Flight moved")||"")');
    mark = await run('fx.mark()');
    await run('fx.press("Keep latest")');
    await until('/The message shows Useful and the linked suggestion shows Not useful/.test(fx.itemMessage("Flight moved")||"")', 'the two sides are said to differ');
    await eq(writes16c(), 0, 'keeping the latest sends nothing');
    await eq(server('a', outreachRow), ['up', null, 'wrong'], 'the other device\'s vote is intact');
    await eq('fx.pending("a")', { outreach: [], finding: [] });

    // The suggestion held a vote of its own before the tap (it differs from the message's earlier state): unchanged, so one explicit repair.
    await flightPartial();
    await run('fx.phone.findingOnly("a",700,"wrong")');
    await rateFlight();
    await eq(server('a', outreachRow), ['up', null, 'wrong'], 'the suggestion still holds its own earlier vote');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('!fx.itemHas("Flight moved","Finish saving")&&!document.querySelector(".pa-busy")', 'an unchanged suggestion is finished, not taken for a newer change');
    await eq(writes16c(), 1, 'exactly one repair write');
    await eq(server('a', outreachRow), ['up', null, 'useful'], 'both sides carry the vote');
    await eq('fx.pending("a")', { outreach: [], finding: [] });

    // Failed or unavailable reads: nothing is sent, and an earlier state that could not be read never allows a different vote to be overwritten.
    const flightRoute = '"/proactive/items/"+fx.u(700)';
    await flightPartial(); await run('fx.knobs.fail[' + flightRoute + ']=true');
    await rateFlight();
    await run('fx.phone.findingOnly("a",700,"wrong")');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/Could not finish the save/.test(fx.itemMessage("Flight moved")||"")', 'a failed read of the suggestion is said');
    await eq(writes16c(), 0, 'no blind replay after a failed read');
    await eq('fx.pending("a").outreach.length', 1, 'the unfinished vote is kept');
    await run('fx.knobs.fail={}'); mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/linked suggestion changed on another device/.test(fx.itemMessage("Flight moved")||"")', 'an unknown earlier state keeps a different vote');
    await eq(writes16c(), 0, 'nothing was sent');
    await eq(server('a', outreachRow), ['up', null, 'wrong'], 'the suggestion is untouched');
    // The same unknown earlier state with a suggestion nobody voted on has nothing to lose.
    await flightPartial(); await run('fx.knobs.fail[' + flightRoute + ']=true');
    await rateFlight(); await run('fx.knobs.fail={}'); mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('!fx.itemHas("Flight moved","Finish saving")&&!document.querySelector(".pa-busy")', 'finished');
    await eq(writes16c(), 1, 'one write');
    await eq(server('a', outreachRow), ['up', null, 'useful']);

    // Two failed mirrors in opposite directions: the message was saved first, then the suggestion was voted the other way. The message cannot
    // overwrite the newer suggestion; finishing the newer suggestion thumb is the owner's explicit, ordered choice.
    await flightPartial(); await rateFlight();
    await run('fx.inboxView("PI suggestions")'); await until('fx.findingTitles().includes("Flight suggestion")', 'the suggestion shows');
    await run('fx.linked(0,1,true)'); await run('fx.findingVote("Flight suggestion","Incorrect")');
    await until('/Finish saving/.test(fx.findingNote("Flight suggestion")||"")', 'the suggestion thumb is partial too');
    await eq(server('a', outreachRow), ['up', null, 'wrong'], 'each side holds a different vote');
    await eq('fx.pending("a")', { outreach: [await run('fx.u(1)')], finding: [await run('fx.u(700)')] }, 'both unfinished votes are kept');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/linked suggestion changed on another device/.test(fx.itemMessage("Flight moved")||"")', 'the older message vote does not overwrite the newer suggestion vote');
    await eq(writes16c(), 0, 'nothing was sent');
    await eq(server('a', outreachRow), ['up', null, 'wrong']);
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Finish saving")');
    await until('fx.findingNote("Flight suggestion")===null&&!document.querySelector(".pa-busy")', 'the newer suggestion thumb finishes');
    await eq(writes16c(), 1, 'one write');
    await eq(server('a', outreachRow), ['down', null, 'wrong'], 'both sides now carry the newer vote');
    mark = await run('fx.mark()');
    await run('fx.press("Keep latest")');
    await until('!fx.itemAlert("Flight moved")');
    await eq(writes16c(), 0, 'keeping the latest sends nothing');
    await eq(server('a', outreachRow), ['down', null, 'wrong'], 'the older message vote never replaced the newer one');
    await eq('fx.pending("a")', { outreach: [], finding: [] });
    pass('16c. the reverse guard: a message thumb saved on the message only is judged against the linked suggestion at the tap; a newer or unreadable-and-different suggestion is never overwritten, an unchanged one is repaired with one write, and opposite failed mirrors resolve to the newer vote');

    // 16d. Capture before the first POST, in both directions. The linked side is read before anything is sent, and a vote that arrives from another
    // device during that POST, before the 503 is delivered, is compared against what was read before it: Finish saving never overwrites it.
    const toSuggestions = async (title = 'Flight suggestion') => {
        const opened = await run('fx.mark()');
        await run('fx.inboxView("PI suggestions")'); await until('fx.findingTitles().includes(' + J(title) + ')&&fx.readsSince(' + opened + ',"/proactive/outreach")>0', 'the suggestion shows with the list it was based on');
        await quiet(150);
    };
    await flightPartial();
    await run('fx.knobs.arrive=()=>fx.phone.findingOnly("a",700,"wrong")');
    mark = await run('fx.mark()');
    await rateFlight();
    const first16d = await order(mark);
    assert(first16d[0].startsWith('GET /proactive/items/') && first16d[1].startsWith('POST /proactive/outreach/'), 'the linked suggestion is read before the first POST: ' + first16d.join(', '));
    await eq(server('a', outreachRow), ['up', null, 'wrong'], 'the other device\'s vote arrived during the original POST');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/linked suggestion changed on another device/.test(fx.itemMessage("Flight moved")||"")', 'Finish saving does not take the arrival for the earlier state');
    await eq(writes16c(), 0, 'nothing was sent over the arrival');
    await eq(server('a', outreachRow), ['up', null, 'wrong'], 'the arrival is intact');
    await eq('fx.pending("a").outreach.length', 1, 'the unfinished vote is kept');
    // Nothing arrived: the unchanged prior still repairs, once.
    await flightPartial(); await run('fx.knobs.arrive=()=>{}');
    await rateFlight(); mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('!fx.itemHas("Flight moved","Finish saving")&&!document.querySelector(".pa-busy")', 'finished');
    await eq(writes16c(), 1, 'one repair write');
    await eq(server('a', outreachRow), ['up', null, 'useful']);
    // The other direction: a finding thumb, judged against the linked message as the list showed it; the guard is the row's revision as displayed.
    await flightPartial(); await toSuggestions(); await run('fx.linked(0,1,true)');
    await run('fx.knobs.arrive=()=>fx.phone.rate("a","Flight moved","down","From the phone")');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await until('/Finish saving/.test(fx.findingNote("Flight suggestion")||"")', 'the suggestion thumb is partial');
    const first16e = await order(mark);
    assert(first16e[0].startsWith('POST /proactive/items/') && !first16e.slice(0, 1).some(r => r.includes('/outreach')), 'the thumb is sent with the displayed state, no read at the tap precedes it: ' + first16e.join(', '));
    await eq('fx.shape(fx.since(' + mark + ').find(r=>r.method==="POST").body)', { action: 'useful', expectedRevision: '<revision>' }, 'the request carries the revision of the message as displayed');
    await eq(server('a', outreachRow), ['down', 'From the phone', 'useful'], 'the other device voted the message during the POST');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Finish saving")');
    await until('/changed on another device/.test(fx.findingNote("Flight suggestion")||"")', 'the arrival is not overwritten');
    await eq(writes16c(), 0, 'nothing was sent');
    await eq(server('a', outreachRow), ['down', 'From the phone', 'useful']);
    await flightPartial(); await toSuggestions(); await run('fx.linked(0,1,true)'); await run('fx.knobs.arrive=()=>{}');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await until('/Finish saving/.test(fx.findingNote("Flight suggestion")||"")'); mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Finish saving")');
    await until('fx.findingNote("Flight suggestion")===null&&fx.findingIdle("Flight suggestion")', 'finished');
    await eq(writes16c(), 1, 'one repair write');
    await eq(server('a', outreachRow), ['up', null, 'useful']);
    pass('16d. the linked finding is read before the first POST from a message thumb and a suggestion thumb is judged against the message as displayed; a different vote that arrives during the POST is never overwritten by Finish saving, and an unchanged prior still repairs once');

    // 16e. Keep latest in both directions: the superseded retry is discarded, both exact sides are read again, an unsent draft stays apart, and what
    // still differs or cannot be read is said as it is. Nothing is sent and nothing is repaired.
    await flightPartial();
    await run('fx.noteToggle("Flight moved")'); await run('fx.setNote("Flight moved","mine")');
    await until('fx.hasRate("Flight moved","Useful")'); await run('fx.rate("Flight moved","Useful")');
    await until('/not finished/.test(fx.body())'); await run('fx.press("Show Reviewed")');
    await until('/Finish saving/.test(fx.itemMessage("Flight moved")||"")');
    await run('fx.phone.rate("a","Flight moved","down","From the phone")');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/changed on another device/.test(fx.itemMessage("Flight moved")||"")');
    await run('fx.setNote("Flight moved","my edit")');
    await run('fx.knobs.fail[' + flightRoute + ']=true');
    mark = await run('fx.mark()');
    await run('fx.press("Keep latest")');
    await until('/Could not read both the message and its linked suggestion/.test(fx.itemMessage("Flight moved")||"")', 'a failed read is said, not guessed');
    await eq('fx.itemHas("Flight moved","Check again")&&!fx.itemHas("Flight moved","Finish saving")', true, 'only a new read is offered');
    await eq(writes16c(), 0, 'nothing was sent');
    await eq('fx.noteInput("Flight moved")', 'my edit', 'the unsent draft is kept apart from the saved note');
    await eq('fx.pending("a")', { outreach: [], finding: [] }, 'the superseded retry is gone');
    await shot('outreach-unavailable');
    await run('fx.knobs.fail={}');
    await run('fx.press("Check again")');
    await until('/The message shows Not useful and the linked suggestion shows no vote/.test(fx.itemMessage("Flight moved")||"")', 'the disagreement is shown after a successful read');
    await eq(writes16c(), 0, 'nothing was sent');
    await eq(server('a', outreachRow), ['down', 'From the phone', null], 'nothing was repaired');
    await eq('fx.noteInput("Flight moved")', 'my edit', 'the draft is still there');
    for (const theme of ['dark', 'light']) {
        await run('fx.theme(' + J(theme) + ')'); await run('fx.resize(320)'); await window.setContentSize(320, 900); await sleep(250);
        assert.deepEqual(await run('fx.cut()'), [], 'a control is cut off at 320 ' + theme);
    }
    await run('fx.resize(1000)'); await window.setContentSize(1000, 900); await run('fx.theme("dark")');
    // The suggestion side.
    await flightPartial(); await toSuggestions(); await run('fx.linked(0,1,true)');
    await run('fx.knobs.arrive=()=>fx.phone.rate("a","Flight moved","up","From the phone")');
    await run('fx.findingVote("Flight suggestion","Incorrect")');
    await until('/Finish saving/.test(fx.findingNote("Flight suggestion")||"")');
    await run('fx.findingPress("Flight suggestion","Finish saving")');
    await until('/changed on another device/.test(fx.findingNote("Flight suggestion")||"")');
    await run('fx.knobs.fail[' + flightRoute + ']=true');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Keep latest")');
    await until('/Could not read both the message and its linked suggestion/.test(fx.findingNote("Flight suggestion")||"")', 'a failed read is said');
    await eq('fx.pending("a").finding.length', 0, 'the superseded retry is gone');
    await eq(writes16c(), 0, 'nothing was sent');
    await run('fx.knobs.fail={}');
    await until('fx.findingIdle("Flight suggestion")');
    await run('fx.findingPress("Flight suggestion","Check again")');
    await until('/The message shows Useful and the linked suggestion shows Not useful/.test(fx.findingNote("Flight suggestion")||"")', 'the disagreement is shown');
    await eq(writes16c(), 0, 'nothing was sent');
    await eq(server('a', outreachRow), ['up', 'From the phone', 'wrong'], 'nothing was repaired');
    pass('16e. Keep latest in both directions discards the superseded retry, rereads both exact sides, keeps an unsent draft apart, says a failed read or a disagreement as it is and sends nothing');

    // 16f. Revisions (the 1782ef298 contract): the original revision rides on both thumb paths, a changed note on the same vote survives, a different
    // newer vote is a conflict with the current row, and the choice that follows is explicit.
    const protectedFlight = async () => {
        await start({}, 'Outreach');
        await run('fx.link("a","Flight moved",700,"Flight suggestion")'); await run('fx.knobs.revisions=true');
        await run('fx.press("Refresh outreach")'); await quiet(400);
    };
    const original = await run('fx.digest({rating:null,ratingNote:null})');
    const phoneDigest = (rating, note) => run('fx.digest({rating:' + J(rating) + ',ratingNote:' + J(note) + '})');
    const postsSince = () => run('fx.since(' + mark + ').filter(r=>r.method==="POST")');
    await protectedFlight();
    await run('fx.phone.rate("a","Flight moved","up","phone note",true)');
    mark = await run('fx.mark()');
    await run('fx.rate("Flight moved","Useful")');
    await until('/changed on another device/.test(fx.itemMessage("Flight moved")||"")', 'the same vote with a changed note on another device is a conflict, not an overwrite');
    let sent = await postsSince();
    assert.equal(sent.length, 1, 'one request');
    assert.deepEqual(sent[0].body, { rating: 'up', note: '', expectedRevision: original }, 'the original revision rides on the message thumb');
    await eq(server('a', outreachRow), ['up', 'phone note', 'useful'], 'the note from the other device survives');
    await eq('fx.itemHas("Flight moved","Apply my vote")&&fx.itemHas("Flight moved","Keep latest")', true, 'an explicit choice');
    await eq('fx.pending("a").outreach.length', 1);
    await run('fx.press("Keep latest")');
    await until('!fx.itemAlert("Flight moved")', 'matching sides say nothing');
    await eq((await postsSince()).length, 1, 'keeping the latest sent nothing');
    await protectedFlight();
    await run('fx.phone.rate("a","Flight moved","down","other",true)');
    mark = await run('fx.mark()');
    await run('fx.rate("Flight moved","Useful")');
    await until('/changed on another device/.test(fx.itemMessage("Flight moved")||"")', 'a different newer vote is a conflict');
    sent = await postsSince();
    assert.equal(sent.length, 1); assert.equal(sent[0].body.expectedRevision, original);
    await eq(server('a', outreachRow), ['down', 'other', 'wrong'], 'the newer vote is intact');
    await eq('fx.pressed("Flight moved")', ['Not useful'], 'the row shows what the server holds');
    await eq('fx.pending("a").outreach.length', 1, 'the vote meant is kept');
    await shot('outreach-conflict');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Apply my vote")');
    await until('fx.since(' + mark + ').some(r=>r.method==="POST")&&!document.querySelector(".pa-busy")', 'applied explicitly');
    sent = await postsSince();
    assert.equal(sent.length, 1); assert.equal(sent[0].body.expectedRevision, await phoneDigest('down', 'other'), 'an explicit choice is based on the revision just read');
    await eq(server('a', outreachRow), ['up', null, 'useful']);
    await eq('fx.pending("a")', { outreach: [], finding: [] });
    // The suggestion thumb: a change between its read of the message and its write.
    await protectedFlight(); await toSuggestions();
    await run('fx.knobs.before=()=>fx.phone.rate("a","Flight moved","up","phone note")');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await until('fx.findingNote("Flight suggestion")===null&&fx.findingIdle("Flight suggestion")&&fx.since(' + mark + ').some(r=>r.method==="POST")');
    sent = await postsSince();
    assert.deepEqual(sent[0].body, { action: 'useful', expectedRevision: original }, 'the original revision rides on the suggestion thumb');
    await eq(server('a', outreachRow), ['up', 'phone note', 'useful'], 'the same vote with a changed note survives');
    await protectedFlight(); await toSuggestions();
    await run('fx.knobs.before=()=>fx.phone.rate("a","Flight moved","down","keep me",true)');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await until('/changed on another device/.test(fx.findingNote("Flight suggestion")||"")', 'a different newer vote is a conflict');
    sent = await postsSince();
    assert.equal(sent.length, 1); assert.equal(sent[0].body.expectedRevision, original);
    await eq(server('a', outreachRow), ['down', 'keep me', 'wrong'], 'the newer vote and its note are intact');
    await eq('fx.pending("a").finding.length', 1, 'the vote meant is kept');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Apply my vote")');
    await until('fx.since(' + mark + ').some(r=>r.method==="POST")&&fx.findingIdle("Flight suggestion")', 'applied explicitly');
    sent = await postsSince();
    assert.equal(sent[sent.length - 1].body.expectedRevision, await phoneDigest('down', 'keep me'), 'an explicit choice is based on the revision just read');
    pass('16f. both thumb paths carry the original revision; the same vote with a changed note survives, a different newer vote is a 409 with the current row, and Apply my vote or Keep latest is the owner\'s explicit choice');

    // 16g. 503 feedback_write_unavailable: nothing is confirmed saved. No Reviewed, no partial; the vote and its original revision are kept and a retry
    // is guarded by that same revision, never rebased.
    await protectedFlight(); await run('fx.knobs.linked.unavailable=1');
    mark = await run('fx.mark()');
    await run('fx.rate("Flight moved","Useful")');
    await until('/Not saved on the message or on the linked suggestion/.test(fx.itemMessage("Flight moved")||"")', 'an unconfirmed save is said');
    await eq('fx.itemHas("Flight moved","Try again")&&fx.itemHas("Flight moved","Keep latest")&&!fx.itemHas("Flight moved","Finish saving")', true);
    await eq('fx.filters()', ['To review:3:true', 'Reviewed:2:false'], 'nothing moved to Reviewed');
    assert(!/not finished|sync pending/.test(await run('fx.body()')), 'no partial wording');
    await eq(server('a', outreachRow), [null, null, null], 'nothing was saved');
    await shot('outreach-unsent');
    for (const theme of ['dark', 'light']) {
        await run('fx.theme(' + J(theme) + ')'); await run('fx.resize(320)'); await window.setContentSize(320, 900); await sleep(250);
        assert.deepEqual(await run('fx.cut()'), [], 'a control is cut off at 320 ' + theme);
    }
    await run('fx.resize(1000)'); await window.setContentSize(1000, 900); await run('fx.theme("dark")');
    await run('fx.phone.rate("a","Flight moved","down","phone",true)');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Try again")');
    await until('/changed on another device/.test(fx.itemMessage("Flight moved")||"")', 'the retry was not rebased onto the newer vote');
    sent = await postsSince();
    assert.equal(sent.length, 1); assert.equal(sent[0].body.expectedRevision, original, 'the retry carries the original revision');
    await eq(server('a', outreachRow), ['down', 'phone', 'wrong'], 'the newer vote is intact');
    // The suggestion thumb: the same state, and an unchanged retry that goes through with the identical request.
    await protectedFlight(); await toSuggestions(); await run('fx.knobs.linked.unavailable=1');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await until('/Not saved here or on the linked message/.test(fx.findingNote("Flight suggestion")||"")', 'an unconfirmed save is said');
    const firstSent = (await postsSince())[0].body;
    await eq('fx.pending("a").finding.length', 1);
    assert(!/Finish saving/.test(await run('fx.findingNote("Flight suggestion")')), 'no partial wording');
    await eq(server('a', outreachRow), [null, null, null], 'nothing was saved');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Try again")');
    await until('fx.findingNote("Flight suggestion")===null&&fx.findingIdle("Flight suggestion")&&fx.since(' + mark + ').some(r=>r.method==="POST")');
    assert.deepEqual((await postsSince())[0].body, firstSent, 'the retry is the identical guarded request');
    await eq(server('a', outreachRow), ['up', null, 'useful']);
    pass('16g. 503 feedback_write_unavailable is no confirmed save: nothing reads as Reviewed or partial, the vote and original revision are kept, and a retry is guarded by that same revision');

    // 16h. Lost revision and rejection. A vote that was based on a revision is never replayed once the server no longer shows one, and a route that rejects
    // the guard with 400 never gets an unguarded request.
    await protectedFlight(); await run('fx.linked(1,0,true)');
    await rateFlight();
    await run('fx.knobs.revisions=false');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Finish saving")');
    await until('/can no longer confirm which version/.test(fx.itemMessage("Flight moved")||"")', 'a lost revision is said');
    await eq(writes16c(), 0, 'nothing was replayed without the guard');
    await eq('fx.pending("a").outreach.length', 1, 'the vote is kept');
    await protectedFlight(); await toSuggestions(); await run('fx.linked(0,1,true)');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await until('/Finish saving/.test(fx.findingNote("Flight suggestion")||"")');
    await run('fx.knobs.revisions=false');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Finish saving")');
    await until('/can no longer confirm which version/.test(fx.findingNote("Flight suggestion")||"")', 'a lost revision is said');
    await eq(writes16c(), 0, 'nothing was replayed without the guard');
    await eq('fx.pending("a").finding.length', 1, 'the vote is kept');
    // A rolled-back finding route rejects the guard: the vote stays unsent and every request keeps the revision.
    await protectedFlight(); await toSuggestions(); await run('fx.knobs.legacyFinding=true');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await until('/Could not confirm the vote/.test(fx.findingNote("Flight suggestion")||"")', 'an unconfirmed save is said');
    await run('fx.findingPress("Flight suggestion","Try again")');
    await until('fx.since(' + mark + ').filter(r=>r.method==="POST").length===2&&fx.findingIdle("Flight suggestion")');
    sent = await postsSince();
    assert(sent.every(r => r.body.expectedRevision === original), 'every request keeps the guard: ' + JSON.stringify(sent.map(r => r.body)));
    await eq(server('a', outreachRow), [null, null, null], 'nothing was saved');
    await eq('fx.pending("a").finding.length', 1, 'the vote is kept');
    // The same rollback on the message route, which also rejects the unknown key with 400.
    await protectedFlight(); await run('fx.knobs.legacyOutreach=true');
    mark = await run('fx.mark()');
    await run('fx.rate("Flight moved","Useful")');
    await until('/Could not confirm the rating/.test(fx.itemMessage("Flight moved")||"")', 'an unconfirmed save is said');
    await run('fx.itemPress("Flight moved","Try again")');
    await until('fx.since(' + mark + ').filter(r=>r.method==="POST").length===2&&!fx.itemMessage("Flight moved")?.includes("Saving")');
    sent = await postsSince();
    assert(sent.every(r => r.body.expectedRevision === original), 'every request keeps the guard: ' + JSON.stringify(sent.map(r => r.body)));
    await eq(server('a', outreachRow), [null, null, null], 'nothing was saved');
    await eq('fx.pending("a").outreach.length', 1, 'the vote is kept');
    pass('16h. a lost revision or a route that rejects the guard never replays a protected vote without it, and the vote stays kept');

    // 16i. The tap applies to the state that was displayed, also when neither vote has a note: row A is shown (no vote, no note), another device saves a
    // different vote B without a note, and the plain tap still carries A's revision. No read of the message precedes the write, so B's token is never taken.
    const noPreflight = sent => sent.slice(0, sent.findIndex(r => r.method === 'POST')).every(r => !/\/outreach/.test(r.path));
    const phoneB = await phoneDigest('down', null);
    assert.notEqual(phoneB, original, 'the two no-note states have different revisions');
    await protectedFlight();
    await run('fx.phone.rate("a","Flight moved","down","",true)');
    mark = await run('fx.mark()');
    await run('fx.rate("Flight moved","Useful")');
    await until('/changed on another device/.test(fx.itemMessage("Flight moved")||"")', 'a plain tap over a no-note vote from another device is a conflict');
    let all = await run('fx.since(' + mark + ')');
    sent = all.filter(r => r.method === 'POST');
    assert.equal(sent.length, 1, 'one request, no automatic repeat');
    assert.deepEqual(sent[0].body, { rating: 'up', note: '', expectedRevision: original }, 'the displayed revision, never the other device\'s');
    assert(noPreflight(all), 'nothing read the message before the write: ' + JSON.stringify(all.map(r => r.method + ' ' + r.path)));
    await eq(server('a', outreachRow), ['down', null, 'wrong'], 'the newer vote is intact');
    await eq('fx.pressed("Flight moved")', ['Not useful'], 'both sides were refreshed to what the server holds');
    await eq('fx.pending("a").outreach.length', 1, 'the vote meant is kept');
    await eq('fx.itemHas("Flight moved","Apply my vote")&&fx.itemHas("Flight moved","Keep latest")', true, 'a deliberate choice is waiting');
    await quiet(600);
    await eq('fx.since(' + mark + ').filter(r=>r.method==="POST").length', 1, 'nothing is sent until the owner chooses');
    // The suggestion thumb: the same state.
    await protectedFlight(); await toSuggestions(); await quiet(400);
    await run('fx.phone.rate("a","Flight moved","down","",true)');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await until('/changed on another device/.test(fx.findingNote("Flight suggestion")||"")', 'a plain tap on the suggestion over a no-note vote is a conflict');
    all = await run('fx.since(' + mark + ')');
    sent = all.filter(r => r.method === 'POST');
    assert.equal(sent.length, 1, 'one request');
    assert.deepEqual(sent[0].body, { action: 'useful', expectedRevision: original }, 'the displayed revision, never the other device\'s');
    assert(noPreflight(all), 'the message is not read before the write: ' + JSON.stringify(all.map(r => r.method + ' ' + r.path)));
    await eq(server('a', outreachRow), ['down', null, 'wrong'], 'the newer vote is intact');
    await eq('fx.pending("a").finding.length', 1, 'the vote meant is kept');
    // A rejected message route keeps the displayed revision on every request; nothing is downgraded to an unguarded vote.
    await protectedFlight(); await run('fx.knobs.legacyOutreach=true');
    await run('fx.phone.rate("a","Flight moved","down","",true)');
    mark = await run('fx.mark()');
    await run('fx.rate("Flight moved","Useful")');
    await until('/Could not confirm the rating/.test(fx.itemMessage("Flight moved")||"")', 'an unconfirmed save is said');
    await run('fx.itemPress("Flight moved","Try again")');
    await until('fx.since(' + mark + ').filter(r=>r.method==="POST").length===2&&!fx.itemMessage("Flight moved")?.includes("Saving")');
    sent = await postsSince();
    assert(sent.every(r => r.body.expectedRevision === original), 'every request keeps the displayed revision: ' + JSON.stringify(sent.map(r => r.body)));
    await eq(server('a', outreachRow), ['down', null, 'wrong'], 'the newer vote is intact');
    await eq('fx.pending("a").outreach.length', 1, 'the vote is kept');
    pass('16i. a plain tap carries the displayed revision when neither vote has a note: another device\'s different no-note vote is a conflict with both sides refreshed and a deliberate choice, never a preflight token, and a rejected request keeps the guard');

    // 16j. A linked message the list cannot show (older than 90 days, or beyond the latest 50) is still protected: the first send of a suggestion thumb does one
    // exact read of the suggestion and carries what it says, a revision string for a linked message or a literal null for none. The same reads cover a link that
    // appears or disappears, a read that fails or says nothing definite (nothing is sent, the vote waits) and an owner change during the read.
    // The 48ed543cb handlers answer outreachRevision on the item read (a string, or null when confirmed unlinked), outreachRevisionUnavailable:true when the lookup fails, accept a literal
    // null expectedRevision, answer an unlinked success with outreachRevision null and refuse a revision whose link disappeared with a 409 that has no current. This fixture follows them.
    const itemReads = list => list.filter(r => r.method === 'GET' && /\/proactive\/items\/[^/?]+$/.test(r.path.split('?')[0]));
    const postsOf = list => list.filter(r => r.method === 'POST');
    const olderFlight = async () => { await protectedFlight(); await run('fx.knobs.hidden=["Flight moved"]'); await toSuggestions(); };
    const orphan = async () => { await start({}, 'Outreach'); await run('fx.addFinding("a",710,"Orphan suggestion")'); await run('fx.knobs.revisions=true'); await toSuggestions('Orphan suggestion'); };
    const flightAndOrphan = '(()=>{const o=w.outreach.find(o=>o.title==="Flight moved");return [o.rating,o.ratingNote,w.findings.find(f=>f.title==="Orphan suggestion").feedback]})()';
    const voteDone = title => until('fx.findingIdle(' + J(title) + ')&&fx.since(' + mark + ').some(r=>r.method==="POST")', 'the vote was sent');
    const beforeFirstPost = list => list.slice(0, list.findIndex(r => r.method === 'POST'));
    const noted = (title, pattern) => until(pattern + '.test(fx.findingNote(' + J(title) + ')||"")', 'the notice for ' + title);
    // A linked message older than the list: the exact read supplies the revision, the vote carries it, and nothing else is read first.
    await olderFlight();
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")'); await voteDone('Flight suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(itemReads(beforeFirstPost(all)).length, 1, 'one exact read before the write');
    assert.equal(postsOf(all).length, 1, 'one request');
    assert.deepEqual(postsOf(all)[0].body, { action: 'useful', expectedRevision: original }, 'the revision of the message older than the list');
    assert(beforeFirstPost(all).every(r => !/\/proactive\/outreach/.test(r.path)), 'no read of the message list at the tap');
    await eq(server('a', outreachRow), ['up', null, 'useful']); await eq('fx.pending("a").finding.length', 0);
    // Another device saves a different vote after that read and before the write: a 409, the vote kept, an explicit choice, and the choice is based on a new read.
    await olderFlight();
    await run('fx.knobs.before=()=>fx.phone.rate("a","Flight moved","down","keep me",true)');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await noted('Flight suggestion', '/changed on another device/');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.equal(postsOf(all)[0].body.expectedRevision, original, 'the revision the exact read gave');
    await eq(server('a', outreachRow), ['down', 'keep me', 'wrong'], 'the newer vote is intact');
    await eq('fx.pending("a").finding.length', 1, 'the vote meant is kept');
    await eq('/Apply my vote/.test(fx.findingNote("Flight suggestion"))&&/Keep latest/.test(fx.findingNote("Flight suggestion"))', true, 'a deliberate choice is waiting');
    await quiet(600);
    await eq('fx.since(' + mark + ').filter(r=>r.method==="POST").length', 1, 'nothing is sent until the owner chooses');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Apply my vote")'); await voteDone('Flight suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.equal(itemReads(beforeFirstPost(all)).length, 1, 'a fresh exact read');
    assert.equal(postsOf(all)[0].body.expectedRevision, await phoneDigest('down', 'keep me'), 'the explicit choice is based on what was just read');
    await eq(server('a', outreachRow), ['up', 'keep me', 'useful'], 'the finding thumb writes the vote and leaves the other device\'s note');
    // A suggestion with no linked message: the exact read says null and the vote carries a literal null.
    await orphan();
    mark = await run('fx.mark()');
    await run('fx.findingVote("Orphan suggestion","Useful")'); await voteDone('Orphan suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(itemReads(beforeFirstPost(all)).length, 1); assert.equal(postsOf(all).length, 1);
    assert.deepEqual(postsOf(all)[0].body, { action: 'useful', expectedRevision: null }, 'a literal null reaches the request');
    await eq(server('a', flightAndOrphan), [null, null, 'useful']);
    // A link appears between the exact read and the write: the null is refused with the message as it is, nothing is overwritten, and Apply my vote is based on the new read.
    await orphan();
    await run('fx.knobs.before=()=>{fx.attach("a","Flight moved",710);fx.phone.rate("a","Flight moved","down","phone",true)}');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Orphan suggestion","Useful")');
    await noted('Orphan suggestion', '/changed on another device/');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.equal(postsOf(all)[0].body.expectedRevision, null, 'the original null, never the new link\'s revision');
    await eq(server('a', flightAndOrphan), ['down', 'phone', 'wrong'], 'the phone\'s vote is intact');
    await eq('fx.pending("a").finding.length', 1, 'the vote meant is kept');
    await quiet(500);
    mark = await run('fx.mark()');
    await run('fx.findingPress("Orphan suggestion","Apply my vote")'); await voteDone('Orphan suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.equal(postsOf(all)[0].body.expectedRevision, await phoneDigest('down', 'phone'), 'the explicit choice is based on the link just read');
    await eq(server('a', flightAndOrphan), ['up', 'phone', 'useful']);
    // A link that appeared after the list was shown and before the tap: the exact read at the tap is the state the vote applies to (the list cannot tell it from an old message).
    await orphan();
    await run('fx.attach("a","Flight moved",710)'); await run('fx.phone.rate("a","Flight moved","down","phone",true)');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Orphan suggestion","Useful")'); await voteDone('Orphan suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(itemReads(beforeFirstPost(all)).length, 1); assert.equal(postsOf(all).length, 1);
    assert.equal(postsOf(all)[0].body.expectedRevision, await phoneDigest('down', 'phone'), 'the revision the exact read gave at the tap');
    await eq(server('a', flightAndOrphan), ['up', 'phone', 'useful']);
    // The link disappeared between display and tap. The displayed revision is refused with a 409 that carries no current message; nothing is saved,
    // the vote is kept for an explicit choice, and the choice is a fresh read that says null.
    await protectedFlight(); await toSuggestions(); await run('fx.detach("a","Flight moved")');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await noted('Flight suggestion', '/changed on another device/');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.deepEqual(postsOf(all)[0].body, { action: 'useful', expectedRevision: original });
    await eq('fx.pending("a").finding.length', 1, 'the vote meant is kept');
    await eq(server('a', outreachRow), [null, null, null], 'nothing was saved');
    await quiet(500);
    await eq('fx.since(' + mark + ').filter(r=>r.method==="POST").length', 1, 'nothing is sent until the owner chooses');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Apply my vote")'); await voteDone('Flight suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.deepEqual(postsOf(all)[0].body, { action: 'useful', expectedRevision: null }, 'the choice is a fresh null guard');
    await eq('fx.pending("a").finding.length', 0);
    pass('16j. a message older than the list is guarded by one exact read (revision string or literal null); a newer edit or a link that appears is a 409 with the vote kept and an explicit choice based on a new read; a link that disappears is a 409 without current that waits for the same choice');

    // 16k. A read that fails or says nothing definite never becomes an unguarded write. The vote waits as unsent, and Try again checks again; a missing revision
    // is ambiguous and never read as an older server.
    await olderFlight();
    const flightItem = '/proactive/items/' + await run('fx.u(700)');
    await run('fx.knobs.fail[' + J(flightItem) + ']=true');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await noted('Flight suggestion', '/Could not check whether this suggestion has a linked message/');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 0, 'a failed lookup sends nothing'); assert.equal(itemReads(all).length, 1);
    await eq('fx.pending("a").finding.length', 1, 'the vote is kept');
    await eq(server('a', outreachRow), [null, null, null], 'nothing was saved');
    for (const kind of ['', 'omit', 'unavailable', 'bad']) {
        // '' keeps the read failing; the others answer without a definite link state ('unavailable' is outreachRevisionUnavailable:true, 'bad' a value that is no revision).
        if (kind) { await run('fx.knobs.fail={}'); await run('fx.knobs.itemRev=' + J(kind)); }
        mark = await run('fx.mark()');
        await run('fx.findingPress("Flight suggestion","Try again")');
        await until('fx.readsSince(' + mark + ',"/proactive/items/")>=1&&fx.findingIdle("Flight suggestion")&&/Could not check whether/.test(fx.findingNote("Flight suggestion")||"")', 'held again for ' + (kind || 'a failed read'));
        await quiet(300);
        assert.equal(postsOf(await run('fx.since(' + mark + ')')).length, 0, 'still nothing sent for ' + (kind || 'a failed read'));
    }
    await run('fx.knobs.itemRev=null');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Try again")'); await voteDone('Flight suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1, 'one request once the lookup is definite');
    assert.deepEqual(postsOf(all)[0].body, { action: 'useful', expectedRevision: original });
    await eq(server('a', outreachRow), ['up', null, 'useful']); await eq('fx.pending("a").finding.length', 0);
    // A server that sends no revision anywhere is ambiguous, not a legacy server: nothing is sent, however the list is filled (see 16m for the full table).
    await protectedFlight(); await run('fx.knobs.revisions=false'); await run('fx.knobs.hidden=["Flight moved"]'); await toSuggestions();
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await noted('Flight suggestion', '/Could not check whether/');
    assert.equal(postsOf(await run('fx.since(' + mark + ')')).length, 0, 'a missing revision is never a licence for the plain request');
    await run('fx.knobs.hidden=["Flight moved","Invoice due","Rain tomorrow","Court free","Old weather"]');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Try again")');
    await until('fx.readsSince(' + mark + ',"/proactive/items/")>=1&&fx.findingIdle("Flight suggestion")&&/Could not check whether/.test(fx.findingNote("Flight suggestion")||"")', 'held again');
    assert.equal(postsOf(await run('fx.since(' + mark + ')')).length, 0, 'an empty list is no evidence either');
    await eq('fx.pending("a").finding.length', 1);
    // A rejected guard after the null guard was captured never downgrades the vote.
    await orphan(); await run('fx.knobs.legacyFinding=true');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Orphan suggestion","Useful")');
    await noted('Orphan suggestion', '/Could not confirm the vote/');
    await run('fx.findingPress("Orphan suggestion","Try again")');
    await until('fx.since(' + mark + ').filter(r=>r.method==="POST").length===2&&fx.findingIdle("Orphan suggestion")');
    all = await run('fx.since(' + mark + ')');
    assert(postsOf(all).every(r => r.body.expectedRevision === null && 'expectedRevision' in r.body), 'every request keeps the null guard: ' + JSON.stringify(postsOf(all).map(r => r.body)));
    assert.equal(itemReads(all).length, 1, 'the retry did not read again, so it was not rebased');
    await eq(server('a', flightAndOrphan), [null, null, null], 'nothing was saved'); await eq('fx.pending("a").finding.length', 1);
    pass('16k. a failed, omitted, unavailable or malformed lookup sends nothing and Try again checks again; a missing revision is never read as an older server; a captured null guard survives a rejected request unchanged');

    // 16l. The owner changes, or the page closes, while the exact read is out: nothing is sent.
    await olderFlight(); await run('fx.knobs.slow={a:700}');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")'); await run('fx.switchTo("b")'); await quiet(1300);
    assert.equal(postsOf(await run('fx.since(' + mark + ')')).length, 0, 'a lookup that returns for another owner sends nothing');
    await eq('fx.pending("a").finding.length', 0, 'the other owner keeps no vote of this one');
    await eq(server('a', outreachRow), [null, null, null]);
    await olderFlight(); await run('fx.knobs.slow={a:700}');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")'); await run('fx.unmount()'); await quiet(1300);
    assert.equal(postsOf(await run('fx.since(' + mark + ')')).length, 0, 'a lookup that returns after the page closed sends nothing');
    await eq('fx.pending("a").finding.length', 1, 'the owner\'s vote waits');
    await run('fx.knobs.slow={}'); await run('fx.mount()'); await until('fx.has("Check now")'); await run('fx.history("Outreach")'); await until('fx.titles().length>0'); await toSuggestions();
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Try again")'); await voteDone('Flight suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.deepEqual(postsOf(all)[0].body, { action: 'useful', expectedRevision: original });
    pass('16l. an owner switch or a closed page during the exact read sends nothing; the owner\'s vote waits and Try again checks and sends it once');

    // 16m. A missing revision is ambiguous, never an older server. Nothing in the contract says "revisions are not supported", so a list row without a revision
    // and an item read without outreachRevision hold the vote on both thumbs, the draft and intent are kept, Try again reads exactly once and sends nothing
    // while the fields are still missing, and a recovery sends one guarded request. Mixed versions are tried in both orders and a literal null stays explicit.
    const sentCount = async () => postsOf(await run('fx.since(' + mark + ')')).length;
    const strippedFlight = async (knob) => { await start({}, 'Outreach'); await run('fx.link("a","Flight moved",700,"Flight suggestion")'); await run(knob); await run('fx.press("Refresh outreach")'); await quiet(400); };
    const sayMessage = pattern => until(pattern + '.test(fx.itemMessage("Flight moved")||"")', 'the notice ' + pattern);
    // Message thumb, everything stripped: the first tap holds, a retry reads once and still holds, a recovery with the row unchanged sends one guarded vote.
    await strippedFlight('fx.knobs.revisions=false');
    await run('fx.noteToggle("Flight moved")'); await run('fx.setNote("Flight moved","my note")');
    mark = await run('fx.mark()');
    await run('fx.rate("Flight moved","Useful")');
    await sayMessage('/came without a revision/');
    await quiet(400);
    assert.equal(await sentCount(), 0, 'a message without a revision sends nothing');
    await eq('fx.pending("a").outreach.length', 1, 'the vote is kept');
    await eq('fx.noteInput("Flight moved")', 'my note', 'the draft is kept');
    await eq(server('a', outreachRow), [null, null, null], 'nothing was saved');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Try again")');
    await sayMessage('/still comes without a revision/');
    assert.equal(await sentCount(), 0, 'still nothing sent');
    await eq('fx.readsSince(' + mark + ',"/proactive/outreach")', 1, 'Try again reads the messages exactly once');
    await eq('fx.pending("a").outreach.length', 1, 'the vote is still kept');
    await run('fx.knobs.revisions=true');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Try again")');
    await until('fx.since(' + mark + ').some(r=>r.method==="POST")&&!document.querySelector(".pa-busy")', 'sent once the revision is back');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1, 'one guarded request after the recovery');
    assert.deepEqual(await run('fx.shape(' + JSON.stringify(postsOf(all)[0].body) + ')'), { rating: 'up', note: 'my note', expectedRevision: '<revision>' }, 'the intended vote and the draft, guarded');
    await eq(server('a', outreachRow), ['up', 'my note', 'useful'], 'saved once, mirrored');
    await eq('fx.pending("a")', { outreach: [], finding: [] });
    // The same recovery when the other device voted in between: the row differs from what the vote was made on, so nothing is sent.
    await strippedFlight('fx.knobs.revisions=false');
    await run('fx.rate("Flight moved","Useful")');
    await sayMessage('/came without a revision/');
    await run('fx.phone.rate("a","Flight moved","down","phone",true)'); await run('fx.knobs.revisions=true');
    mark = await run('fx.mark()');
    await run('fx.itemPress("Flight moved","Try again")');
    await sayMessage('/changed on another device/');
    assert.equal(await sentCount(), 0, 'a vote made on a different state is not replayed');
    await eq(server('a', outreachRow), ['down', 'phone', 'wrong'], 'the other device\'s vote is intact');
    await eq('fx.pending("a").outreach.length', 1, 'the vote meant is kept for an explicit choice');
    // Mixed versions: the list carries no revision, the item read does (and the reverse). The message vote needs the message's own revision, so only the list matters.
    await strippedFlight('fx.knobs.stripRows=true');
    mark = await run('fx.mark()');
    await run('fx.rate("Flight moved","Useful")');
    await sayMessage('/came without a revision/');
    assert.equal(await sentCount(), 0, 'a stripped list never sends a message vote, whatever the item read says');
    await strippedFlight('fx.knobs.itemRev="omit"');
    mark = await run('fx.mark()');
    await run('fx.rate("Flight moved","Useful")');
    await until('fx.since(' + mark + ').some(r=>r.method==="POST")&&!document.querySelector(".pa-busy")', 'a message with its own revision is guarded by it');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.equal(postsOf(all)[0].body.expectedRevision, original, 'the list\'s revision, an item read without outreachRevision changes nothing');
    // Suggestion thumb, everything stripped.
    await strippedFlight('fx.knobs.revisions=false'); await toSuggestions();
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await noted('Flight suggestion', '/Could not check whether this suggestion has a linked message/');
    await quiet(300);
    assert.equal(await sentCount(), 0, 'a suggestion thumb without any revision sends nothing');
    await eq('fx.pending("a").finding.length', 1, 'the vote is kept');
    await eq(server('a', outreachRow), [null, null, null], 'nothing was saved');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Try again")');
    await until('fx.readsSince(' + mark + ',"/proactive/items/")>=1&&fx.findingIdle("Flight suggestion")&&/Could not check whether/.test(fx.findingNote("Flight suggestion")||"")', 'held again');
    assert.equal(await sentCount(), 0, 'Try again on a stripped server sends nothing');
    assert.equal(itemReads(await run('fx.since(' + mark + ')')).length, 1, 'one exact read');
    await run('fx.knobs.revisions=true');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Try again")'); await voteDone('Flight suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1, 'one guarded request after the recovery');
    assert.equal(typeof postsOf(all)[0].body.expectedRevision, 'string', 'the guard is an explicit revision');
    await eq(server('a', outreachRow), ['up', null, 'useful']); await eq('fx.pending("a").finding.length', 0);
    // Mixed versions on the suggestion thumb. List stripped and item new: the item's own revision is explicit and guards the vote. List new and item stripped: the displayed row guards it.
    await strippedFlight('fx.knobs.stripRows=true'); await toSuggestions();
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")'); await voteDone('Flight suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.equal(postsOf(all)[0].body.expectedRevision, original, 'the item read\'s explicit revision');
    await strippedFlight('fx.knobs.itemRev="omit"'); await toSuggestions();
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")'); await voteDone('Flight suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.equal(postsOf(all)[0].body.expectedRevision, original, 'the displayed row\'s revision');
    // A hidden message with a stripped item read has no explicit evidence anywhere: held, then recovered.
    await strippedFlight('fx.knobs.itemRev="omit"'); await run('fx.knobs.hidden=["Flight moved"]'); await toSuggestions();
    mark = await run('fx.mark()');
    await run('fx.findingVote("Flight suggestion","Useful")');
    await noted('Flight suggestion', '/Could not check whether/');
    assert.equal(await sentCount(), 0, 'no row and no outreachRevision is ambiguous');
    await run('fx.knobs.itemRev=null');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Flight suggestion","Try again")'); await voteDone('Flight suggestion');
    assert.equal(postsOf(await run('fx.since(' + mark + ')')).length, 1, 'one guarded request once the item read is explicit again');
    // Explicit null: a suggestion with no message and an item read that says null is unlinked. The same suggestion with a stripped item read is not.
    await start({}, 'Outreach'); await run('fx.addFinding("a",710,"Orphan suggestion")'); await run('fx.knobs.itemRev="omit"'); await toSuggestions('Orphan suggestion');
    mark = await run('fx.mark()');
    await run('fx.findingVote("Orphan suggestion","Useful")');
    await noted('Orphan suggestion', '/Could not check whether/');
    assert.equal(await sentCount(), 0, 'an absent outreachRevision is not a null');
    await run('fx.knobs.itemRev=null');
    mark = await run('fx.mark()');
    await run('fx.findingPress("Orphan suggestion","Try again")'); await voteDone('Orphan suggestion');
    all = await run('fx.since(' + mark + ')');
    assert.equal(postsOf(all).length, 1); assert.deepEqual(postsOf(all)[0].body, { action: 'useful', expectedRevision: null }, 'the explicit null is sent as a literal null');
    pass('16m. a missing revision on the whole list and detail is ambiguous: both thumbs hold, keep the vote and draft, send nothing, and Try again reads once; a recovery sends one guarded request and a changed row is never replayed; both mixed orders and an explicit null are handled');

    // 17. The unfinished vote is per owner; another owner sees none of it.
    await start({}, 'Outreach');
    await run('fx.link("a","Flight moved",700,"Flight suggestion")'); await run('fx.linked(1,0,true)');
    await run('fx.rate("Flight moved","Useful")'); await until('/not finished/.test(fx.body())'); await run('fx.press("Show Reviewed")'); await until('/Finish saving/.test(fx.itemMessage("Flight moved")||"")');
    await run('fx.switchTo("b")'); await until('fx.titles().includes("Other owner message")');
    await eq('fx.has("Finish saving")', false, 'owner b sees no unfinished vote of owner a');
    await eq('fx.pending("a")', { outreach: [], finding: [] }, 'the unfinished vote of one owner does not outlive a change of owner');
    pass('17. an unfinished vote never shows for another owner');

    // 18. Layout of the partial and newer states from 320 px up in both themes.
    await start({}, 'Outreach');
    await run('fx.link("a","Flight moved",700,"Flight suggestion")'); await run('fx.linked(1,0,true)');
    await run('fx.noteToggle("Flight moved")'); await run('fx.setNote("Flight moved","a long note that wraps on a narrow window to prove nothing is cut off")');
    await until('fx.hasRate("Flight moved","Useful")'); await run('fx.rate("Flight moved","Useful")');
    await until('/not finished/.test(fx.body())'); await run('fx.press("Show Reviewed")');
    await until('/Finish saving/.test(fx.itemMessage("Flight moved")||"")');
    for (const theme of ['dark', 'light']) {
        await run('fx.theme(' + J(theme) + ')');
        for (const width of [320, 1000]) {
            await run('fx.resize(' + width + ')'); await window.setContentSize(Math.max(width, 320), 900); await sleep(300);
            assert.deepEqual(await run('fx.cut()'), [], 'a control is cut off at ' + width + ' ' + theme);
            await shot('partial-' + theme + '-' + width);
        }
    }
    await run('fx.resize(1000)'); await window.setContentSize(1000, 900);
    pass('18. the partial state holds from 320 px up');

    // 19. Watches: a separate view from the X watchlist, read-only, the way the iPhone reads GET /pi/watches.
    const zone = /\d\d:\d\d [A-Za-z][A-Za-z+\-\d:]*/;
    await start({}, null);
    mark = await run('fx.mark()');
    await run('fx.page("Watches")');
    await until('/Flight to Oslo/.test(fx.watchText()||"")', 'the watches view');
    await eq('fx.has("X watchlist")', true, 'the X watchlist keeps its own view');
    let text = await run('fx.watchText()');
    for (const part of ['Why Flight to Oslo', 'Last told you', '(push)', 'Coverage gap: No source for the landlord', 'Coverage not confirmed', 'Coverage not reported', 'Picture checked',
        'No message from this watch on record', 'Next check', '2 more watches', 'Rain on the commute', 'Look at the forecast before leaving.', 'Next look', '1 stopped']) assert.ok(text.includes(part), 'watches show "' + part + '": ' + text);
    assert.ok(zone.test(text), 'times carry the zone they are in: ' + text);
    assert.ok(!text.includes('Visa renewal'), 'only the first five derived watches show at first');
    assert.ok(!text.includes('Old concert tickets'), 'stopped watches are folded');
    await eq('fx.watchNotices()', '1 priority has no watch. 2 priorities could not be checked yet. That is not the same as uncovered.', 'uncovered and unknown are counted apart');
    await run('fx.press("Show all")');
    await until('/Visa renewal/.test(fx.watchText()||"")'); await eq('fx.has("Show all")', false);
    await run('fx.press("Show")');
    await until('/Old concert tickets/.test(fx.watchText()||"")'); assert.ok((await run('fx.watchText()')).includes('The show is over.'));
    await eq('fx.writes().length', 0, 'the view changes nothing');
    assert.deepEqual(await run('[...new Set(fx.requests.filter(r=>r.path.startsWith("/pi/")).map(r=>r.method))]'), ['GET'], 'only reads');
    assert.ok(!/add|tell jarvis/i.test(await run('[...document.querySelectorAll(".jv-proactive-editor:not([hidden]) button")].map(b=>b.textContent).join(" ")')), 'no control that feeds Jarvis a watch');
    // What the iPhone changes shows after the window returns, with one read per panel.
    await run('fx.phone.watches("a",{paused:true,pictureUnavailable:true,derived:[],standing:[],stopped:[]})');
    mark = await run('fx.mark()'); await run('fx.foreground()');
    await until('/is paused/.test(fx.watchNotices()||"")', 'paused after the foreground');
    await quiet(400);
    await eq('fx.readsSince(' + mark + ',"/pi/watches")', 1, 'one read of the watches'); await eq('fx.readsSince(' + mark + ',"/pi/brain")', 0, 'the Overview is not on screen, so its result is not read');
    await eq('/could not be read\\. What is shown may be incomplete/.test(fx.watchNotices())', true, 'an unreadable picture is incomplete');
    await eq('/Nothing watched yet/.test(fx.body())', false, 'an incomplete picture is never "nothing"');
    await run('fx.phone.watches("a",{paused:false,pictureUnavailable:false,prioritiesUnavailable:true})'); await run('fx.foreground()');
    await until('/Nothing watched yet/.test(fx.body())', 'a complete empty picture says so');
    await eq('fx.watchNotices()', 'Coverage of your priorities could not be read.', 'priorities unavailable says nothing about coverage');
    // A server without the route, one that refuses, and one that fails.
    await run('fx.worlds.a.watches=null'); await run('fx.foreground()');
    await until('/Watches is not on this server yet/.test(fx.body())', 'an older server');
    await run('(()=>{fx.worlds.a.watches=' + J(await server('b', 'w.watches')) + ';fx.knobs.refuse["/pi/watches"]=403})()'); await run('fx.foreground()');
    await until('/cannot read watches/.test(fx.body())', 'forbidden');
    await run('fx.knobs.refuse["/pi/watches"]=503'); await run('fx.foreground()');
    await until('/Watches could not be read just now/.test(fx.body())', 'a refusal that is not a missing route');
    await run('fx.knobs.refuse={}'); await run('fx.press("Refresh")');
    await until('/Flight to Oslo/.test(fx.watchText()||"")', 'recovers on Refresh');
    await eq('fx.writes().length', 0); await eq('fx.knobs.unknown', []);
    pass('19. the Watches view is separate from X watches, read-only, lists derived, standing and stopped watches with coverage and last told, counts unknown apart from uncovered, never calls an unreadable picture empty and follows the iPhone\'s data');

    // 20. Why the last check was quiet: the brain's own diagnostic, delivered only when confirmed.
    await start({}, null);
    await until('/Quiet on purpose/.test(fx.diagnostic()||"")', 'the diagnostic');
    text = await run('fx.diagnostic()');
    for (const part of ['Last result', 'Quiet on purpose', 'Why', 'Nothing new was worth sending.', 'Last good check', 'Missing sources calendar', 'Stale sources mail', 'Turned off news', 'Urgent bypass'])
        assert.ok(text.includes(part), 'the last result shows "' + part + '": ' + text);
    assert.ok(!/Failed sources/.test(text), 'a healthy group is not listed'); assert.ok(zone.test(text), 'times carry their zone');
    assert.ok(!/Delivered/.test(text), 'a quiet check is not a delivery');
    const states = [[{ status: 'delivered', deliveryConfirmed: false }, 'Not confirmed as delivered'], [{ status: 'delivered', deliveryConfirmed: true }, 'Delivered'], [{ status: 'delayed' }, 'Delayed'],
        [{ status: 'blocked' }, 'Blocked'], [{ status: 'failed' }, 'Failed to deliver'], [{ status: 'surprising' }, 'Unknown']];
    for (const [patch, label] of states) {
        await run('fx.phone.brain("a",' + J({ deliveryConfirmed: false, ...patch }) + ')');
        mark = await run('fx.mark()'); await run('fx.foreground()');
        await until('fx.diagnostic().includes(' + J('Last result ' + label) + ')', 'shows ' + label);
        await quiet(300);
        await eq('fx.readsSince(' + mark + ',"/pi/brain")', 1, 'one read of the last result for ' + label);
    }
    await run('fx.phone.brain("a",{status:"failed",summary:null,reason:"failed_delivery",sourceHealth:{missing:[],stale:[],failed:["mail"],disabled:[]},lastUrgentSpacingBypass:null,lastSuccessfulCheckAt:null})'); await run('fx.foreground()');
    await until('/Failed sources mail/.test(fx.diagnostic()||"")'); text = await run('fx.diagnostic()');
    assert.ok(text.includes('Why failed delivery'), 'a reason code is read as words'); assert.ok(!/Urgent bypass|Last good check/.test(text), 'a time the server did not give is not shown');
    // An older server shows nothing; a server that fails says so, and the rest of the page works.
    await run('fx.worlds.a.brain={}'); await run('fx.foreground()');
    await until('fx.diagnostic()===null', 'a server without the diagnostic shows no result');
    await eq('fx.has("Check now")', true);
    await run('fx.worlds.a.brain=null'); await run('fx.foreground()'); await quiet(300);
    await eq('fx.diagnostic()', null, 'a missing route shows nothing');
    await run('fx.knobs.refuse["/pi/brain"]=503'); await run('fx.foreground()');
    await until('/last check result could not be read/.test(fx.body())', 'a failing read says so'); await eq('fx.has("Check now")', true);
    await run('(()=>{fx.knobs.refuse={};fx.worlds.a.brain=' + J(await server('b', 'w.brain')) + '})()'); await run('fx.press("Retry")');
    await until('fx.diagnostic()!==null', 'recovers on Retry');
    await eq('fx.writes().length', 0); await eq('fx.knobs.unknown', []);
    pass('20. the last check result: delivered only with confirmation, quiet, delayed, blocked and failed, summary or reason, last good check, missing, stale, failed and turned-off sources and the last urgent bypass; an older server shows nothing');

    // 21. The next check shows in this device's own time with its zone; the configured times stay in the schedule's zone and are saved without one.
    await start({}, null);
    await until('fx.nextCheck()!==null', 'next check');
    assert.ok(zone.test(await run('fx.nextCheck()')), 'the next check carries the zone it is shown in: ' + await run('fx.nextCheck()'));
    await run('fx.page("Preferences")'); await until('fx.value("Morning briefing time")!==null');
    assert.ok(/Copenhagen/.test(await run('fx.body()')), 'the schedule says which zone it is in');
    await eq('fx.value("Morning briefing time")', '07:00', 'the configured time is shown as saved, not converted');
    pass('21. next check in device-local time with its zone; configured times stay in the schedule zone, unconverted');

    // 22. Both views and the diagnostic hold from 320 px up in both themes.
    await start({}, null);
    await until('/Quiet on purpose/.test(fx.diagnostic()||"")');
    for (const theme of ['dark', 'light']) {
        await run('fx.theme(' + J(theme) + ')'); await run('fx.page("Overview")');
        for (const width of [320, 1000]) {
            await run('fx.resize(' + width + ')'); await window.setContentSize(Math.max(width, 320), 900); await sleep(300);
            assert.deepEqual(await run('fx.cut()'), [], 'a control is cut off at ' + width + ' ' + theme + ' on Overview'); await shot('diagnostic-' + theme + '-' + width);
        }
        await run('fx.page("Watches")'); await until('/Flight to Oslo/.test(fx.watchText()||"")');
        for (const width of [320, 1000]) {
            await run('fx.resize(' + width + ')'); await window.setContentSize(Math.max(width, 320), 900); await sleep(300);
            assert.deepEqual(await run('fx.cut()'), [], 'a control is cut off at ' + width + ' ' + theme + ' in Watches');
            assert.equal((await run('fx.overflow()')).page, false, 'the page scrolls sideways at ' + width); await shot('watches-' + theme + '-' + width);
        }
    }
    await run('fx.resize(1000)'); await window.setContentSize(1000, 900);
    pass('22. the Watches view and the last check result hold from 320 px up in both themes');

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
