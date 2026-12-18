import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { connectDatabase, Directory, Tender } from '../src/db.js';
import { demoData } from './demo-data.js';
import { slugify } from '../src/tenders.js';
import { migrateTenderReferences } from '../src/tender-references.js';

try {
  const config = loadConfig();
  if (config.production || !config.database.endsWith('_demo')) throw new Error('Demo data requires a development database ending in _demo.');
  await connectDatabase(config);
  await Promise.all([Directory.init(), Tender.init()]);
  await migrateTenderReferences();
  await Tender.createIndexes();
  for (const record of demoData()) {
    await Tender.updateOne({ slug: record.slug, demo: true }, { $set: record }, { upsert: true });
    for (const kind of ['state', 'city', 'category', 'authority', 'source']) {
      const name = record[kind];
      if (!name) continue;
      const slug = slugify(name);
      await Directory.updateOne({ kind, slug }, { $setOnInsert: { kind, slug, name, parent: kind === 'city' ? record.state : '' } }, { upsert: true });
    }
  }
  await migrateTenderReferences();
  console.log('Fictional demo tenders loaded.');
} catch (error) {
  console.error('Demo setup failed', error.name, error.name === 'Error' ? error.message : error.code || '');
  process.exitCode = 1;
} finally { await mongoose.disconnect(); }
