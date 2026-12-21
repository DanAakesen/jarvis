-- One row per GPT-Live 1.2 provider (Foundry) session, however Jarvis learned of it: the sideband's session.closed, the host's own
-- close of an orphan, or a plain end all converge on the provider session id. It keeps the provider's own cumulative seconds apart
-- from the seconds Jarvis measured, and whether the provider confirmed the session closed. The provider's seconds are its reported
-- duration, not billed time. It is not the dollar ledger (dbo.usage): no Live rate is verified, so nothing here carries a cost; the
-- only evidence of an actual charge is the Azure bill. A session the host could never close stays here as 'unconfirmed' with no
-- provider seconds: NULL means unknown, never zero.
CREATE TABLE dbo.live_voice_calls (
  provider_session_id nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  jarvis_session_id nvarchar(64) NOT NULL,
  epoch int NULL,
  started_at datetime2(3) NOT NULL,
  ended_at datetime2(3) NULL,
  elapsed_seconds decimal(12,3) NULL,
  provider_seconds decimal(12,3) NULL,
  provider_seconds_final bit NOT NULL CONSTRAINT DF_live_voice_calls_provider_seconds_final DEFAULT 0,
  closure varchar(12) NOT NULL CONSTRAINT DF_live_voice_calls_closure DEFAULT 'unconfirmed',
  updated_at datetime2(3) NOT NULL,
  CONSTRAINT PK_live_voice_calls PRIMARY KEY (provider_session_id),
  CONSTRAINT CK_live_voice_calls_closure CHECK (closure IN ('confirmed', 'unconfirmed')),
  CONSTRAINT CK_live_voice_calls_seconds CHECK (
    (elapsed_seconds IS NULL OR elapsed_seconds >= 0) AND (provider_seconds IS NULL OR provider_seconds >= 0))
);
-- The Usage report reads the calls that started in a period, newest first.
CREATE INDEX IX_live_voice_calls_started ON dbo.live_voice_calls (started_at DESC);
