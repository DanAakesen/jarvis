import { describe, expect, it } from 'vitest';
import { compileXInterest } from './x-watch-interest.js';

describe('X interest matching', () => {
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
});
