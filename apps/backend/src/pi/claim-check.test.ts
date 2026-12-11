import { describe, expect, it } from 'vitest';
import { claimsUnbackedAction } from './claim-check.js';

describe('claimsUnbackedAction', () => {
  it.each([
    'I sent the email to Alex.',
    'I have updated your calendar event.',
    "I've created the reminder for tomorrow.",
    'I archived the message and deleted the draft.',
    'Done — I moved the meeting to Friday.',
    'Jeg har sendt mailen til holdet.',
    'Jeg oprettede påmindelsen i din kalender.',
    'Jeg har opdateret aftalen.',
  ])('flags unbacked action claims: %s', (text) => {
    expect(claimsUnbackedAction(text)).toBe(true);
  });

  it.each([
    'Good morning, Dan. Your calendar is clear today.',
    'The deploy failed on main.',
    'I did not send the email because the recipient was missing.',
    "I haven't updated your calendar yet.",
    'I could not delete the draft.',
    'Would you like me to send the email?',
    'Should I update the calendar?',
    'I can create a reminder if you want.',
    'Jeg har ikke sendt mailen endnu.',
    'Skal jeg opdatere kalenderen?',
  ])('does not flag ordinary updates, negations or questions: %s', (text) => {
    expect(claimsUnbackedAction(text)).toBe(false);
  });
});
