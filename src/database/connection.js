import dns from 'node:dns';
import mongoose from 'mongoose';

export function configureDatabaseDns(config) {
  if (config.mongoUri.startsWith('mongodb+srv://') && config.mongoDnsServers?.length) dns.setServers(config.mongoDnsServers);
}

export async function connectDatabase(config) {
  configureDatabaseDns(config);
  await mongoose.connect(config.mongoUri, {
    dbName: config.database, autoIndex: !config.production, serverSelectionTimeoutMS: 8000,
  });
  const topology = await mongoose.connection.db.admin().command({ hello: 1 }, { timeoutMS: 5000 });
  if (!topology.setName && topology.msg !== 'isdbgrid') {
    await mongoose.disconnect();
    throw new Error('Golden Tender requires a MongoDB replica set or sharded cluster for transactions. Check MONGODB_URI.');
  }
}
