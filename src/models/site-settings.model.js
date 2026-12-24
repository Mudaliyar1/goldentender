import { model, ref, Schema } from './helpers.js';

export const SiteSettings = model('SiteSettings', {
  _id: String, revision: { type: Number, default: 0 }, siteName: String, legalName: String, tagline: String, seoDescription: String,
  contactEmail: String, phone: String, whatsapp: String, whatsappMessage: String, address: String, gstin: String, supportHours: String, mapUrl: String,
  instagram: String, facebook: String, twitter: String, linkedin: String, youtube: String,
  maintenance: Boolean, maintenanceMessage: String,
  attachmentLimit: Number, attachmentMaxMb: Number, attachmentSizeUnit: String,
  importMaxMb: Number, importMaxRows: Number,
  mfaRequired: Boolean, storageCapacityMiB: Number, cloudStorageCapacityGiB: Number,
  closingSoonValue: Number, closingSoonUnit: String,
  logoVersion: String, logoBytes: { type: Buffer, select: false }, logoMedia: ref('MediaAsset', false),
  wordmarkVersion: String, wordmarkBytes: { type: Buffer, select: false }, wordmarkMedia: ref('MediaAsset', false), wordmarkMode: String,
  wordmarkWidth: Number, wordmarkHeight: Number, wordmarkMobileWidth: Number, wordmarkMobileHeight: Number,
  showSiteName: Boolean, logoWidth: Number, logoHeight: Number, logoMobileWidth: Number, logoMobileHeight: Number,
  siteNameSize: Number, siteNameMobileSize: Number, brandOffsetX: Number, brandOffsetY: Number,
  brandMobileOffsetX: Number, brandMobileOffsetY: Number, logoPlacement: String, brandAlignment: String, brandVerticalAlignment: String,
  themeFontFamily: String, themeGoogleFont: Boolean, themeFontUrl: String,
  themeBgColor: String, themeTextColor: String, themeCardColor: String,
  themeBtnBgColor: String, themeBtnTextColor: String, themeBtnColor: String,
  gradients: Schema.Types.Mixed, gradientVersionSelections: Schema.Types.Mixed, seasonalTheme: String,
});
