-- Update current role choices only. Existing task snapshots, usage and non-model preferences retain their history.
UPDATE dbo.settings
SET value = CASE
    WHEN [key] IN (N'jarvis.model', N'roles.chat.model', N'roles.vision.model') THEN N'"gpt-6.1-terra"'
    ELSE N'"gpt-6.2-sol"'
  END,
  updated_at = SYSUTCDATETIME()
WHERE scope = N'global' AND (
  ([key] IN (N'jarvis.model', N'roles.chat.model', N'roles.vision.model', N'roles.research.model')
    AND value IN (N'"gpt-5.6-luna"', N'"gpt-6.1-sol"', N'"gpt-6-astra"'))
  OR ([key] = N'roles.vision.model' AND value = N'"gpt-6-luna"')
  OR ([key] IN (N'codex.model', N'roles.codex.model', N'copilot.model', N'roles.copilot.model', N'roles.research.model')
    AND value IN (N'"default"', N'"gpt-5-mini"', N'"gpt-5.3-codex"', N'"gpt-5.4"', N'"gpt-5.4-nano"', N'"gpt-5.4-mini"', N'"gpt-5.5"', N'"gpt-5.6-sol"', N'"gpt-5.6-terra"', N'"gpt-5.6-luna"',
      N'"gpt-6-sol"', N'"gpt-6.1-sol"', N'"gpt-6-astra"', N'"gpt-6.2-astra"'))
);
