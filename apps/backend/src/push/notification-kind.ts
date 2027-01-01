type NotificationKind = 'approval' | 'reminder' | 'reply' | 'factory' | 'proactive' | 'morning' | 'calendar';

// Wire names are iPhone preferences. The bits live only on this device's registration.
export const notificationBits = { needsYou: 1, reminder: 2, reply: 4, factory: 8, updates: 16 } as const;
export function notificationMask(value: unknown): number | undefined {
  if (!Array.isArray(value) || value.length > Object.keys(notificationBits).length) return;
  let mask = 0;
  for (const kind of value) {
    if (typeof kind !== 'string' || !Object.hasOwn(notificationBits, kind)) return;
    const bit = notificationBits[kind as keyof typeof notificationBits];
    if (mask & bit) return;
    mask |= bit;
  }
  return mask;
}

export function accepts(device: { notificationKinds?: number }, kind: keyof typeof notificationBits): boolean {
  return device.notificationKinds == null || (device.notificationKinds & notificationBits[kind]) !== 0;
}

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
