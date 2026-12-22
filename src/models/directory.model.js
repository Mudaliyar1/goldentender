import { model } from './helpers.js';

export const Directory = model('Directory', {
  kind: { type: String, enum: ['state', 'city', 'category', 'subcategory', 'authority', 'source', 'dept'], required: true },
  name: { type: String, required: true }, slug: { type: String, required: true }, parent: String, url: String, deletedAt: Date,
});
Directory.schema.index({ kind: 1, slug: 1 }, { unique: true });
Directory.schema.index({ kind: 1, deletedAt: 1, name: 1 });
