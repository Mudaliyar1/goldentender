import mongoose from 'mongoose';
import { loadConfig } from './config.js';
import { configureDocumentScanner } from './document-scanner.js';
import { runAttachmentScanner } from './attachments.js';
import { connectDatabase, models } from './db.js';
import { runMailWorker } from './mail-worker.js';
import { migrateTenderReferences } from './tender-references.js';

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
try {
  const config = configureDocumentScanner(loadConfig());
  await connectDatabase(config);
  await migrateTenderReferences();
  if (!config.production) await Promise.all(models.map((model) => model.init()));
  console.log('Golden Tender worker started.');
  await Promise.all([runMailWorker(config, controller.signal), runAttachmentScanner(config, controller.signal)]);
} catch (error) {
  console.error('Worker startup failed', error.name, error.code || '');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
