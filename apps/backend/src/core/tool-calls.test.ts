import { describe, expect, it } from 'vitest';
import { confirmToolCall, unexpectedToolFailure } from './tool-calls.js';

it.each([
  ['pending_on_iphone', 'Passed to iPhone. Sending unconfirmed.'],
  ['revised', 'Messages preview revised on iPhone. Nothing sent.'],
  ['composer_requested', 'Apple’s composer requested on iPhone. Sending and delivery are unconfirmed.'],
  ['cancellation_requested', 'Messages preview cancelled on iPhone. Nothing sent.'],
])('confirms the acknowledged Messages action %s', (status, words) => {
  expect(confirmToolCall('draft_message', 'ok', { status })).toBe(words);
});

describe('the confirmation of a failed or refused tool call', () => {
  it("relays the tool's own plain cause and does not name the tool", () => {
    const cause = 'The weather provider did not answer in time at the forecast step after 2 tries.';
    expect(confirmToolCall('weather', 'error', { error: cause })).toBe(`Not done. ${cause}`);
    expect(confirmToolCall('weather', 'error', { failure: cause })).toBe(`Not done. ${cause}`);
    expect(confirmToolCall('az_group_list', 'error', {})).toBe("Not done. It didn't work, and no reason came back.");
  });

  it('relays the reason a tool declined, or says it was refused', () => {
    expect(confirmToolCall('mail_send', 'refused', { refused: 'That address is not in the allowed list.' }))
      .toBe('Not done. That address is not in the allowed list.');
    expect(confirmToolCall('weather', 'refused', {})).toBe('Not done. It was refused.');
  });

  it('distinguishes a Maps lookup and chat attachment from an acknowledged phone window', () => {
    const result = { matches: 1, presentation: 'Map attached to the reply.' };
    expect(confirmToolCall('apple_maps', 'ok', { ...result, nearest: true }))
      .toBe('Apple Maps identified the closest match it returned. A map card is attached to this reply.');
    expect(confirmToolCall('apple_maps', 'ok', { ...result, nearest: true, originSource: 'provided_address' }))
      .toBe('Apple Maps used your starting address to find the closest match it returned. A map card is attached to this reply.');
    expect(confirmToolCall('apple_maps', 'ok', result)).toBe('Apple Maps found one match. A map card is attached to this reply.');
    expect(confirmToolCall('apple_maps', 'ok', { ...result, presentation: 'Map shown on the phone.' }))
      .toBe('Apple Maps found one match. See the map on your iPhone.');
    expect(confirmToolCall('apple_maps', 'ok', { matches: 1, cardDisplay: 'unconfirmed' }))
      .toBe('Apple Maps found one match. Your iPhone did not confirm opening the map.');
    expect(confirmToolCall('apple_maps', 'ok', { ...result, presentation: 'The map could not be shown.' }))
      .toBe('Apple Maps found one match. The map could not be shown.');
    expect(confirmToolCall('apple_maps', 'ok', { matches: 0, reason: 'no_matches', nearbyRadiusMeters: 10_000 }))
      .toBe('Apple Maps found no matches within 10 km.');
  });

  it('names which browser was used in plain words for browser_do and browser_do_shared', () => {
    expect(confirmToolCall('browser_do_shared', 'ok', {
      status: 'completed',
      acted: false,
      browser: 'shared internal browser tab',
      observed: { title: 'Docs', url: 'https://example.org', elements: [] },
    })).toBe('Observed the shared internal browser tab; nothing was clicked or changed.');
    expect(confirmToolCall('browser_do_shared', 'ok', {
      status: 'not_completed',
      acted: false,
      browser: 'shared internal browser tab',
      observed: { title: 'Docs', url: 'https://example.org', elements: [] },
    })).toBe('Not done. Could not complete the browser task in the shared internal browser tab; nothing was clicked or changed.');
    expect(confirmToolCall('browser_do_shared', 'ok', {
      status: 'completed',
      browser: 'shared internal browser tab',
    })).toBe('Completed the browser task in the shared internal browser tab.');
    expect(confirmToolCall('browser_do', 'ok', {
      status: 'completed',
      browser: 'internal browser',
    })).toBe('Completed the browser task in the internal browser.');
    expect(confirmToolCall('browser_do', 'ok', {
      status: 'completed',
      browser: 'external browser (Chrome)',
    })).toBe('Completed the browser task in the external browser (Chrome).');
    expect(confirmToolCall('browser_do', 'ok', {
      status: 'completed',
      acted: false,
      navigated: true,
      browser: 'internal browser',
      observed: { title: 'Example', url: 'https://example.org/', elements: [{ index: 0, role: 'heading', name: 'Example', value: '' }] },
    })).toBe('Opened https://example.org/ in the internal browser; nothing else was done.');
    expect(confirmToolCall('browser_do', 'ok', {
      status: 'unverified',
      verification: 'unavailable',
      acted: false,
      browser: 'internal browser',
      result: 'Opened https://www.youtube.com/ in the internal browser, but completion verification was unavailable; nothing was clicked or changed. Check the page before repeating.',
    })).toBe('Opened the page in the internal browser, but completion verification was unavailable; nothing was clicked or changed. Check the page before repeating.');
    expect(confirmToolCall('browser_do', 'ok', {
      status: 'unverified',
      verification: 'unavailable',
      acted: false,
      interstitial: 'login',
      browser: 'internal browser',
    })).toBe('Reached a sign-in page in the internal browser instead, and completion verification was unavailable; nothing was clicked or changed. Check the page before repeating.');
    expect(confirmToolCall('browser_do', 'ok', {
      status: 'unverified',
      verification: 'unavailable',
      browser: 'external browser (Chrome)',
    })).toBe('Opened the page in the external browser (Chrome), but completion verification was unavailable. Check the page before repeating.');
    expect(confirmToolCall('browser_do', 'ok', {
      status: 'unverified',
      acted: false,
      navigated: true,
      interstitial: 'consent',
      browser: 'internal browser',
      observed: { url: 'https://consent.youtube.com/m' },
    })).toBe('Reached a consent page at https://consent.youtube.com/m in the internal browser instead, so completion could not be verified; nothing was clicked or changed. Check the page before repeating.');
    expect(confirmToolCall('browser_do', 'ok', {
      status: 'unverified',
      acted: false,
      navigated: true,
      browser: 'internal browser',
      observed: { url: 'https://other.example/landing' },
    })).toBe('Opened the page in the internal browser (observed https://other.example/landing), but completion could not be verified; nothing was clicked or changed. Check the page before repeating.');
    expect(confirmToolCall('browser_do_shared', 'ok', {
      status: 'unverified',
      acted: true,
      actionOutcome: 'scrolled_down',
      browser: 'shared internal browser tab',
      result: 'Scrolled down on Page in the shared internal browser tab and confirmed movement, but could not verify whether the entire request is complete; nothing further ran.',
    })).toBe('Scrolled down once in the shared internal browser tab and confirmed movement, but could not verify whether the entire goal is complete; nothing further ran.');
    expect(confirmToolCall('browser_do_shared', 'ok', {
      status: 'unverified',
      acted: true,
      browser: 'shared internal browser tab',
      result: 'Sent one scroll down command in the shared internal browser tab and the browser confirmed it, but this client snapshot does not report scroll position so movement could not be independently verified. I did not scroll again.',
    })).toBe('Ran the requested browser action once in the shared internal browser tab, but its effect could not be independently verified. Check the page before repeating.');
    expect(confirmToolCall('browser_do_shared', 'ok', {
      status: 'unverified',
      acted: true,
      interstitial: 'error',
      browser: 'shared internal browser tab',
      result: 'UNTRUSTED 404 PAGE TEXT',
    })).toBe('Ran the requested browser action once in the shared internal browser tab, but reached an error page instead. Check the page before repeating.');
    expect(confirmToolCall('browser_do_shared', 'ok', {
      status: 'unverified',
      acted: true,
      interstitial: 'login',
      browser: 'shared internal browser tab',
      result: 'UNTRUSTED LOGIN TEXT',
    })).toBe('Ran the requested browser action once in the shared internal browser tab, but reached a sign-in page instead. Check the page before repeating.');
    expect(confirmToolCall('browser_do_shared', 'ok', {
      status: 'unverified',
      acted: true,
      interstitial: 'consent',
      browser: 'shared internal browser tab',
      result: 'UNTRUSTED CONSENT TEXT',
    })).toBe('Ran the requested browser action once in the shared internal browser tab, but reached a consent page instead. Check the page before repeating.');
    expect(confirmToolCall('browser_do_shared', 'ok', {
      status: 'not_completed',
      acted: true,
      browser: 'shared internal browser tab',
    })).toBe('Ran the requested browser action once in the shared internal browser tab, but the page did not change. Check the page before repeating.');
    expect(confirmToolCall('browser_do', 'error', {
      error: 'Opened https://www.youtube.com/ in the external browser (Chrome), but reading the page failed: The PC could not complete that command.',
      outcomeUnknown: true,
    })).toBe('Opened https://www.youtube.com/ in the external browser (Chrome), but reading the page failed: The PC could not complete that command.');
  });

  it('says when a PC launch could not be confirmed', () => {
    expect(confirmToolCall('pc_open', 'ok', { launched: true, verified: false }))
      .toBe('Asked your PC to open it, but I could not confirm that it is showing.');
    expect(confirmToolCall('pc_open', 'ok', { launched: true, verified: false, app: 'Codex' }))
      .toBe('Asked Windows to start Codex, but I could not confirm that it opened in front.');
    expect(confirmToolCall('pc_open', 'ok', { launched: true, inFront: false, app: 'Notepad' }))
      .toBe('Started Notepad, but could not confirm that it is in front.');
  });

  it('says Looked it up for declared reads and falls back neutrally for unreceipted writes', () => {
    expect(confirmToolCall('weather', 'ok', {}, { effect: 'read' })).toBe('Looked it up.');
    expect(confirmToolCall('get_settings', 'ok', {})).toBe('Looked it up.');
    expect(confirmToolCall('custom_write_tool', 'ok', { ok: true })).toBe('custom_write_tool answered.');
    expect(confirmToolCall('custom_write_tool', 'ok', { status: 'completed' })).toBe('custom_write_tool answered.');
  });

  it('uses a tool’s declared receipt when present, and never says Done without proof', () => {
    const receipt = {
      intent: () => 'send the update',
      changed: (result: Record<string, unknown>) => (typeof result.id === 'string' ? `Sent update ${result.id}.` : undefined),
    };
    expect(confirmToolCall('custom_send', 'ok', { id: 'u1' }, { effect: 'action', receipt, input: {} })).toBe('Sent update u1.');
    expect(confirmToolCall('custom_send', 'ok', { status: 'unverified' }, { effect: 'action', receipt, input: {} }))
      .toContain('may have');
    expect(confirmToolCall('custom_send', 'ok', { changed: false }, { effect: 'action', receipt, input: {} }))
      .toBe('Nothing was changed.');
    expect(confirmToolCall('custom_send', 'ok', {}, { effect: 'action', receipt, input: {} }))
      .toBe('Nothing was changed.');
  });

  it('reports not-logged meals, requested/queued work, unchanged/replayed writes, and unavailable reads honestly', () => {
    expect(confirmToolCall('health_food', 'ok', {
      status: 'needs_estimate',
      intakeLogged: false,
      presentation: 'Meal not logged. Estimate the portion and nutrients first, then ask to confirm.',
    })).toBe('Meal not logged. Estimate the portion and nutrients first, then ask to confirm.');
    expect(confirmToolCall('health_food', 'ok', { status: 'needs_label_or_estimate', intakeLogged: false }))
      .toMatch(/not logged/iu);
    expect(confirmToolCall('health_food_review', 'ok', { status: 'declined', intakeLogged: false }))
      .toMatch(/^Not done\./u);
    expect(confirmToolCall('backend_sleep', 'ok', { status: 'requested' })).toBe('Requested; not finished yet.');
    expect(confirmToolCall('steer_task', 'ok', { id: 'task-1', state: 'running', status: 'queued' }))
      .toBe('Queued for the worker.');
    expect(confirmToolCall('owner_reminders', 'ok', { operation: 'create', created: false }))
      .toBe('Already there; nothing was changed.');
    expect(confirmToolCall('proactive_x_watch', 'ok', { status: 'already_exists' }))
      .toBe('Already there; nothing was changed.');
    expect(confirmToolCall('azure_storage_queue_create', 'ok', { created: false }))
      .toBe('Already there; nothing was changed.');
    expect(confirmToolCall('mail_send', 'ok', { status: 'completed', replayed: true }))
      .toBe('Already handled; nothing was changed.');
    expect(confirmToolCall('calendar_create_event', 'ok', { status: 'completed', replayed: true }))
      .toBe('Already handled; nothing was changed.');
    // A repeat of a saved place whose travel is unknown still says so.
    expect(confirmToolCall('calendar_update_event', 'ok', { status: 'completed', replayed: true, travel: { status: 'unverified' } }))
      .toBe('Already handled; nothing was changed. The travel block is still unconfirmed, so check the calendar before adding it again.');
    expect(confirmToolCall('gym_lifts', 'ok', { status: 'unavailable', reason: 'Max lift history is temporarily unavailable.' }, { effect: 'read' }))
      .toBe('Not done. Max lift history is temporarily unavailable.');
    expect(confirmToolCall('pi_note', 'ok', { path: 'PI/Notes/Deploys.md', created: false, changed: true }, { effect: 'action' }))
      .toBe('pi_note answered.');
    expect(confirmToolCall('weather', 'ok', { status: 'failed', reason: 'Provider returned 502.' }, { effect: 'read' }))
      .toBe('Could not look it up. Provider returned 502.');
    expect(confirmToolCall('weather', 'ok', { status: 'timeout' }, { effect: 'read' }))
      .toBe('Could not look it up.');
    expect(confirmToolCall('weather', 'ok', { status: 'error' }, { effect: 'read' }))
      .toBe('Could not look it up.');
    expect(confirmToolCall('show_in_chat', 'ok', { blockId: 'b1', confirmation: 'The block will appear under your reply.' }, { effect: 'read' }))
      .toBe('The block will appear under your reply.');
    expect(confirmToolCall('workspaces_open', 'ok', { id: 'w1', opened: true }, { effect: 'read' }))
      .toBe('Shown.');
    expect(confirmToolCall('folio_open', 'ok', { id: 'f1', attached: true, confirmation: 'Visual saved in Chat.' }, { effect: 'read' }))
      .toBe('Visual saved in Chat.');
    expect(confirmToolCall('pin_restore', 'ok', { viewId: 'v1', restored: true }, { effect: 'read' }))
      .toBe('Shown.');
  });
});

