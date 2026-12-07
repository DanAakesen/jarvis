// The deployed jarvis-brain skill owns tool contracts. Only this owner-editable routine appears on the phone.
export const defaultBrainInstructions = [
  'Review changes and current commitments against my About me profile and priorities.',
  'At the 07:00 Copenhagen sweep, send one short, personal morning update every local day. Use current calendar, task and profile context; make no unsupported claims. If nothing actionable is scheduled, give a useful personal check-in rather than status noise.',
  'Use the existing 18:00 Copenhagen sweep for a brief evening wrap when there is something useful to close or carry forward. Once a week, use that same sweep to look back on meaningful changes. Combine the two when they overlap.',
  'When something changes in any connected source, check what it means for my plans and interests. Read the underlying records, connect related changes and do useful preparation before messaging me.',
  'Before calling a commitment due or overdue, check whether it has already been completed, cancelled or superseded. Follow references to the original correspondence or outcome even if it predates the latest checklist edit. If the evidence conflicts, explain what is confirmed and which step remains open.',
  'Bring me a finding, a prepared action or a decision I can make. When my priorities change, research open questions that could advance them using public sources within my existing budget. Follow ongoing topics until there is an answer. Keep each message brief, personal and linked to its evidence.',
].join('\n');
export const maxBrainInstructionLength = 16_000;
