import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connectDatabase, models, Tender, User } from '../src/db.js';
import { migrateTenderReferences } from '../src/tender-references.js';
import { hashPassword } from '../src/security.js';

export const password = 'Test passphrase with enough length';
export const csrfToken = (html) => html.match(/name="_csrf" value="([^"]+)"/)?.[1];

export async function testDatabase() {
  const replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' }, instanceOpts: [{ launchTimeout: 30_000 }] });
  const config = loadConfig({
    NODE_ENV: 'test', PORT: '3000', APP_ORIGIN: 'http://localhost:3000', SESSION_SECRET: 'integration-tests-use-a-local-signing-key',
    MONGODB_URI: replica.getUri(), MONGODB_DB_NAME: 'golden_tender_test',
  });
  await connectDatabase(config);
  await migrateTenderReferences();
  await Promise.all(models.map((model) => model.init()));
  await Tender.createIndexes();
  return { config, app: createApp(config), shutdown: async () => {
    await mongoose.disconnect();
    await replica.stop();
  } };
}

export async function testUser(email, role = 'user', staffDuty) {
  return User.create({ name: 'Workflow tester', email, role, staffDuty, verifiedAt: new Date(), passwordHash: await hashPassword(password),
    ...(role === 'user' ? { accountConsent: { acceptedAt: new Date() } } : {}) });
}
