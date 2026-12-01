import { applyNotesPreferences, emptyNotesPreferences, publicNotesPreferences, type NotesPreferencesStore } from './notes-preferences.js';

export function createNotesPreferencesFake(): NotesPreferencesStore {
  const states = new Map<string, ReturnType<typeof emptyNotesPreferences>>();
  return {
    read: async owner => publicNotesPreferences(states.get(owner) ?? emptyNotesPreferences()),
    apply: async (owner, batch) => {
      const state = states.get(owner) ?? emptyNotesPreferences();
      applyNotesPreferences(state, batch);
      states.set(owner, state);
      return { ...publicNotesPreferences(state), appliedSequence: state.cursors[batch.clientId]! };
    },
  };
}
