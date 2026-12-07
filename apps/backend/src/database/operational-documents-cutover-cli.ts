import { DefaultAzureCredential } from '@azure/identity';
import { SecretClient } from '@azure/keyvault-secrets';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config.js';
import { createGitHubAppTokenIssuer } from '../github-app.js';
import { createGitHubVaultReadClient } from '../vault/github-client.js';
import { createDatabase } from './lifecycle.js';
import { loadDatabaseConfig } from './config.js';
import { activateOperationalDocuments, operationalDocumentInventory, verifyOperationalDocuments } from './operational-documents-cutover.js';
import { createSqlOperationalDocuments } from './operational-documents.js';

type Mode = 'apply' | 'verify' | 'list-paths';

function modeFromArgs(args: readonly string[]): Mode {
  const modes = args.filter((arg): arg is `--${Mode}` =>
    arg === '--apply' || arg === '--verify' || arg === '--list-paths');
  if (modes.length !== 1 || args.some((arg) => !modes.includes(arg as `--${Mode}`))) {
    throw new Error('Specify exactly one of --apply, --verify, or --list-paths.');
  }
  return modes[0]!.slice(2) as Mode;
}

async function main(args: readonly string[]): Promise<void> {
  const mode = modeFromArgs(args);
  const config = loadConfig();
  if (!config.githubAppId || !config.keyVaultUri) throw new Error('Vault GitHub App configuration is required.');
  const managedIdentityClientId = process.env.SQL_MANAGED_IDENTITY_CLIENT_ID;
  const credential = new DefaultAzureCredential(managedIdentityClientId ? { managedIdentityClientId } : {});
  const secrets = new SecretClient(config.keyVaultUri, credential);
  const tokenIssuer = createGitHubAppTokenIssuer({
    appId: config.githubAppId,
    getPrivateKey: async () => {
      const { value } = await secrets.getSecret('github-app-private-key');
      if (!value) throw new Error('Vault GitHub App credential is unavailable.');
      return value;
    },
  });
  const source = createGitHubVaultReadClient({ tokenIssuer });
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('Cutover command interrupted.'));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  let database: ReturnType<typeof createDatabase> | undefined;
  try {
    if (mode === 'list-paths') {
      if (process.env.NODE_ENV === 'production') throw new Error('--list-paths is local-only.');
      const snapshot = await source.snapshot(controller.signal);
      const inventory = operationalDocumentInventory(snapshot.files);
      const included = inventory.filter(({ classification }) => classification === 'included');
      const excluded = inventory.filter(({ classification }) => classification === 'excluded');
      process.stdout.write(`${JSON.stringify({ fileCount: included.length, included, excluded }, null, 2)}\n`);
      return;
    }

    const sqlConfig = loadDatabaseConfig();
    if (!sqlConfig || sqlConfig.authentication?.type !== 'azure-active-directory-msi-app-service') {
      throw new Error('Managed Identity SQL configuration is required.');
    }
    database = createDatabase(sqlConfig);
    await database.initialize();
    const store = createSqlOperationalDocuments(database.pool, config.auth.ownerObjectId);
    const result = mode === 'apply'
      ? await activateOperationalDocuments({ source, store, signal: controller.signal })
      : await verifyOperationalDocuments({ source, store, signal: controller.signal });
    process.stdout.write(`${JSON.stringify({
      outcome: result.outcome,
      fileCount: result.fileCount,
      manifestHash: result.manifestHash,
      treeSha: result.treeSha,
    })}\n`);
    if (result.outcome === 'inactive' && mode === 'verify') process.exitCode = 2;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await database?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : error instanceof Error ? error.name : 'unknown';
    process.stderr.write(`Operational document cutover failed (${code}).\n`);
    process.exitCode = 1;
  });
}
