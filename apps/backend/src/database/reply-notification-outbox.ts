import { notificationBits } from '../push/notification-kind.js';

// The same registration filter runs when PI counts queued pushes and when a later attempt claims them.
export const replyKindBit = (evidence: '@evidence' | 'd.evidence_json') => `CASE
  WHEN JSON_VALUE(CASE WHEN ISJSON(${evidence})=1 THEN ${evidence} END,'$.notificationKind')=N'factory'
    THEN ${notificationBits.factory}
  WHEN p.question_id IS NOT NULL THEN ${notificationBits.needsYou}
  WHEN p.message_id IS NOT NULL THEN ${notificationBits.updates}
  ELSE ${notificationBits.reply} END`;

// Use inside the transaction that inserts the message. An absent turn cannot suppress a later update.
export const insertReplyNotificationDeliveries = `INSERT dbo.reply_notification_deliveries (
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
  SYSUTCDATETIME(), DATEADD(hour, 1, SYSUTCDATETIME()),
  CASE WHEN a.state = N'accepted' THEN SYSUTCDATETIME() ELSE NULL END,
  @evidence
FROM dbo.approval_notification_registrations r
OUTER APPLY (
  SELECT TOP (1) message_id, question_id FROM dbo.pi_message
  WHERE owner_object_id=@owner AND session_id=@sessionId AND message_id=@messageId
) p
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
  AND (r.notification_kinds IS NULL OR r.notification_kinds & ${replyKindBit('@evidence')} <> 0)
  AND NOT EXISTS (
    SELECT 1 FROM dbo.approval_notification_token_tombstones tombstone
    WHERE tombstone.owner_object_id = r.owner_object_id
      AND tombstone.device_token_hash = CONVERT(
        char(64),
        HASHBYTES(N'SHA2_256', CONVERT(varbinary(512), LOWER(r.device_token))),
        2
      )
  );`;
