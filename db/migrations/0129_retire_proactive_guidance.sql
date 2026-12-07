-- 0121 copied the original preference into an empty About me. Its owner may
-- have edited or cleared the profile since then. Leave that history intact.
CREATE TABLE dbo.proactive_guidance_rollback (
  owner_object_id uniqueidentifier NOT NULL PRIMARY KEY
    REFERENCES dbo.proactive_settings (owner_object_id) ON DELETE CASCADE,
  previous_value nvarchar(1000) NOT NULL
);

INSERT dbo.proactive_guidance_rollback (owner_object_id, previous_value)
SELECT owner_object_id, guidance FROM dbo.proactive_settings WITH (TABLOCKX, HOLDLOCK)
WHERE DATALENGTH(guidance) > 0;

ALTER TABLE dbo.proactive_settings DROP CONSTRAINT CK_proactive_settings_guidance;
ALTER TABLE dbo.proactive_settings DROP CONSTRAINT DF_proactive_settings_guidance;
ALTER TABLE dbo.proactive_settings DROP COLUMN guidance;
