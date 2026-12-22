import { randomUUID } from 'node:crypto';
import { memoryMailSyncStore } from './mail-sync-memory.js';
import { describeMailSyncStoreContract } from './mail-sync-store.testkit.js';

describeMailSyncStoreContract('memory', async () => ({ store: memoryMailSyncStore(), account: () => randomUUID().replaceAll('-', '').padEnd(64, '0') }));
