// The chat message of a proactive alert carries Dan's vote in `metadata.piFeedback`; PI's learning reads it. An Outreach row
// linked to that message (`message_id`) is the shared rating both devices show, so the two are written in one transaction.
// The caller declares @owner, @message bigint, @messageRating ('useful' | 'wrong') and @voteAt datetime2(7), the time the
// vote was cast. A vote that is already stored keeps its own time, so a retry never moves it.
export const writeMessageVoteSql = `UPDATE message SET metadata = JSON_MODIFY(COALESCE(message.metadata, N'{}'), '$.piFeedback',
    JSON_QUERY(CONCAT(N'{"rating":"', @messageRating, N'","at":"', vote.at, N'"}')))
  FROM dbo.messages AS message
  CROSS APPLY (SELECT CASE
    WHEN JSON_VALUE(message.metadata, '$.piFeedback.rating') = @messageRating
      AND TRY_CONVERT(datetime2(7), JSON_VALUE(message.metadata, '$.piFeedback.at'), 127) IS NOT NULL
    THEN JSON_VALUE(message.metadata, '$.piFeedback.at')
    ELSE CONCAT(CONVERT(varchar(27), @voteAt, 127), N'Z') END AS at) AS vote
  WHERE message.id = @message AND EXISTS (
    SELECT 1 FROM dbo.pi_message AS receipt
    WHERE receipt.owner_object_id = @owner AND receipt.message_id = message.id
      AND receipt.session_id = message.jarvis_session_id AND receipt.message_text IS NOT NULL
  );`;

// The linked finding mirrors the outreach vote in its `feedback` column and nothing else. The caller declares @owner, @item
// and @messageRating ('useful' | 'wrong'). A finding the owner's settings hide is not written, as `applyFeedback` refuses it.
export const writeFindingVoteSql = (policy: string) => `UPDATE dbo.proactive_items SET feedback = @messageRating
  WHERE owner_object_id = @owner AND id = @item AND (feedback IS NULL OR feedback <> @messageRating) ${policy};`;

// Reads the vote of a proactive message: a linked Outreach rating wins over `piFeedback`, which may predate it or
// be missing for a message rated on Outreach only. Needs `receipt` (dbo.pi_message) and `message` (dbo.messages) in scope.
export const messageVoteApplySql = `OUTER APPLY (
    SELECT TOP (1) CASE outreach.rating WHEN N'up' THEN N'useful' ELSE N'wrong' END AS rating, outreach.rated_at,
      outreach.rating_note AS note
    FROM dbo.proactive_outreach AS outreach
    WHERE outreach.owner_object_id = receipt.owner_object_id AND outreach.message_id = receipt.message_id
      AND outreach.rating IN (N'up', N'down') AND outreach.rated_at IS NOT NULL
    ORDER BY outreach.rated_at DESC
  ) AS linked
  CROSS APPLY (VALUES (
    COALESCE(linked.rating, JSON_VALUE(message.metadata, '$.piFeedback.rating')),
    CASE WHEN linked.rating IS NOT NULL THEN linked.rated_at
      ELSE TRY_CONVERT(datetime2(7), JSON_VALUE(message.metadata, '$.piFeedback.at'), 127) END,
    linked.note
  )) AS feedback(rating, rated_at, note)`;
