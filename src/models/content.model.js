import { Schema, model } from './helpers.js';

const contentMediaSchema = new Schema({
  title: { type: String, required: true },
  kind: { type: String, enum: ['image', 'video', 'document'], required: true },
  filename: { type: String, required: true },
  mediaType: { type: String, required: true },
  size: { type: Number, required: true },
  checksum: { type: String, required: true },
  storageId: Schema.Types.ObjectId,
  mediaAsset: Schema.Types.ObjectId,
  uploadedAt: { type: Date, default: Date.now },
});

export const Content = model('Content', {
  slug: { type: String, unique: true }, title: String, body: String,
  draftTitle: String, draftBody: String, publishedAt: Date,
  isCustom: { type: Boolean, default: false },
  showInFooter: { type: Boolean, default: true },
  footerGroup: { type: String, enum: ['support', 'policies'], default: 'support' },
  format: { type: String, enum: ['text', 'markdown'], default: 'markdown' },
  seoTitle: String, draftSeoTitle: String,
  seoDescription: String, draftSeoDescription: String,
  media: { type: [contentMediaSchema], default: [] },
  mediaRevision: { type: Number, default: 0 },
  serviceDraft: Schema.Types.Mixed, servicePublished: Schema.Types.Mixed, serviceRevision: { type: Number, default: 0 },
}, { timestamps: true });

