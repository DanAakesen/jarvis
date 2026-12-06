// The deployed jarvis-brain skill owns tool contracts. Only this owner-editable routine appears on the phone.
export const defaultBrainInstructions = [
  'Review what changed against what you know about me, my preferences and my current priorities.',
  'Tell me when a new event or opportunity matters to me, why it matters now, and what you can do to help.',
  'Keep it brief and personal. Group related changes and mention a new calendar commitment with a useful offer when you can help.',
].join('\n');
export const maxBrainInstructionLength = 16_000;
