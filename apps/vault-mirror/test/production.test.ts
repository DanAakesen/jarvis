import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProductionDependencies } from '../src/runner/production.js';
import { checksum } from '../src/runner/state.js';
import { AzureMirrorStorage } from '../src/runner/storage.js';
import { policyData } from './fixtures.js';

const { getSecret, blob, responses } = vi.hoisted(() => {
  // One blob that enforces ETag conditions the way Azure does.
  let version = 0;
  let bytes = Buffer.alloc(0);
  let metadata: Record<string, string> = {};
  const etag = () => `"${version}"`;
  const responses = { omitEtag: false };
  return {
    getSecret: vi.fn(),
    responses,
    blob: {
      uploadData: async (data: Uint8Array, options: {
        conditions?: { ifMatch?: string; ifNoneMatch?: string }; metadata?: Record<string, string>;
      }) => {
        const { ifMatch, ifNoneMatch } = options.conditions ?? {};
        if (ifNoneMatch === '*' && version > 0 || ifMatch !== undefined && ifMatch !== etag()) {
          throw Object.assign(new Error('condition not met'), { statusCode: 412 });
        }
        version++;
        bytes = Buffer.from(data);
        metadata = options.metadata ?? {};
        return responses.omitEtag ? {} : { etag: etag() };
      },
      getProperties: async () => ({ etag: etag(), contentLength: bytes.byteLength, metadata }),
      downloadToBuffer: async () => bytes,
      getBlobLeaseClient: () => ({
        leaseId: 'synthetic-lease', acquireLease: async () => {}, renewLease: async () => {},
        releaseLease: async () => {},
      }),
    },
  };
});

vi.mock('@azure/storage-blob', () => ({
  BlobServiceClient: class { getContainerClient() { return { getBlockBlobClient: () => blob }; } },
}));
vi.mock('@azure/keyvault-secrets', () => ({
  SecretClient: class { getSecret = getSecret; },
}));
vi.mock('@azure/identity', () => ({
  ManagedIdentityCredential: class {},
}));

const config = {
  keyVaultUri: 'https://example.vault.azure.net',
  managedIdentityClientId: 'synthetic-client-id',
  githubAppId: '123456',
  storageUrl: 'https://example.blob.core.windows.net',
  writeBack: 'dry-run' as const,
  maxChanged: 25,
  maxDeletes: 3,
};

beforeEach(() => {
  getSecret.mockReset();
});

describe('mirror state storage', () => {
  it('saves twice under one lease, each save built on the one before', async () => {
    const storage = new AzureMirrorStorage(config.storageUrl, {} as never);
    const signal = new AbortController().signal;
    const acquired = await storage.acquireLease(signal);
    if (acquired.busy) throw new Error('lease-busy');
    for (const bytes of [Buffer.from('before upload'), Buffer.from('after upload')]) {
      await acquired.lease.upload(bytes, checksum(bytes), signal);
    }
    const next = await storage.acquireLease(signal);
    expect(next.busy ? null : Buffer.from(next.lease.archive!).toString()).toBe('after upload');
  });

  it('refuses a further save once a save returned no ETag to build on', async () => {
    const storage = new AzureMirrorStorage(config.storageUrl, {} as never);
    const signal = new AbortController().signal;
    const acquired = await storage.acquireLease(signal);
    if (acquired.busy) throw new Error('lease-busy');
    responses.omitEtag = true;
    const first = Buffer.from('saved');
    await acquired.lease.upload(first, checksum(first), signal);
    responses.omitEtag = false;
    const second = Buffer.from('unconditional');
    await expect(acquired.lease.upload(second, checksum(second), signal)).rejects.toThrow();
    const next = await storage.acquireLease(signal);
    expect(next.busy ? null : Buffer.from(next.lease.archive!).toString()).toBe('saved');
  });
});

