import { Router } from 'express';
import { z } from 'zod';
import { Attachment, Content, Directory, Enquiry, Subscriber, Tender } from './db.js';
import { requestOrigin } from './config.js';
import { flushSubscriberMail, queueSubscriberWelcome, queueUnsubscribeRequest } from './mail.js';
import { contentTitles, parseTestimonials, reservedContentSlugs } from './admin.js';
import { readServices } from './services.js';
import { readAbout } from './about.js';
import { readPricing } from './pricing.js';
import { readExploreConfig, resolveExploreCards } from './explore.js';
import { readFaq } from './faq.js';
import { emailField, locationField, nameField, phoneField, phonePatternHtml } from './auth.js';
import { can, objectId } from './security.js';
import { guard } from './traffic.js';
import { activeWindow, closingSoonScope, clean, directoryKinds, escapePattern, findTenders, formatDate, listFields, publicFields, publicNotice, publicScope, publicTender, readFilters, redactReference, searchUrl, slugify, statuses, tenderQuery, textFilters, sortOptions } from './tenders.js';
import { attachmentFields, formatAttachmentSize, sendAttachment, sendContentImageVariant, sendContentMedia } from './attachments.js';
import { markdownToPlainText, renderMarkdown } from './markdown.js';
import { createSeo, createSeoCache, geoMeta, seoScope } from './seo.js';
import { createLandingDirectory, landingPath } from './seo-landings.js';
import { publicOrigin } from './public-origin.js';
import { tenderGuides } from './tender-guides.js';
import { defaultTerms } from './consent-copy.js';

const parentField = { city: 'state', subcategory: 'category' };
const homeCrumb = { href: '/', name: 'Home' };
const tenderCrumb = { href: '/tenders', name: 'Tenders' };
const missing = (res) => res.status(404).page('message', {
  title: 'Page not found', message: 'This page may have moved or the address may be incorrect.',
  link: { href: '/tenders', text: 'Find tenders' }
});
const contentDefaults = {
  terms: defaultTerms,
  help: 'Learn how to find a tender, read its notice and check the official submission details.',
  'dpdp-policy': 'This Digital Personal Data Protection (DPDP) Act Policy explains how Golden Tender collects, uses, stores, protects, and deletes personal data in compliance with India’s Digital Personal Data Protection Act, 2023 and applicable rules.',
};
const policyPages = [
  { slug: 'privacy', label: 'Privacy policy' },
  { slug: 'terms', label: 'Terms of use' },
  { slug: 'disclaimer', label: 'Disclaimer' },
  { slug: 'refund-policy', label: 'Refund policy' },
  { slug: 'dpdp-policy', label: 'DPDP Act policy' },
];
const guides = [
  { title: 'What is a tender?', text: 'A tender is an official invitation from a government department or organisation asking businesses to submit bids to supply goods, services or construction work.', href: '/tenders', link: 'Search published tenders' },
  { title: 'What is EMD?', text: 'EMD (Earnest Money Deposit) is an amount bidders deposit to show they are serious. It is usually returned to unsuccessful bidders after the tender is decided.' },
  { title: 'What is a bank guarantee (BG)?', text: 'A BG is a guarantee from a bank that the bidder will fulfil the contract terms. It is often used for performance security.' },
  { title: 'Can small businesses and MSMEs bid for tenders?', text: 'Yes. Many tenders are open to small businesses, and some have relaxations for MSMEs. Check the eligibility conditions in each tender document.' },
  { title: 'How does Golden Tender help me?', text: 'You can search tenders by state, category and closing date, save the ones you want, and, with our plans, get help with documents, compliance and bid preparation.', href: '/services', link: 'Explore bid support plans' },
  { title: 'How do I get started?', text: 'Search tenders for free, or request a callback and our team will guide you to the right plan.', href: '/callback', link: 'Request free callback' },
];
const contentSections = {
  help: guides,
  'dpdp-policy': [
    {
      title: '1. Data Fiduciary and applicability',
      text: 'Golden Tender acts as a Data Fiduciary for personal data collected digitally on this platform, including user registration, saved tender watchlists, email alert subscriptions, contact enquiries, and callback requests, in alignment with the Digital Personal Data Protection Act, 2023 (DPDP Act).',
    },
    {
      title: '2. Personal data collected and lawful purpose',
      text: 'We collect only minimal personal data required to deliver requested services: your name, email address, phone number (when requesting a callback), securely hashed account credentials, saved search preferences, and message content submitted through contact forms. We do not sell personal data or collect unnecessary sensitive data.',
    },
    {
      title: '3. Notice, explicit consent and withdrawal',
      text: 'Before enabling email tender alerts or processing enquiry details, we state the purpose clearly. Consent for optional email alerts may be withdrawn at any time from your Account settings or via the one-click unsubscribe link included in alert emails, without restricting public tender browsing.',
      href: '/account',
      link: 'Manage account preferences',
    },
    {
      title: '4. Rights of Data Principals',
      text: 'Under the DPDP Act, you have the right to request a summary of personal data being processed, ask for correction or updating of inaccurate details, request erasure of account data when no longer required for the specified purpose or under statutory retention rules, nominate an authorised individual in accordance with the Act, and raise a grievance.',
    },
    {
      title: '5. Security safeguards, retention and breach notification',
      text: 'Accounts are protected using salted cryptographic password hashes, HttpOnly session cookies, strict Content Security Policy headers, and role-based access controls for staff records. Inactive or erased records are permanently removed, and any personal data breach reportable under the DPDP Act will be notified to affected Data Principals and the Data Protection Board of India as prescribed.',
    },
    {
      title: '6. Grievance redressal and contact',
      text: 'To exercise your rights of access, correction, erasure, consent withdrawal, or to submit a privacy grievance under the DPDP Act, please contact our Grievance Officer using our online contact form.',
      href: '/contact',
      link: 'Contact Grievance Officer',
    },
  ],
};

