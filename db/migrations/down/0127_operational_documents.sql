IF EXISTS (SELECT 1 FROM dbo.pi_document_cutovers) OR EXISTS (SELECT 1 FROM dbo.pi_operational_documents)
    THROW 51290, 'An activated operational store requires a reviewed data restore.', 1;
DROP TABLE dbo.pi_operational_documents;
DROP TABLE dbo.pi_document_cutovers;
