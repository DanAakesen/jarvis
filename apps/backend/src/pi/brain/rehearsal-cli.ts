import { createSettingsStore } from '../../database/settings-store.js';
import { createPiBackgroundSettings } from '../background-settings.js';
import { createBrainRouteGate } from './route.js';
import { createPiPriorityScorer } from './scorer.js';
import { DefaultAzureCredential } from '@azure/identity';
import { request as httpRequest } from 'node:http';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '../../config.js';
import { createArmModelCatalogueReader, fallbackModelCatalogue } from '../../core/model-catalog.js';
import { loadDatabaseConfig } from '../../database/config.js';
import { createDatabase } from '../../database/lifecycle.js';
import { createProactiveStore } from '../../database/proactive-store.js';
import { createFoundryPriorityScorer } from '../../proactive/events/priority/model-scorer.js';
import { SCREEN_WINDOW } from '../../proactive/events/priority/service.js';
import { createRehearsalRunner, parseRehearsalRequest, type RehearsalRequest } from './rehearsal.js';
import { REHEARSAL_PATH, REHEARSAL_PORT, sqlRehearsalSources } from './rehearsal-server.js';

const usage = `Usage: node dist/pi/brain/rehearsal-cli.js (--since <ISO> [--until <ISO>] | --ids <uuid,...>)
  [--limit <n>] [--at <ISO>] [--free-turn] [--show-wake] [--wake]
       node dist/pi/brain/rehearsal-cli.js --look --at <ISO> [--since <ISO> [--until <ISO>] | --ids <uuid,...>] [...]
Replays recorded PI events through screening, the plan, the claim and the gates of a wake, without sending anything.
  --look       rehearse the 07:00 or 18:00 scheduled look of the slot at or before --at, over the given events or none
  --wake       ask the running backend in this container to run the wake too, on the active route, in rehearsal mode
  --limit      events to load, oldest first (default 50, at most ${SCREEN_WINDOW})
  --at         the time the rehearsal runs at (default: one second after the last loaded event arrived)
  --free-turn  pretend a turn is free now (no spacing, daily turn fuse or spend today)
  --show-wake  print the message the wake would have been given`;

export function rehearsalArguments(args: readonly string[]): RehearsalRequest | undefined {
  const { values } = parseArgs({
    args: [...args], strict: true, allowPositionals: false,
    options: {
      since: { type: 'string' }, until: { type: 'string' }, ids: { type: 'string' }, limit: { type: 'string' },
      at: { type: 'string' }, 'free-turn': { type: 'boolean' }, 'show-wake': { type: 'boolean' }, wake: { type: 'boolean' },
      look: { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  if (values.help) return undefined;
  if (values.limit !== undefined && !/^\d+$/u.test(values.limit)) throw new RangeError(`--limit is a whole number from 1 to ${SCREEN_WINDOW}.`);
  return parseRehearsalRequest({
    ...(values.ids !== undefined ? { ids: values.ids.split(',').map((id) => id.trim()).filter(Boolean) } : {}),
    ...(values.since !== undefined ? { since: values.since } : {}),
    ...(values.until !== undefined ? { until: values.until } : {}),
    ...(values.limit !== undefined ? { limit: Number(values.limit) } : {}),
    ...(values.at !== undefined ? { at: values.at } : {}),
    freeTurn: values['free-turn'] === true, showWake: values['show-wake'] === true, wake: values.wake === true,
    look: values.look === true,
  });
}

/** Hands the rehearsal to the running backend over its loopback door and prints its answer. */
function rehearseInServer(request: RehearsalRequest): Promise<void> {
  const body = JSON.stringify(request);
  return new Promise((resolve, reject) => {
    const call = httpRequest({
      host: '127.0.0.1', port: REHEARSAL_PORT, path: REHEARSAL_PATH, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (response) => {
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => process.stdout.write(chunk));
      response.on('end', () => {
        if (response.statusCode !== 200) process.exitCode = response.statusCode === 409 ? 2 : 1;
        resolve();
      });
      response.on('error', reject);
    });
    call.on('error', (error: NodeJS.ErrnoException) => reject(new RangeError(
      `The backend's rehearsal door on 127.0.0.1:${REHEARSAL_PORT} did not answer (${error.code ?? 'unknown'}); --wake runs only inside the backend's container.`)));
    call.end(body);
  });
}

async function main(args: readonly string[]): Promise<void> {
  const parsed = rehearsalArguments(args);
  if (!parsed) { process.stdout.write(`${usage}
`); return; }
  if (parsed.wake) { await rehearseInServer(parsed); return; }
  const config = loadConfig();
  const sqlConfig = loadDatabaseConfig();
  if (!sqlConfig) throw new Error('The SQL configuration is required.');
  const owner = config.auth.ownerObjectId;
  const managedIdentityClientId = process.env.SQL_MANAGED_IDENTITY_CLIENT_ID;
  const credential = new DefaultAzureCredential(managedIdentityClientId ? { managedIdentityClientId } : {});
  const token = async (scope: string, signal?: AbortSignal) => {
    const result = await credential.getToken(scope, signal ? { abortSignal: signal } : {});
    if (!result) throw new Error('Token unavailable');
    return result.token;
  };
  const database = createDatabase(sqlConfig);
  try {
    await database.initialize();
    const modelCatalogue = config.foundryAccountResourceId
      ? createArmModelCatalogueReader({ resourceId: config.foundryAccountResourceId, getToken: token })
      : { read: async () => fallbackModelCatalogue() };
    const settingsStore = createSettingsStore(database.pool);
    const background = createPiBackgroundSettings({ settingsStore, modelCatalogue });
    const direct = config.foundryProjectEndpoint && createPiPriorityScorer({
      projectEndpoint: config.foundryProjectEndpoint, getToken: token, selection: background.selection,
    });
    const gate = createBrainRouteGate(settingsStore, direct ? ['legacy', 'direct'] : ['legacy']);
    const runner = createRehearsalRunner({
      route: {
        holds: gate.holds,
        async claimable() {
          const selected = await gate.claimable();
          if ('pin' in selected && selected.pin.route === 'direct') await background.refresh(true);
          return selected;
        },
      },
      brainSelection: background.selection,
      ...(direct ? { pi: { model: () => background.selection()?.model, scorer: direct } } : {}),
      ...sqlRehearsalSources(database.pool, owner, createProactiveStore(database.pool, owner)),
      owner, timeZone: config.googleTimeZone ?? 'Europe/Copenhagen',
      scorer: createFoundryPriorityScorer({
        modelCatalogue,
        getCredentialToken: token,
        foundryProjectEndpoint: config.foundryProjectEndpoint,
      }),
    });
    const result = await runner.run(parsed);
    process.stdout.write(result.text);
    if (result.status !== 'done') process.exitCode = result.status === 'refused' ? 2 : 1;
  } finally {
    await database.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    // Only the error class and a message the command wrote itself; never data.
    process.stderr.write(error instanceof RangeError ? `${error.message}\n${usage}\n` : `PI rehearsal failed (${error instanceof Error ? error.name : 'unknown'}).\n`);
    process.exitCode = 1;
  });
}
