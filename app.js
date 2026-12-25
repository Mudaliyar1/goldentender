import console from 'node:console';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { once } from 'node:events';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import mongoose from 'mongoose';
import { createApp } from './src/app.js';
import { cleanupAbandonedUploads, runAttachmentScanner } from './src/attachments.js';
import { loadConfig } from './src/config.js';
import { configureDocumentScanner } from './src/document-scanner.js';
import { cleanupExpiredTenders, migrateClosingTimestamps } from './src/tenders.js';
import { migrateImportIndexes } from './src/imports.js';
import { runImportWorker } from './src/large-imports.js';
import { runTenderDeletionWorker } from './src/tender-deletion.js';
import { runIndexMaintenanceWorker } from './src/index-maintenance.js';
import { migrateTenderReferences } from './src/tender-references.js';
import { connectDatabase, migrateAccountRoles, migrateMfaPreferences, models } from './src/db.js';
import { runMailWorker } from './src/mail-worker.js';
import { configureMedia } from './src/media.js';
import { ensurePushIndexes, runPushWorker } from './src/push.js';
import { runIndexNowWorker } from './src/indexnow.js';
import { runBrevoCleanupWorker } from './src/brevo-log-cleanup.js';


// Hosts can run this file directly from the repository root.
try {
  process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url)));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

async function startServer() {
  try {
    const config = configureDocumentScanner(loadConfig());
    if (config.port === undefined) throw new Error('Set PORT in the environment before starting the web server.');
    configureMedia(config);
    await connectDatabase(config);
    await ensurePushIndexes(config);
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
    const controller = new globalThis.AbortController();
    const cleanupTimer = setInterval(() => {
      void cleanupExpiredTenders().catch((error) => console.error('Expired tender cleanup failed', error.code || error.name));
      void cleanupAbandonedUploads().catch(error => console.error('Attachment cleanup failed', error.code || error.name));
    }, 5 * 60_000);
    cleanupTimer.unref();
    const server = createApp(config).listen(config.port, config.bindHost);
    await once(server, 'listening');
    console.log(`Golden Tender listening on port ${config.port}`);
    console.log(`Outbound mail uses ${config.mailTransport} sender ${config.senderName} <${config.senderEmail || 'not configured'}>.`);
    const scanner = runAttachmentScanner(config, controller.signal);
    const imports = runImportWorker(controller.signal);
    const deletions = runTenderDeletionWorker(controller.signal);
    const maintenance = runIndexMaintenanceWorker(controller.signal);
    const push = runPushWorker(config, controller.signal);
    const indexNow = runIndexNowWorker(config, controller.signal);
    const brevoCleanup = runBrevoCleanupWorker(config, controller.signal);
    const mail = config.mailWorker === 'inline' ? runMailWorker(config, controller.signal) : undefined;
    // Large multipart uploads may take longer than a fixed total request deadline.
    // Idle connections are still bounded; attachment routes apply their own streaming timeouts.
    server.requestTimeout = 0;
    server.setTimeout(25_000);
    server.headersTimeout = 12_000;
    server.prependListener('request', (req, res) => {
      const streamingUpload = req.method === 'POST'
        && /^\/admin\/(?:imports|tenders\/(?:new|[a-f0-9]{24}(?:\/documents)?))\/?(?:\?|$)/i.test(req.url)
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
          await Promise.all([mail, scanner, imports, deletions, maintenance, push, indexNow, brevoCleanup]);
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
}

void startServer();
