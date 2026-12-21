import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readMigrations } from './migrations.js';
import { createNowFeedStore } from './now-feed-store.js';
import { createWebhookDeliveryStore } from './webhook-delivery-store.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database });
const repository = 'example/jarvis';
const deliveries = createWebhookDeliveryStore(pool);
const feed = createNowFeedStore(pool);
let deploymentId = 9_000;

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
  await applyMigrations(pool, await readMigrations());
  await pool.request().batch(`INSERT dbo.projects (name, repo, default_branch, default_agent, policy, sandbox_size, tech)
    VALUES (N'Jarvis', N'example/jarvis', N'main', N'copilot', N'deliver_pr', N'1x2', N'node');`);
});

beforeEach(async () => {
  await pool.request().batch('DELETE FROM dbo.activity; DELETE FROM dbo.deployment_failure_receipts;');
});

afterAll(async () => {
  await pool.close();
  if (administrator.connected) {
    await administrator.request().batch(`ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
      DROP DATABASE [${database}];`);
  }
  await administrator.close();
});

// The alert comes through the real webhook producer, so the feed rule is held to what that producer writes.
async function failDeployment(environment: string): Promise<void> {
  deploymentId += 1;
  const recorded = await deliveries.record({
    deliveryId: randomUUID(), event: 'deployment_status', outcome: 'ok',
    mapping: {
      kind: 'deployment_status', repository, id: deploymentId, sha: 'a'.repeat(40), environment,
      status: 'failure', at: new Date().toISOString(),
    },
  });
  expect(recorded).toBe(true);
}

async function insertActivity(kind: string, title: string, alertKey: string | null): Promise<void> {
  await pool.request()
    .input('kind', sql.NVarChar(64), kind).input('title', sql.NVarChar(400), title).input('alertKey', sql.NVarChar(200), alertKey)
    .query(`INSERT dbo.activity (area, kind, title, alert_key) VALUES (N'operations', @kind, @title, @alertKey);`);
}

async function titles(): Promise<string[]> {
  return (await feed.read()).items.map((item) => item.title);
}

async function storedFailures(): Promise<{ title: string; dismissed: boolean }[]> {
  const { recordset } = await pool.request().query<{ title: string; dismissed: boolean }>(
    `SELECT title, CAST(CASE WHEN dismissed_at IS NULL THEN 0 ELSE 1 END AS bit) AS dismissed
      FROM dbo.activity WHERE kind = N'deployment_failure' ORDER BY id;`);
  return recordset;
}

it('shows nothing for a lone failed TestFlight deployment and keeps its record', async () => {
  await failDeployment('ios-testflight');
  await failDeployment('iOS-TestFlight');

  expect((await feed.read()).items).toEqual([]);
  expect(await storedFailures()).toEqual([
    { title: 'Deployment failed: ios-testflight', dismissed: false },
    { title: 'Deployment failed: iOS-TestFlight', dismissed: false },
  ]);
});

it('keeps every other alert in the feed beside a hidden TestFlight failure', async () => {
  await failDeployment('production');
  await failDeployment('ios-testflight');
  await insertActivity('deployment_failure', 'Deployment failed: ios-testflight', null);
  await insertActivity('release_published', 'Release 12 published', null);
  await insertActivity('factory_workflow_failure', 'Checks failed on Fix health check', 'factory-workflow:7:1');
  await insertActivity('credential_expiry', 'GitHub token expires soon', null);
  await insertActivity('deployment_failure', 'Deployment failed: ios-testflight-staging', 'deployment:1:legit:1');

  expect((await titles()).sort()).toEqual([
    'Checks failed on Fix health check',
    'Deployment failed: ios-testflight-staging',
    'Deployment failed: production',
    'GitHub token expires soon',
    'Release 12 published',
  ]);
});

it('leaves hidden TestFlight failures untouched when the visible feed is dismissed', async () => {
  await failDeployment('production');
  await failDeployment('ios-testflight');

  expect(await feed.dismissGroup('alert')).toBe(1);
  expect(await feed.dismissAll()).toBe(0);
  expect(await titles()).toEqual([]);
  expect(await storedFailures()).toEqual([
    { title: 'Deployment failed: production', dismissed: true },
    { title: 'Deployment failed: ios-testflight', dismissed: false },
  ]);
});
