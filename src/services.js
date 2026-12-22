import { z } from 'zod';
import { Content } from './db.js';
import { exploreCardSchema, normalizeSectionOrder, parseExploreCards } from './explore.js';
import { urlSafe } from './tenders.js';
import { auditable, workspaceError } from './workspace-data.js';

const slug = 'services';

export const serviceSectionMeta = [
  ['cards', 'Service cards ("How we can help")', 'Main service cards grid and action links'],
  ['explore', 'Scrollable directory cards', 'Auto/manual scrolling directory tables'],
  ['callout', 'Contact section', 'Bottom callout heading and CTA button'],
];
export const defaultServiceSectionOrder = serviceSectionMeta.map(([key]) => key);

export const serviceDefaults = {
  heading: 'Tender discovery and support.',
  intro: 'Explore the tools and services that help your business discover relevant procurement opportunities, review tender information and stay organized.',
  sectionOrder: defaultServiceSectionOrder,
  cardsHeading: 'How we can help',
  cards: [
    { title: 'Tender discovery', description: 'Find published procurement notices using keyword and reference search, with filters for departments, categories, locations and closing dates.', linkLabel: 'Explore tenders', linkHref: '/tenders' },
    { title: 'Tender information and documents', description: 'Review tender details, estimated values, closing dates and available supporting documents to evaluate opportunities for your business.', linkLabel: 'Browse notices', linkHref: '/tenders' },
    { title: 'Saved tenders and email updates', description: 'Sign in to organize your shortlist, save searches and opt in to email updates that match your preferred tender criteria.', linkLabel: 'Sign in to your account', linkHref: '/login' },
    { title: 'Account and enquiry support', description: 'Get help with your account, tender searches and general enquiries through our contact and callback services.', linkLabel: 'Contact support', linkHref: '/contact' },
  ],
  exploreHeading: '',
  exploreIntro: '',
  exploreCards: [],
  showCallout: true,
  calloutHeading: 'Need help finding an opportunity?',
  calloutText: 'Tell us about your business and the tenders you are looking for.',
  calloutLabel: 'Request free callback',
  calloutHref: '/callback',
};

const text = (label, max, required = false) => z.string().trim()
  .min(required ? 1 : 0, 'Enter ' + label + '.').max(max, 'Use up to ' + max + ' characters for ' + label + '.');
function safeLink(value) {
  if (!value) return true;
  if (value.startsWith('/') && !value.startsWith('//') && !/[\\\s]/.test(value)) return true;
  return urlSafe(value) && new URL(value).protocol === 'https:';
}
const link = text('a button link', 500).refine(safeLink, 'Use a link starting with / or a valid HTTPS address.');
const cardSchema = z.object({
  title: text('a service title', 100, true),
  description: text('a service description', 600, true),
  linkLabel: text('a button label', 70),
  linkHref: link,
}).refine(card => Boolean(card.linkLabel) === Boolean(card.linkHref), { message: 'Provide both the service button label and link, or leave both empty.' });
const serviceSchema = z.object({
  heading: text('a page heading', 120, true),
  intro: text('an introduction', 600, true),
  sectionOrder: z.array(z.string()).default(defaultServiceSectionOrder),
  cardsHeading: text('a services section heading', 100, true),
  cards: z.array(cardSchema),
  exploreHeading: text('a directory section heading', 120),
  exploreIntro: text('a directory section description', 400),
  exploreCards: z.array(exploreCardSchema).default([]),
  showCallout: z.boolean(),
  calloutHeading: text('a callout heading', 120),
  calloutText: text('a callout description', 400),
  calloutLabel: text('a callout button label', 70),
  calloutHref: link,
}).refine(page => !page.showCallout || Boolean(page.calloutHeading && page.calloutText && page.calloutLabel && page.calloutHref),
  { message: 'Enter the contact section heading, description, button label and link when it is enabled.' });

const stringValue = value => typeof value === 'string' ? value : '';
const listValue = value => value === undefined ? [] : Array.isArray(value) ? value : [value];

