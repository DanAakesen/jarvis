import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  createBrowserAgent, createFoundryBrowserTextModel, createJevBrowserPlanner,
  detectBrowserInterstitial, isNavigationOnlyGoal, navigationMatchesSnapshot,
  type BrowserJevPlanner, type BrowserSnapshot, type BrowserTextModel,
} from './browser-agent.js';
import { ToolRefusal } from './tool-registry.js';

const live = () => new AbortController().signal;
const snapshot = { tabId: 'tab_1', snapshotId: '2ed79a11-b638-5283-84d6-a362ee8fc50f', title: 'Wikipedia', url: 'https://en.wikipedia.org/', elements: [] } as BrowserSnapshot;

async function refusal(promise: Promise<unknown>): Promise<ToolRefusal> {
  try { await promise; } catch (error) { if (error instanceof ToolRefusal) return error; throw error; }
  throw new Error('The call was not refused');
}

describe('the browser planner refuses a goal that mentions a password or a card, and says which word it found', () => {
  const planner = createJevBrowserPlanner(async () => undefined);
  const decide = (goal: string) => planner.decide({ goal, step: 1, previousActions: [], snapshot }, live());

  it('names the word', async () => {
    expect((await refusal(decide('Search Wikipedia for a memory card for my camera and click Search'))).message).toBe(
      'The goal mentions "card", and I do not work with passwords, payment cards or one-time codes, so I stopped before acting on the page.',
    );
    expect((await refusal(decide('Open the password manager'))).message).toContain('"password"');
  });

  it('still gives no decision for an empty goal or when no decision provider is available', async () => {
    await expect(decide('   ')).resolves.toBeNull();
    await expect(decide('Click the Search button')).resolves.toBeNull();
  });
});

describe('a browser task that cannot start says why and what to do', () => {
  const owner = '11111111-2222-4333-8444-555555555555';
  const idle: BrowserJevPlanner = { decide: async () => null };
  const text: BrowserTextModel = { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) };

  function run(tools: Record<string, unknown>, input: { goal: string; url?: string }) {
    const request = {
      log: { info: () => undefined }, agentPrincipal: null, principal: { objectId: owner },
      server: { ownerObjectId: owner, workspaceCommands: {}, jarvisTools: { get: (name: string) => ({ execute: async () => tools[name] }) } },
    } as unknown as FastifyRequest;
    return createBrowserAgent(idle, text).runTask(input, request, live());
  }

  it('the page opened but the Chrome extension is not connected: a refusal, not something that reads like a success', async () => {
    const error = await refusal(run(
      { pc_open: { opened: true, note: 'Opened in Chrome directly because the Jarvis Chrome extension isn\'t connected.' } },
      { goal: 'Click the Search button', url: 'https://en.wikipedia.org/wiki/Main_Page' },
    ));
    expect(error.message).toBe('The page was opened, but the Jarvis Chrome extension is not connected, so I cannot read or control it.');
  });

  it('Chrome has no single focused tab: it says how to choose one', async () => {
    const tabs = ['tab_1', 'tab_2'].map((id) => ({ id, title: `Page ${id}`, url: `https://example.com/${id}`, focused: false }));
    const error = await refusal(run({ pc_browser_tabs: { tabs, nextOffset: null } }, { goal: 'Click the Search button' }));
    expect(error.message).toBe(
      'The external browser (Chrome) has no single focused tab, so I cannot tell which one to use. Give the url to open, or the tabId of a tab listed by pc_browser_tabs.',
    );
  });
});