describe('Key Vault failure classification', () => {
  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [429, 'unexpected'],
    [500, 'unexpected'],
    [503, 'unexpected'],
    [undefined, 'unexpected'],
  ] as const)('classifies status %s as %s', async (statusCode, reason) => {
    getSecret.mockImplementation(async (name: string) => {
      if (name === 'obsidian-auth-token') {
        throw Object.assign(new Error('synthetic provider response'), {
          ...(statusCode === undefined ? {} : { statusCode }),
        });
      }
      return {
        value: name === 'vault-mirror-policy' ? JSON.stringify(policyData)
          : name === 'obsidian-vault' ? 'synthetic-vault'
            : name === 'github-app-private-key' ? 'synthetic-private-key'
              : undefined,
      };
    });
    const dependencies = createProductionDependencies(config);

    await expect(dependencies.readSecrets(new AbortController().signal))
      .rejects.toMatchObject({ message: reason });
  });

  it('treats an absent optional password as a normal configuration', async () => {
    getSecret.mockImplementation(async (name: string) => {
      if (name === 'obsidian-vault-password') {
        throw Object.assign(new Error('not found'), { statusCode: 404 });
      }
      return {
        value: name === 'vault-mirror-policy' ? JSON.stringify(policyData)
          : name === 'obsidian-vault' ? 'synthetic-vault'
            : name === 'github-app-private-key' ? 'synthetic-private-key'
              : 'synthetic-token',
      };
    });
    const dependencies = createProductionDependencies(config);

    await expect(dependencies.readSecrets(new AbortController().signal))
      .resolves.toMatchObject({ vaultName: 'synthetic-vault' });
  });

  it.each(['obsidian-auth-token', 'obsidian-vault', 'github-app-private-key'])(
    'classifies a missing required secret %s as auth',
    async (missingSecret) => {
      getSecret.mockImplementation(async (name: string) => {
        if (name === missingSecret) {
          throw Object.assign(new Error('not found'), { statusCode: 404 });
        }
        return {
          value: name === 'vault-mirror-policy' ? JSON.stringify(policyData)
            : name === 'obsidian-vault' ? 'synthetic-vault'
              : name === 'github-app-private-key' ? 'synthetic-private-key'
                : 'synthetic-token',
        };
      });
      const dependencies = createProductionDependencies(config);

      await expect(dependencies.readSecrets(new AbortController().signal))
        .rejects.toMatchObject({ message: 'auth' });
    },
  );

  it.each(['obsidian-auth-token', 'obsidian-vault', 'github-app-private-key'])(
    'classifies a blank required secret %s as auth',
    async (blankSecret) => {
      getSecret.mockImplementation(async (name: string) => ({
        value: name === blankSecret ? ' \t '
          : name === 'vault-mirror-policy' ? JSON.stringify(policyData)
            : name === 'obsidian-vault' ? 'synthetic-vault'
              : name === 'github-app-private-key' ? 'synthetic-private-key'
                : 'synthetic-token',
      }));
      const dependencies = createProductionDependencies(config);

      await expect(dependencies.readSecrets(new AbortController().signal))
        .rejects.toMatchObject({ message: 'auth' });
    },
  );

  it('keeps a required-secret 5xx as unexpected', async () => {
    getSecret.mockImplementation(async (name: string) => {
      if (name === 'github-app-private-key') {
        throw Object.assign(new Error('service unavailable'), { statusCode: 503 });
      }
      return {
        value: name === 'vault-mirror-policy' ? JSON.stringify(policyData)
          : name === 'obsidian-vault' ? 'synthetic-vault'
            : 'synthetic-token',
      };
    });
    const dependencies = createProductionDependencies(config);

    await expect(dependencies.readSecrets(new AbortController().signal))
      .rejects.toMatchObject({ message: 'unexpected' });
  });

  it('logs fixed guard evidence and per-direction counts without private paths', () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dependencies = createProductionDependencies(config);
    dependencies.log?.({
      outcome: 'needs-attention',
      reason: 'guard-tripped',
      guardReasons: ['max-changed-G'],
      changedOnGitHub: 26,
      changedOnObsidian: 11,
      deletedOnGitHub: 0,
      deletedOnObsidian: 0,
      deferredOnGitHub: 1,
      deferredOnObsidian: 0,
      privatePath: 'Notes/private.md',
    });
    const summary = JSON.parse(String(output.mock.calls[0]?.[0]));
    expect(summary).toEqual({
      outcome: 'needs-attention',
      reason: 'guard-tripped',
      guardReasons: ['max-changed-G'],
      changedOnGitHub: 26,
      changedOnObsidian: 11,
      deletedOnGitHub: 0,
      deletedOnObsidian: 0,
      deferredOnGitHub: 1,
      deferredOnObsidian: 0,
    });
    output.mockRestore();
  });
});
