import { Schema, model, ref } from './helpers.js';

export const ImportRun = model('ImportRun', {
  actor: ref('User'), actorIp: String, actorUserAgent: String, checksum: String, name: String, rows: [Schema.Types.Mixed],
  status: { type: String, enum: ['queued', 'processing', 'preview', 'committing', 'complete', 'failed', 'deleting', 'cancelling', 'cancelled', 'cleaning'], default: 'preview' },
  rowsCleanedAt: Date,
  streaming: Boolean, fileId: Schema.Types.ObjectId, format: String, rowLimit: Number, maxMb: Number, totalRows: Number, processedRows: Number,
  createdRows: Number, updatedRows: Number,
  correctionCount: Number, error: String, failedPhase: String, leaseOwner: String, leaseUntil: Date,
  publish: Boolean, applyAllCorrections: Boolean,
}, { minimize: false });
ImportRun.schema.index({ actor: 1, checksum: 1 }, {
  unique: true, partialFilterExpression: { status: 'preview' },
});
ImportRun.schema.index({ streaming: 1, status: 1, leaseUntil: 1, createdAt: 1 });