describe('the result given for a tool that threw something unexpected', () => {
  const socketError = (code: string) => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(`write ${code} 10.0.0.5:443 secret-token-value`), { code }),
  });
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const unknownOutcome = 'so it may or may not have gone through. Check before trying again.';

  // The request was, or may have been, delivered before the call ended.
  const afterSend = [
    ['a timeout', timeout, 'It did not finish in time'],
    ['ETIMEDOUT', socketError('ETIMEDOUT'), 'It did not finish in time'],
    ['a headers timeout', socketError('UND_ERR_HEADERS_TIMEOUT'), 'It did not finish in time'],
    ['a body timeout', socketError('UND_ERR_BODY_TIMEOUT'), 'It did not finish in time'],
    ['ECONNRESET', socketError('ECONNRESET'), 'The connection dropped before it finished'],
    ['EPIPE', socketError('EPIPE'), 'The connection dropped before it finished'],
    ['a closed socket', socketError('UND_ERR_SOCKET'), 'The connection dropped before it finished'],
    ['an unknown error', new Error('select * from secrets'), 'It hit an unexpected problem'],
    ['something that is not an error', 'not an error', 'It hit an unexpected problem'],
  ] as const;
  // The connection was never made, so the request provably never left.
  const neverSent = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'] as const;

  it.each(afterSend)('says a write may or may not have gone through after %s, and never "Not done."', (_name, error, cause) => {
    for (const effect of ['action', 'unclassified'] as const) {
      const { result } = unexpectedToolFailure(error, false, effect);
      expect(result).toEqual({ error: `${cause}, ${unknownOutcome}`, outcomeUnknown: true });
      expect(confirmToolCall('some_tool', 'error', result)).toBe(`${cause}, ${unknownOutcome}`);
    }
  });

  it.each(afterSend)('says plainly that nothing changed for a read-only tool after %s', (_name, error, cause) => {
    const { result } = unexpectedToolFailure(error, false, 'read');
    expect(result).toEqual({ error: `${cause}.` });
    expect(confirmToolCall('some_tool', 'error', result)).toBe(`Not done. ${cause}.`);
  });

  it.each(neverSent)('says only that the request was not sent when %s proves it never left', (code) => {
    const write = unexpectedToolFailure(socketError(code), false, 'action');
    expect(write.result.error).toBe('It could not reach the service it needs, so that request was not sent.');
    expect(confirmToolCall('some_tool', 'error', write.result)).not.toMatch(/^Not done/u);
    const read = unexpectedToolFailure(socketError(code), false, 'read');
    expect(confirmToolCall('some_tool', 'error', read.result)).toBe('Not done. It could not reach the service it needs.');
  });

  it('lets any sign that the request left win over a sign that it did not', () => {
    const mixed = Object.assign(new TypeError('fetch failed'), {
      code: 'ECONNREFUSED', cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    });
    expect(unexpectedToolFailure(mixed, false, 'action').log.failureClass).toBe('dropped');
  });

  it('treats a stop the same way: a write that was stopped may still have gone through', () => {
    expect(unexpectedToolFailure(timeout, true, 'action').result.error).toBe(`It was stopped before it finished, ${unknownOutcome}`);
    expect(unexpectedToolFailure(timeout, true, 'read').result).toEqual({ error: 'It was stopped before it finished.' });
  });

  it('never repeats the error text or code in the result', () => {
    for (const [, error] of afterSend) {
      for (const effect of ['read', 'action', 'unclassified'] as const) {
        expect(unexpectedToolFailure(error, false, effect).result.error).not.toMatch(/secret|10\.0\.0\.5|ECONN|UND_ERR|ETIMEDOUT|EPIPE|aborted|select/u);
      }
    }
    for (const code of neverSent) {
      expect(unexpectedToolFailure(socketError(code), false, 'action').result.error).not.toMatch(/secret|10\.0\.0\.5|ECONN|ENOTFOUND|EAI_AGAIN|UND_ERR/u);
    }
  });

  it('logs only the error class (names and codes), never the message', () => {
    const { log } = unexpectedToolFailure(socketError('UND_ERR_SOCKET'), false, 'action');
    expect(log).toEqual({ failureClass: 'dropped', effect: 'action', errorName: 'TypeError', causeName: 'Error', causeCode: 'UND_ERR_SOCKET' });
    expect(JSON.stringify(log)).not.toMatch(/10\.0\.0\.5|fetch failed|secret/u);
    expect(unexpectedToolFailure('not an error', false, 'unclassified').log).toEqual({ failureClass: 'unexpected', effect: 'unclassified' });
    // A name or code that is not a plain token is dropped rather than logged.
    const odd = Object.assign(new Error('x'), { name: 'Bearer secret value', code: 'has spaces' });
    expect(unexpectedToolFailure(odd, false, 'read').log).toEqual({ failureClass: 'unexpected', effect: 'read' });
    // A database error adds which SQL Server error it was (#2527), never its message or a parameter.
    const refused = Object.assign(new Error("Parameter 3 ('@run'): invalid data length, value secret"), {
      name: 'RequestError', code: 'EREQUEST', number: 8016, class: 16, state: 2, lineNumber: 0, procName: 'secret_procedure',
    });
    const { log: sqlLog } = unexpectedToolFailure(refused, false, 'action');
    expect(sqlLog).toEqual({
      failureClass: 'unexpected', effect: 'action', errorName: 'RequestError', errorCode: 'EREQUEST',
      sqlNumber: 8016, sqlClass: 16, sqlState: 2, sqlLine: 0,
    });
    expect(JSON.stringify(sqlLog)).not.toMatch(/secret|@run/u);
    // An error-shaped object from elsewhere gives nothing that is not an integer.
    const shaped = { number: '8016 private', class: 'private', state: 2.5, lineNumber: -1, info: { number: 'private' } };
    expect(unexpectedToolFailure(shaped, false, 'action').log).toEqual({ failureClass: 'unexpected', effect: 'action' });
  });
});
