import { describe, expect, it } from 'vitest';
import { UNCONFIRMED_ACTION_NOTE, UNCONFIRMED_ACTION_NOTE_DA, claimsUnbackedAction, unconfirmedActionNote } from './claim-check.js';

describe('claimsUnbackedAction', () => {
  it.each([
    'I sent the email to Alex.',
    'I have updated your calendar event.',
    "I've created the reminder for tomorrow.",
    'I’ve moved the meeting to Friday.',
    'Done — I archived the message.',
    'Jeg har sendt mailen til holdet.',
    'Jeg oprettede påmindelsen i din kalender.',
  ])('flags true unbacked action claims: %s', (text) => {
    expect(claimsUnbackedAction(text)).toBe(true);
  });

  it.each([
    'Good morning, Dan. Your calendar is clear today.',
    'I added nothing new.',
    'Jeg tilføjede intet nyt.',
    'Yesterday I sent the email to the vendor.',
    'I updated the event earlier.',
    'I created that reminder last week.',
    'I går sendte jeg mailen til leverandøren.',
    'Jeg har tidligere opdateret kalenderen.',
    '> I sent the signed form.',
    'The sender wrote: "I updated the booking for you."',
    'Mail snippet: “I’ve cancelled the reservation.”',
    'I set aside time to review it and started checking the thread.',
    'I opened the note and logged the reading.',
    "I haven’t updated your calendar yet.",
    'Would you like me to send the email?',
    'Jeg har ikke sendt mailen endnu.',
  ])('does not flag past events, quotes, negations, dropped verbs or questions: %s', (text) => {
    expect(claimsUnbackedAction(text)).toBe(false);
  });

  it('picks the unconfirmed note in the message language without triggering on Danish letters in English text', () => {
    expect(unconfirmedActionNote('I sent the email.')).toBe(UNCONFIRMED_ACTION_NOTE);
    expect(unconfirmedActionNote('I updated the meeting with Søren in Værløse near Århus.')).toBe(UNCONFIRMED_ACTION_NOTE);
    expect(unconfirmedActionNote('Jeg har sendt mailen til holdet.')).toBe(UNCONFIRMED_ACTION_NOTE_DA);
    expect(unconfirmedActionNote('Jeg oprettede påmindelsen.')).toBe(UNCONFIRMED_ACTION_NOTE_DA);
  });
});
