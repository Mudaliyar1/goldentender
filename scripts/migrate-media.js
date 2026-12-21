import dns from 'node:dns';
import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { MediaAsset } from '../src/db.js';
import { configureMedia, cloudMediaEnabled } from '../src/media.js';
import { mediaInventory, migrateLegacyMedia } from '../src/media-migration.js';

try {
  const args = new Set(process.argv.slice(2));
  if ([...args].some(arg => !['--copy', '--purge-legacy'].includes(arg))) throw new Error('Use --copy to migrate media or --purge-legacy after deploying the updated application.');
  const config = loadConfig();
  configureMedia(config);
  if (config.mongoUri.startsWith('mongodb+srv://') && dns.getServers().every(server => server === '127.0.0.1' || server === '::1')) dns.setServers(['1.1.1.1', '8.8.8.8']);
  await mongoose.connect(config.mongoUri, { dbName: config.database, autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 8000 });
  console.log('Legacy media inventory:', await mediaInventory());
  if (args.size) {
    if (!cloudMediaEnabled()) throw new Error('CLOUDINARY_URL is required for media migration.');
    await MediaAsset.createIndexes();
    const result = await migrateLegacyMedia({ purge: args.has('--purge-legacy') });
    console.log('Media migration results:', result);
    console.log('Remaining legacy media:', await mediaInventory());
    if (result.failed) process.exitCode = 1;
  }
} catch (error) {
  console.error('Media migration failed', error.code || error.name);
  process.exitCode = 1;
} finally { await mongoose.disconnect(); }
