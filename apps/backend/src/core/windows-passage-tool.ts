import { appendPassageToChatDraft, type DraftAppend } from './conversation-drafts.js';
import { draftHandoffDigest } from './draft-handoff.js';
import { readAttachedOwnerMessage } from './owner-message.js';
import { ToolRefusal, type JarvisTool } from './tool-registry.js';
import { windowsOriginForMessage } from './windows-origin.js';
import { handOffStoppedWindowsPassage } from './windows-passage.js';

const noStop = 'There is no recent Windows stop to continue from. Nothing changed.';
const namedNoPassage = 'The Windows stop Dan means did not name a readable passage, so there is nothing to add, and no earlier stop stands in for it. Nothing changed.';
const stopMoved = 'Windows recorded a newer stop than the one in view when Dan asked, or a newer one on that tab than this conversation recorded, so it is not clear which passage Dan means. Nothing changed.';
const stopUnknown = 'This server holds no record of which Windows stop was in view when Dan asked, so it is not clear which passage he means. Nothing changed.';

/**
 * The one entry from Chat or Voice to the stopped-passage handoff. It runs only when Dan's own message in this turn asks to
 * continue from where he stopped on Windows, so a stop alone never moves anything, and it only adds the passage to the end of his
 * shared Chat draft: never sends it, and the recipient and edits already in the draft stay as they are.
 *
 * The stop is one the broker confirmed (recorded from its own receipt, never from the model or the client), named by its stop id,
 * and it is the stop Dan's message means: the one that message made, else the one in view when the message arrived. A stop that
 * landed later, on another tab or session, is not taken in its place, and when the message may have made it itself nothing is
 * added. A message the server holds no record of the view for (never noted, pushed out, expired, restarted or noted on another
 * replica) never makes the newest stop the one meant: nothing is added and the answer says it is not clear which stop is meant.
 * A stop that named no passage is not replaced by an older or a concurrent one, and the broker's newest passage on that
 * tab must be that same stop, so a stop the context missed cannot make an older passage stand in. The grant and the reference come
 * from that stop's own receipt. The draft's revision is read when the call starts and the text is accepted only into exactly that
 * version, so a draft edited or sent on either device in the meantime is left untouched and nothing lands in the empty draft that
 * follows a send. The answers state outcomes only and never carry the page text.
 */
export const addWindowsPassageToDraftTool: JarvisTool = {
  name: 'add_windows_passage_to_draft',
  description:
    'Add the passage Dan stopped scrolling at on his Windows app to the end of his shared Chat draft (the unsent draft on his iPhone and Windows). ' +
    'It never sends anything and keeps the recipient and edits already in the draft.',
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
    const requested = server.workContext?.stopForRequest(owner, message.id, {
      mayStopItself: windowsOriginForMessage(owner, message.id) !== undefined,
    });
    if (!channel || !requested || requested.kind === 'none') throw new ToolRefusal(noStop);
    if (requested.kind === 'moved') return { delivered: false, stopMoved: true, message: stopMoved };
    if (requested.kind === 'unknown') return { delivered: false, stopUnknown: true, message: stopUnknown };

    const { stopId, motion } = requested.entry;
    const held = stopId ? channel.stoppedPassage(owner, stopId) : undefined;
    if (!stopId || !motion || !held) return { delivered: false, noPassage: true, message: namedNoPassage };
    if (channel.latestStoppedPassage(owner, motion.workspaceSessionId, motion.tabId, held.grant)?.stopId !== stopId) {
      return { delivered: false, stopMoved: true, message: stopMoved };
    }

    const expectedRevision = (await store.readDraft(owner)).revision;
    signal.throwIfAborted();
    let appended = { outcome: 'refused' } as DraftAppend;
    let replayed = false;
    let characters = 0;
    const result = await handOffStoppedWindowsPassage({
      owner,
      stopId,
      signal,
      channel,
      deliver: async (text, permitted) => {
        characters = text.length;
        appended = await appendPassageToChatDraft(store, owner, text, permitted, expectedRevision);
        const digest = draftHandoffDigest(text);
        if (appended.outcome === 'added') {
          // Only this call's own exact write of the next revision is a verified passage; the marker rides on the revision it made.
          server.draftHandoffs?.record(owner, { id: stopId, baseRevision: expectedRevision, digest }, appended.draft.revision, appended.start);
        } else if (appended.outcome === 'present') {
          // A replay is the same verified stop, still exactly the revision this process made it into. Words that are there for any other reason are only there.
          const held = server.draftHandoffs?.passageOf(owner, appended.draft)?.handoff;
          replayed = held?.id === stopId && held.digest === digest;
        }
        return appended.outcome !== 'refused';
      },
    });
    if (result.status === 'delivered') {
      const added = appended.outcome === 'added';
      return {
        delivered: true,
        added,
        replayed,
        from: result.from,
        characters,
        message: added
          ? 'Added the passage to the end of Dan’s draft. It was not sent.'
          : replayed
            ? 'The passage from this stop is still in Dan’s draft exactly as it was added, so it was not added again. It was not sent.'
            : 'The passage was already in Dan’s draft, so it was not added again. It was not sent.',
      };
    }
    if (result.status === 'unavailable') {
      return {
        delivered: false,
        unavailable: true,
        message: 'The passage is no longer readable. Dan’s draft is unchanged.',
      };
    }
    if (result.status === 'not_delivered') {
      return {
        delivered: false,
        draftChanged: true,
        message: 'Dan’s draft changed or could not take the passage, so nothing was added. His draft is unchanged.',
      };
    }
    if (result.status === 'in_progress') {
      return {
        delivered: false,
        inProgress: true,
        message: 'Windows is still busy with the tab, so nothing was added. The share is still on and Dan’s draft is unchanged.',
      };
    }
    // Any other answer changed nothing, and is never reported as a success.
    return {
      delivered: false,
      notRead: true,
      message: 'The passage could not be read just now, so nothing was added. Dan’s draft is unchanged.',
    };
  },
};
