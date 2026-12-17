import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const CODEX_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
export const CODEX_REASONING_EFFORT_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;

export function isCodexModelId(value) {
  return typeof value === 'string' && CODEX_MODEL_ID_PATTERN.test(value);
}

export function isCodexReasoningEffort(value) {
  return typeof value === 'string' && value !== 'default' && CODEX_REASONING_EFFORT_PATTERN.test(value);
}

export function extractConfigOptionValues(configOptions, optionId) {
  if (!Array.isArray(configOptions)) return [];
  const option = configOptions.find((entry) => entry && entry.id === optionId);
  if (!option || !Array.isArray(option.options)) return [];
  const values = [];
  const seen = new Set();
  for (const item of option.options) {
    const value = typeof item === 'string' ? item : item?.value;
    if (typeof value === 'string' && !seen.has(value)) {
      seen.add(value);
      values.push(value);
    }
  }
  return values;
}

export function extractConfigCurrentValue(configOptions, optionId) {
  if (!Array.isArray(configOptions)) return undefined;
  const option = configOptions.find((entry) => entry && entry.id === optionId);
  return typeof option?.currentValue === 'string' ? option.currentValue : undefined;
}

export function buildCodexCatalogue({
  bundled,
  acpModels,
  acpModelEfforts,
  acpModelDefaultEfforts = new Map(),
  codexCliVersion,
  codexAcpVersion,
  generatedAt = new Date().toISOString(),
}) {
  assert.ok(typeof codexCliVersion === 'string' && codexCliVersion.trim().length > 0,
    'codexCliVersion is required');
  assert.ok(bundled && Array.isArray(bundled.models),
    'Bundled Codex model list must be an object with a models array');
  assert.ok(Array.isArray(acpModels) && acpModels.length > 0,
    'ACP session/new must advertise at least one selectable Codex model');

  const acpModelSet = new Set(acpModels.filter(isCodexModelId));
  const bundledById = new Map();
  for (const entry of bundled.models) {
    if (!entry || typeof entry !== 'object') continue;
    const id = entry.slug;
    if (!isCodexModelId(id) || bundledById.has(id)) continue;
    if (entry.visibility !== 'list' || entry.supported_in_api !== true) continue;
    bundledById.set(id, entry);
  }

  const orderedIds = [];
  const seenIds = new Set();
  for (const id of acpModels) {
    if (bundledById.has(id) && !seenIds.has(id)) {
      seenIds.add(id);
      orderedIds.push(id);
    }
  }
  for (const id of bundledById.keys()) {
    if (acpModelSet.has(id) && !seenIds.has(id)) {
      seenIds.add(id);
      orderedIds.push(id);
    }
  }

  const models = [];
  for (const id of orderedIds) {
    const entry = bundledById.get(id);
    const advertisedEfforts = acpModelEfforts instanceof Map
      ? acpModelEfforts.get(id)
      : acpModelEfforts?.[id];
    if (!Array.isArray(advertisedEfforts)) continue;
    const reasoningEfforts = [];
    const seenEfforts = new Set();
    for (const effort of advertisedEfforts) {
      if (isCodexReasoningEffort(effort) && !seenEfforts.has(effort)) {
        seenEfforts.add(effort);
        reasoningEfforts.push(effort);
      }
    }
    if (reasoningEfforts.length === 0) continue;

    const acpDefault = acpModelDefaultEfforts instanceof Map
      ? acpModelDefaultEfforts.get(id)
      : acpModelDefaultEfforts?.[id];
    const bundledDefault = typeof entry.default_reasoning_level === 'string'
      ? entry.default_reasoning_level
      : undefined;
    const defaultReasoningEffort = [acpDefault, bundledDefault].find(
      (candidate) => candidate !== undefined && reasoningEfforts.includes(candidate),
    );
    const name = typeof entry.display_name === 'string' && entry.display_name.trim()
      ? entry.display_name.trim().slice(0, 128)
      : undefined;

    models.push({
      id,
      ...(name ? { name } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      reasoningEfforts,
    });
  }

  assert.ok(models.length > 0,
    'No usable visible Codex models matched both the bundled CLI list and ACP selection');

  return {
    schemaVersion: 1,
    source: 'runner',
    codexCliVersion: codexCliVersion.trim(),
    ...(typeof codexAcpVersion === 'string' && codexAcpVersion.trim()
      ? { codexAcpVersion: codexAcpVersion.trim() }
      : {}),
    generatedAt,
    models,
  };
}

export async function withOfflineAcpSession({ toolsDir = process.cwd(), home }, run) {
  const require = createRequire(resolve(toolsDir, 'package.json'));
  const adapter = require.resolve('@agentclientprotocol/codex-acp');
  // A local fixture unlocks session setup. No request submits a model prompt.
  await writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'offline-fixture' }), { mode: 0o600 });
  await writeFile(join(home, 'config.toml'), 'chatgpt_base_url = "http://127.0.0.1:9"\n');
  const child = spawn(process.execPath, [adapter], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), USERPROFILE: home }),
      HOME: home,
      CODEX_HOME: home,
      HTTPS_PROXY: 'http://127.0.0.1:9',
      HTTP_PROXY: 'http://127.0.0.1:9',
      OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
      GIT_ALLOW_PROTOCOL: 'file',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 60_000);
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let nextId = 0;

  async function requestRaw(method, params) {
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    while (true) {
      const { value, done } = await responses.next();
      assert.ok(!done, `ACP stopped before replying to ${method}`);
      const reply = JSON.parse(value);
      if (reply.id !== id) continue;
      return reply;
    }
  }

  async function request(method, params) {
    const reply = await requestRaw(method, params);
    assert.ok(!reply.error, `${method}: ${JSON.stringify(reply.error)}`);
    return reply.result;
  }

  try {
    await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const session = await request('session/new', { cwd: home, mcpServers: [] });
    assert.ok(session?.sessionId, 'ACP session/new did not return a sessionId');
    return await run({ sessionId: session.sessionId, initialConfigOptions: session.configOptions ?? [], request, requestRaw });
  } finally {
    child.stdin.end();
    await closed;
    clearTimeout(timeout);
  }
}