const homePageSize = 3;
const hintConnectors = new Set(['a', 'an', 'and', 'at', 'by', 'for', 'from', 'in', 'of', 'on', 'or', 'the', 'to', 'with']);
function homeSearchHint(value) {
  const words = value.trim().split(/\s+/);
  const meaningful = word => /[\p{L}\p{N}]/u.test(word) && !hintConnectors.has(word.toLowerCase());
  const index = words.findIndex((word, position) => position < words.length - 1 && meaningful(word) && meaningful(words[position + 1]));
  return index >= 0 ? words.slice(index, index + 2).join(' ') : words.find(meaningful) || '';
}
const parsePageNumber = (value) => typeof value === 'string' && /^[1-9]\d{0,3}$/.test(value) ? Math.min(200, Number(value)) : 1;

async function homeTenderStats(now, production) {
  const knownValue = { $and: [{ $eq: ['$value.currency', 'INR'] }, { $isNumber: '$value.minor' }, { $gte: ['$value.minor', 0] }] };
  const [stats] = await Tender.aggregate([
    { $match: { ...publicTender, deletedAt: null, ...(production ? { demo: false } : {}) } },
    {
      $facet: {
        published: [{ $count: 'count' }],
        available: [{ $match: activeWindow(now) }, { $count: 'count' }],
        active: [{ $match: { ...activeWindow(now), status: 'open' } }, {
          $group: {
            _id: null, count: { $sum: 1 }, valueCount: { $sum: { $cond: [knownValue, 1, 0] } },
            valueMinor: { $sum: { $cond: [knownValue, '$value.minor', 0] } },
          }
        }],
      }
    },
  ]).option({ maxTimeMS: 3000 });
  return {
    published: stats.published[0]?.count || 0, available: stats.available[0]?.count || 0,
    active: stats.active[0]?.count || 0, valued: stats.active[0]?.valueCount || 0, valueMinor: stats.active[0]?.valueMinor || 0
  };
}

function relatedTenderLinks(tender, record) {
  return ['state', 'city', 'department', 'category', 'subcategory', 'authority']
    .filter(field => tender[field] && tender[field] === record[field])
    .map(field => {
      const parent = parentField[field];
      const filters = { [field]: tender[field] };
      if (parent && tender[parent] && tender[parent] === record[parent]) filters[parent] = tender[parent];
      return { label: textFilters[field] || field, name: tender[field], href: searchUrl(filters) };
    });
}

function legacyBrowseFilters(record) {
  const field = directoryKinds[record.kind];
  const parent = parentField[field];
  if (!Object.hasOwn(textFilters, field)) return {};
  return { [field]: record.name, ...(parent && record.parent ? { [parent]: record.parent } : {}) };
}

const optionOrder = new Intl.Collator('en-IN', { numeric: true });
const pairMap = (pairs, keyField, valueField) => {
  const map = new Map();
  for (const row of pairs) {
    const key = row._id?.[keyField];
    const value = row._id?.[valueField];
    if (!key || !value) continue;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  }
  return Object.fromEntries(
    [...map.entries()].map(([key, set]) => [key, [...set].sort(optionOrder.compare)]),
  );
};

async function searchOptions(scope, active = {}) {
  const fields = [...Object.keys(textFilters), 'status'];
  const [rawEntries, locationPairs, taxonomyPairs] = await Promise.all([
    Promise.all(fields.map(async (field) => {
      const condition = field === 'status' ? { $in: statuses } : { $type: 'string', $ne: '' };
      const values = await Tender.distinct(field, { ...scope, [field]: condition }).maxTimeMS(3000);
      return [field, values.sort(optionOrder.compare)];
    })),
    Tender.aggregate([
      { $match: { ...scope, state: { $type: 'string', $ne: '' }, city: { $type: 'string', $ne: '' } } },
      { $group: { _id: { state: '$state', city: '$city' } } },
    ]).option({ maxTimeMS: 3000 }),
    Tender.aggregate([
      { $match: { ...scope, category: { $type: 'string', $ne: '' }, subcategory: { $type: 'string', $ne: '' } } },
      { $group: { _id: { category: '$category', subcategory: '$subcategory' } } },
    ]).option({ maxTimeMS: 3000 }),
  ]);
  const options = Object.fromEntries(rawEntries);
  const relations = {
    location: {
      state: options.state,
      city: options.city,
      stateToCity: pairMap(locationPairs, 'state', 'city'),
      cityToState: pairMap(locationPairs, 'city', 'state'),
    },
    taxonomy: {
      category: options.category,
      subcategory: options.subcategory,
      categoryToSubcategory: pairMap(taxonomyPairs, 'category', 'subcategory'),
      subcategoryToCategory: pairMap(taxonomyPairs, 'subcategory', 'category'),
    },
  };
  if (active.state) options.city = relations.location.stateToCity[active.state] || [];
  if (active.city) options.state = relations.location.cityToState[active.city] || [];
  if (active.category) options.subcategory = relations.taxonomy.categoryToSubcategory[active.category] || [];
  if (active.subcategory) options.category = relations.taxonomy.subcategoryToCategory[active.subcategory] || [];
  return { options, relations };
}

