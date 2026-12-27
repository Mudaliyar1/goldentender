import { model } from './helpers.js';

export const TrafficEvent = model('TrafficEvent', {
  ip: String,
  method: String,
  path: String,
  status: Number,
  userAgent: String,
  durationMs: Number,
});

TrafficEvent.schema.index({ createdAt: -1 });
TrafficEvent.schema.index({ ip: 1, createdAt: -1 });
TrafficEvent.schema.index({ path: 1, createdAt: -1 });
TrafficEvent.schema.index({ createdAt: 1 }, { expireAfterSeconds: 2_592_000 });
