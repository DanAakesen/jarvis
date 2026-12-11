import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

// Run in the directory containing the runner's installed CLI packages.
const require = createRequire(resolve('package.json'));
const codex = require.resolve('@openai/codex/bin/codex.js');
const codexVersion = execFileSync(process.execPath, [codex, '--version'], { encoding: 'utf8' }).trim();
const version = /^codex-cli (\d+)\.(\d+)\.\d+/.exec(codexVersion);
assert.ok(version && (Number(version[1]) > 0 || Number(version[2]) >= 166),
  `The standalone Codex CLI must support GPT-6.2: ${codexVersion}`);
console.log(`Standalone ${codexVersion} meets the GPT-6.2 CLI requirement`);
const adapter = require.resolve('@agentclientprotocol/codex-acp');
const home = await mkdtemp(join(tmpdir(), 'jarvis-acp-check-'));
try {
  // A local fixture unlocks session setup. No request in this check submits a model prompt.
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
  async function request(method, params) {
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    while (true) {
      const { value, done } = await responses.next();
      assert.ok(!done, `ACP stopped before replying to ${method}`);
      const reply = JSON.parse(value);
      if (reply.id !== id) continue;
      assert.ok(!reply.error, `${method}: ${JSON.stringify(reply.error)}`);
      return reply.result;
    }
  }
  try {
    await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = await request('session/new', { cwd: home, mcpServers: [] });
    assert.ok(sessionId);
    for (const model of ['gpt-6.2-sol', 'gpt-6.2-astra']) {
      const set = (configId, value) => request('session/set_config_option', { sessionId, configId, value });
      await set('model', model);
      const { configOptions } = await set('reasoning_effort', 'high');
      for (const [id, value] of [['model', model], ['reasoning_effort', 'high']]) {
        assert.equal(configOptions.find(option => option.id === id)?.currentValue, value);
      }
      console.log(`ACP confirmed ${model} with high reasoning`);
    }
  } finally {
    child.stdin.end();
    await closed;
    clearTimeout(timeout);
  }
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
