/** Project saved results for display only. Keep the original history and tool receipts intact. */
function browserProgress(block) {
  const view = block?.data?.view;
  return (block?.type === "voice-window" || block?.type === "view") &&
    view?.renderer === "text" && view.source?.id === "now" &&
    view.title === "Browser task" && view.data?.format === "plain" &&
    typeof view.data.content === "string" &&
    /^Browser: [^\n]+\nStep \d+\nAction: [^\n]+\n(?:Target: [^\n]*\n)?Result: /.test(view.data.content);
}

/** The same heading written with other case, spacing or edge punctuation ("Calendar." for "Calendar"). A longer or different title never matches. */
export function sameTitle(text, title) {
  const plain = value => typeof value === "string"
    ? value.normalize("NFC").replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "").replace(/\s+/g, " ").toLocaleLowerCase()
    : "";
  const a = plain(text);
  return a !== "" && a === plain(title);
}

const words = message => typeof message.text === "string" ? message.text : "";

export function conversationRows(messages) {
  return messages.flatMap(message => {
    if (message.role !== "assistant" || !Array.isArray(message.blocks) || !message.blocks.length) return [message];
    const blocks = message.blocks.filter(block => !browserProgress(block));
    if (blocks.length === message.blocks.length) return [message];
    const titleOnly = message.blocks.some(block => browserProgress(block) && sameTitle(words(message), block.title));
    const text = titleOnly ? "" : message.text;
    if (!blocks.length && !words({ text }).trim() && !message.reminderItemId) return [];
    return [{ ...message, blocks, text }];
  });
}

/** A card shows its own heading, so a one-card reply whose text only repeats it shows the card once. Every block type that carries a title counts (forecast and chart too), and a message without text is safe. */
export function repeatsCardTitle(message) {
  const block = message.blocks?.[0];
  if (message.role !== "assistant" || message.blocks?.length !== 1 || typeof block?.title !== "string") return false;
  const heading = block.data?.view?.title;
  return (heading === undefined ? block.type !== "view" && block.type !== "voice-window" : sameTitle(heading, block.title)) && sameTitle(words(message), block.title);
}
