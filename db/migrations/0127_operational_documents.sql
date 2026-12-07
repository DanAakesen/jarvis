CREATE TABLE dbo.pi_document_cutovers (
    owner_id nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY,
    manifest_hash char(64) NOT NULL,
    file_count int NOT NULL CHECK (file_count >= 0),
    activated_at datetime2(7) NOT NULL DEFAULT SYSUTCDATETIME()
);

CREATE TABLE dbo.pi_operational_documents (
    document_id bigint IDENTITY NOT NULL PRIMARY KEY,
    owner_id nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL REFERENCES dbo.pi_document_cutovers(owner_id),
    kind varchar(5) NOT NULL CHECK (kind IN ('inbox','pi')),
    path nvarchar(400) COLLATE Latin1_General_100_BIN2 NOT NULL,
    content nvarchar(max) NOT NULL,
    sha char(40) NOT NULL,
    item_id varchar(32) NULL,
    scope varchar(8) NULL CHECK (scope IS NULL OR scope IN ('personal','work')),
    is_closed bit NOT NULL DEFAULT 0,
    imported_path nvarchar(400) COLLATE Latin1_General_100_BIN2 NULL,
    imported_sha char(40) NULL,
    updated_at datetime2(7) NOT NULL DEFAULT SYSUTCDATETIME(),
    CONSTRAINT CK_pi_document_kind CHECK ((kind='inbox' AND item_id IS NOT NULL) OR (kind='pi' AND item_id IS NULL AND scope IS NULL)),
    CONSTRAINT CK_pi_document_import CHECK ((imported_path IS NULL AND imported_sha IS NULL) OR (imported_path IS NOT NULL AND imported_sha IS NOT NULL))
);
CREATE UNIQUE INDEX UX_pi_document_path ON dbo.pi_operational_documents(owner_id,path);
CREATE UNIQUE INDEX UX_pi_document_inbox_id ON dbo.pi_operational_documents(owner_id,item_id) WHERE item_id IS NOT NULL;
CREATE INDEX IX_pi_document_inbox_list ON dbo.pi_operational_documents(owner_id,kind,is_closed,scope,path) INCLUDE (sha);
