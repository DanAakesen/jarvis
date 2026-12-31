/**
 * The tools that exist only for a background wake: speak to Dan, keep notes, add to an inbox trail and record a look at a
 * watch. Chat and voice never see them. A wake otherwise has the same tools as chat.
 */
export const brainOnlyTools: ReadonlySet<string> = new Set(['stage_home_briefing', 'message_dan', 'pi_note', 'inbox_trail', 'watch_look']);
const interactiveOnlyTools: ReadonlySet<string> = new Set([
  'update_profile', 'vault_write',
  'vault_task_complete', 'vault_task_edit', 'inbox_capture', 'inbox_close',
  // Interactive-only controls: device/desktop/workspace/UI/settings/health-logging/approval-code tools
  // that belong to a live conversation and do not run in background wakes.
  'confirm_create_issue', 'confirm_project_archive',
  'control_windows', 'add_windows_passage_to_draft', 'navigate_jarvis_ui',
  'pc_act', 'pc_browser_act', 'pc_clipboard_write', 'pc_close', 'pc_media', 'pc_open',
  'workspace_command', 'workspaces_manage', 'folio_manage', 'draft_message',
  'create_html_view', 'update_html_view', 'image_generation', 'codex_prompt',
  'update_settings', 'set_theme', 'set_jarvis_model', 'cancel_job', 'renew_credential',
  'proactive_item_feedback',
  'azure_storage_queue_create', 'azure_storage_queue_delete', 'azure_storage_queue_delete_message',
  'azure_storage_queue_receive', 'azure_storage_queue_send',
  'health_food', 'health_food_review', 'watch_for', 'stop_watching_for',
]);
export function isInteractiveOnlyTool(name: string): boolean { return interactiveOnlyTools.has(name); }

export function isBrainOnlyTool(name: string): boolean {
  return brainOnlyTools.has(name);
}
