import { model } from './helpers.js';

export const Subscriber = model('Subscriber', {
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  status: { type: String, enum: ['active', 'unsubscribed'], default: 'active' },
  source: { type: String, default: 'footer' },
  consentAt: Date,
  unsubscribedAt: Date,
  lastDigestAt: Date,
});
Subscriber.schema.index({ status: 1, lastDigestAt: 1, createdAt: -1, _id: -1 });
