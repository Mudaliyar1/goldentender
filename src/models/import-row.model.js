import { model, ref, Schema } from './helpers.js';

export const ImportRow = model('ImportRow', {
  run: ref('ImportRun'), number: Number, identity: String, data: Schema.Types.Mixed,
  validationIssues: Schema.Types.Mixed, correctionFields: [String], outcome: String,
  match: Schema.Types.Mixed, tender: Schema.Types.ObjectId, selected: Boolean, processedAt: Date,
}, { minimize: false });
ImportRow.schema.index({ run: 1, number: 1 }, { unique: true });
ImportRow.schema.index({ run: 1, identity: 1 }, { unique: true, partialFilterExpression: { identity: { $type: 'string' } } });
ImportRow.schema.index({ run: 1, outcome: 1, number: 1 });
ImportRow.schema.index({ run: 1, processedAt: 1, number: 1 });
