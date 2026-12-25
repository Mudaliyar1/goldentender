import mongoose from 'mongoose';
import { loadConfig } from './config.js';
import { configureDocumentScanner } from './document-scanner.js';
import { cleanupAbandonedUploads, runAttachmentScanner } from './attachments.js';
import { connectDatabase, models } from './db.js';
import { runMailWorker } from './mail-worker.js';
import { migrateTenderReferences } from './tender-references.js';
import { configureMedia } from './media.js';
import { runTenderDeletionWorker } from './tender-deletion.js';
import { runIndexMaintenanceWorker } from './index-maintenance.js';
import { ensurePushIndexes, runPushWorker } from './push.js';
import { runIndexNowWorker } from './indexnow.js';
import { runBrevoCleanupWorker } from './brevo-log-cleanup.js';

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
try {
  const config = configureDocumentScanner(loadConfig());
  configureMedia(config);
  await connectDatabase(config);
  await ensurePushIndexes(config);
  await migrateTenderReferences();
  if (!config.production) await Promise.all(models.map((model) => model.init()));
  console.log('Golden Tender worker started.');
  console.log(`Outbound mail uses ${config.mailTransport} sender ${config.senderName} <${config.senderEmail || 'not configured'}>.`);
  await cleanupAbandonedUploads().catch(error => console.error('Attachment cleanup failed', error.code || error.name));
  await Promise.all([runMailWorker(config, controller.signal), runAttachmentScanner(config, controller.signal), runTenderDeletionWorker(controller.signal), runIndexMaintenanceWorker(controller.signal), runPushWorker(config, controller.signal), runIndexNowWorker(config, controller.signal), runBrevoCleanupWorker(config, controller.signal)]);
} catch (error) {
  console.error('Worker startup failed', error.name, error.code || '');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
