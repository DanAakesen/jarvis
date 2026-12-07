# Database

Plain SQL migrations and their reviewed down scripts. The numbered files in
[`migrations/`](migrations) are the schema; the highest number is the latest
migration. The [migration README](migrations/README.md) has the file format,
the down scripts in `migrations/down/` and the idempotent non-ledger batches in
`migrations/setup/`.

The backend applies migrations at startup under a SQL application lock.
Database tests run against SQL Server in CI, without connecting to Azure SQL.
See the [data model](../docs/reference/data-model.md).
