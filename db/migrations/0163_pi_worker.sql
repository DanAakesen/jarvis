-- Single renewable owner across both PI routes, including work with no event lease.
CREATE TABLE dbo.pi_worker (
  owner_object_id uniqueidentifier NOT NULL PRIMARY KEY,
  token uniqueidentifier NOT NULL,
  lease_until datetime2(7) NOT NULL
);
