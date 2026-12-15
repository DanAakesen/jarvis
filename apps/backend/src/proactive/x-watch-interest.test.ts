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
  it('keeps personal relevance rationale and filler out of public X topic queries while preserving the subject', () => {
    const variants = [
      'Azure Foundry news and its relevance for my project',
      'Azure Foundry news and its relevans for my project',
      'Azure Foundry news and its relevance for ProjectNorth',
      'Azure Foundry news and its relevans for ProjectNorth',
      'Azure Foundry news and relevance for ProjectNorth',
      'Azure Foundry news, and its relevance for ProjectNorth',
      'Azure Foundry news and if it is relevant to ProjectNorth',
      'Azure Foundry news and what it means for ProjectNorth',
      'Azure Foundry news and how it affects ProjectNorth',
      'Azure Foundry news relevant to our work',
      'Azure Foundry news and its relevance for my personal assistant',
      'Azure Foundry news and what it means for my setup',
      'Azure Foundry news and how it affects our backend',
      'Azure Foundry news because I use it in my project',
      'Relevance of Azure Foundry news for my project',
      'Azure Foundry news (relevant to our work)',
      'Azure Foundry news (relevance for ProjectNorth)',
      'Azure Foundry news for my project',
      'Azure Foundry nyheder og deres relevans for mit projekt',
      'Azure Foundry nyheder og deres relevans for ProjectNorth',
      'Azure Foundry news, and its relevance for my project',
    ];
    for (const interest of variants) {
      const compiled = compileWatchInterests(interest);
      expect(compiled, interest).toHaveLength(1);
      expect(compiled[0]!.query, interest).toBe('"azure" "foundry"');
      expect(compiled[0]!.matches('Azure Foundry launched a new model today'), interest).toBe(true);
      expect(compiled[0]!.matches('ProjectNorth shipped an update today.'), interest).toBe(false);
      expect(compiled[0]!.matches('Foundry coffee shop opened today.'), interest).toBe(false);
      expect(compiled[0]!.matches('Azure Functions shipped a new runtime.'), interest).toBe(false);
    }

    const watch = {
      id: 'foundry', handle: null,
      interest: 'Azure Foundry news and its relevans for ProjectNorth',
      enabled: true, delivery: 'push' as const,
    };
    const rules = desiredWatchRules({ watches: [watch] });
    expect([...rules.keys()]).toEqual(['"azure" "foundry" -is:retweet']);
    expect(matchWatchPost({
      id: '201', authorId: '44', createdAt: '2026-12-15T10:00:00Z',
      text: 'Azure Foundry launched a new model today',
    }, [...rules.values()])).toMatchObject({ watchIds: ['foundry'], push: true, reset: false });
  });
  it('preserves quoted literals, exclusions, multiword subjects, public subtopics and AND/OR alongside relevance wording', () => {
    const quoted = compileXInterest('"Relevant to our work" podcast');
    expect(quoted?.query).toBe('"relevant to our work" "podcast"');
    expect(quoted?.matches('New Relevant to our work podcast episode.')).toBe(true);

    const quotedSubject = compileXInterest('"Azure Foundry" news and its relevance for ProjectNorth but not hiring');
    expect(quotedSubject?.query).toBe('"azure foundry" -"hiring"');
    expect(quotedSubject?.matches('Azure Foundry shipped a new SDK.')).toBe(true);
    expect(quotedSubject?.matches('Azure Foundry is hiring engineers.')).toBe(false);

    const sharedOr = compileXInterest('OpenAI or Anthropic model releases and their relevance for ProjectNorth');
    expect(sharedOr?.query.match(/"release"/gu)).toHaveLength(2);
    expect(sharedOr?.query).not.toMatch(/"relevance"|"projectnorth"/u);
    expect(sharedOr?.matches('Anthropic released a model')).toBe(true);
    expect(sharedOr?.matches('OpenAI ordered pizza')).toBe(false);

    const separateOr = compileXInterest('Azure Foundry news and its relevance for ProjectNorth or Copilot Studio releases');
    expect(separateOr?.query).toContain('"azure" "foundry"');
    expect(separateOr?.query).toContain('"copilot" "studio"');
    expect(separateOr?.query).not.toMatch(/"projectnorth"|"relevance"/u);
    expect(separateOr?.matches('Azure Foundry launched a new model today')).toBe(true);
    expect(separateOr?.matches('Copilot Studio launched voice agents.')).toBe(true);

    const ownerOr = compileXInterest('Azure Foundry news and its relevance for my project or my work');
    expect(ownerOr?.query).toBe('"azure" "foundry"');

    // Public subtopics, noun phrases and owned products must not be stripped into overbroad matches.
    const publicSubtopic = compileXInterest('OpenAI news relevant to Codex');
    expect(publicSubtopic?.query).toBe('"openai" "codex"');
    expect(publicSubtopic?.matches('OpenAI released a new Codex agent.')).toBe(true);
    expect(publicSubtopic?.matches('OpenAI announced office expansion.')).toBe(false);

    const searchNounPhrase = compileXInterest('Search relevance in Elasticsearch');
    expect(searchNounPhrase?.query).toBe('"search" "elasticsearch"');
    expect(searchNounPhrase?.matches('Elasticsearch search ranking improved.')).toBe(true);
    expect(searchNounPhrase?.matches('Web search trends today.')).toBe(false);

    const ownedProduct = compileXInterest('CarPlay updates for my Tesla');
    expect(ownedProduct?.query).toBe('"carplay" "tesla"');

    const uppercaseAcronyms = compileXInterest('IT security news relevant to US');
    expect(uppercaseAcronyms?.query).toBe('"security" "us" "it"');

    const multiword = compileXInterest('Azure AI Foundry project SDK releases');
    expect(multiword?.query).toBe('"azure" "foundry" "project"');

    // Never turn a purely vague/personal description into a catch-all.
    expect(compileXInterest('anything relevant to my project')).toBeNull();
    expect(compileXInterest('news and its relevance for my project')).toBeNull();
    expect(compileXInterest('news and its relevance for ProjectNorth')).toBeNull();
    expect(compileXInterest('news and its relevans for ProjectNorth')).toBeNull();
    expect(compileWatchInterests('relevant to our work')).toEqual([]);
  });
});
