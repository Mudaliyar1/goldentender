import { z } from 'zod';
import { Content } from './db.js';
import { urlSafe } from './tenders.js';
import { auditable, workspaceError } from './workspace-data.js';

export const faqSlug = 'homepage-faq';

export const faqDefaults = {
  heading: 'Frequently asked questions',
  intro: 'Clear answers about government tenders, EMD, bank guarantees, MSME eligibility and bidding support.',
  cards: [
    { title: 'What is a tender?', text: 'A tender is an official invitation from a government department or organisation asking businesses to submit bids to supply goods, services or construction work.', link: 'Search published tenders', href: '/tenders' },
    { title: 'What is EMD?', text: 'EMD (Earnest Money Deposit) is an amount bidders deposit to show they are serious. It is usually returned to unsuccessful bidders after the tender is decided.', link: '', href: '' },
    { title: 'What is a bank guarantee (BG)?', text: 'A BG is a guarantee from a bank that the bidder will fulfil the contract terms. It is often used for performance security.', link: '', href: '' },
    { title: 'Can small businesses and MSMEs bid for tenders?', text: 'Yes. Many tenders are open to small businesses, and some have relaxations for MSMEs. Check the eligibility conditions in each tender document.', link: '', href: '' },
    { title: 'How does Golden Tender help me?', text: 'You can search tenders by state, category and closing date, save the ones you want, and, with our plans, get help with documents, compliance and bid preparation.', link: 'Explore bid support plans', href: '/services' },
    { title: 'How do I get started?', text: 'Search tenders for free, or request a callback and our team will guide you to the right plan.', link: 'Request a free callback', href: '/callback' },
  ],
};

const text = (label, max, required = false) => z.string().trim()
  .min(required ? 1 : 0, `Enter ${label}.`).max(max, `Use up to ${max} characters for ${label}.`);

function safeLink(value) {
  if (!value) return true;
  if (value.startsWith('/') && !value.startsWith('//') && !/[\\\s]/.test(value)) return true;
  return urlSafe(value) && new URL(value).protocol === 'https:';
}

const linkUrl = text('a link URL', 500).refine(safeLink, 'Use a link starting with / or a valid HTTPS address.');

const faqItemSchema = z.object({
  title: text('a question', 200, true),
  text: text('an answer', 2000, true),
  link: text('a link label', 70),
  href: linkUrl,
}).refine((item) => Boolean(item.link) === Boolean(item.href), {
  message: 'Provide both the link label and link URL, or leave both empty.',
});

const faqSchema = z.object({
  heading: text('a section heading', 120, true),
  intro: text('a section description', 400, true),
  cards: z.array(faqItemSchema),
});

const stringValue = (value) => typeof value === 'string' ? value : '';
const listValue = (value) => value === undefined ? [] : Array.isArray(value) ? value : [value];

function pageInput(body) {
  const titles = listValue(body.cardTitle);
  const texts = listValue(body.cardText);
  const links = listValue(body.cardLabel);
  const hrefs = listValue(body.cardHref);
  const lists = [titles, texts, links, hrefs];
  const cards = Array.from({ length: titles.length }, (_, i) => ({
    title: stringValue(titles[i]),
    text: stringValue(texts[i]),
    link: stringValue(links[i]),
    href: stringValue(hrefs[i]),
  }));
  const values = {
    heading: stringValue(body.heading),
    intro: stringValue(body.intro),
    cards,
  };
  const malformed = lists.some((list) => list.length !== titles.length || list.some((value) => typeof value !== 'string'));
  return { values, malformed };
}

export async function readFaq() {
  const record = await Content.findOne({ slug: faqSlug, publishedAt: { $ne: null } }, 'servicePublished').lean();
  const data = record?.servicePublished || faqDefaults;
  return {
    heading: data.heading || faqDefaults.heading,
    intro: data.intro || faqDefaults.intro,
    items: Array.isArray(data.cards) ? data.cards : faqDefaults.cards,
  };
}

export async function loadFaqState() {
  const record = await Content.findOne({ slug: faqSlug }, 'serviceDraft servicePublished serviceRevision publishedAt').lean();
  return {
    record,
    values: record?.serviceDraft || record?.servicePublished || faqDefaults,
    revision: record?.serviceRevision || 0,
    publishedAt: record?.publishedAt,
  };
}

export async function saveFaqState(req) {
  const record = await Content.findOne({ slug: faqSlug }, 'serviceDraft servicePublished serviceRevision publishedAt').lean();
  const { values, malformed } = pageInput(req.body);
  const validation = faqSchema.safeParse(values);
  if (malformed || !validation.success || !['save', 'publish'].includes(req.body.action)) {
    const error = malformed ? 'FAQ fields are incomplete. Reload the editor and try again.'
      : !validation.success ? validation.error.issues[0].message : 'Choose Save draft or Publish.';
    return {
      ok: false,
      error,
      state: { record, values, revision: record?.serviceRevision || 0, publishedAt: record?.publishedAt },
    };
  }
  const revision = typeof req.body.revision === 'string' && /^\d{1,12}$/.test(req.body.revision) ? Number(req.body.revision) : -1;
  if (revision !== (record?.serviceRevision || 0)) throw workspaceError(409, 'FAQ settings changed. Reload the editor before saving again.');
  const page = validation.data;
  const publishing = req.body.action === 'publish';
  try {
    const saved = await auditable(req, publishing ? 'faq.published' : 'faq.draft-saved', async (session) => {
      const data = { slug: faqSlug, isCustom: false, draftTitle: page.heading, draftBody: page.intro, serviceDraft: page };
      if (publishing) Object.assign(data, { title: page.heading, body: page.intro, servicePublished: page, publishedAt: new Date() });
      const filter = record && record.serviceRevision === undefined
        ? { slug: faqSlug, serviceRevision: { $exists: false } } : { slug: faqSlug, serviceRevision: revision };
      const result = await Content.updateOne(filter, { $set: data, $inc: { serviceRevision: 1 } }, { upsert: !record, session });
      return result.matchedCount || result.upsertedCount ? faqSlug : null;
    });
    if (!saved) throw workspaceError(409, 'FAQ settings changed. Reload the editor before saving again.');
  } catch (error) {
    if (error.code === 11000) throw workspaceError(409, 'FAQ settings changed. Reload the editor before saving again.');
    throw error;
  }
  return { ok: true, publishing };
}
