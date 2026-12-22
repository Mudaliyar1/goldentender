import { Schema, model, ref } from './helpers.js';

export const Attachment = model('Attachment', {
  tender: ref('Tender'), uploader: ref('User'), label: String, checksum: String, bytes: { type: Buffer, select: false }, size: Number,
  filename: String, mediaType: String,
  storageId: Schema.Types.ObjectId,
  mediaAsset: ref('MediaAsset', false),
  scan: { type: String, enum: ['quarantined', 'clean', 'blocked'], default: 'quarantined' },
  released: { type: Boolean, default: false }, scannedAt: Date, scanAttemptedAt: Date,
});
Attachment.schema.index({ tender: 1, checksum: 1 }, { unique: true });
Attachment.schema.index({ tender: 1, scan: 1, released: 1 });
Attachment.schema.index({ storageId: 1 }, { sparse: true });
Attachment.schema.index({ mediaAsset: 1 }, { sparse: true });