describe('an open the browser acknowledged is kept when the first read or decision then fails', () => {
  const owner = '11111111-2222-4333-8444-555555555555';
  const idle: BrowserJevPlanner = { decide: async () => null };
  const text: BrowserTextModel = { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' }) };
  const url = 'https://example.org/';
  const tab = { id: 'tab_1', title: 'Example', url, focused: true };

  function run(snapshotResult: unknown, goal: string) {
    const warnings: unknown[] = [];
    const tools: Record<string, unknown> = {
      pc_open: { opened: true }, pc_browser_tabs: { tabs: [tab], nextOffset: null }, pc_browser_snapshot: snapshotResult,
    };
    const request = {
      log: { info: () => undefined, warn: (fields: unknown) => warnings.push(fields) }, agentPrincipal: null, principal: { objectId: owner },
      server: { ownerObjectId: owner, workspaceCommands: { execute: async () => undefined }, jarvisTools: { get: (name: string) => ({ execute: async () => tools[name] }) } },
    } as unknown as FastifyRequest;
    return { warnings, result: createBrowserAgent(idle, text).runTask({ goal, url }, request, live()) };
  }

  it('the first page read fails: opened, unverified, nothing clicked, with a content-free reason', async () => {
    const { result, warnings } = run({ broken: true }, 'Open example.org');
    await expect(result).resolves.toMatchObject({
      status: 'unverified', verification: 'unavailable', acted: false, navigated: true, tabId: 'tab_1',
      result: expect.stringMatching(/^Opened https:\/\/example\.org\/ .*reading the page failed.*nothing was clicked or changed\. Check the page before repeating\.$/u),
    });
    expect(warnings).toContainEqual({ reason: 'first_read_failed', surface: 'chrome' });
  });

  it('Decision gives no next step after the open: still opened, never reported as refused, and the rest is said to be undone', async () => {
    const page = { ...snapshot, tabId: 'tab_1', url, title: 'Example', elements: [] };
    const { result, warnings } = run(page, 'Open example.org and click Docs');
    await expect(result).resolves.toMatchObject({
      status: 'unverified', acted: false, navigated: true,
      result: expect.stringContaining('the next step could not be decided, so the page was not checked; nothing was clicked or changed. The rest of the request was not done.'),
    });
    expect(warnings).toContainEqual({ reason: 'decision_unavailable', surface: 'chrome' });
  });
});

describe('createFoundryBrowserTextModel returns three-state verification and uses max_completion_tokens', () => {
  const endpoint = 'https://example.services.ai.azure.com/api/projects/demo';
  const auth = async () => 'fake-token';
  const input = { goal: 'Click Continue', snapshot, model: 'gpt-6.1-terra' };

  it('sends max_completion_tokens (never max_tokens) and parses complete vs not_complete', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const complete = bodies.length === 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ complete }) } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const model = createFoundryBrowserTextModel(endpoint, auth, fetchImpl);
    await expect(model.verifyCompletion(input, live())).resolves.toEqual({ status: 'complete' });
    await expect(model.verifyCompletion(input, live())).resolves.toEqual({ status: 'not_complete' });
    expect(bodies[0]).toMatchObject({ model: 'gpt-6.1-terra', max_completion_tokens: 500 });
    expect(bodies[0]).not.toHaveProperty('max_tokens');
  });

  it('returns unavailable with structured diagnostics instead of false on provider, auth, timeout, and malformed-output failures', async () => {
    const cases: Array<[string, () => Promise<unknown>, Record<string, unknown>]> = [
      ['auth_unavailable', () => createFoundryBrowserTextModel(endpoint, async () => { throw new Error('token failed'); }, vi.fn() as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'auth_unavailable', errorClass: 'Error' }],
      ['http_400', () => createFoundryBrowserTextModel(endpoint, auth, (async () => new Response('{"error":"bad"}', { status: 400, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'http_error', statusCode: 400 }],
      ['http_429', () => createFoundryBrowserTextModel(endpoint, auth, (async () => new Response('rate limited', { status: 429 })) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'http_error', statusCode: 429 }],
      ['invalid_json', () => createFoundryBrowserTextModel(endpoint, auth, (async () => new Response(JSON.stringify({ choices: [{ message: { content: 'not json' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'invalid_json' }],
      ['invalid_shape', () => createFoundryBrowserTextModel(endpoint, auth, (async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"done":true}' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'invalid_shape' }],
      ['empty_response', () => createFoundryBrowserTextModel(endpoint, auth, (async () => new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'empty_response' }],
      ['timeout', () => createFoundryBrowserTextModel(endpoint, auth, (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as unknown as typeof fetch).verifyCompletion(input, live()),
        { status: 'unavailable', reason: 'timeout', errorClass: 'DOMException' }],
    ];
    for (const [, runCase, expected] of cases) {
      await expect(runCase()).resolves.toMatchObject(expected);
    }
  });
});

describe('navigation-only goal allowlist, URL matching, and interstitial detection stay conservative', () => {
  it('accepts only open/go-to/visit + single URL or domain (+ optional generic noun) and rejects purpose clauses and Danish verb forms', () => {
    expect(isNavigationOnlyGoal('Open example.org')).toBe(true);
    expect(isNavigationOnlyGoal('Go to https://www.youtube.com/')).toBe(true);
    expect(isNavigationOnlyGoal('Visit dr.dk site')).toBe(true);
    expect(isNavigationOnlyGoal('Åbn børsen.dk siden')).toBe(true);
    expect(isNavigationOnlyGoal('Gå til example.dk.')).toBe(true);

    // Purpose clauses (English and Danish) and Danish verb forms must go to the planner.
    expect(isNavigationOnlyGoal('Go to example.org to pay my bill')).toBe(false);
    expect(isNavigationOnlyGoal('Open example.org to purchase a charger')).toBe(false);
    expect(isNavigationOnlyGoal('Gå til example.dk for at betale regningen')).toBe(false);
    expect(isNavigationOnlyGoal('Åbn shop.dk for at købe mælk')).toBe(false);
    expect(isNavigationOnlyGoal('Åbn shop.dk købe')).toBe(false);

    expect(isNavigationOnlyGoal('Open YouTube')).toBe(false);
    expect(isNavigationOnlyGoal('Open example.org and click Buy')).toBe(false);
    expect(isNavigationOnlyGoal('Open example.org?')).toBe(false);
    expect(isNavigationOnlyGoal('Open "example.org"')).toBe(false);
    expect(isNavigationOnlyGoal('Open https://example.org/password')).toBe(false);
    expect(isNavigationOnlyGoal('Click Continue')).toBe(false);
  });

  it('matches same-host navigation with exact non-root paths and detects login, consent, and error interstitials', () => {
    expect(navigationMatchesSnapshot('https://youtube.com', 'https://www.youtube.com/')).toBe(true);
    expect(navigationMatchesSnapshot('https://example.org/docs', 'https://example.org/docs/?tab=1')).toBe(true);
    expect(navigationMatchesSnapshot('https://example.org/search?q=jazz', 'https://example.org/search?q=jazz&sort=top')).toBe(true);

    expect(navigationMatchesSnapshot('https://youtube.com', 'https://accounts.google.com/signin')).toBe(false);
    expect(navigationMatchesSnapshot('https://example.org/docs', 'http://example.org/docs')).toBe(false);
    expect(navigationMatchesSnapshot('https://example.org/docs', 'https://example.org/docs/intro')).toBe(false);
    expect(navigationMatchesSnapshot('https://example.org/docs', 'https://example.org/login')).toBe(false);
    expect(navigationMatchesSnapshot('https://example.org/search?q=jazz', 'https://example.org/search?q=pop')).toBe(false);

    expect(detectBrowserInterstitial({
      url: 'https://www.youtube.com/',
      title: 'YouTube',
      elements: [{ index: 0, role: 'link', name: 'Sign in', value: '' }, { index: 1, role: 'heading', name: 'Trending', value: '' }],
    })).toBeUndefined();
    expect(detectBrowserInterstitial({
      url: 'https://example.org/login',
      title: 'Sign in - Example',
      elements: [{ index: 0, role: 'heading', name: 'Sign in', value: '' }],
    })).toBe('login');
    expect(detectBrowserInterstitial({
      url: 'https://example.org/',
      title: 'Before you continue',
      elements: [{ index: 0, role: 'button', name: 'Accept all', value: '' }],
    })).toBe('consent');
    expect(detectBrowserInterstitial({
      url: 'https://example.org/docs',
      title: 'Example',
      elements: [{ index: 0, role: 'heading', name: '404 Page Not Found', value: '' }],
    })).toBe('error');
  });
});
