import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const dbPath = fileURLToPath(new URL('../var/mongo-demo-replica', import.meta.url));
const mongoHost = process.env.DEMO_MONGODB_HOST?.trim();
const mongoPort = Number(process.env.DEMO_MONGODB_PORT);
const replicaName = process.env.DEMO_MONGODB_REPLICA_SET?.trim();
if (!isIP(mongoHost || '') || !Number.isInteger(mongoPort) || mongoPort < 1 || mongoPort > 65535 || !/^[A-Za-z0-9_-]+$/.test(replicaName || '')) {
  throw new Error('Set DEMO_MONGODB_HOST, DEMO_MONGODB_PORT and DEMO_MONGODB_REPLICA_SET in the environment.');
}
const uriHost = isIP(mongoHost) === 6 ? `[${mongoHost}]` : mongoHost;
const mongoUri = `mongodb://${uriHost}:${mongoPort}/?replicaSet=${replicaName}`;
const startWeb = process.argv.includes('--web');
const port = process.env.PORT;
const appOrigin = process.env.DEMO_APP_ORIGIN?.trim() || process.env.APP_ORIGIN?.trim();
const bindHost = process.env.DEMO_APP_BIND_HOST?.trim();
const database = process.env.DEMO_MONGODB_DB_NAME?.trim();
if (startWeb && (!port || !appOrigin || !bindHost || !database?.endsWith('_demo'))) {
  throw new Error('Set PORT, APP_ORIGIN (or DEMO_APP_ORIGIN), DEMO_APP_BIND_HOST and a DEMO_MONGODB_DB_NAME ending in _demo before starting the demo website.');
}
await mkdir(dbPath, { recursive: true });

const replica = await MongoMemoryReplSet.create({
  instanceOpts: [{ port: mongoPort, ip: mongoHost, dbPath }],
  replSet: { count: 1, name: replicaName, ip: mongoHost, storageEngine: 'wiredTiger' },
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
      env: { ...process.env, NODE_ENV: 'development', PORT: port, APP_ORIGIN: appOrigin, APP_ORIGIN_ALIASES: '', APP_BIND_HOST: bindHost,
        MONGODB_URI: mongoUri, MONGODB_DB_NAME: database, MAIL_TRANSPORT: 'local', MAIL_WORKER: 'external',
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
