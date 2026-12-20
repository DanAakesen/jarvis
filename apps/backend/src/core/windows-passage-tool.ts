import { appendToChatDraft } from './conversation-drafts.js';
import { readAttachedOwnerMessage } from './owner-message.js';
import { ToolRefusal, type JarvisTool } from './tool-registry.js';
import { handOffWindowsPassage } from './windows-passage.js';

const noPassage = 'There is no Windows stop to continue from: it was never confirmed with a readable passage, the tab is no longer shared, or Windows has closed. Nothing changed.';

/**
 * The one entry from Chat or Voice to `handOffWindowsPassage`. It runs only when Dan's own message in this turn asks to continue
 * from where he stopped on Windows, so a stop alone never moves anything, and it only adds the passage to the end of his shared
 * Chat draft: never sends it, and the recipient and edits already in the draft stay as they are. The draft's revision is read
 * when the call starts and the text is accepted only into exactly that version, so a draft edited or sent on either device in
 * the meantime is left untouched and nothing lands in the empty draft that follows a send. The answer never carries the page text.
 */
export const addWindowsPassageToDraftTool: JarvisTool = {
  name: 'add_windows_passage_to_draft',
  description:
    'Add the passage Dan stopped scrolling at on his Windows app to the end of his shared Chat draft (the unsent draft on his iPhone and Windows) so he can continue from it there. ' +
    'Call only when Dan himself asks in this message to bring, continue from or take the passage he stopped at into his draft or iPhone; never because a scroll stopped or on a guess. ' +
    'It never sends anything and keeps the recipient and edits already in the draft. If it says the passage is unavailable, tell Dan and offer to share the tab again; if it says the draft changed, nothing was added and he can ask again. ' +
    'Never paste or quote the page text yourself. Tag passagen fra Windows over i mit udkast.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  execution: { defaultEffect: 'action' },
  sensitive: true,
  denyOnPhone: true,
  wakeRefusal: () => 'A stopped Windows passage is added to the draft only when Dan asks in a chat or voice turn. Nothing was changed.',
  async execute(_input, request, signal) {
    if (request.jarvisPi !== 'turn') {
      throw new ToolRefusal('A stopped Windows passage is added to the draft only when Dan asks in a chat or voice turn. Nothing changed.');
    }
    const message = await readAttachedOwnerMessage(request, signal);
    if (!message) throw new ToolRefusal('There is no stored Dan message asking for this. Nothing changed.');
    const { server } = request;
    const owner = server.ownerObjectId;
    const store = server.conversationStore ?? undefined;
    if (!store?.readDraft || !store.writeDraft) throw new ToolRefusal('Chat draft storage is unavailable. Nothing changed.');
    const channel = server.workspaceCommands?.windowsBrowser;
    const held = channel?.latestStoppedPassage(owner);
    if (!channel || !held) throw new ToolRefusal(noPassage);

    const expectedRevision = (await store.readDraft(owner)).revision;
    signal.throwIfAborted();
    let added = false;
    let characters = 0;
    const result = await handOffWindowsPassage({
      owner,
      grant: held.grant,
      reference: held.reference,
      signal,
      channel,
      deliver: (text, permitted) => {
        characters = text.length;
        return appendToChatDraft({
          readDraft: owner => store.readDraft!(owner),
          writeDraft: async (...args) => {
            const written = await store.writeDraft!(...args);
            added ||= written.applied;
            return written;
          },
        }, owner, text, permitted, expectedRevision);
      },
    });
    if (result.status === 'delivered') {
      return {
        delivered: true,
        added,
        from: result.from,
        characters,
        message: added
          ? 'Added the passage to the end of Dan’s draft. It was not sent.'
          : 'The passage was already in Dan’s draft, so it was not added again. It was not sent.',
      };
    }
    if (result.status === 'unavailable') {
      return {
        delivered: false,
        unavailable: true,
        offerReshare: true,
        message: 'The passage is no longer readable. Dan’s draft is unchanged. Offer to share the Windows tab again.',
      };
    }
    return {
      delivered: false,
      draftChanged: true,
      message: 'Dan’s draft changed or could not take the passage, so nothing was added. His draft is unchanged and he can ask again.',
    };
  },
};
