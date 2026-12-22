import { Schema, model, ref } from './helpers.js';

export const ImportRun = model('ImportRun', {
  actor: ref('User'), checksum: String, name: String, rows: [Schema.Types.Mixed],
  status: { type: String, enum: ['preview', 'complete'], default: 'preview' },
}, { minimize: false });
ImportRun.schema.index({ actor: 1, checksum: 1 }, {
  unique: true, partialFilterExpression: { status: 'preview' },
});
