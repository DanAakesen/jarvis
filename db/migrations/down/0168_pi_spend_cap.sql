IF EXISTS (SELECT 1 FROM dbo.proactive_spend WHERE cap_charge_dkk IS NOT NULL)
  THROW 51000, 'Preserve PI spend cap charges during rollback.', 1;
ALTER TABLE dbo.proactive_spend DROP COLUMN cap_charge_dkk;
