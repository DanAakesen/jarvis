import { describe, expect, it } from 'vitest';
import { compileWatchInterests, compileXInterest } from './x-watch-interest.js';
import { defaultTiboResetWatch } from '@jarvis/contracts';
import { desiredWatchRules, matchWatchPost, personRule } from './x-watch-rules.js';

describe('X interest matching', () => {
  it('follows a person with one wordless rule, sends every post to PI review and keeps exclusions and the reset alert', () => {
    const first = { id: 'first', handle: 'example', interest: 'Foundry pricing but not hiring', enabled: true, delivery: 'push' as const };
    const second = { ...first, id: 'second', interest: 'Anything about the harness', delivery: 'inbox' as const };
    const reset = { ...defaultTiboResetWatch };
    const rules = desiredWatchRules({ watches: [first, second, reset] });
    expect([...rules.keys()]).toEqual([personRule('example'), expect.stringMatching(/^from:thsottiaux \(reset /u)]);
    expect(personRule('a23456789012345').length).toBeLessThanOrEqual(46);
    const post = { id: '112', text: 'Lunch was good today.', authorId: '44', createdAt: '2026-01-03T10:00:00Z' };
    expect(matchWatchPost(post, [rules.get(personRule('example'))!])).toMatchObject({
      semanticReviewCandidate: true, watchIds: ['first', 'second'], push: true, title: 'Post candidate for @example',
    });
    expect(matchWatchPost({ ...post, text: 'We are hiring.' }, [rules.get(personRule('example'))!])).toMatchObject({ watchIds: ['second'] });
    const resetPost = { ...post, authorId: '1953337039510003712', text: 'Global reset tomorrow around 4pm PST.' };
    expect(matchWatchPost(resetPost, [...rules.values()])).toMatchObject({ reset: true, watchIds: ['tibo-resets'] });
  });
  it('accepts a single subject in a multi-paragraph watch and combines overlapping subscriptions into one notice', () => {
    const watches = [
      { id: 'person', handle: 'example', interest: 'Foundry news, new models available and updates to the managed harness.\n\nInterviews with the lead designer', enabled: true, delivery: 'inbox' as const },
      { id: 'topic', handle: null, interest: 'Foundry news', enabled: true, delivery: 'push' as const },
    ];
    const rules = [...desiredWatchRules({ watches }).values()];
    const post = { id: '111', text: 'Foundry added mobile handoffs today.', authorId: '44', createdAt: '2026-01-03T10:00:00Z' };
    // An exact topic match takes precedence over a person candidate for the same post, as before.
    expect(matchWatchPost(post, rules)).toMatchObject({ watchIds: ['topic'], push: true });
    expect(matchWatchPost(post, rules)?.semanticReviewCandidate).toBeUndefined();
    expect(matchWatchPost({ ...post, text: 'The cafeteria is open.' }, [])).toBeNull();
    const excluded = compileWatchInterests('"red, green", Foundry but not pricing');
    expect(excluded).toHaveLength(2);
    expect(excluded.some(rule => rule.matches('Foundry pricing'))).toBe(false);
    expect(excluded.some(rule => rule.matches('red green'))).toBe(true);
  });
  it('requires a specific concept and matches action variants with word boundaries', () => {
    expect(compileXInterest('anything interesting')).toBeNull();
    expect(compileXInterest('news about releases')).toBeNull();
    const interest = compileXInterest('Tell me about OpenAI model releases');
    expect(interest?.matches('OpenAI launched a model')).toBe(true);
    expect(interest?.matches('OpenAI made coffee')).toBe(false);
    expect(interest?.matches('NotOpenAI launched a model')).toBe(false);
  });
  it('supports literal phrases, alternative subjects and excluded topics without accepting X operators', () => {
    const interest = compileXInterest('"Visual Studio" or SwiftUI but not pricing');
    expect(interest?.matches('Visual Studio shipped support.')).toBe(true);
    expect(interest?.matches('SwiftUI pricing changed.')).toBe(false);
    expect(interest?.matches('The studio has new visual art.')).toBe(false);
    expect(compileXInterest('from:someone -is:reply')?.query).not.toMatch(/from:|-is:/u);
  });
  it('carries the subject into both predicates in the editable Codex example', () => {
    const interest = compileXInterest('Tell me when Codex usage limits reset or increase.');
    expect(interest?.matches('We raised Codex limits')).toBe(true);
    expect(interest?.matches('Codex limits have reset')).toBe(true);
    expect(interest?.matches('We increased the price')).toBe(false);
    expect(interest?.matches('We raised the Codex price')).toBe(false);
    expect(interest?.matches('Office quotas increased')).toBe(false);
    expect(interest?.query.match(/"codex"/gu)).toHaveLength(2);
  });
  it('drops request framing from both provider and local reset checks', () => {
    const interest = compileXInterest('Let me know when Codex usage limits reset');
    expect(interest?.query).not.toMatch(/"let"|"know"/u);
    expect(interest?.query).toContain('"codex"');
    expect(interest?.query).toContain('"reset"');
    expect(interest?.matches('Codex limits have reset')).toBe(true);
    expect(interest?.matches('The Codex team got pizza')).toBe(false);
  });
  it('carries a trailing release condition into every named subject at X and locally', () => {
    const interest = compileXInterest('OpenAI or Anthropic model releases');
    expect(interest?.query.match(/"release"/gu)).toHaveLength(2);
    expect(interest?.query.match(/"model"/gu)).toHaveLength(2);
    expect(interest?.matches('OpenAI ordered office pizza')).toBe(false);
    expect(interest?.matches('Anthropic released a model')).toBe(true);
    expect(interest?.matches('OpenAI launched a model')).toBe(true);
  });
  it('sends provider-matched wording variants to PI for relevance review, but never overrides an explicit exclusion', () => {
    const watch = { id: 'dot', handle: null,
      interest: 'Dot voice calls including keeping calls alive while the app is in the background',
      enabled: true, delivery: 'push' as const };
    const rules = [...desiredWatchRules({ watches: [watch] }).values()];
    const providerCandidate = {
      id: '123', authorId: '44', createdAt: '2026-01-03T10:00:00Z',
      text: 'Voice calls in Dot stay connected when you switch apps.',
    };
    expect(rules.some(rule => rule.value.includes('"dot"') && rule.value.includes('"voice"') && rule.value.includes('"calls"'))).toBe(true);
    expect(matchWatchPost(providerCandidate, rules)).toMatchObject({
      semanticReviewCandidate: true, watchIds: ['dot'], push: true,
    });

    const excluded = { ...watch, interest: watch.interest + ' but not disconnections' };
    const excludedRules = [...desiredWatchRules({ watches: [excluded] }).values()];
    expect(matchWatchPost({ ...providerCandidate, text: providerCandidate.text + ' Disconnections are reported.' }, excludedRules)).toBeNull();
  });
});
