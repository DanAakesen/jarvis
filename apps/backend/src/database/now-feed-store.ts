import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { deploymentFailureTitle } from '../alerts.js';
import { pcOfflineAlertTitle } from './pc-status-store.js';
import { cancellable, databaseReadRequest } from './wake-retry.js';
import { sharedRead } from '../core/shared-read.js';
import { admitNotification, notificationExpiryDays, type RecentNotification } from '../core/notification-policy.js';
import type { NowFeedSnapshot, NowFeedStore, NowRunningTask, NowActivityItem } from '../core/now.js';

interface RunningTaskRow extends Omit<NowRunningTask, 'startedAt'> {
  startedAt: Date | string;
}

interface ActivityRow extends Omit<NowActivityItem, 'at'> {
  at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

// A failed deployment in a hidden environment stays in dbo.activity and the deployment record but never reaches the Now
// bar on any client, nor a group or all dismissal (#2676). The deployment alert stores no workflow name, only its
// environment in the title, and only the iOS TestFlight workflows use `ios-testflight`.
const nowHiddenDeploymentEnvironments = ['ios-testflight'];
const visibleDeploymentFailure = `NOT (kind = N'deployment_failure' AND title COLLATE Latin1_General_100_CI_AS IN (${
  nowHiddenDeploymentEnvironments.map((environment) => `N'${deploymentFailureTitle(environment)}'`).join(', ')}))`;

// Only the "not open on the PC" state of the PC alert is shown; apply that on reads too, including rows
// persisted by older versions.
const visibleActivityCte = `WITH attention AS (
          SELECT a.id, a.title, a.link, a.at, a.dismissed_at,
            ROW_NUMBER() OVER (PARTITION BY t.id ORDER BY a.at DESC, a.id DESC) AS item_order
          FROM dbo.activity AS a
          INNER JOIN dbo.tasks AS t
            ON a.link = CONCAT(N'task:', CONVERT(varchar(19), t.id))
          WHERE a.area = N'factory' AND a.alert_key IS NULL AND t.state = N'NeedsAttention'
        ), visible AS (
          SELECT id, N'attention' AS category, title, link, at
          FROM attention WHERE item_order = 1 AND dismissed_at IS NULL
          UNION ALL
          SELECT id, N'release' AS category, title, link, at
          FROM dbo.activity
          WHERE dismissed_at IS NULL AND alert_key IS NULL
            AND (kind LIKE N'release%' OR kind LIKE N'deployment%')
            AND ${visibleDeploymentFailure}
          UNION ALL
          SELECT id, N'credential' AS category, title, link, at
          FROM dbo.activity
          WHERE dismissed_at IS NULL AND alert_key IS NULL AND kind LIKE N'credential%'
          UNION ALL
          SELECT id, N'alert' AS category, title, link, at
          FROM dbo.activity
          WHERE dismissed_at IS NULL AND alert_key IS NOT NULL
            AND ${visibleDeploymentFailure}
            AND (alert_key NOT IN (N'pc_status', N'pc_bridge_status') OR title = N'${pcOfflineAlertTitle}')
            AND (alert_key NOT LIKE N'credential:github-app:failed:%' OR recovered_at IS NULL)
            AND (alert_key NOT LIKE N'notification:%' OR
              (kind <> N'success' AND at > DATEADD(day, -${notificationExpiryDays}, SYSUTCDATETIME())))
        )`;

// Above the slowest polls seen under load and below the 25 s the Windows app waits.
const readDeadlineMs = 20_000;

export function createNowFeedStore(pool: sql.ConnectionPool, onNotificationCreated: () => void = () => {},
  deadlineMs = readDeadlineMs): NowFeedStore {
  // Every surface polls the feed, often at once. Concurrent reads share one that starts after each of them asked, so a
  // dismissal or new item written before a request is in its answer. A read still running after 5 s is not waited for,
  // and one nobody waits for any more is cancelled.
  const readFeed = sharedRead(async (signal): Promise<NowFeedSnapshot> => {
    const running = await cancellable(databaseReadRequest(pool), signal, request => request.query<RunningTaskRow>(`SELECT TOP (100)
      CAST(t.id AS varchar(19)) AS id, t.title, p.name AS project, t.agent,
      COALESCE(NULLIF(t.activity, N''), N'Running') AS activity,
      COALESCE(t.started_at, t.created_at) AS startedAt
      FROM dbo.tasks AS t
      INNER JOIN dbo.projects AS p ON p.id = t.project_id
      WHERE t.state = N'Running'
      ORDER BY COALESCE(t.started_at, t.created_at) DESC, t.id DESC;`));
    const items = await cancellable(databaseReadRequest(pool), signal, request => request.query<ActivityRow>(`${visibleActivityCte}
      SELECT TOP (100) CAST(id AS varchar(19)) AS id, category, title, link, at
      FROM visible ORDER BY visible.at DESC, visible.id DESC;`));

    return {
      running: running.recordset.map((task) => ({ ...task, startedAt: iso(task.startedAt) })),
      items: items.recordset.map((item) => ({ ...item, at: iso(item.at) })),
      updatedAt: new Date().toISOString(),
    };
  }, 5_000);
  return {
    read: () => readFeed(AbortSignal.timeout(deadlineMs)),

    async dismiss(id: string): Promise<boolean> {
      const { recordset } = await pool.request()
        .input('id', sql.BigInt, BigInt(id))
        .query<{ id: string }>(`UPDATE dbo.activity SET dismissed_at = COALESCE(dismissed_at, SYSUTCDATETIME())
          WHERE id = @id;
          SELECT CAST(id AS varchar(19)) AS id FROM dbo.activity WHERE id = @id;`);
      return recordset.length > 0;
    },

    async dismissGroup(category: string): Promise<number> {
      const { recordset } = await pool.request()
        .input('category', sql.NVarChar(16), category)
        .query<{ dismissed: number }>(`${visibleActivityCte}
          UPDATE dbo.activity SET dismissed_at = COALESCE(dismissed_at, SYSUTCDATETIME())
          WHERE id IN (SELECT id FROM visible WHERE category = @category);
          SELECT @@ROWCOUNT AS dismissed;`);
      return recordset[0]?.dismissed ?? 0;
    },

    async dismissAll(): Promise<number> {
      const { recordset } = await pool.request().query<{ dismissed: number }>(`${visibleActivityCte}
        UPDATE dbo.activity SET dismissed_at = COALESCE(dismissed_at, SYSUTCDATETIME())
        WHERE id IN (SELECT id FROM visible);
        SELECT @@ROWCOUNT AS dismissed;`);
      return recordset[0]?.dismissed ?? 0;
    },

    async recordNotification(kind, text) {
      if (!['info', 'success', 'warning', 'error'].includes(kind) ||
          typeof text !== 'string' || !text.trim() || text.length > 400) {
        throw new TypeError('Invalid activity notification');
      }
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      let created = false;
      try {
        const { recordset } = await new sql.Request(transaction).query<{ kind: string; title: string; at: Date }>(
          `SELECT kind, title, at FROM dbo.activity WITH (UPDLOCK, HOLDLOCK)
            WHERE alert_key LIKE N'notification:%' AND at > DATEADD(day, -1, SYSUTCDATETIME());`);
        const recent: RecentNotification[] = (recordset ?? []).map((row) => ({
          kind: row.kind as RecentNotification['kind'], title: row.title, at: new Date(row.at),
        }));
        const admission = admitNotification(recent, { kind: kind as RecentNotification['kind'], title: text }, new Date());
        await new sql.Request(transaction).query(`DELETE FROM dbo.activity
          WHERE alert_key LIKE N'notification:%' AND at <= DATEADD(day, -${notificationExpiryDays}, SYSUTCDATETIME());`);
        if (admission === 'admit') {
          await new sql.Request(transaction)
            .input('kind', sql.NVarChar(32), kind)
            .input('title', sql.NVarChar(400), text)
            .input('alertKey', sql.NVarChar(200), `notification:${randomUUID()}`)
            .query(`INSERT dbo.activity (area, kind, title, alert_key)
              VALUES (N'operations', @kind, @title, @alertKey);`);
          created = true;
        }
        await transaction.commit();
      } catch (error) {
        await transaction.rollback().catch(() => undefined);
        throw error;
      }
      if (created) onNotificationCreated();
    },
  };
}
