import { Schema, model, ref } from './helpers.js';

export const BrandingVersion = model('BrandingVersion', {
  number: { type: Number, required: true, unique: true }, name: { type: String, required: true },
  settings: { type: Schema.Types.Mixed, required: true }, actor: ref('User'),
  logoVersion: String, logoBytes: { type: Buffer, select: false }, logoMedia: ref('MediaAsset', false),
  wordmarkVersion: String, wordmarkBytes: { type: Buffer, select: false }, wordmarkMedia: ref('MediaAsset', false),
});
BrandingVersion.schema.index({ logoMedia: 1 }, { sparse: true });
BrandingVersion.schema.index({ wordmarkMedia: 1 }, { sparse: true });
