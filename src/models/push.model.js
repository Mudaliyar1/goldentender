import { model, ref } from './helpers.js';

// Subscription endpoints are capability URLs. Never expose them in admin lists or logs.
export const PushSubscription = model('PushSubscription', {
  _id: String, endpoint: { type: String, required: true }, keys: { p256dh: String, auth: String },
  user: ref('User', false), active: { type: Boolean, default: true }, lastSeenAt: Date,
});
PushSubscription.schema.index({ active: 1, _id: 1 });

export const PushCampaign = model('PushCampaign', {
  sourceKey: { type: String, required: true }, title: { type: String, required: true },
  message: { type: String, required: true }, url: String, image: String,
  kind: { type: String, default: 'broadcast' }, target: String, actor: ref('User', false),
  sendAt: { type: Date, required: true }, status: { type: String, default: 'queued' },
  audienceAt: Date, cursor: String, leaseId: String, leaseUntil: Date,
  retryCount: { type: Number, default: 0 },
  lastError: String,
  sent: { type: Number, default: 0 }, failed: { type: Number, default: 0 },
  expired: { type: Number, default: 0 }, finishedAt: Date,
});
PushCampaign.schema.index({ sourceKey: 1 }, { unique: true });
PushCampaign.schema.index({ status: 1, sendAt: 1, leaseUntil: 1 });

export const PushSettings = model('PushSettings', {
  _id: String, newTenders: { type: Boolean, default: false },
  closingSoon: { type: Boolean, default: false }, scanSince: Date, newCursorAt: Date,
  newScanUntil: Date, newScanLeaseId: String, newScanLeaseUntil: Date,
  newScanFloor: Date, lastNewScanAt: Date, lastNewQueuedAt: Date, lastNewQueuedCount: Number,
  closingDigestDay: String,
  lastAutomaticDeliveryAt: Date, lastAutomaticKind: String, lastAutomaticSent: Number,
  lastAutomaticFailed: Number, lastAutomaticExpired: Number, lastAutomaticError: String,
  bannerEnabled: { type: Boolean, default: true },
  welcomeEnabled: { type: Boolean, default: true },
  welcomeTitle: String, welcomeMessage: String, welcomeUrl: String,
  iconPng: { type: Buffer, select: false },
  iconVersion: String,
});
