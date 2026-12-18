import { once } from 'node:events';
import mongoose from 'mongoose';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { connectDatabase, migrateAccountRoles, models } from './db.js';
import { runMailWorker } from './mail-worker.js';

try {
  const config = loadConfig();
  await connectDatabase(config);
  const migratedAccounts = await migrateAccountRoles();
  if (migratedAccounts) console.log(`Updated roles for ${migratedAccounts} existing accounts.`);
  if (!config.production) await Promise.all(models.map((model) => model.init()));
  const controller = new AbortController();
  const server = createApp(config).listen(config.port, config.bindHost);
  await once(server, 'listening');
  console.log(`Golden Tender listening on port ${config.port}`);
  const mail = config.mailWorker === 'inline' ? runMailWorker(config, controller.signal) : undefined;
  server.requestTimeout = 25_000;
  server.headersTimeout = 12_000;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      controller.abort();
      server.close(async () => {
        await mail;
        await mongoose.disconnect();
        process.exit(0);
      });
    });
  }
} catch (error) {
  console.error('Startup failed', error.name, error.code || '', error.name === 'Error' ? error.message : '');
  await mongoose.disconnect();
  process.exitCode = 1;
}
