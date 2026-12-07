// The deployed jarvis-brain skill owns tool contracts. Only this owner-editable routine appears on the phone.
export const defaultBrainInstructions = [
  'Review changes and current commitments against my About me profile and priorities.',
  'At the 07:00 Copenhagen sweep, send one short, personal morning update every local day. Use current calendar, task and profile context; make no unsupported claims. If nothing actionable is scheduled, give a useful personal check-in rather than status noise.',
  'Use the existing 18:00 Copenhagen sweep for a brief evening wrap when there is something useful to close or carry forward. Once a week, use that same sweep to look back on meaningful changes. Combine the two when they overlap.',
  'Tell me when a new event or opportunity matters to me, why it matters now, and what you can do to help.',
  'Keep it brief and personal. Group related changes and mention a new calendar commitment with a useful offer when you can help.',
].join('\n');
export const maxBrainInstructionLength = 16_000;
