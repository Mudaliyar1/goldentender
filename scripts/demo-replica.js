import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const dbPath = fileURLToPath(new URL('../var/mongo-demo-replica', import.meta.url));
const mongoUri = 'mongodb://127.0.0.1:27019/?replicaSet=goldenTenderDemo';
const startWeb = process.argv.includes('--web');
const port = process.env.PORT;
if (startWeb && !port) throw new Error('Set PORT in the environment before starting the demo web server.');
await mkdir(dbPath, { recursive: true });

const replica = await MongoMemoryReplSet.create({
  instanceOpts: [{ port: 27019, ip: '127.0.0.1', dbPath }],
  replSet: { count: 1, name: 'goldenTenderDemo', ip: '127.0.0.1', storageEngine: 'wiredTiger' },
});
console.log(`Local demo MongoDB is ready at ${mongoUri}`);

const stopped = new Promise((stop) => {
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
});
try {
  if (startWeb) {
    const web = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], {
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'development', PORT: port, APP_ORIGIN: `http://localhost:${port}`, APP_BIND_HOST: '127.0.0.1',
        MONGODB_URI: mongoUri, MONGODB_DB_NAME: 'golden_tender_demo', MAIL_TRANSPORT: 'local', MAIL_WORKER: 'external',
        ALLOW_INDEXING: 'false', STAGING_PASSWORD: '', TRUST_PROXY_HOPS: '0', TRUST_PROXY_CIDRS: '',
        SESSION_SECRET: process.env.SESSION_SECRET || randomBytes(32).toString('hex') },
    });
    const exit = once(web, 'exit');
    await Promise.race([exit, stopped]);
    if (web.exitCode === null && web.signalCode === null) web.kill();
    const [code] = await exit;
    process.exitCode = code ?? 0;
  } else {
    await stopped;
  }
} finally {
  await replica.stop({ doCleanup: false, force: false });
}