function pageInput(body) {
  const titles = listValue(body.cardTitle);
  const descriptions = listValue(body.cardDescription);
  const labels = listValue(body.cardLabel);
  const links = listValue(body.cardHref);
  const lists = [titles, descriptions, labels, links];
  const cards = Array.from({ length: titles.length }, (_, i) => ({
    title: stringValue(titles[i]), description: stringValue(descriptions[i]),
    linkLabel: stringValue(labels[i]), linkHref: stringValue(links[i]),
  }));
  const parsedExplore = parseExploreCards(body, 'exploreCard');
  const values = {
    heading: stringValue(body.heading), intro: stringValue(body.intro),
    sectionOrder: normalizeSectionOrder(body.sectionOrder, defaultServiceSectionOrder),
    cardsHeading: stringValue(body.cardsHeading), cards,
    exploreHeading: stringValue(body.exploreHeading),
    exploreIntro: stringValue(body.exploreIntro),
    exploreCards: parsedExplore.cards,
    showCallout: body.showCallout === 'on',
    calloutHeading: stringValue(body.calloutHeading), calloutText: stringValue(body.calloutText),
    calloutLabel: stringValue(body.calloutLabel), calloutHref: stringValue(body.calloutHref),
  };
  const malformed = parsedExplore.malformed || lists.some(list => list.length !== titles.length || list.some(value => typeof value !== 'string'));
  return { values, malformed };
}

export async function readServices() {
  const record = await Content.findOne({ slug, publishedAt: { $ne: null } }, 'servicePublished').lean();
  const stored = record?.servicePublished ? { ...serviceDefaults, ...record.servicePublished } : serviceDefaults;
  return { ...stored, sectionOrder: normalizeSectionOrder(stored.sectionOrder, defaultServiceSectionOrder) };
}

export async function loadServicesState() {
  const record = await Content.findOne({ slug }, 'serviceDraft servicePublished serviceRevision publishedAt').lean();
  const stored = record?.serviceDraft || record?.servicePublished;
  const values = stored ? { ...serviceDefaults, ...stored } : serviceDefaults;
  return {
    record,
    values: { ...values, sectionOrder: normalizeSectionOrder(values.sectionOrder, defaultServiceSectionOrder) },
    revision: record?.serviceRevision || 0,
    publishedAt: record?.publishedAt,
  };
}

export async function saveServicesState(req) {
  const record = await Content.findOne({ slug }, 'serviceDraft servicePublished serviceRevision publishedAt').lean();
  const { values, malformed } = pageInput(req.body);
  const validation = serviceSchema.safeParse(values);
  if (malformed || !validation.success || !['save', 'publish'].includes(req.body.action)) {
    const error = malformed ? 'Service card fields are incomplete. Reload the editor and try again.'
      : !validation.success ? validation.error.issues[0].message : 'Choose Save draft or Publish.';
    return {
      ok: false,
      error,
      state: { record, values, revision: record?.serviceRevision || 0, publishedAt: record?.publishedAt },
    };
  }
  const revision = typeof req.body.revision === 'string' && /^\d{1,12}$/.test(req.body.revision) ? Number(req.body.revision) : -1;
  if (revision !== (record?.serviceRevision || 0)) throw workspaceError(409, 'The services page changed. Reload the editor before saving again.');
  const page = validation.data;
  const publishing = req.body.action === 'publish';
  try {
    const saved = await auditable(req, publishing ? 'services.published' : 'services.draft-saved', async session => {
      const data = { slug, draftTitle: page.heading, draftBody: page.intro, serviceDraft: page };
      if (publishing) Object.assign(data, { title: page.heading, body: page.intro, servicePublished: page, publishedAt: new Date() });
      const filter = record && record.serviceRevision === undefined
        ? { slug, serviceRevision: { $exists: false } } : { slug, serviceRevision: revision };
      const result = await Content.updateOne(filter,
        { $set: data, $inc: { serviceRevision: 1 } }, { upsert: !record, session });
      return result.matchedCount || result.upsertedCount ? slug : null;
    });
    if (!saved) throw workspaceError(409, 'The services page changed. Reload the editor before saving again.');
  } catch (error) {
    if (error.code === 11000) throw workspaceError(409, 'The services page changed. Reload the editor before saving again.');
    throw error;
  }
  return { ok: true, publishing };
}
