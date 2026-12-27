import { model } from './helpers.js';

export const LoginLock = model('LoginLock', {
  _id: String,
  failures: { type: Number, default: 0 },
  windowStartedAt: Date,
  lastFailedAt: Date,
  lockedUntil: Date,
  unlockedAt: Date,
  unlockedBy: String,
});

LoginLock.schema.index({ lockedUntil: 1 });
LoginLock.schema.index({ lastFailedAt: -1 });
