import mongoose from 'mongoose';
import { Schema, closingEndFor, money } from './helpers.js';

const tenderSchema = new Schema({
  title: { type: String, required: true }, slug: { type: String, required: true, unique: true },
  reference: String, referenceKey: String, authority: String, department: String, source: String,
  dummyNumber: String, publicReference: String, referenceSequence: Number, referencePeriod: String,
  referenceHistory: [String], referenceHistoryKeys: [String],
  publicReferenceHistory: [String],
  officialUrl: String, type: String, category: String, subcategory: String, state: String, city: String,
  summary: String, eligibility: String, duration: String, provenance: String,
  demo: { type: Boolean, default: false },
  visibility: { type: String, enum: ['public', 'restricted'], default: 'public' },
  publication: { type: String, enum: ['draft', 'published', 'archived'], default: 'draft' },
  status: { type: String, enum: ['open', 'closed', 'cancelled', 'awarded', 'unknown'], default: 'unknown' },
  publishedAt: Date, sourceCheckedAt: Date, deletedAt: Date, newPushQueuedAt: Date, closingPushFor: Date,
  noticeDate: String, preBidDate: String, clarificationDate: String, closingDate: String, openingDate: String,
  noticeDay: String, closingDay: String, closingAt: Date,
  value: money, emd: money, fee: money,
  documents: [{ label: String, url: String, _id: false }],
  attachmentRevision: { type: Number, default: 0 },
  amendments: [{ note: String, at: Date, _id: false }],
}, { timestamps: true, autoIndex: false });
tenderSchema.index({ authority: 1, referenceKey: 1 }, {
  unique: true, partialFilterExpression: { referenceKey: { $type: 'string' } },
});
tenderSchema.index({ title: 'text', publicReference: 'text', authority: 'text', summary: 'text' }, {
  name: 'tender_public_search', weights: { publicReference: 10, title: 8, authority: 3 }, default_language: 'none',
});
tenderSchema.index({ reference: 1 });
tenderSchema.index({ referenceKey: 1 });
tenderSchema.index({ title: 1, authority: 1 }, { name: 'import_title_authority' });
tenderSchema.index({ publicReference: 1 }, { name: 'public_reference_lookup', sparse: true });
tenderSchema.index({ publicReferenceHistory: 1 });
tenderSchema.index({ referencePeriod: 1, referenceSequence: 1 }, {
  unique: true, partialFilterExpression: { referencePeriod: { $type: 'string' }, referenceSequence: { $type: 'number' } },
});
tenderSchema.index({ deletedAt: 1, updatedAt: -1, _id: -1 });
tenderSchema.index({ publication: 1, visibility: 1, deletedAt: 1, demo: 1, _id: 1 });
for (const field of ['publishedAt', 'closingAt', 'state', 'city', 'department', 'category', 'subcategory', 'authority', 'source', 'type', 'status',
  'noticeDay', 'closingDay', 'value.minor', 'emd.minor']) {
  tenderSchema.index({ publication: 1, visibility: 1, [field]: 1, _id: 1 });
}
tenderSchema.index({ closingAt: 1 }, { sparse: true });
tenderSchema.pre('validate', function syncClosingAt() {
  this.closingAt = this.closingDate ? closingEndFor(this.closingDate) : null;
});
tenderSchema.pre('insertMany', function syncClosingMany(docs) {
  for (const doc of docs) doc.closingAt = doc.closingDate ? closingEndFor(doc.closingDate) : null;
});

export const Tender = mongoose.models.Tender || mongoose.model('Tender', tenderSchema);
