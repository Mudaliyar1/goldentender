import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const dbPath = fileURLToPath(new URL('../var/mongo-demo-replica', import.meta.url));
await mkdir(dbPath, { recursive: true });

const replica = await MongoMemoryReplSet.create({
  instanceOpts: [{ port: 27019, ip: '127.0.0.1', dbPath }],
  replSet: { count: 1, name: 'goldenTenderDemo', ip: '127.0.0.1', storageEngine: 'wiredTiger' },
});
console.log('Local demo MongoDB is ready at mongodb://127.0.0.1:27019/?replicaSet=goldenTenderDemo');

try {
  await new Promise((stop) => {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
} finally {
  await replica.stop({ doCleanup: false, force: false });
}