export async function discoverCodexModels({ toolsDir = process.cwd(), generatedAt = new Date().toISOString() } = {}) {
  const require = createRequire(resolve(toolsDir, 'package.json'));
  const codexBin = require.resolve('@openai/codex/bin/codex.js');
  const codexPkg = JSON.parse(await readFile(require.resolve('@openai/codex/package.json'), 'utf8'));
  const acpPkg = JSON.parse(await readFile(require.resolve('@agentclientprotocol/codex-acp/package.json'), 'utf8'));
  const codexCliVersion = String(codexPkg.version ?? '').trim();
  const codexAcpVersion = String(acpPkg.version ?? '').trim();

  const home = await mkdtemp(join(tmpdir(), 'jarvis-codex-models-'));
  try {
    const bundledOutput = execFileSync(process.execPath, [codexBin, 'debug', 'models', '--bundled'], {
      cwd: home,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), USERPROFILE: home }),
        HOME: home,
        CODEX_HOME: home,
        HTTPS_PROXY: 'http://127.0.0.1:9',
        HTTP_PROXY: 'http://127.0.0.1:9',
        OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
      },
      maxBuffer: 16 * 1024 * 1024,
    });
    const bundled = JSON.parse(bundledOutput);

    const visibleBundledIds = new Set(
      (bundled.models ?? [])
        .filter((entry) => entry && entry.visibility === 'list' && entry.supported_in_api === true && isCodexModelId(entry.slug))
        .map((entry) => entry.slug),
    );

    return await withOfflineAcpSession({ toolsDir, home }, async ({ sessionId, initialConfigOptions, requestRaw }) => {
      const acpModels = extractConfigOptionValues(initialConfigOptions, 'model');
      const acpModelEfforts = new Map();
      const acpModelDefaultEfforts = new Map();
      const selectableAcpModels = [];

      for (const modelId of acpModels) {
        if (!visibleBundledIds.has(modelId)) continue;
        const reply = await requestRaw('session/set_config_option', {
          sessionId,
          configId: 'model',
          value: modelId,
        });
        if (reply.error) continue;
        const configOptions = reply.result?.configOptions ?? [];
        if (extractConfigCurrentValue(configOptions, 'model') !== modelId) continue;
        const efforts = extractConfigOptionValues(configOptions, 'reasoning_effort');
        const currentEffort = extractConfigCurrentValue(configOptions, 'reasoning_effort');
        selectableAcpModels.push(modelId);
        acpModelEfforts.set(modelId, efforts);
        if (currentEffort) acpModelDefaultEfforts.set(modelId, currentEffort);
      }

      return buildCodexCatalogue({
        bundled,
        acpModels: selectableAcpModels,
        acpModelEfforts,
        acpModelDefaultEfforts,
        codexCliVersion,
        codexAcpVersion,
        generatedAt,
      });
    });
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function main() {
  const args = process.argv.slice(2);
  let outputPath;
  let toolsDir = process.cwd();
  let printStdout = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--output') {
      outputPath = args[++index];
      assert.ok(outputPath, '--output requires a file path');
    } else if (arg === '--tools-dir') {
      toolsDir = args[++index];
      assert.ok(toolsDir, '--tools-dir requires a directory path');
    } else if (arg === '--stdout') {
      printStdout = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const catalogue = await discoverCodexModels({ toolsDir });
  const text = `${JSON.stringify(catalogue, null, 2)}\n`;
  if (outputPath) {
    await writeFile(resolve(outputPath), text, 'utf8');
  }
  if (printStdout || !outputPath) {
    process.stdout.write(text);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
