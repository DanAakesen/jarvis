import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import {
  DEFAULT_PRIORITY_POLICY_TEXT, defaultPriorityPolicySettings, isPreviousDefaultPolicyText, priorityNumericFieldNames,
  priorityNumericFields, priorityPolicyChanged, PriorityPolicyConflictError, validatePriorityPolicyPatch,
  type PriorityNumericField, type PriorityPolicy, type PriorityPolicyStore,
} from '../proactive/events/priority/policy.js';

type PolicyRow = {
  version: number;
  policy_text: string;
  created_at: Date | string;
} & Record<string, number | string | Date>;

const columns = ['version', 'policy_text', ...priorityNumericFieldNames.map((field) => priorityNumericFields[field].column), 'created_at']
  .join(', ');

function fromRow(row: PolicyRow): PriorityPolicy {
  const numbers = Object.fromEntries(
    priorityNumericFieldNames.map((field) => [field, row[priorityNumericFields[field].column] as number]),
  ) as { [Field in PriorityNumericField]: number };
  return {
    version: row.version, text: row.policy_text, ...numbers,
    updatedAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'number' in error &&
    (error.number === 2601 || error.number === 2627);
}

function insert(request: sql.Request, version: number, policy: Omit<PriorityPolicy, 'version' | 'updatedAt'>, at: Date) {
  request.input('version', sql.Int, version).input('text', sql.NVarChar(4000), policy.text).input('at', sql.DateTime2, at);
  for (const field of priorityNumericFieldNames) request.input(field, sql.Int, policy[field]);
  const numberColumns = priorityNumericFieldNames.map((field) => priorityNumericFields[field].column).join(', ');
  const numberValues = priorityNumericFieldNames.map((field) => `@${field}`).join(', ');
  return request.query(`INSERT dbo.proactive_priority_policies (
      owner_object_id, version, policy_text, ${numberColumns}, created_at
    ) VALUES (@owner, @version, @text, ${numberValues}, @at);`);
}


/** The latest stored version, or undefined when none is stored. Read-only: unlike `current()` it never stores the default. */
export async function readLatestPriorityPolicy(pool: sql.ConnectionPool, ownerObjectId: string): Promise<PriorityPolicy | undefined> {
  const { recordset } = await databaseReadRequest(pool)
    .input('owner', sql.UniqueIdentifier, ownerObjectId.toLowerCase())
    .query<PolicyRow>(`SELECT TOP (1) ${columns} FROM dbo.proactive_priority_policies
      WHERE owner_object_id = @owner ORDER BY version DESC;`);
  return recordset[0] ? fromRow(recordset[0]) : undefined;
}

/**
 * The policy as a reader sees it, without any write: a missing policy reads as the built-in default, version 1, which is what the
 * first `current()` of the real store would store. The PI rehearsal uses it.
 */
export function readOnlyPriorityPolicies(
  pool: sql.ConnectionPool, ownerObjectId: string, now: () => Date = () => new Date(),
): Pick<PriorityPolicyStore, 'current' | 'at'> {
  const store = createSqlPriorityPolicyStore(pool, ownerObjectId);
  return {
    current: async () => await readLatestPriorityPolicy(pool, ownerObjectId) ?? { ...defaultPriorityPolicySettings(), version: 1, updatedAt: now() },
    at: async (version) => await store.at(version) ?? (version === 1 && !await readLatestPriorityPolicy(pool, ownerObjectId)
      ? { ...defaultPriorityPolicySettings(), version: 1, updatedAt: now() } : undefined),
  };
}

/**
 * Append-only versions of the owner's priorities policy. The first read stores the built-in default as version 1; a read of an
 * unedited earlier default stores the current default as the next version, through the same locked update an owner edit uses.
 */
export function createSqlPriorityPolicyStore(pool: sql.ConnectionPool, ownerObjectId: string): PriorityPolicyStore {
  const owner = ownerObjectId.toLowerCase();
  const readLatest = () => readLatestPriorityPolicy(pool, owner);
  const store: PriorityPolicyStore = {
    async current() {
      const existing = await readLatest();
      if (existing && isPreviousDefaultPolicyText(existing.text)) {
        try {
          return await store.update({ text: DEFAULT_PRIORITY_POLICY_TEXT }, existing.version, new Date());
        } catch (error) {
          // Another reader or an owner edit got there first: what is stored now is current.
          if (!(error instanceof PriorityPolicyConflictError)) throw error;
          return await readLatest() ?? existing;
        }
      }
      if (existing) return existing;
      const now = new Date();
      try {
        await insert(pool.request().input('owner', sql.UniqueIdentifier, owner), 1, defaultPriorityPolicySettings(), now);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
      const seeded = await readLatest();
      if (!seeded) throw new Error('The priority policy could not be read');
      return seeded;
    },

    async at(version) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner).input('version', sql.Int, version)
        .query<PolicyRow>(`SELECT ${columns} FROM dbo.proactive_priority_policies
          WHERE owner_object_id = @owner AND version = @version;`);
      return recordset[0] ? fromRow(recordset[0]) : undefined;
    },

    async update(patch, expectedVersion, now) {
      const clean = validatePriorityPolicyPatch(patch);
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        await new sql.Request(transaction).input('owner', sql.UniqueIdentifier, owner)
          .query(`DECLARE @lockResult int;
            DECLARE @resource nvarchar(255) =
              CONCAT(N'jarvis.proactive.priority-policy:', LOWER(CONVERT(nvarchar(36), @owner)));
            EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
              @LockOwner = 'Transaction', @LockTimeout = 10000;
            IF @lockResult < 0 THROW 51001, 'Could not acquire priority policy lock', 1;`);
        const { recordset } = await new sql.Request(transaction).input('owner', sql.UniqueIdentifier, owner)
          .query<PolicyRow>(`SELECT TOP (1) ${columns} FROM dbo.proactive_priority_policies WITH (UPDLOCK, HOLDLOCK)
            WHERE owner_object_id = @owner ORDER BY version DESC;`);
        let current: PriorityPolicy;
        if (recordset[0]) current = fromRow(recordset[0]);
        else {
          await insert(new sql.Request(transaction).input('owner', sql.UniqueIdentifier, owner), 1,
            defaultPriorityPolicySettings(), now);
          current = { ...defaultPriorityPolicySettings(), version: 1, updatedAt: now };
        }
        if (expectedVersion !== undefined && expectedVersion !== current.version) throw new PriorityPolicyConflictError();
        if (!priorityPolicyChanged(current, clean)) {
          await transaction.commit();
          return current;
        }
        const next: PriorityPolicy = { ...current, ...clean, version: current.version + 1, updatedAt: now };
        await insert(new sql.Request(transaction).input('owner', sql.UniqueIdentifier, owner), next.version, next, now);
        await transaction.commit();
        return next;
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the update error. */ }
        throw error;
      }
    },
  };
  return store;
}
