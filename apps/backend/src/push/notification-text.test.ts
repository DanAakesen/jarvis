import { describe, expect, it } from 'vitest';
import { markdownToPlainText, shortenAtWord } from './notification-text.js';

describe('markdownToPlainText', () => {
  it('shows only the label of a link', () => {
    expect(markdownToPlainText('Read [the weekly plan](https://example.test/plans/week-50.md) before noon.'))
      .toBe('Read the weekly plan before noon.');
    expect(markdownToPlainText('![Floor plan](https://example.test/floor.png) is attached')).toBe('Floor plan is attached');
    expect(markdownToPlainText('Open <https://example.test/a> now')).toBe('Open https://example.test/a now');
  });

  it.each([
    ['percent-encoded path', '[Meeting notes](https://example.test/notes/2026-12-08%20meeting%20notes.md)', 'Meeting notes'],
    ['encoded parentheses', '[Plan](https://example.test/wiki/Plan%20%28draft%29.md)', 'Plan'],
    ['balanced parentheses', '[Plan](https://example.test/wiki/Plan_(draft)%20v2.md)', 'Plan'],
    ['spaces in angle brackets', '[Plan](<https://example.test/a folder/Plan (draft).md>)', 'Plan'],
    ['raw spaces and a title', '[Plan](https://example.test/a folder/plan.md "The plan")', 'Plan'],
    ['an empty destination', '[Plan]()', 'Plan'],
  ])('drops a link URL with %s', (_name, markdown, expected) => {
    expect(markdownToPlainText(`See ${markdown} today`)).toBe(`See ${expected} today`);
  });

  it('reduces nested formatting to its text', () => {
    expect(markdownToPlainText('**Bold with _italic_ and `code`** and ***both***'))
      .toBe('Bold with italic and code and both');
    expect(markdownToPlainText('**See [the _final_ plan](https://example.test/p_1_(2).md)** and ~~old~~ new'))
      .toBe('See the final plan and old new');
    expect(markdownToPlainText('[**Bold label**](https://example.test/x) and [a [nested] label](https://example.test/y)'))
      .toBe('Bold label and a [nested] label');
  });

  it('reduces headings, quotes, bullets and fences while keeping line breaks', () => {
    const markdown = [
      '## Today ##',
      '',
      '- [ ] **Call** Anna',
      '* Send [the file](https://example.test/f)',
      '1. First step',
      '> quoted _note_',
      '---',
      '```ts',
      'const a = *b*;',
      '```',
      'Done.',
    ].join('\n');
    expect(markdownToPlainText(markdown)).toBe([
      'Today',
      '',
      'Call Anna',
      'Send the file',
      '1. First step',
      'quoted note',
      '',
      'const a = *b*;',
      'Done.',
    ].join('\n'));
  });

  it('keeps code, escapes and bare URLs as written', () => {
    expect(markdownToPlainText('Run `a **b** [c](d)` and \\*literal\\* at https://example.test/_x_/y_z.'))
      .toBe('Run a **b** [c](d) and *literal* at https://example.test/_x_/y_z.');
  });

  it('collapses spaces and repeated blank lines', () => {
    expect(markdownToPlainText('  Good   morning,\t Dan.  \r\n\r\n\r\n\r\nSecond  line  '))
      .toBe('Good morning, Dan.\n\nSecond line');
  });

  it('keeps a non-breaking space that holds an amount together', () => {
    expect(markdownToPlainText('Total: DKK\u00a024.00 and  more')).toBe('Total: DKK\u00a024.00 and more');
  });

  it.each([
    'Good morning, Dan.\n\nYour first meeting is at 09:00.',
    'Design review moved to 10:30',
    'Meet in [room 4] at 10:30 (bring the badge)',
    'array[0] (first) and [a](unfinished',
    'Compute 2 * 3 * 4 and 5 > 3 in my_var_name and snake_case_words',
    '12. december at 10:00 and #12 is ready',
    'Wildcards like *.txt and *.md are fine, 100% sure ** alone',
    'Mixed brackets ] and [ stay',
  ])('leaves text without Markdown unchanged: %s', (text) => {
    expect(markdownToPlainText(text)).toBe(text);
  });

  it('stays fast on pathological input', () => {
    const started = performance.now();
    markdownToPlainText('[a ('.repeat(5_000) + '**a '.repeat(5_000) + '` '.repeat(5_000));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('shortenAtWord', () => {
  const within = (limit: number) => (candidate: string) => Array.from(candidate).length <= limit;

  it('returns text that fits as it is', () => {
    expect(shortenAtWord('Short enough', within(12))).toBe('Short enough');
  });

  it('cuts at a word boundary and ends with an ellipsis within the limit', () => {
    const shortened = shortenAtWord('The quarterly report is ready for review today', within(30));
    expect(shortened).toBe('The quarterly report is ready…');
    expect(Array.from(shortened).length).toBeLessThanOrEqual(30);
    expect(shortenAtWord('The quarterly report, ready for review', within(21))).toBe('The quarterly report…');
  });

  it('cuts inside a token that is longer than the limit allows', () => {
    const shortened = shortenAtWord('x'.repeat(500), within(160));
    expect(Array.from(shortened)).toHaveLength(160);
    expect(shortened.endsWith('…')).toBe(true);
    expect(shortenAtWord('Hello ' + 'x'.repeat(300), within(40))).toBe(`Hello ${'x'.repeat(33)}…`);
  });

  it('never splits a grapheme', () => {
    const family = '👨‍👩‍👧‍👦';
    expect(shortenAtWord(family.repeat(20), within(15))).toBe(`${family.repeat(2)}…`);
    expect(shortenAtWord(family.repeat(20), within(6))).toBe('…');
  });
});
