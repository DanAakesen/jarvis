import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import {
  defaultPriorityPolicySettings, priorityNumericFieldNames, priorityNumericFields,
  type PriorityNumericField, type PriorityPolicy, type PriorityPolicyStore,
} from '../proactive/events/priority/policy.js';

type PolicyRow = {
  version: number;
  created_at: Date | string;
} & Record<string, number | string | Date>;

const columns = ['version', ...priorityNumericFieldNames.map((field) => priorityNumericFields[field].column), 'created_at']
  .join(', ');

function fromRow(row: PolicyRow): PriorityPolicy {
  const numbers = Object.fromEntries(
    priorityNumericFieldNames.map((field) => [field, row[priorityNumericFields[field].column] as number]),
  ) as { [Field in PriorityNumericField]: number };
  return {
    version: row.version, ...numbers,
    updatedAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
  };
}

// Read only the operational numbers. Keep all versions and their original text untouched for audit.
export function createSqlPriorityPolicyStore(pool: sql.ConnectionPool, ownerObjectId: string): PriorityPolicyStore {
  return {
    async current() {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, ownerObjectId.toLowerCase())
        .query<PolicyRow>(`SELECT TOP (1) ${columns} FROM dbo.proactive_priority_policies
          WHERE owner_object_id = @owner ORDER BY version DESC;`);
      return recordset[0] ? fromRow(recordset[0]) : { ...defaultPriorityPolicySettings(), version: 1, updatedAt: new Date() };
    },
  };
}
