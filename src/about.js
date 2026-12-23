import { z } from 'zod';
import { Content } from './db.js';
import { normalizeSectionOrder } from './explore.js';
import { commitContentMediaStaging, discardAttachments, prepareAttachments, purgeContentMediaFiles } from './attachments.js';
import { objectId } from './security.js';
import { invalidateSeoCache } from './seo.js';
import { clean, urlSafe } from './tenders.js';
import { auditable, workspaceError } from './workspace-data.js';

export const aboutSlug = 'about';

export const aboutSectionMeta = [
  ['mission', 'Our mission', 'Mission heading and statement'],
  ['offer', 'What we offer', 'Custom cards highlighting services and capabilities'],
  ['team', 'Our team', 'Team member cards with roles, photos, and bios'],
];
export const defaultAboutSectionOrder = aboutSectionMeta.map(([key]) => key);

export const aboutDefaults = {
  heroHeading: 'About Golden Tender',
  heroBody: 'Golden Tender is an Indian public procurement notice index built for contractors, MSMEs, infrastructure vendors, and bidding teams. Search published notices across central, state, and local departments, review closing deadlines in IST, and shortlist relevant opportunities in one workspace.',
  ctaLabel: '',
  ctaHref: '',
  canvasMediaId: '',
  canvasCaption: '',
  canvasBgColor: '#FFFFFF',
  canvasFit: 'contain',
  canvasWidth: 100,
  canvasHeight: 320,
  canvasPadding: 16,
  sectionOrder: defaultAboutSectionOrder,
  missionHeading: 'Our mission',
  missionBody: 'To make Indian tender discovery structured, transparent, and actionable so businesses can evaluate real procurement opportunities and bid on time with confidence.',
  offerHeading: 'What we offer',
  offerIntro: '',
  offerCards: [],
  teamHeading: 'Our team',
  teamIntro: '',
  teamCards: [],
};

const text = (label, max, required = false) => z.string().trim()
  .min(required ? 1 : 0, `Enter ${label}.`)
  .max(max, `Use up to ${max} characters for ${label}.`);

function safeLink(value) {
  if (!value) return true;
  if (value.startsWith('/') && !value.startsWith('//') && !/[\\\s]/.test(value)) return true;
  if (/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(value)) return true;
  return urlSafe(value) && new URL(value).protocol === 'https:';
}

const link = text('a link URL', 500).refine(safeLink, 'Use a link starting with /, https://, or mailto:.');
const mediaRef = z.string().trim().max(40).refine((value) => !value || objectId(value), 'Select a valid uploaded media file.');

const offerCardSchema = z.object({
  title: text('an offer card title', 100, true),
  description: text('an offer card description', 600, true),
  linkLabel: text('an offer link label', 70),
  linkHref: link,
}).refine((card) => Boolean(card.linkLabel) === Boolean(card.linkHref), {
  message: 'Provide both the offer card button label and link, or leave both empty.',
});

const teamCardSchema = z.object({
  name: text('a team member name', 100, true),
  role: text('a team member role', 100, true),
  bio: text('a team member bio', 500),
  photoId: mediaRef,
  linkLabel: text('a profile link label', 70),
  linkHref: link,
}).refine((card) => Boolean(card.linkLabel) === Boolean(card.linkHref), {
  message: 'Provide both the team profile link label and URL, or leave both empty.',
});

