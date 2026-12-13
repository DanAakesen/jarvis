type NotificationKind = 'approval' | 'reminder' | 'reply' | 'factory' | 'proactive' | 'morning' | 'calendar';

// Only registrations that understand the new categories opt into the new Focus behaviour.
export function notificationFields(kind: NotificationKind, capable = false) {
  const level = kind === 'approval' || kind === 'reminder' ? 'time-sensitive'
    : kind === 'factory' || kind === 'morning' ? 'passive' : 'active';
  return {
    ...(capable && level === 'passive' ? {} : { sound: 'default' }),
    'thread-id': `jarvis.${kind}`,
    ...(capable ? { 'interruption-level': level } : {}),
  };
}

export function reminderFields(device: { reminderActions?: boolean; showActions?: boolean }, actionId?: string) {
  const actionable = device.reminderActions && device.showActions && actionId;
  return {
    category: actionable ? 'jarvis.reminder' : 'jarvis.proactive',
    ...notificationFields('reminder', device.reminderActions),
  };
}
