import sql from 'mssql';
import type { CallPresence, CallPresenceHold } from '../core/call-presence.js';

const KEEPALIVE_MS = 60_000;
const HELD_CALLS = 8;

/*
 * A call's presence is a shared application lock owned by a transaction that stays open while it runs: SQL Server drops it when
 * that connection ends, so a dead process holds nothing. A gate lock taken first makes "is any call held" and taking the lock one
 * step. The connections are a pool of their own, so a call never takes one that requests need. Nothing is written.
 */
export function createCallPresence(config: sql.config): CallPresence & { close(): Promise<void> } {
  const pool = new sql.ConnectionPool({ ...config, pool: { ...config.pool, min: 0, max: HELD_CALLS } });
  // Driver errors can contain tokens or provider details; a failed request still fails at its caller.
  pool.on('error', () => {});
  let connected: Promise<unknown> | undefined;
  const connect = () => connected ??= pool.connect().catch((error: unknown) => {
    connected = undefined;
    throw error;
  });
  const holds = new Set<CallPresenceHold>();
  const entering = new Set<Promise<unknown>>();
  let closed = false;

  async function take(owner: string, onlyIfIdle: boolean): Promise<sql.Transaction | 'busy'> {
    await connect();
    const transaction = new sql.Transaction(pool);
    try {
      await transaction.begin();
      const { recordset } = await new sql.Request(transaction)
        .input('gate', sql.NVarChar(255), `jarvis.call-gate:${owner}`)
        .input('calls', sql.NVarChar(255), `jarvis.calls:${owner}`)
        .input('onlyIfIdle', sql.Bit, onlyIfIdle)
        .query<{ held: boolean }>(`DECLARE @result int, @idle int = 0;
          EXEC @result = sys.sp_getapplock @Resource=@gate, @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=5000;
          IF @result < 0 THROW 51099, 'Call presence unavailable', 1;
          IF @onlyIfIdle = 1
          BEGIN
            EXEC @idle = sys.sp_getapplock @Resource=@calls, @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=0;
            IF @idle < -1 THROW 51099, 'Call presence unavailable', 1;
            IF @idle >= 0 EXEC sys.sp_releaseapplock @Resource=@calls, @LockOwner='Transaction';
          END
          IF @idle >= 0
          BEGIN
            EXEC @result = sys.sp_getapplock @Resource=@calls, @LockMode='Shared', @LockOwner='Transaction', @LockTimeout=5000;
            IF @result < 0 THROW 51099, 'Call presence unavailable', 1;
          END
          EXEC sys.sp_releaseapplock @Resource=@gate, @LockOwner='Transaction';
          SELECT CAST(CASE WHEN @idle >= 0 THEN 1 ELSE 0 END AS bit) AS held;`);
      if (recordset[0]?.held === true) return transaction;
      await transaction.rollback();
      return 'busy';
    } catch (error) {
      await transaction.rollback().catch(() => {});
      throw error;
    }
  }

  async function hold(owner: string, onlyIfIdle: boolean): Promise<CallPresenceHold | 'busy'> {
    const first = await take(owner, onlyIfIdle);
    if (first === 'busy') return 'busy';
    if (closed) {
      await first.rollback().catch(() => {});
      throw new Error('Call presence closed');
    }
    let transaction: sql.Transaction | undefined = first;
    let released: Promise<void> | undefined;
    // Everything on the transaction runs one at a time: mssql refuses a rollback or a second request while one is in flight, and
    // a refused rollback would leave the locks on a connection nothing returns.
    let queue: Promise<unknown> = Promise.resolve();
    const serial = <T>(work: () => Promise<T>): Promise<T> => {
      const run = queue.then(work);
      queue = run.catch(() => {});
      return run;
    };
    // Ends the transaction, and so every lock it holds. One the server aborted has already given its connection back.
    const drop = async () => {
      const current = transaction;
      transaction = undefined;
      await current?.rollback().catch(() => {});
    };
    // Keeps the connection open, and finds one the service dropped so the running call's lock is taken again.
    const keepAlive = setInterval(() => {
      void serial(async () => {
        if (released) return;
        try {
          if (!transaction) throw new Error('Call presence lost');
          await new sql.Request(transaction).query('SELECT 1;');
        } catch {
          await drop();
          const again = await take(owner, false).catch(() => undefined);
          if (again && again !== 'busy') transaction = again;
        }
      });
    }, KEEPALIVE_MS);
    keepAlive.unref();
    const held: CallPresenceHold = {
      release() {
        if (!released) {
          clearInterval(keepAlive);
          released = serial(drop).finally(() => { holds.delete(held); });
        }
        return released;
      },
      alone: () => serial(async () => {
        if (released || !transaction) throw new Error('Call presence lost');
        try {
          // An exclusive lock this transaction could take now means no other call holds one. The gate keeps entries out meanwhile.
          const { recordset } = await new sql.Request(transaction)
            .input('gate', sql.NVarChar(255), `jarvis.call-gate:${owner}`)
            .input('calls', sql.NVarChar(255), `jarvis.calls:${owner}`)
            .query<{ alone: number }>(`DECLARE @result int, @alone int;
              EXEC @result = sys.sp_getapplock @Resource=@gate, @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=5000;
              IF @result < 0 THROW 51099, 'Call presence unavailable', 1;
              SELECT @alone = APPLOCK_TEST('public', @calls, 'Exclusive', 'Transaction');
              EXEC sys.sp_releaseapplock @Resource=@gate, @LockOwner='Transaction';
              SELECT @alone AS alone;`);
          return recordset[0]?.alone === 1;
        } catch (error) {
          // The failed batch may still hold the gate, which would keep every other call out.
          await drop();
          throw error;
        }
      }),
    };
    holds.add(held);
    return held;
  }

  return {
    enter(owner, onlyIfIdle) {
      if (closed) return Promise.reject(new Error('Call presence closed'));
      const run = hold(owner.toLowerCase(), onlyIfIdle);
      entering.add(run);
      const done = () => { entering.delete(run); };
      void run.then(done, done);
      return run;
    },
    async close() {
      closed = true;
      // An entry under way gives its lock back once it sees the close.
      await Promise.allSettled([...entering]);
      await Promise.allSettled([...holds].map(held => held.release()));
      // mssql cannot close a pool that is still connecting, so a pending connect settles first.
      await connected?.then(() => pool.close(), () => {});
    },
  };
}
