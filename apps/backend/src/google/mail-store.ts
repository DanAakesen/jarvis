import sql from 'mssql';
import type { MailDraft, MailReceipt } from '@jarvis/contracts';
import { check, digest, MailFault, undoSeconds } from './mail-session.js';

export type DraftSource = Pick<MailDraft,'mode'|'threadId'|'messageId'|'recipientReviewRequired'> & { refs: string[] };
export interface Job { accountId: string; key: string; draftId: string; revision: string }
export interface Operation {
  fingerprint: string;
  receipt?: MailReceipt;
  replay?: { value: unknown; error?: { code: number; reason: string; unknown: boolean } };
}
export interface MailStore {
  bindAccount(owner: string, account: string): Promise<void>;
  ownsAccount(owner: string, account: string): Promise<boolean>;
  notify?: (account: string, receipt: MailReceipt) => void;
  sends(account: string, draft?: { draftId: string; revision: string }): Promise<MailReceipt[]>;
  find(account: string, key: string): Promise<Operation | undefined>;
  reserve(account: string, key: string, fingerprint: string, resource?: string): Promise<boolean>;
  complete(account: string, key: string, replay: Operation['replay'], bytes?: Buffer): Promise<void>;
  /** Ends the one-writer hold of a reservation whose writes are done. Its key stays reserved until `complete`. */
  unlock(account: string, key: string): Promise<void>;
  /** Forgets a reservation that did no work, so the same key can be retried. Completed operations are never removed. */
  release(account: string, key: string): Promise<void>;
  upload(account: string, key: string): Promise<Buffer>;
  source(account: string, draft: string, value?: DraftSource | null): Promise<DraftSource | undefined>;
  enqueue(job: Job): Promise<MailReceipt>;
  cancel(account: string, key: string): Promise<MailReceipt>;
  claim(): Promise<Job | undefined>;
  settle(job: Job, stage: 'sent'|'failed'|'uncertain', messageId?: string): Promise<void>;
}

