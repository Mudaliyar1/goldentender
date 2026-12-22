import { model } from './helpers.js';

export const TrafficCounter = model('TrafficCounter', { _id: String, hits: Number, expiresAt: Date, owner: String });
TrafficCounter.schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
