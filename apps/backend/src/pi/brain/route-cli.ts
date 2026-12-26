import { DefaultAzureCredential } from '@azure/identity';
import sql from 'mssql';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../../config.js';
import { verifyPiDeployment } from './composition.js';
import type { PiBrainSelection } from '../gateway.js';
import { createArmModelCatalogueReader } from '../../core/model-catalog.js';
import { loadDatabaseConfig } from '../../database/config.js';
import { createProactiveEventStore } from '../../database/proactive-event-store.js';
import { createProactiveStore } from '../../database/proactive-store.js';
import { createSettingsStore } from '../../database/settings-store.js';
import { createPiBackgroundSettings, parsePiBackgroundSelection, PI_BACKGROUND_MODEL_KEY } from '../background-settings.js';
import { readBrainRoute } from './route.js';
import { switchBrainRoute } from './transition.js';

/** Container operator command. No public endpoint, schema initialization, model inference or implicit model change. */
async function main(args: string[]) {
  const [command, epoch, model, reasoningEffort] = args;
  const seed = command === 'direct' && args.length === 4 && model && reasoningEffort
    ? { model, reasoningEffort } : undefined;
  if (!(command === 'status' && args.length === 1) &&
      !((command === 'direct' || command === 'legacy') && (args.length === 2 || seed) && /^\d+$/u.test(epoch!) &&
        Number.isSafeInteger(Number(epoch)))) {
    throw new Error('Invalid arguments');
  }
  const config = loadConfig();
  const database = loadDatabaseConfig();
  if (!database || !config.pi || !config.proactiveEnabled) throw new Error('PI unavailable');
  const pool = new sql.ConnectionPool(database);
  try {
    await pool.connect();
    const settings = createSettingsStore(pool);
    const owner = config.auth.ownerObjectId;
    const queue = createProactiveEventStore(pool, owner);
    const { runs } = createProactiveStore(pool, owner);
    const status = async () => {
      const at = new Date();
      const route = await readBrainRoute(settings);
      if (!route) throw new Error('Route unavailable');
      const model = parsePiBackgroundSelection(await settings.readInternal!(PI_BACKGROUND_MODEL_KEY));
      const { leased, pending } = await queue.recovery(at);
      const reviews = await pool.request().input('owner', sql.UniqueIdentifier, owner)
        .query<{ pending: number; started: number; held: number }>(`SELECT
          COUNT(CASE WHEN inbox_review IN ('scheduled', 'catchup', 'manual') AND inbox_review_claim IS NULL
            AND ISNULL(inbox_review_deferrals, 0) < 3 THEN 1 END) AS pending,
          COUNT(CASE WHEN inbox_review_deferrals >= 3 THEN 1 END) AS held,
          COUNT(CASE WHEN inbox_review = 'started' OR inbox_review_claim IS NOT NULL THEN 1 END) AS started
          FROM (
            SELECT inbox_review, inbox_review_claim, inbox_review_deferrals
              FROM dbo.pi_message WHERE owner_object_id = @owner AND inbox_review IS NOT NULL
            UNION ALL
            SELECT [trigger], inbox_review_claim, inbox_review_deferrals
              FROM dbo.proactive_runs WHERE owner_object_id = @owner AND inbox_review_deferrals IS NOT NULL
          ) reviews;`);
      return { route, savedPI: model ?? null, leased, pending, inboxReviews: reviews.recordset[0],
        workerBusy: await runs.workerBusy(at), runActive: !!await runs.running(at) };
    };
    if (command === 'status') { console.log(JSON.stringify(await status())); return; }
    if (seed && await settings.readInternal!(PI_BACKGROUND_MODEL_KEY) !== undefined) throw new Error('Already selected');
    const resourceId = config.foundryAccountResourceId;
    if (command === 'direct' && (!resourceId || !config.foundryProjectEndpoint)) throw new Error('Catalogue unavailable');
    const managedIdentityClientId = process.env.SQL_MANAGED_IDENTITY_CLIENT_ID;
    const credential = new DefaultAzureCredential(managedIdentityClientId ? { managedIdentityClientId } : {});
    const modelCatalogue = resourceId ? createArmModelCatalogueReader({
      resourceId, getToken: async (scope, signal) => (await credential.getToken(scope, { abortSignal: signal })).token,
    }) : undefined;
    const canJudge = async (deployment: string, expected?: PiBrainSelection) =>
      !!modelCatalogue && verifyPiDeployment(modelCatalogue, deployment, expected, true);
    const result = await switchBrainRoute({
      settingsStore: { readInternal: settings.readInternal!, compareAndWriteInternal: settings.compareAndWriteInternal! },
      to: command, seed, requireUnsavedSeed: true, expectedEpoch: Number(epoch), queue, runs, busy: () => false, canJudge,
      background: modelCatalogue && createPiBackgroundSettings({ settingsStore: settings, modelCatalogue, canJudge }),
    });
    const current = await status();
    console.log(JSON.stringify({ result, current }));
    if (!('pin' in result) || current.route.paused || current.route.route !== command ||
        current.route.epoch !== result.pin.epoch) process.exitCode = 2;
  } finally { await pool.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(() => {
    process.stderr.write('PI route command failed. Check status before retrying. Usage: route-cli.js status | legacy <epoch> | direct <epoch> [initial-model effort]\n');
    process.exitCode = 1;
  });
}
