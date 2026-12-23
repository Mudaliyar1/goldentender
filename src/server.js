import { once } from 'node:events';
import { clearInterval, setInterval } from 'node:timers';
import mongoose from 'mongoose';
import { createApp } from './app.js';
import { cleanupAbandonedUploads, runAttachmentScanner } from './attachments.js';
import { loadConfig } from './config.js';
import { configureDocumentScanner } from './document-scanner.js';
import { cleanupExpiredTenders, migrateClosingTimestamps } from './tenders.js';
import { migrateImportIndexes } from './imports.js';
import { migrateTenderReferences } from './tender-references.js';
import { connectDatabase, migrateAccountRoles, migrateMfaPreferences, models } from './db.js';
import { runMailWorker } from './mail-worker.js';
import { configureMedia } from './media.js';

try {
  const config = configureDocumentScanner(loadConfig());
  if (config.port === undefined) throw new Error('Set PORT in the environment before starting the web server.');
  configureMedia(config);
  await connectDatabase(config);
  const migratedAccounts = await migrateAccountRoles();
  await migrateMfaPreferences();
  await migrateTenderReferences();
  await migrateImportIndexes();
  await migrateClosingTimestamps();
  if (migratedAccounts) console.log(`Updated roles for ${migratedAccounts} existing accounts.`);
  if (!config.production) {
    await Promise.all(models.map((model) => model.init()));
    await mongoose.model('Tender').createIndexes();
  }
  await cleanupExpiredTenders().catch((error) => console.error('Expired tender cleanup failed', error.code || error.name));
  const controller = new AbortController();
  const cleanupTimer = setInterval(() => {
    void cleanupExpiredTenders().catch((error) => console.error('Expired tender cleanup failed', error.code || error.name));
    void cleanupAbandonedUploads().catch(error => console.error('Attachment cleanup failed', error.code || error.name));
  }, 5 * 60_000);
  cleanupTimer.unref();
  const server = createApp(config).listen(config.port, config.bindHost);
  await once(server, 'listening');
  console.log(`Golden Tender listening on port ${config.port}`);
  const scanner = runAttachmentScanner(config, controller.signal);
  const mail = config.mailWorker === 'inline' ? runMailWorker(config, controller.signal) : undefined;
  // Large multipart uploads may take longer than a fixed total request deadline.
  // Idle connections are still bounded; attachment routes apply their own streaming timeouts.
  server.requestTimeout = 0;
  server.setTimeout(25_000);
  server.headersTimeout = 12_000;
  server.prependListener('request', (req, res) => {
    const streamingUpload = req.method === 'POST'
      && /^\/admin\/tenders\/(?:new|[a-f0-9]{24}(?:\/documents)?)\/?(?:\?|$)/i.test(req.url)
      && /^multipart\/form-data(?:;|$)/i.test(req.headers['content-type'] || '');
    if (streamingUpload || req.complete) return;
    const timeout = setTimeout(() => {
      if (!res.headersSent) {
        res.writeHead(408, { Connection: 'close' });
        res.end();
      }
    }, 25_000);
    const clear = () => clearTimeout(timeout);
    req.once('end', clear);
    req.once('close', clear);
    res.once('finish', clear);
  });
  void cleanupAbandonedUploads().catch(error => console.error('Attachment cleanup failed', error.code || error.name));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      clearInterval(cleanupTimer);
      controller.abort();
      server.close(async () => {
        await Promise.all([mail, scanner]);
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
