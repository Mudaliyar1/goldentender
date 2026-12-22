import dns from 'node:dns';
import mongoose from 'mongoose';

export async function connectDatabase(config) {
  if (config.mongoUri.startsWith('mongodb+srv://')
    && dns.getServers().every((server) => server === '127.0.0.1' || server === '::1')) {
    dns.setServers(['1.1.1.1', '8.8.8.8']);
  }
  await mongoose.connect(config.mongoUri, {
    dbName: config.database, autoIndex: !config.production, serverSelectionTimeoutMS: 8000,
  });
  const topology = await mongoose.connection.db.admin().command({ hello: 1 }, { timeoutMS: 5000 });
  if (!topology.setName && topology.msg !== 'isdbgrid') {
    await mongoose.disconnect();
    throw new Error('Golden Tender requires a MongoDB replica set or sharded cluster for transactions. Check MONGODB_URI.');
  }
}
