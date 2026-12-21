import { conversationRows } from "./conversation-rows.mjs";

/**
 * What a click on a "New reply in Chat" toast should do now. Returns null to ignore it
 * (another account is signed in). Otherwise open Chat, aiming at the reply only if it is still shown.
 */
export function replyToastAction({ toastAccount, account, owner, messages, id }) {
  if (account !== toastAccount) return null;
  const shown = owner === toastAccount && conversationRows(messages).some(message => message.id === id);
  return { target: shown ? id : null };
}
