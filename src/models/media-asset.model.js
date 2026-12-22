import { model } from './helpers.js';

export const MediaAsset = model('MediaAsset', {
  publicId: { type: String, unique: true, required: true }, resourceType: { type: String, enum: ['image', 'raw'], required: true },
  format: String, size: Number, checksum: String, state: { type: String, enum: ['staging', 'ready', 'deleting'], default: 'staging' }, cleanupAfter: Date, refRevision: { type: Number, default: 0 },
});
MediaAsset.schema.index({ cleanupAfter: 1 });
