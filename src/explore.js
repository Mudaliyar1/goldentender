import { z } from 'zod';
import { Content, Tender } from './db.js';
import { searchUrl, urlSafe } from './tenders.js';
import { auditable, workspaceError } from './workspace-data.js';

export const exploreSlug = 'homepage-explore';

export const exploreSources = {
  auto_category: 'Live categories from tenders',
  auto_state: 'Live states from tenders',
  auto_department: 'Live departments from tenders',
  auto_subcategory: 'Live subcategories from tenders',
  auto_authority: 'Live issuing authorities from tenders',
  auto_city: 'Live cities / districts from tenders',
  manual: 'Custom table rows (manual entries below)',
};

const sourceFields = {
  auto_category: 'category',
  auto_state: 'state',
  auto_department: 'department',
  auto_subcategory: 'subcategory',
  auto_authority: 'authority',
  auto_city: 'city',
};

export const homeSectionMeta = [
  ['stats', 'Live tender statistics', 'Summary metrics bar below hero search'],
  ['closing', 'Closing soon tenders', 'Countdown tender cards closing soon'],
  ['testimonials', 'Customer testimonials', 'Client quotes and company testimonials'],
  ['howItWorks', 'How It Works', 'Four-step discovery and bid support guide'],
  ['explore', 'Explore opportunities', 'Scrollable directory cards (categories, states, manual tracks)'],
  ['seoIntro', 'Built for Indian businesses & suppliers', 'Overview copy and action links'],
  ['faq', 'Frequently asked questions', 'Expandable tender & EMD FAQ accordion'],
  ['support', 'Ready to win your next tender? (CTA)', 'Final callback and WhatsApp callout'],
];
export const defaultHomeSectionOrder = homeSectionMeta.map(([key]) => key);

export function normalizeSectionOrder(raw, defaults = defaultHomeSectionOrder) {
  const valid = new Set(defaults);
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const seen = new Set();
  const ordered = [];
  for (const key of items) {
    if (typeof key === 'string' && valid.has(key) && !seen.has(key)) {
      seen.add(key);
      ordered.push(key);
    }
  }
  for (const key of defaults) {
    if (!seen.has(key)) ordered.push(key);
  }
  return ordered;
}

export const exploreDefaults = {
  heading: 'Explore opportunities',
  intro: 'Find published tenders in the sectors and regions that matter to you.',
  ctaLabel: 'Search all tenders',
  ctaHref: '/tenders',
  sectionOrder: defaultHomeSectionOrder,
  cards: [
    { title: 'By category', source: 'auto_category', limit: 20, itemsText: '' },
    { title: 'By state', source: 'auto_state', limit: 20, itemsText: '' },
  ],
};

const text = (label, max, required = false) => z.string().trim()
  .min(required ? 1 : 0, `Enter ${label}.`).max(max, `Use up to ${max} characters for ${label}.`);

function safeLink(value) {
  if (!value) return true;
  if (value.startsWith('/') && !value.startsWith('//') && !/[\\\s]/.test(value)) return true;
  return urlSafe(value) && new URL(value).protocol === 'https:';
}

const link = text('a link URL', 500).refine(safeLink, 'Use a link starting with / or a valid HTTPS address.');

export const exploreCardSchema = z.object({
  title: text('a card heading', 80, true),
  source: z.enum(Object.keys(exploreSources)),
  limit: z.coerce.number().int().min(1).max(200),
  itemsText: text('table rows', 12000),
}).superRefine((card, ctx) => {
  if (card.source === 'manual' && !parseManualItems(card.itemsText).length) {
    ctx.addIssue({ code: 'custom', message: `Add at least one row for "${card.title}" when using Custom table rows.` });
  }
  const lines = String(card.itemsText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const [, rawHref = ''] = line.split('|').map((part) => part.trim());
    if (rawHref && !safeLink(rawHref)) {
      ctx.addIssue({ code: 'custom', message: `Use a link starting with / or HTTPS in "${line.slice(0, 60)}".` });
      return;
    }
  }
});

const exploreSchema = z.object({
  heading: text('a section heading', 120, true),
  intro: text('a section description', 400, true),
  ctaLabel: text('a button label', 70, true),
  ctaHref: link.refine(Boolean, 'Enter a section button link.'),
  sectionOrder: z.array(z.string()).default(defaultHomeSectionOrder),
  cards: z.array(exploreCardSchema).min(1, 'Add at least one Explore card.'),
});