export function publicRouter(config) {
  const router = Router();
  router.get('/unsubscribe', (_req, res) => res.page('unsubscribe-request', {
    title: 'Unsubscribe from email updates', index: false, sent: false, error: '', email: '',
  }));
  router.post('/unsubscribe', guard('UNSUBSCRIBE'), async (req, res) => {
    const parsed = emailField.safeParse(req.body.email);
    if (!parsed.success) return res.status(422).page('unsubscribe-request', {
      title: 'Unsubscribe from email updates', index: false, sent: false, error: 'Enter a valid email address.', email: '',
    });
    await queueUnsubscribeRequest(parsed.data, config, requestOrigin(req, config));
    return res.page('unsubscribe-request', {
      title: 'Unsubscribe from email updates', index: false, sent: true, error: '', email: '',
    });
  });
  router.get('/notifications', (_req, res) => res.page('notifications', {
    title: 'Mobile notifications',
    section: 'notifications',
    canonical: '/notifications',
    index: false,
    description: 'Manage notifications for this browser and device.',
    pushReady: Boolean(config.push),
    breadcrumbs: [homeCrumb, { href: '/notifications', name: 'Notifications' }],
  }));
  const visibility = (now = new Date()) => config.production ? seoScope(now) : publicScope(now);
  const landingDirectory = createLandingDirectory(config.sitemapCacheMs);
  const publicCache = createSeoCache(Math.min(config.sitemapCacheMs ?? 60_000, 30_000));
  const seo = createSeo(config, [...Object.keys(contentTitles), 'services', 'about'], landingDirectory);
  const indexed = (req) => !req.query || Object.keys(req.query).length === 0;
  const listingIndex = (req, results) => Object.keys(req.query).every(key => key === 'page')
    && (!req.query.page || (typeof req.query.page === 'string' && /^[1-9]\d{0,2}$/.test(req.query.page)
      && Number(req.query.page) <= Math.max(1, results.pages)));
  const listingCanonical = (path, results, index) => path + (index && results.page > 1 ? '?page=' + results.page : '');
  const listingSchema = (name, results, req) => ({
    '@type': 'CollectionPage', name,
    mainEntity: {
      '@type': 'ItemList',
      itemListElement: results.items.map((item, index) => ({
        '@type': 'ListItem', position: (results.page - 1) * 20 + index + 1,
        url: publicOrigin(req, config.origin) + '/tenders/' + item.slug, name: item.title,
      })),
    },
  });
  router.get('/', async (req, res) => {
    const now = new Date();
    const scope = { ...visibility(now), deletedAt: null };
    const closingWindowMs = res.locals.site?.closingSoonMs || 48 * 3_600_000;
    const homeScope = { ...scope, ...closingSoonScope(now, closingWindowMs) };
    const page = parsePageNumber(req.query.page);
    const exploreConfig = await readExploreConfig();
    const [notices, totalCount, exploreCards, stats, testimonialContent, faq] = await Promise.all([
      Tender.find(homeScope, listFields).sort({ closingAt: 1, publishedAt: -1, _id: -1 }).skip((page - 1) * homePageSize).limit(homePageSize).lean(),
      Tender.countDocuments(homeScope).maxTimeMS(3000),
      resolveExploreCards(exploreConfig, scope),
      publicCache('home-stats', () => homeTenderStats(now, config.production)),
      Content.findOne({ slug: 'homepage-testimonials', publishedAt: { $ne: null } }, 'title body').lean(),
      readFaq(),
    ]);
    const pages = Math.min(200, Math.ceil(totalCount / homePageSize));
    const pager = pages > 1 || page > 1 ? {
      page, pages: Math.max(1, pages), previous: page > 1 ? (page - 1 === 1 ? '/' : `/?page=${page - 1}`) : '',
      next: page < pages ? `/?page=${page + 1}` : '',
    } : null;
    const publicNotices = notices.map(publicNotice);
    const suggestionPhrases = [...new Set([
      ...(exploreCards[0]?.items || []).map(entry => entry.name),
      ...publicNotices.map(record => record.title),
    ].filter(Boolean).map(homeSearchHint).filter(Boolean))];
    suggestionPhrases.sort((first, second) => Number(second.includes(' ')) - Number(first.includes(' ')));
    res.page('home', {
      title: 'Find tenders in India', description: 'Search Indian tender notices by keyword, reference, location or issuing authority.',
      canonical: '/', index: indexed(req), notices: publicNotices,
      suggestionPhrases, pager, stats, explore: { ...exploreConfig, cards: exploreCards }, faq,
      testimonials: parseTestimonials(testimonialContent?.body) || [], testimonialTitle: testimonialContent?.title || 'Client testimonials',
      jsonLd: faq?.items?.length ? {
        '@type': 'FAQPage',
        name: faq.heading,
        mainEntity: faq.items.map((item) => ({
          '@type': 'Question',
          name: item.title,
          acceptedAnswer: { '@type': 'Answer', text: item.text },
        })),
      } : null,
      section: 'home'
    });
  });
  router.get('/api/tender-suggestions', guard('SEARCH'), async (req, res) => {
    const q = clean(req.query.q, 80);
    res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
    if (q.length < 2) return res.json({ suggestions: [] });
    const now = new Date();
    const filter = tenderQuery({ q }, 'regex', now);
    const pattern = new RegExp(escapePattern(q), 'i');
    const rows = await Tender.find({ ...filter, ...visibility(now) }, listFields).sort({ publishedAt: -1, _id: -1 }).limit(12).maxTimeMS(3000).lean();
    const suggestions = [];
    const seen = new Set();
    for (const record of rows) {
      for (const field of ['category', 'department', 'state', 'city']) {
        const value = record[field];
        const key = `${field}:${value}`;
        if (!value || redactReference(value, record) !== value || !pattern.test(value) || seen.has(key) || suggestions.length >= 3) continue;
        seen.add(key);
        suggestions.push({ label: value, meta: textFilters[field], href: searchUrl({ [field]: value }) });
      }
    }
    for (const record of rows.slice(0, 5).map(publicNotice)) {
      if (!record.slug || !record.title) continue;
      suggestions.push({ label: record.title, meta: [record.publicReference, record.authority].filter(Boolean).join(' · '), href: `/tenders/${record.slug}` });
      if (suggestions.length >= 6) break;
    }
    return res.json({ suggestions });
  });
  router.get('/tenders', guard('SEARCH'), async (req, res) => {
    const closingWindowMs = res.locals.site?.closingSoonMs || 48 * 3_600_000;
    const active = readFilters(req.query);
    const [results, { options, relations }] = await Promise.all([
      findTenders(req.query, config.searchMode, {}, !config.production, closingWindowMs),
      searchOptions(visibility(), active),
    ]);
    const index = listingIndex(req, results);
    res.page('search', {
      title: results.page > 1 && index ? 'Tender search – Page ' + results.page : 'Tender search',
      description: 'Browse published tender notices and filter by location, authority, category and closing date.',
      canonical: listingCanonical('/tenders', results, index), index, section: 'tenders', results, options, filterRelations: relations, heading: 'Find tenders', path: '/tenders', fixed: {},
      breadcrumbs: [homeCrumb, tenderCrumb],
      jsonLd: index ? listingSchema('Indian Tender Search', results, req) : null,
    });
  });
  router.get('/tenders/:kind/:slug', guard('SEARCH'), async (req, res) => {
    const { kind, slug } = req.params;
    if (!['state', 'city', 'category'].includes(kind) || !/^[a-z0-9-]{1,80}$/.test(slug)) return missing(res);
    const entry = (await landingDirectory()).find(item => item.kind === kind && item.slug === slug);
    if (!entry) return missing(res);
    const fixed = { [kind]: entry.name };
    const path = landingPath(kind, slug);
    const [results, { options, relations }] = await Promise.all([
      findTenders(req.query, config.searchMode, fixed, false, res.locals.site?.closingSoonMs),
      searchOptions(seoScope(), { ...readFilters(req.query), ...fixed }),
    ]);
    if (!results.total || results.page > Math.max(1, results.pages)) return missing(res);
    const index = listingIndex(req, results);
    const heading = kind === 'category' ? entry.name + ' tenders' : 'Government tenders in ' + entry.name;
    const title = heading + (index && results.page > 1 ? ' – Page ' + results.page : '');
    return res.page('search', {
      title, heading, path, fixed, results, options, filterRelations: relations, section: 'tenders',
      description: 'Browse published ' + heading.toLowerCase() + ' on Golden Tender. Review notice details and closing dates.',
      canonical: listingCanonical(path, results, index), index, jsonLd: index ? listingSchema(heading, results, req) : null,
      breadcrumbs: [homeCrumb, tenderCrumb, { href: path, name: entry.name }],
    });
  });
  router.get('/tenders/:slug', async (req, res) => {
    if (!/^[a-z0-9-]{1,110}$/.test(req.params.slug)) return missing(res);
    const record = await Tender.findOne({ ...visibility(), slug: req.params.slug }, publicFields).lean();
    if (!record) return missing(res);
    const tender = publicNotice(record);
    const attachments = await Attachment.find({ tender: tender._id, scan: 'clean', released: true }, attachmentFields).limit(100).lean();
    const browseLinks = relatedTenderLinks(tender, record);
    const canonical = `/tenders/${tender.slug}`;
    const location = [tender.city, tender.state].filter(Boolean).join(', ') || 'India';
    const description = [tender.title, tender.authority, location, tender.closingDate ? `Closes ${formatDate(tender.closingDate)}` : '',
      tender.summary?.replace(/\s+/g, ' ')].filter(Boolean).join(' · ').slice(0, 160);
    const noticeSchema = {
      '@type': 'CreativeWork',
      name: tender.title,
      about: [tender.category, tender.subcategory].filter(Boolean).map(name => ({ '@type': 'Thing', name })),
      spatialCoverage: {
        '@type': 'Place',
        name: location,
        address: {
          '@type': 'PostalAddress',
          ...(tender.city ? { addressLocality: tender.city } : {}),
          ...(tender.state ? { addressRegion: tender.state } : {}),
          addressCountry: 'IN',
        },
      },
      ...(tender.authority ? { author: { '@type': 'Organization', name: tender.authority } } : {}),
    };
    res.page('detail', {
      title: tender.title, description,
      canonical, ogType: 'article', geo: geoMeta({ state: tender.state, city: tender.city }),
      index: !tender.demo && indexed(req), section: 'tenders', tender, browseLinks,
      attachments: attachments.map(doc => ({ ...doc, label: redactReference(doc.label, record), filename: redactReference(doc.filename, record) })),
      breadcrumbs: [homeCrumb, tenderCrumb, { href: canonical, name: tender.publicReference || 'Tender notice' }],
      jsonLd: {
        '@type': 'WebPage',
        name: tender.title,
        description,
        ...(tender.publishedAt ? { datePublished: tender.publishedAt.toISOString() } : {}),
        ...(tender.updatedAt ? { dateModified: tender.updatedAt.toISOString() } : {}),
        ...(tender.closingDate ? { expires: tender.closingDate } : {}),
        ...(tender.publicReference ? { identifier: tender.publicReference } : {}),
        spatialCoverage: noticeSchema.spatialCoverage,
        mainEntity: noticeSchema,
      }
    });
  });
  router.get('/tenders/:slug/documents/:id', async (req, res) => {
    if (!objectId(req.params.id)) return missing(res);
    const notice = await Tender.findOne({ ...visibility(), slug: req.params.slug }, '_id reference referenceHistory publicReference').lean();
    if (!notice) return missing(res);
    const document = await Attachment.findOne({ _id: req.params.id, tender: notice._id, scan: 'clean', released: true }).select('+bytes');
    if (!document) return missing(res);
    document.filename = redactReference(document.filename, notice);
    return sendAttachment(res, document);
  });
  // Keep older directory links usable after retiring the public Browse pages.
  router.get('/browse', (req, res) => res.redirect(301, searchUrl(readFilters(req.query))));
  router.get('/browse/:kind', (req, res) => {
    if (!Object.hasOwn(directoryKinds, req.params.kind)) return missing(res);
    return res.redirect(301, searchUrl(readFilters(req.query)));
  });
  router.get('/browse/:kind/:slug', guard('SEARCH'), async (req, res) => {
    const { kind, slug } = req.params;
    if (!Object.hasOwn(directoryKinds, kind) || !slug || slugify(slug) !== slug) return missing(res);
    const record = await Directory.findOne({ kind, slug }, 'kind name parent').lean();
    if (!record) return missing(res);
    const sort = Object.hasOwn(sortOptions, req.query.sort) ? req.query.sort : '';
    const page = parsePageNumber(req.query.page);
    return res.redirect(301, searchUrl({ ...readFilters(req.query), ...legacyBrowseFilters(record) }, { sort, page: page > 1 ? page : '' }));
  });

  router.get('/about', async (req, res) => {
    const about = await readAbout();
    res.page('about', {
      title: about.heroHeading,
      description: about.heroBody.replace(/\s+/g, ' ').slice(0, 160),
      canonical: '/about',
      index: indexed(req),
      section: 'about',
      about,
      imageMetadata: [
        ...(about.canvasMedia?.kind === 'image' ? [{ path: about.canvasMedia.url, name: about.canvasMedia.title }] : []),
        ...about.teamCards.filter(member => member.photoUrl).map(member => ({ path: member.photoUrl, name: member.photoAlt || member.name })),
      ],
      breadcrumbs: [homeCrumb, { href: '/about', name: 'About' }],
      jsonLd: {
        '@type': 'AboutPage',
        name: about.heroHeading,
        description: about.heroBody.replace(/\s+/g, ' ').slice(0, 220),
      },
    });
  });

  router.get('/services', async (req, res) => {
    const services = await readServices();
    const scope = { ...visibility(), deletedAt: null };
    const exploreCards = services.exploreCards?.length
      ? await resolveExploreCards({ cards: services.exploreCards }, scope)
      : [];
    res.page('services', {
      title: 'Services', description: services.intro.replace(/\s+/g, ' ').slice(0, 160),
      canonical: '/services', index: indexed(req), section: 'services', services, exploreCards,
      jsonLd: {
        '@type': 'WebPage', name: services.heading,
        mainEntity: (services.cards || []).filter(card => card.title && card.description).map(card => ({
          '@type': 'Service', name: card.title, description: card.description,
          provider: { '@id': (res.locals.site?.siteName ? publicOrigin(req, config.origin) : config.origin) + '/#organization' },
        })),
      },
      breadcrumbs: [homeCrumb, { href: '/services', name: 'Services' }]
    });
  });
  router.get('/guides', (req, res) => res.page('guides', {
    title: 'Tender guides', description: 'Practical guides to finding and preparing for government tenders in India.',
    canonical: '/guides', index: indexed(req), tenderGuides, guide: null,
    breadcrumbs: [homeCrumb, { href: '/guides', name: 'Tender guides' }],
  }));
  router.get('/guides/:slug', (req, res) => {
    const guide = tenderGuides.find(item => item.slug === req.params.slug);
    if (!guide) return missing(res);
    const canonical = '/guides/' + guide.slug;
    return res.page('guides', {
      title: guide.title, description: guide.intro, canonical, index: indexed(req), guide, tenderGuides,
      breadcrumbs: [homeCrumb, { href: '/guides', name: 'Tender guides' }, { href: canonical, name: guide.title }],
      jsonLd: { '@type': 'Article', headline: guide.title, description: guide.intro },
    });
  });

  router.get('/pricing', async (req, res) => {
    const pricing = await readPricing();
    const activePlans = (pricing.plans || []).filter((plan) => plan.active !== false);
    res.page('pricing', {
      title: 'Pricing plans',
      description: pricing.intro.replace(/\s+/g, ' ').slice(0, 160),
      canonical: '/pricing',
      index: indexed(req),
      section: 'pricing',
      workspaceMode: false,
      pricing,
      selectedPlan: null,
      values: {},
      error: '',
      submitted: false,
      formAction: '',
      submitLabel: '',
      breadcrumbs: [homeCrumb, { href: '/pricing', name: 'Pricing' }],
      jsonLd: {
        '@type': 'OfferCatalog',
        name: pricing.heading,
        description: pricing.intro,
        itemListElement: activePlans.map((plan) => ({
          '@type': 'Offer',
          name: plan.name,
          description: plan.description || plan.features.join(', '),
          priceCurrency: 'INR',
          price: (plan.priceMinor / 100).toFixed(2),
        })),
      },
    });
  });
  for (const [slug, defaultTitle] of Object.entries(contentTitles)) {
    router.get(`/${slug}`, async (req, res) => {
      const [content, liveFaq] = await Promise.all([
        Content.findOne({ slug, publishedAt: { $ne: null } }, 'title body format seoTitle seoDescription media publishedAt updatedAt').lean(),
        slug === 'help' ? readFaq() : Promise.resolve(null),
      ]);
      const body = content?.body || contentDefaults[slug] || 'This policy is awaiting approval and publication.';
      const useMarkdown = (Boolean(content?.body) && content?.format !== 'text') || (!content?.body && slug === 'terms');
      const isPolicy = policyPages.some((page) => page.slug === slug);
      const policyHeadings = [];
      const bodyHtml = useMarkdown ? renderMarkdown(body, isPolicy ? { headings: policyHeadings } : undefined) : '';
      const media = content?.media || [];
      const sections = slug === 'help' ? (liveFaq?.items || guides) : (contentSections[slug] || []);
      const pageHeading = content?.title || defaultTitle;
      const seoTitle = content?.seoTitle || pageHeading;
      const description = content?.seoDescription || markdownToPlainText(body).slice(0, 160);
      res.page(isPolicy ? 'policy' : slug === 'help' ? 'help' : 'content', {
        title: seoTitle,
        pageHeading,
        index: indexed(req) && Boolean(content || contentDefaults[slug]),
        canonical: `/${slug}`,
        description,
        breadcrumbs: [homeCrumb, { href: `/${slug}`, name: pageHeading }],
        section: slug === 'help' ? 'help' : '',
        body,
        bodyHtml,
        pageSlug: slug,
        ...(isPolicy ? {
          policyPages,
          policyHeadings: [...policyHeadings, ...sections.map((section, index) => ({ id: `policy-guide-${index + 1}`, title: section.title }))],
          updatedAt: content?.updatedAt || null,
        } : {}),
        pageImages: media.filter((item) => item.kind === 'image' && !body.includes(`/page-media/${slug}/${item._id}`)),
        imageMetadata: media.filter(item => item.kind === 'image').map(item => ({
          path: `/page-media/${slug}/${item._id}`, name: item.title,
        })),
        pageDocuments: media.filter((item) => item.kind === 'document'),
        formatAttachmentSize,
        guides: sections,
        jsonLd: slug === 'help'
          ? {
            '@type': 'FAQPage',
            name: pageHeading,
            mainEntity: sections.map((item) => ({
              '@type': 'Question',
              name: item.title,
              acceptedAnswer: { '@type': 'Answer', text: item.text },
            })),
          }
          : {
            '@type': 'WebPage',
            name: seoTitle,
            description,
            ...(content?.publishedAt ? { datePublished: content.publishedAt.toISOString() } : {}),
            ...(content?.updatedAt ? { dateModified: content.updatedAt.toISOString() } : {}),
          },
      });
    });
  }
  router.get('/page-media/:slug/:id', async (req, res) => {
    if (!/^[a-z0-9-]{1,80}$/.test(req.params.slug) || !objectId(req.params.id)) return missing(res);
    const content = await Content.findOne({ slug: req.params.slug, 'media._id': req.params.id }, 'publishedAt media').lean();
    if (!content) return missing(res);
    if (!content.publishedAt && !(req.user && can(req.user, 'content'))) return missing(res);
    const file = content.media.find((item) => String(item._id) === req.params.id);
    if (!file) return missing(res);
    const width = Number(req.query.w);
    if (file.kind === 'image' && [160, 320, 640, 960, 1280].includes(width)) {
      return sendContentImageVariant(res, file, width, Boolean(content.publishedAt));
    }
    return sendContentMedia(res, file, { inline: file.kind === 'image' || file.kind === 'video' });
  });
  for (const kind of ['contact', 'callback']) {
    const callback = kind === 'callback';
    const form = (res) => ({
      title: callback ? 'Request free callback' : 'Contact us',
      canonical: `/${kind}`, description: callback ? `Request a free callback from ${res.locals.site.siteName} about finding and managing tenders.` : `Contact ${res.locals.site.siteName} about tender listings, accounts or support.`,
      section: 'contact', contactKind: kind, action: `/${kind}`, submit: callback ? 'Request free callback' : 'Send message', fields: [
        { name: 'name', label: 'Name', max: 100, autocomplete: 'name', placeholder: 'Your full name' },
        { name: 'email', label: 'Email address', type: 'email', max: 254, autocomplete: 'email', placeholder: 'you@example.com' },
        { name: 'phone', label: 'Phone number', type: 'tel', max: 24, autocomplete: 'tel', pattern: phonePatternHtml, placeholder: '+91 98XXXXXXXX' },
        { name: 'state', label: 'State', max: 100, autocomplete: 'address-level1', placeholder: 'e.g. Gujarat' },
        { name: 'city', label: 'City', max: 100, autocomplete: 'address-level2', placeholder: 'e.g. Ahmedabad' },
        { name: 'message', label: callback ? 'What would you like to discuss?' : 'Message', type: 'textarea', max: 2000 },
      ]
    });
    router.get(`/${kind}`, (req, res) => res.page('contact', {
      ...form(res), index: !callback,
      jsonLd: callback ? null : { '@type': 'ContactPage', name: 'Contact us' },
    }));
    router.post(`/${kind}`, guard('CONTACT'), async (req, res) => {
      const result = z.object({
        name: nameField,
        email: emailField,
        phone: phoneField,
        state: locationField,
        city: locationField,
        message: z.string().trim().min(5).max(2000).refine((v) => !/[\p{Cc}\p{Cs}]/u.test(v), 'Remove invalid control characters.'),
      }).safeParse(req.body);
      if (!result.success) {
        return res.status(422).page('contact', {
          ...form(res),
          error: 'Enter valid details: name, email, 7–15 digit phone number (no letters or emojis), valid state and city, and a message of 5 to 2,000 characters.',
          values: req.body,
        });
      }
      await Enquiry.create({ ...result.data, kind });
      res.redirect(303, '/contact/received');
    });
  }
  router.get('/contact/received', (_req, res) => res.page('contact-received', { title: 'Request received', message: `Your request has been received by ${res.locals.site.siteName}.` }));

  const safeReturnPath = (value) => typeof value === 'string' && /^\/(?!\/)[^\r\n]{0,200}$/.test(value) ? value : '/';
  const subscribeForm = (res, extra = {}) => ({
    title: 'Subscribe for tender updates',
    canonical: '/subscribe',
    index: false,
    description: `Subscribe to receive new and closing-soon Indian tender digests from ${res.locals.site.siteName}.`,
    returnTo: safeReturnPath(extra.returnTo),
    subscribed: Boolean(extra.subscribed),
    error: extra.error || '',
    values: extra.values || {},
  });
  router.get('/subscribe', (req, res) => {
    const subscribed = req.query.status === 'subscribed';
    res.page('subscribe', subscribeForm(res, {
      subscribed,
      returnTo: clean(req.query.from, 200),
    }));
  });
  router.post('/subscribe', guard('SUBSCRIBE'), async (req, res) => {
    const returnTo = safeReturnPath(req.body.returnTo);
    const parsed = z.object({ email: emailField }).safeParse({ email: req.body.email });
    if (!parsed.success) {
      return res.status(422).page('subscribe', subscribeForm(res, {
        error: 'Enter a valid email address.',
        values: { email: clean(req.body.email, 254) },
        returnTo,
      }));
    }
    const now = new Date();
    const email = parsed.data.email;
    const source = clean(req.body.source, 32) || 'footer';
    const existing = await Subscriber.findOne({ email }, '_id status consentAt').lean();
    let record = existing;
    let shouldSendWelcome = false;
    if (!existing) {
      try {
        record = await Subscriber.create({ email, status: 'active', source, consentAt: now, unsubscribedAt: null });
        shouldSendWelcome = true;
      } catch (error) {
        if (error.code !== 11000) throw error;
        record = await Subscriber.findOne({ email }).lean();
      }
    } else if (existing.status !== 'active') {
      record = await Subscriber.findOneAndUpdate(
        { _id: existing._id },
        { $set: { status: 'active', source, consentAt: now, unsubscribedAt: null } },
        { returnDocument: 'after' },
      ).lean();
      shouldSendWelcome = true;
    }
    if (shouldSendWelcome && record?._id) {
      await queueSubscriberWelcome(record, config, now, requestOrigin(req, config));
      if (!config.legacyMediaForTests) await flushSubscriberMail(config, { limit: 3, maxMs: 4000 });
    }
    const params = new URLSearchParams({ status: 'subscribed', ...(returnTo !== '/' ? { from: returnTo } : {}) });
    return res.redirect(303, `/subscribe?${params}`);
  });

  router.get('/site-map', async (req, res) => {
    const scope = { ...visibility(), deletedAt: null };
    const [states, categories, departments, customPages, notices, landings] = await Promise.all([
      Tender.aggregate([
        { $match: { ...scope, state: { $type: 'string', $ne: '' } } },
        { $group: { _id: '$state', count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
        { $limit: 40 },
      ]).option({ maxTimeMS: 3000 }),
      Tender.aggregate([
        { $match: { ...scope, category: { $type: 'string', $ne: '' } } },
        { $group: { _id: '$category', count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
        { $limit: 40 },
      ]).option({ maxTimeMS: 3000 }),
      Tender.aggregate([
        { $match: { ...scope, department: { $type: 'string', $ne: '' } } },
        { $group: { _id: '$department', count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
        { $limit: 40 },
      ]).option({ maxTimeMS: 3000 }),
      Content.find({ isCustom: true, publishedAt: { $ne: null } }, 'slug title').sort({ createdAt: 1, title: 1 }).limit(50).lean(),
      Tender.find(scope, 'title slug reference referenceHistory publicReference authority state city closingDate closingAt')
        .sort({ publishedAt: -1, _id: -1 }).limit(30).lean(),
      landingDirectory(),
    ]);
    const directoryLink = (kind, name) => landings.find(item => item.kind === kind && item.name === name)?.href
      || searchUrl({ [kind]: name });
    res.page('sitemap-page', {
      title: 'Site map',
      description: `Browse every public page, tender category, state directory, and latest published tender on ${res.locals.site.siteName}.`,
      canonical: '/site-map',
      index: indexed(req),
      breadcrumbs: [homeCrumb, { href: '/site-map', name: 'Site map' }],
      states: states.map((item) => ({ name: item._id, count: item.count, href: directoryLink('state', item._id) })),
      categories: categories.map((item) => ({ name: item._id, count: item.count, href: directoryLink('category', item._id) })),
      cities: landings.filter(item => item.kind === 'city').slice(0, 40),
      departments: departments.map((item) => ({ name: item._id, count: item.count, href: searchUrl({ department: item._id }) })),
      customPages: customPages.map((page) => ({ title: page.title, href: `/${page.slug}` })),
      notices: notices.map(publicNotice),
      jsonLd: {
        '@type': 'CollectionPage',
        name: `${res.locals.site.siteName} Site Map`,
        description: `Directory of public pages and tender discovery routes on ${res.locals.site.siteName}.`,
      },
    });
  });

  router.use(seo.router);

  router.get('/:slug', async (req, res, next) => {
    const slug = req.params.slug;
    if (!/^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/.test(slug) || reservedContentSlugs.has(slug)) return next();
    const page = await Content.findOne({ slug, isCustom: true, publishedAt: { $ne: null } }).lean();
    if (!page) return next();
    const pageHeading = page.title || page.draftTitle;
    const body = page.body || '';
    const seoTitle = page.seoTitle || pageHeading;
    const description = page.seoDescription || markdownToPlainText(body).slice(0, 160);
    const media = page.media || [];
    const canonical = `/${page.slug}`;
    res.page('content', {
      title: seoTitle,
      pageHeading,
      description,
      canonical,
      index: indexed(req),
      breadcrumbs: [homeCrumb, { href: canonical, name: pageHeading }],
      body,
      bodyHtml: renderMarkdown(body),
      pageSlug: page.slug,
      pageImages: media.filter((item) => item.kind === 'image' && !body.includes(`/page-media/${page.slug}/${item._id}`)),
      pageDocuments: media.filter((item) => item.kind === 'document'),
      formatAttachmentSize,
      guides: [],
      jsonLd: {
        '@type': 'WebPage',
        name: seoTitle,
        description,
        ...(page.publishedAt ? { datePublished: page.publishedAt.toISOString() } : {}),
        ...(page.updatedAt ? { dateModified: page.updatedAt.toISOString() } : {}),
      },
    });
  });
  return router;
}