const hexColor = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Enter a valid 6-digit hex color (for example #FFFFFF or #FFF8EB).')
  .transform((value) => value.toUpperCase());
const intRange = (label, min, max, fallback) => z.preprocess(
  (value) => {
    const raw = typeof value === 'string' ? value.trim() : value;
    if (raw === '' || raw === undefined || raw === null) return fallback;
    const num = Number(raw);
    return Number.isFinite(num) ? Math.round(num) : raw;
  },
  z.number({ invalid_type_error: `Enter a valid number for ${label}.` }).int().min(min, `Use at least ${min}px for ${label}.`).max(max, `Use up to ${max}px for ${label}.`),
);

const aboutSchema = z.object({
  heroHeading: text('an About heading', 120, true),
  heroBody: text('an introduction paragraph', 2500, true),
  ctaLabel: text('a hero button label', 70),
  ctaHref: link,
  canvasMediaId: mediaRef,
  canvasCaption: text('a canvas caption', 240),
  canvasBgColor: hexColor.default('#FFFFFF'),
  canvasFit: z.enum(['contain', 'cover']).default('contain'),
  canvasWidth: intRange('canvas width', 40, 100, 100),
  canvasHeight: intRange('canvas height', 160, 640, 320),
  canvasPadding: intRange('canvas padding', 0, 64, 16),
  sectionOrder: z.array(z.string()).default(defaultAboutSectionOrder),
  missionHeading: text('a mission heading', 120),
  missionBody: text('a mission statement', 2500),
  offerHeading: text('a "What we offer" heading', 120),
  offerIntro: text('a "What we offer" description', 600),
  offerCards: z.array(offerCardSchema).default([]),
  teamHeading: text('an "Our team" heading', 120),
  teamIntro: text('an "Our team" introduction', 600),
  teamCards: z.array(teamCardSchema).default([]),
}).refine((page) => Boolean(page.ctaLabel) === Boolean(page.ctaHref), {
  message: 'Provide both the hero button label and link, or leave both empty.',
});

const stringValue = (value) => typeof value === 'string' ? value : '';
const listValue = (value) => value === undefined ? [] : Array.isArray(value) ? value : [value];

function pageInput(body) {
  const offerTitles = listValue(body.offerTitle);
  const offerDescriptions = listValue(body.offerDescription);
  const offerLabels = listValue(body.offerLabel);
  const offerLinks = listValue(body.offerHref);
  const offerLists = [offerTitles, offerDescriptions, offerLabels, offerLinks];
  const offerCards = Array.from({ length: offerTitles.length }, (_, i) => ({
    title: stringValue(offerTitles[i]),
    description: stringValue(offerDescriptions[i]),
    linkLabel: stringValue(offerLabels[i]),
    linkHref: stringValue(offerLinks[i]),
  }));

  const teamNames = listValue(body.teamName);
  const teamRoles = listValue(body.teamRole);
  const teamBios = listValue(body.teamBio);
  const teamPhotos = listValue(body.teamPhotoId);
  const teamLabels = listValue(body.teamLabel);
  const teamLinks = listValue(body.teamHref);
  const teamLists = [teamNames, teamRoles, teamBios, teamPhotos, teamLabels, teamLinks];
  const teamCards = Array.from({ length: teamNames.length }, (_, i) => ({
    name: stringValue(teamNames[i]),
    role: stringValue(teamRoles[i]),
    bio: stringValue(teamBios[i]),
    photoId: stringValue(teamPhotos[i]),
    linkLabel: stringValue(teamLabels[i]),
    linkHref: stringValue(teamLinks[i]),
  }));

  const malformed = offerLists.some((list) => list.length !== offerTitles.length || list.some((v) => typeof v !== 'string'))
    || teamLists.some((list) => list.length !== teamNames.length || list.some((v) => typeof v !== 'string'));

  const values = {
    heroHeading: stringValue(body.heroHeading),
    heroBody: stringValue(body.heroBody),
    ctaLabel: stringValue(body.ctaLabel),
    ctaHref: stringValue(body.ctaHref),
    canvasMediaId: stringValue(body.canvasMediaId),
    canvasCaption: stringValue(body.canvasCaption),
    canvasBgColor: stringValue(body.canvasBgColor) || '#FFFFFF',
    canvasFit: body.canvasFit === 'cover' ? 'cover' : 'contain',
    canvasWidth: stringValue(body.canvasWidth) || '100',
    canvasHeight: stringValue(body.canvasHeight) || '320',
    canvasPadding: stringValue(body.canvasPadding) === '' ? '16' : stringValue(body.canvasPadding),
    sectionOrder: normalizeSectionOrder(body.sectionOrder, defaultAboutSectionOrder),
    missionHeading: stringValue(body.missionHeading),
    missionBody: stringValue(body.missionBody),
    offerHeading: stringValue(body.offerHeading),
    offerIntro: stringValue(body.offerIntro),
    offerCards,
    teamHeading: stringValue(body.teamHeading),
    teamIntro: stringValue(body.teamIntro),
    teamCards,
  };
  return { values, malformed };
}

function hydrateAbout(stored, media = []) {
  const base = stored ? { ...aboutDefaults, ...stored } : aboutDefaults;
  const mediaById = new Map(media.map((item) => [String(item._id), item]));
  const canvasItem = base.canvasMediaId ? mediaById.get(String(base.canvasMediaId)) : null;
  const canvasMedia = canvasItem && ['image', 'video'].includes(canvasItem.kind)
    ? {
      _id: String(canvasItem._id),
      kind: canvasItem.kind,
      title: canvasItem.title,
      mediaType: canvasItem.mediaType,
      url: `/page-media/${aboutSlug}/${canvasItem._id}`,
    }
    : null;
  const teamCards = (base.teamCards || []).map((member) => {
    const photo = member.photoId ? mediaById.get(String(member.photoId)) : null;
    return {
      ...member,
      photoUrl: photo && photo.kind === 'image' ? `/page-media/${aboutSlug}/${photo._id}` : '',
      photoAlt: photo?.title || member.name,
    };
  });
  return {
    ...base,
    canvasBgColor: /^#[0-9a-fA-F]{6}$/.test(String(base.canvasBgColor || '')) ? String(base.canvasBgColor).toUpperCase() : '#FFFFFF',
    canvasFit: base.canvasFit === 'cover' ? 'cover' : 'contain',
    canvasWidth: Number.isInteger(Number(base.canvasWidth)) && Number(base.canvasWidth) >= 40 && Number(base.canvasWidth) <= 100 ? Number(base.canvasWidth) : 100,
    canvasHeight: Number.isInteger(Number(base.canvasHeight)) && Number(base.canvasHeight) >= 160 && Number(base.canvasHeight) <= 640 ? Number(base.canvasHeight) : 320,
    canvasPadding: Number.isInteger(Number(base.canvasPadding)) && Number(base.canvasPadding) >= 0 && Number(base.canvasPadding) <= 64 ? Number(base.canvasPadding) : 16,
    sectionOrder: normalizeSectionOrder(base.sectionOrder, defaultAboutSectionOrder),
    canvasMedia,
    teamCards,
  };
}

export async function readAbout() {
  const record = await Content.findOne({ slug: aboutSlug, publishedAt: { $ne: null } }, 'servicePublished media').lean();
  return hydrateAbout(record?.servicePublished, record?.media || []);
}

export async function loadAboutState() {
  const record = await Content.findOne({ slug: aboutSlug }, 'serviceDraft servicePublished serviceRevision publishedAt media').lean();
  const stored = record?.serviceDraft || record?.servicePublished;
  const values = stored ? { ...aboutDefaults, ...stored } : aboutDefaults;
  return {
    record,
    media: record?.media || [],
    values: { ...values, sectionOrder: normalizeSectionOrder(values.sectionOrder, defaultAboutSectionOrder) },
    revision: record?.serviceRevision || 0,
    publishedAt: record?.publishedAt,
  };
}

export async function saveAboutState(req) {
  const record = await Content.findOne({ slug: aboutSlug }, 'serviceDraft servicePublished serviceRevision publishedAt media').lean();
  const { values, malformed } = pageInput(req.body);
  const validation = aboutSchema.safeParse(values);
  if (malformed || !validation.success || !['save', 'publish'].includes(req.body.action)) {
    const error = malformed ? 'About page card fields are incomplete. Reload the editor and try again.'
      : !validation.success ? validation.error.issues[0].message : 'Choose Save draft or Publish.';
    return {
      ok: false,
      error,
      state: { record, media: record?.media || [], values, revision: record?.serviceRevision || 0, publishedAt: record?.publishedAt },
    };
  }
  const revision = typeof req.body.revision === 'string' && /^\d{1,12}$/.test(req.body.revision) ? Number(req.body.revision) : -1;
  if (revision !== (record?.serviceRevision || 0)) throw workspaceError(409, 'The About page changed. Reload the editor before saving again.');
  const mediaById = new Map((record?.media || []).map((item) => [String(item._id), item]));
  const page = validation.data;
  if (page.canvasMediaId && !mediaById.has(page.canvasMediaId)) {
    page.canvasMediaId = '';
  }
  page.teamCards = page.teamCards.map((member) => ({
    ...member,
    photoId: member.photoId && mediaById.get(member.photoId)?.kind === 'image' ? member.photoId : '',
  }));
  const publishing = req.body.action === 'publish';
  try {
    const saved = await auditable(req, publishing ? 'about.published' : 'about.draft-saved', async (session) => {
      const data = { slug: aboutSlug, isCustom: false, draftTitle: page.heroHeading, draftBody: page.heroBody, serviceDraft: page };
      if (publishing) Object.assign(data, { title: page.heroHeading, body: page.heroBody, servicePublished: page, publishedAt: new Date() });
      const filter = record && record.serviceRevision === undefined
        ? { slug: aboutSlug, serviceRevision: { $exists: false } } : { slug: aboutSlug, serviceRevision: revision };
      const result = await Content.updateOne(filter, { $set: data, $inc: { serviceRevision: 1 } }, { upsert: !record, session });
      return result.matchedCount || result.upsertedCount ? aboutSlug : null;
    });
    if (!saved) throw workspaceError(409, 'The About page changed. Reload the editor before saving again.');
  } catch (error) {
    if (error.code === 11000) throw workspaceError(409, 'The About page changed. Reload the editor before saving again.');
    throw error;
  }
  if (publishing) invalidateSeoCache();
  return { ok: true, publishing };
}

export async function uploadAboutMedia(req) {
  if (!req.file) throw workspaceError(422, 'Select an image or video file to upload.');
  const title = clean(req.body.title, 120) || clean(req.file.originalname, 120) || 'About media';
  const target = clean(req.body.target, 20) || 'canvas';
  const prepared = await prepareAttachments([req.file], title, { purpose: 'content', allowVideo: true });
  const file = prepared[0];
  try {
    if (target === 'team' && !file.mediaType.startsWith('image/')) {
      throw workspaceError(422, 'Choose a JPG, PNG or WebP image for a team member photo.');
    }
    const kind = file.mediaType.startsWith('video/') ? 'video' : 'image';
    await auditable(req, 'about.media.uploaded', async (session) => {
      await commitContentMediaStaging(prepared, session);
      const existing = await Content.findOne({ slug: aboutSlug }).session(session);
      const mediaEntry = {
        title: file.label,
        kind,
        filename: file.filename,
        mediaType: file.mediaType,
        size: file.size,
        checksum: file.checksum,
        storageId: file.storageId,
        mediaAsset: file.mediaAsset,
        uploadedAt: new Date(),
      };
      if (!existing) {
        const draft = { ...aboutDefaults };
        const [created] = await Content.create([{
          slug: aboutSlug,
          isCustom: false,
          draftTitle: draft.heroHeading,
          draftBody: draft.heroBody,
          media: [mediaEntry],
          mediaRevision: 1,
          serviceDraft: draft,
          serviceRevision: 1,
        }], { session });
        if (target === 'canvas') {
          const uploadedId = String(created.media[0]._id);
          await Content.updateOne({ _id: created._id }, { $set: { 'serviceDraft.canvasMediaId': uploadedId } }, { session });
        }
        return uploadedIdLabel(created.media[0]);
      }
      existing.media.push(mediaEntry);
      const pushed = existing.media[existing.media.length - 1];
      if (target === 'canvas') {
        const draft = existing.serviceDraft ? { ...aboutDefaults, ...existing.serviceDraft } : { ...aboutDefaults };
        draft.canvasMediaId = String(pushed._id);
        existing.serviceDraft = draft;
        existing.serviceRevision = (existing.serviceRevision || 0) + 1;
      }
      existing.mediaRevision = (existing.mediaRevision || 0) + 1;
      await existing.save({ session });
      return uploadedIdLabel(pushed);
    });
  } catch (error) {
    await discardAttachments(prepared);
    throw error;
  }
}

const uploadedIdLabel = (item) => `${item.kind}:${item._id}`;

function stripMediaRef(page, mediaId) {
  if (!page || typeof page !== 'object') return page;
  const next = { ...page };
  if (String(next.canvasMediaId || '') === mediaId) next.canvasMediaId = '';
  if (Array.isArray(next.teamCards)) {
    next.teamCards = next.teamCards.map((member) => String(member.photoId || '') === mediaId
      ? { ...member, photoId: '' }
      : member);
  }
  return next;
}

export async function deleteAboutMedia(req, mediaId) {
  if (!objectId(mediaId)) throw workspaceError(404, 'Media item could not be found.');
  let removed = null;
  await auditable(req, 'about.media.deleted', async (session) => {
    const existing = await Content.findOne({ slug: aboutSlug }).session(session);
    if (!existing) throw workspaceError(404, 'Media item could not be found.');
    const target = existing.media.id(mediaId);
    if (!target) throw workspaceError(404, 'Media item could not be found.');
    removed = target.toObject();
    target.deleteOne();
    if (existing.serviceDraft) {
      existing.serviceDraft = stripMediaRef(existing.serviceDraft, mediaId);
      existing.markModified('serviceDraft');
      existing.serviceRevision = (existing.serviceRevision || 0) + 1;
    }
    if (existing.servicePublished) {
      existing.servicePublished = stripMediaRef(existing.servicePublished, mediaId);
      existing.markModified('servicePublished');
    }
    existing.mediaRevision = (existing.mediaRevision || 0) + 1;
    await existing.save({ session });
    await purgeContentMediaFiles([removed], session);
    return mediaId;
  });
  await discardAttachments(removed ? [removed] : []);
}
