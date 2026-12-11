import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { connectDatabase, models } from '../src/db.js';

try {
  await connectDatabase(loadConfig());
  for (const model of models) await model.createIndexes();
  await mongoose.connection.collection('sessions').createIndex({ expires: 1 }, { expireAfterSeconds: 0 });
  console.log('Golden Tender indexes are in place.');
} catch (error) {
  console.error('Index setup failed', error.name, error.code || '');
  process.exitCode = 1;
} finally { await mongoose.disconnect(); }
