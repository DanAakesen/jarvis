/** `dueAt` is the SQL expression for when the push becomes due; it also anchors the one-hour expiry. */
const insertDeliveries = (dueAt: string) => `INSERT dbo.reply_notification_deliveries (
  id, owner_object_id, jarvis_session_id, message_id, turn_message_id,
  registration_id, device_reference, notification_id, preview, state, last_result,
  next_attempt_at, expires_at, completed_at, evidence_json
)
SELECT NEWID(), @owner, @sessionId, @messageId, @turnMessageId,
  r.registration_id, CONVERT(char(36), r.registration_id),
  CONCAT(N'reply-', CONVERT(nvarchar(20), @messageId)),
  @preview,
  CASE WHEN a.state = N'accepted' THEN N'suppressed' ELSE N'pending' END,
  CASE WHEN a.state = N'accepted' THEN N'approval_delivered' ELSE NULL END,
  ${dueAt}, DATEADD(hour, 1, ${dueAt}),
  CASE WHEN a.state = N'accepted' THEN SYSUTCDATETIME() ELSE NULL END,
  @evidence
FROM dbo.approval_notification_registrations r
OUTER APPLY (
  SELECT TOP (1) a.state
  FROM dbo.reply_notification_approval_claims c
  INNER JOIN dbo.reply_notification_approval_deliveries a
    ON a.confirmation_id = c.confirmation_id
    AND a.device_reference = CONVERT(char(36), r.registration_id)
  WHERE c.owner_object_id = @owner AND c.turn_message_id = @turnMessageId
    AND a.state = N'accepted'
  ORDER BY c.created_at DESC
) a
WHERE r.owner_object_id = @owner AND r.expires_at > SYSUTCDATETIME()
  AND NOT EXISTS (
    SELECT 1 FROM dbo.approval_notification_token_tombstones tombstone
    WHERE tombstone.owner_object_id = r.owner_object_id
      AND tombstone.device_token_hash = CONVERT(
        char(64),
        HASHBYTES(N'SHA2_256', CONVERT(varbinary(512), LOWER(r.device_token))),
        2
      )
  );`;

// Use inside the transaction that inserts the message. An absent turn cannot suppress a later update.
export const insertReplyNotificationDeliveries = insertDeliveries('SYSUTCDATETIME()');

/** The same outbox row, held until `@notBefore` (a datetime2 parameter): a push deferred past quiet hours. */
export const insertDeferredReplyNotificationDeliveries = insertDeliveries('@notBefore');
