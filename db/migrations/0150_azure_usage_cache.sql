CREATE TABLE dbo.azure_usage_cache (
    owner_object_id uniqueidentifier NOT NULL,
    scope_hash binary(32) NOT NULL,
    part varchar(64) NOT NULL,
    version_ms bigint NOT NULL,
    payload nvarchar(max) NULL,
    CONSTRAINT PK_azure_usage_cache PRIMARY KEY (owner_object_id, scope_hash, part),
    CONSTRAINT CK_azure_usage_cache_payload CHECK (
        payload IS NULL OR (ISJSON(payload) = 1 AND DATALENGTH(payload) <= 1048576)
    )
);

-- No SQL transaction or connection is held while a replica waits on Azure.
CREATE TABLE dbo.azure_usage_refresh (
    owner_object_id uniqueidentifier NOT NULL,
    scope_hash binary(32) NOT NULL,
    part varchar(64) NOT NULL,
    lease_id uniqueidentifier NOT NULL,
    expires_at datetime2(3) NOT NULL,
    CONSTRAINT PK_azure_usage_refresh PRIMARY KEY (owner_object_id, scope_hash, part)
);
