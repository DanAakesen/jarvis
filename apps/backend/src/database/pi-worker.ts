import sql from 'mssql';
import { currentPiWorker } from '../proactive/worker-context.js';

// Check as the last statement of the mutation, retaining the token lock until commit.
// A suspended writer must roll back if a later worker has already taken its place.
const fence = `IF NOT EXISTS (
  SELECT 1 FROM dbo.pi_worker WITH (UPDLOCK, HOLDLOCK)
  WHERE owner_object_id = @workerOwner AND token = @workerToken AND lease_until > SYSUTCDATETIME()
) THROW 51001, 'PI worker lease lost', 1;`;

function bindWorker(request: sql.Request, owner?: string) {
  const worker = currentPiWorker();
  if (!worker) return false;
  if (owner !== undefined && owner.toLowerCase() !== worker.owner.toLowerCase()) throw new Error('PI worker owner mismatch');
  request.input('workerOwner', sql.UniqueIdentifier, owner ?? worker.owner)
    .input('workerToken', sql.UniqueIdentifier, worker.token);
  return true;
}

export async function fencePiCommit(transaction: sql.Transaction, owner?: string) {
  if (!currentPiWorker()) return;
  const request = new sql.Request(transaction);
  bindWorker(request, owner);
  await request.query(fence);
  currentPiWorker();
}

/** Wrap a standalone Inbox mutation, including any nested transaction, in the same fence. */
export function fencedPiStatement(request: sql.Request, statement: string, owner?: string): string {
  if (!bindWorker(request, owner)) return statement;
  return `SET XACT_ABORT ON;
    BEGIN TRY
      BEGIN TRANSACTION;
      ${statement}
      ${fence}
      COMMIT TRANSACTION;
    END TRY
    BEGIN CATCH
      IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
      THROW;
    END CATCH;`;
}
