/** @typedef {import("@jarvis/contracts").WorkspaceSnapshotWindow} PanelWindow */

/**
 * When a visual is selected or the pane is hidden, the first web entry is the
 * destination for a plain open. It isn't focused or shared by virtue of order.
 * Keep the actual tab strip order unchanged and protect both destinations from
 * the snapshot limit. The pane holds at most 16 web tabs.
 * @param {readonly PanelWindow[]} results
 * @param {readonly PanelWindow[]} web
 * @param {string|null} focused
 * @param {string|null} preferred
 */
export function panelSnapshot(results, web, focused, preferred) {
  const tabs = [...web];
  if (!tabs.some(tab => tab.viewId === focused)) {
    const index = tabs.findIndex(tab => tab.viewId === preferred);
    if (index > 0) tabs.unshift(...tabs.splice(index, 1));
  }
  const visible = results.slice(0, 32 - tabs.length);
  const front = results.find(item => item.viewId === focused);
  if (front && !visible.includes(front)) visible[visible.length - 1] = front;
  return [...visible, ...tabs].map(item => ({
    ...item, front: item.viewId === focused && item.state !== "minimised",
  }));
}