export function parseManualItems(itemsText = '') {
  const rows = [];
  for (const line of String(itemsText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const pipeIndex = trimmed.indexOf('|');
    const name = (pipeIndex >= 0 ? trimmed.slice(0, pipeIndex) : trimmed).trim().slice(0, 120);
    const rawHref = pipeIndex >= 0 ? trimmed.slice(pipeIndex + 1).trim().slice(0, 500) : '';
    if (!name) continue;
    const href = rawHref && safeLink(rawHref) ? rawHref : searchUrl({ q: name });
    rows.push({ name, href });
    if (rows.length >= 200) break;
  }
  return rows;
}

const stringValue = (value) => typeof value === 'string' ? value : '';
const listValue = (value) => value === undefined ? [] : Array.isArray(value) ? value : [value];

export function parseExploreCards(body, prefix = 'card') {
  const titles = listValue(body[`${prefix}Title`]);
  const sources = listValue(body[`${prefix}Source`]);
  const limits = listValue(body[`${prefix}Limit`]);
  const itemsTexts = listValue(body[`${prefix}ItemsText`]);
  const lists = [titles, sources, limits, itemsTexts];
  const cards = Array.from({ length: titles.length }, (_, i) => ({
    title: stringValue(titles[i]),
    source: stringValue(sources[i]) || 'manual',
    limit: stringValue(limits[i]) || '20',
    itemsText: stringValue(itemsTexts[i]),
  }));
  const malformed = lists.some((list) => list.length !== titles.length || list.some((value) => typeof value !== 'string'));
  return { cards, malformed };
}

function pageInput(body) {
  const { cards, malformed } = parseExploreCards(body, 'card');
  const values = {
    heading: stringValue(body.heading),
    intro: stringValue(body.intro),
    ctaLabel: stringValue(body.ctaLabel),
    ctaHref: stringValue(body.ctaHref),
    sectionOrder: normalizeSectionOrder(body.sectionOrder, defaultHomeSectionOrder),
    cards,
  };
  return { values, malformed };
}

export async function readExploreConfig() {
  const record = await Content.findOne({ slug: exploreSlug, publishedAt: { $ne: null } }, 'servicePublished').lean();
  const stored = record?.servicePublished ? { ...exploreDefaults, ...record.servicePublished } : exploreDefaults;
  return { ...stored, sectionOrder: normalizeSectionOrder(stored.sectionOrder, defaultHomeSectionOrder) };
}

export async function resolveExploreCards(config, visibility) {
  const cards = Array.isArray(config?.cards) ? config.cards : exploreDefaults.cards;
  const resolved = await Promise.all(cards.map(async (card) => {
    const field = sourceFields[card.source];
    const manualRows = parseManualItems(card.itemsText);
    let autoRows = [];
    if (field) {
      const limit = Math.min(200, Math.max(1, Number(card.limit) || 20));
      const values = await Tender.aggregate([
        { $match: { ...visibility, [field]: { $type: 'string', $ne: '' } } },
        { $group: { _id: '$' + field, count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
        { $limit: limit },
      ]).option({ maxTimeMS: 3000 });
      autoRows = values.map(({ _id: name }) => ({ name, href: searchUrl({ [field]: name }) }));
    }
    const items = card.source === 'manual' ? manualRows : [...autoRows, ...manualRows];
    return { title: card.title, source: card.source, items };
  }));
  return resolved.filter((card) => card.items.length > 0);
}

export async function loadExploreState() {
  const record = await Content.findOne({ slug: exploreSlug }, 'serviceDraft servicePublished serviceRevision publishedAt').lean();
  const stored = record?.serviceDraft || record?.servicePublished;
  const values = stored ? { ...exploreDefaults, ...stored } : exploreDefaults;
  return {
    record,
    values: { ...values, sectionOrder: normalizeSectionOrder(values.sectionOrder, defaultHomeSectionOrder) },
    revision: record?.serviceRevision || 0,
    publishedAt: record?.publishedAt,
  };
}

export async function saveExploreState(req) {
  const record = await Content.findOne({ slug: exploreSlug }, 'serviceDraft servicePublished serviceRevision publishedAt').lean();
  const { values, malformed } = pageInput(req.body);
  const validation = exploreSchema.safeParse(values);
  if (malformed || !validation.success || !['save', 'publish'].includes(req.body.action)) {
    const error = malformed ? 'Explore card fields are incomplete. Reload the editor and try again.'
      : !validation.success ? validation.error.issues[0].message : 'Choose Save draft or Publish.';
    return {
      ok: false,
      error,
      state: { record, values, revision: record?.serviceRevision || 0, publishedAt: record?.publishedAt },
    };
  }
  const revision = typeof req.body.revision === 'string' && /^\d{1,12}$/.test(req.body.revision) ? Number(req.body.revision) : -1;
  if (revision !== (record?.serviceRevision || 0)) throw workspaceError(409, 'Explore settings changed. Reload the editor before saving again.');
  const page = validation.data;
  const publishing = req.body.action === 'publish';
  try {
    const saved = await auditable(req, publishing ? 'explore.published' : 'explore.draft-saved', async (session) => {
      const data = { slug: exploreSlug, isCustom: false, draftTitle: page.heading, draftBody: page.intro, serviceDraft: page };
      if (publishing) Object.assign(data, { title: page.heading, body: page.intro, servicePublished: page, publishedAt: new Date() });
      const filter = record && record.serviceRevision === undefined
        ? { slug: exploreSlug, serviceRevision: { $exists: false } } : { slug: exploreSlug, serviceRevision: revision };
      const result = await Content.updateOne(filter, { $set: data, $inc: { serviceRevision: 1 } }, { upsert: !record, session });
      return result.matchedCount || result.upsertedCount ? exploreSlug : null;
    });
    if (!saved) throw workspaceError(409, 'Explore settings changed. Reload the editor before saving again.');
  } catch (error) {
    if (error.code === 11000) throw workspaceError(409, 'Explore settings changed. Reload the editor before saving again.');
    throw error;
  }
  return { ok: true, publishing };
}