export function sqlMailStore(pool: Pick<sql.ConnectionPool, 'request'>): MailStore {
  const request = (account: string, key: string) => pool.request()
    .input('account',sql.Char(64),account).input('key',sql.UniqueIdentifier,key);
  const match = 'account_id=@account AND operation_id=@key';
  const receipt = (key: string, row: {stage: MailReceipt['status']; cancel_until: Date; message_id?: string}): MailReceipt =>
    ({ sendId:key, status:row.stage, cancelUntil:row.cancel_until.toISOString(), ...(row.message_id ? {messageId:row.message_id} : {}) });
  let nextSweep = 0;
  const binding = (owner:string,account:string) => pool.request()
    .input('account',sql.Char(64),account).input('owner',sql.UniqueIdentifier,owner);
  return {
    async bindAccount(owner,account) {
      await binding(owner,account).query(`
        INSERT dbo.mail_accounts(account_id,owner_object_id)
        SELECT @account,@owner WHERE NOT EXISTS (
          SELECT 1 FROM dbo.mail_accounts WITH (UPDLOCK,HOLDLOCK)
          WHERE account_id=@account AND owner_object_id=@owner)`);
    },
    async ownsAccount(owner,account) {
      if (!/^[a-f0-9]{64}$/u.test(account)) return false;
      const result = await binding(owner,account).query(
        'SELECT 1 FROM dbo.mail_accounts WHERE account_id=@account AND owner_object_id=@owner');
      return result.recordset.length === 1;
    },
    async sends(account,draft) {
      const result = await pool.request().input('account',sql.Char(64),account)
        .input('draft',sql.VarChar(1024),draft?.draftId ?? null).input('revision',sql.Char(64),draft?.revision ?? null)
        .query(`SELECT TOP(${draft ? 1 : 100}) operation_id,stage,cancel_until,message_id FROM dbo.mail_operations
          WHERE account_id=@account AND cancel_until IS NOT NULL AND ${draft
            ? 'draft_id=@draft AND draft_revision=@revision'
            : "stage='queued' AND cancel_until>SYSUTCDATETIME()"} ORDER BY cancel_until DESC`);
      return result.recordset.map(row => receipt(row.operation_id.toLowerCase(),row));
    },
    async find(account,key) {
      const row = (await request(account,key).query(`SELECT fingerprint,stage,cancel_until,message_id,response_json
        FROM dbo.mail_operations WHERE ${match}`)).recordset[0];
      if (!row) return undefined;
      return { fingerprint:row.fingerprint, ...(row.cancel_until ? {receipt:receipt(key,row)} : {}),
        ...(row.response_json ? {replay:JSON.parse(row.response_json)} : {}) };
    },
    async reserve(account,key,fingerprint,resource) {
      try {
        await request(account,key).input('hash',sql.Char(64),fingerprint).input('resource',sql.Char(64),resource ?? null)
          .query(`INSERT dbo.mail_operations(account_id,operation_id,fingerprint,resource_key,stage)
            VALUES(@account,@key,@hash,@resource,'reserved')`);
        return true;
      } catch (e) {
        if (e instanceof sql.RequestError && (e.number === 2627 || e.number === 2601)) return false;
        throw e;
      }
    },
    async complete(account,key,replay,bytes) {
      const result = await request(account,key).input('response',sql.NVarChar(sql.MAX),JSON.stringify(replay))
        .input('bytes',sql.VarBinary(sql.MAX),bytes ?? null).query(`UPDATE dbo.mail_operations
          SET stage='completed',updated_at=SYSUTCDATETIME(),resource_key=NULL,response_json=@response,upload_bytes=@bytes
          WHERE ${match} AND stage='reserved'`);
      check(result.rowsAffected[0] === 1,503,'uncertain');
    },
    async unlock(account,key) {
      await request(account,key).query(`UPDATE dbo.mail_operations SET resource_key=NULL WHERE ${match} AND stage='reserved'`);
    },
    async release(account,key) {
      await request(account,key).query(`DELETE dbo.mail_operations WHERE ${match} AND stage='reserved' AND cancel_until IS NULL`);
    },
    async upload(account,key) {
      const row = (await request(account,key).query(`SELECT upload_bytes FROM dbo.mail_operations
        WHERE ${match} AND updated_at>DATEADD(day,-1,SYSUTCDATETIME())`)).recordset[0];
      check(Buffer.isBuffer(row?.upload_bytes),404,'upload_expired');
      return row.upload_bytes;
    },
    async source(account,draft,value) {
      const query = pool.request().input('account',sql.Char(64),account).input('draft',sql.Char(64),digest(draft));
      const where = 'account_id=@account AND draft_key=@draft';
      if (value === null) { await query.query('DELETE dbo.mail_draft_sources WHERE ' + where); return; }
      if (value) {
        await query.input('source',sql.NVarChar(sql.MAX),JSON.stringify(value)).query(`
          MERGE dbo.mail_draft_sources WITH (HOLDLOCK) AS t
          USING (SELECT @account AS a,@draft AS d) AS s ON t.account_id=s.a AND t.draft_key=s.d
          WHEN MATCHED THEN UPDATE SET source_json=@source
          WHEN NOT MATCHED THEN INSERT(account_id,draft_key,source_json) VALUES(@account,@draft,@source);`);
        return value;
      }
      const row = (await query.query('SELECT source_json FROM dbo.mail_draft_sources WHERE ' + where)).recordset[0];
      return row ? JSON.parse(row.source_json) : undefined;
    },
    async enqueue(job) {
      const row = (await request(job.accountId,job.key).input('draft',sql.VarChar(1024),job.draftId)
        .input('rev',sql.Char(64),job.revision).input('undo',sql.Int,undoSeconds).query(`
        UPDATE dbo.mail_operations SET stage='queued',cancel_until=DATEADD(second,@undo,SYSUTCDATETIME()),
          updated_at=SYSUTCDATETIME(),draft_id=@draft,draft_revision=@rev
        OUTPUT inserted.stage,inserted.cancel_until WHERE ${match} AND stage='reserved'`)).recordset[0];
      check(row);
      const queued = receipt(job.key,row);
      this.notify?.(job.accountId,queued);
      return queued;
    },
    async cancel(account,key) {
      const row = (await request(account,key).query(`UPDATE dbo.mail_operations
        SET stage='cancelled',resource_key=NULL,updated_at=SYSUTCDATETIME()
        OUTPUT inserted.stage,inserted.cancel_until
        WHERE ${match} AND stage='queued' AND cancel_until>SYSUTCDATETIME()`)).recordset[0];
      if (row) {
        const cancelled = receipt(key,row);
        this.notify?.(account,cancelled);
        return cancelled;
      }
      const current = (await this.find(account,key))?.receipt;
      check(current,404,'missing');
      return current;
    },
    async claim() {
      if (Date.now() >= nextSweep) {
        nextSweep = Date.now() + 60_000;
        // Never reclaim a sender. A crash after the provider accepted the mail is indistinguishable from a lost request.
        const interrupted = await pool.request().query(`UPDATE dbo.mail_operations SET stage='uncertain',
          resource_key=CASE WHEN stage='reserved' THEN NULL ELSE resource_key END
          OUTPUT inserted.account_id,inserted.operation_id,inserted.stage,inserted.cancel_until
          WHERE stage IN ('sending','reserved') AND updated_at<DATEADD(minute,-5,SYSUTCDATETIME());
          UPDATE TOP(100) dbo.mail_operations SET response_json=NULL,upload_bytes=NULL
          WHERE stage='completed' AND response_json IS NOT NULL AND updated_at<DATEADD(day,-1,SYSUTCDATETIME());`);
        for (const row of interrupted.recordset) if (row.cancel_until) {
          this.notify?.(row.account_id,receipt(row.operation_id.toLowerCase(),row));
        }
      }
      // Wait for a competing claim or cancellation. READPAST fails on pooled SERIALIZABLE connections.
      const row = (await pool.request().query(`;WITH due AS (
          SELECT TOP(1) * FROM dbo.mail_operations WITH (UPDLOCK)
          WHERE stage='queued' AND cancel_until<=SYSUTCDATETIME() ORDER BY cancel_until
        ) UPDATE due SET stage='sending',updated_at=SYSUTCDATETIME()
        OUTPUT inserted.account_id,inserted.operation_id,inserted.draft_id,inserted.draft_revision,inserted.stage,inserted.cancel_until;`)).recordset[0];
      if (row) this.notify?.(row.account_id,receipt(row.operation_id.toLowerCase(),row));
      return row ? { accountId:row.account_id, key:row.operation_id.toLowerCase(), draftId:row.draft_id, revision:row.draft_revision } : undefined;
    },
    async settle(job,stage,messageId) {
      const result = await request(job.accountId,job.key).input('stage',sql.VarChar(16),stage).input('message',sql.VarChar(1024),messageId ?? null)
        .query(`UPDATE dbo.mail_operations SET stage=@stage,message_id=@message,updated_at=SYSUTCDATETIME(),
          resource_key=CASE WHEN @stage='failed' THEN NULL ELSE resource_key END
          OUTPUT inserted.stage,inserted.cancel_until,inserted.message_id WHERE ${match} AND stage='sending'`);
      if (result.recordset[0]) this.notify?.(job.accountId,receipt(job.key,result.recordset[0]));
    },
  };
}

export function replay(op: Operation, fingerprint: string) {
  check(op.fingerprint === fingerprint,409,'key_reused');
  if (op.receipt) return op.receipt;
  if (!op.replay) throw new MailFault(409,'outcome_unknown',true);
  const e = op.replay.error;
  if (e) throw new MailFault(e.code,e.reason,e.unknown);
  return op.replay.value;
}
