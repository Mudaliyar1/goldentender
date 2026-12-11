import { Router } from 'express';
import { z } from 'zod';
import { Attachment, Content, Directory, Enquiry, Tender } from './db.js';
import { contentTitles } from './admin.js';
import { emailField, nameField } from './auth.js';
import { objectId, throttle } from './security.js';
import { directoryKinds, findTenders, listFields, publicFields, publicTender, slugify } from './tenders.js';
import { sendPdf } from './attachments.js';

const browseLabels = { state: 'States', city: 'Cities and districts', category: 'Categories',
  subcategory: 'Subcategories', authority: 'Issuing authorities', source: 'Sources' };
const homeDirectory = ['state', 'category', 'authority'];
const missing = (res) => res.status(404).page('message', { title: 'Page unavailable', message: 'We could not find this page.',
  link: { href: '/tenders', text: 'Find tenders' } });
const contentDefaults = {
  about: 'Find and research tender notices in India. Each published notice links to its official source. The issuing authority manages bid submissions.',
  help: 'How do I submit a bid?\nFollow the official notice link and use the issuing authority’s instructions.\n\nWhich dates should I rely on?\nCheck the official notice and its amendments before you act. A date without a time is shown as the source supplied it.\n\nHow do alerts work?\nSave a search and enable tender alerts in your account. You can unsubscribe whenever you like.',
};

async function browseGroup(kind, limit, visibility) {
  const field = directoryKinds[kind];
  return Tender.aggregate([
    { $match: { ...visibility, [field]: { $type: 'string', $ne: '' } } },
    { $group: { _id: `$${field}`, count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: limit },
  ]).option({ maxTimeMS: 3000 });
}
async function directories(kinds, limit, visibility) {
  return Promise.all(kinds.map(async (kind) => {
    const values = await browseGroup(kind, limit, visibility);
    const records = await Directory.find({ kind, name: { $in: values.map((value) => value._id) } }, 'slug name parent').lean();
    const registered = new Map(records.map((record) => [record.name, record]));
    return { kind, label: browseLabels[kind], values: values.map(({ _id: name, count }) => ({
      name, count, slug: registered.get(name)?.slug || null, parent: registered.get(name)?.parent,
    })) };
  }));
}

const xmlEscape = (value) => value.replace(/[<>&"']/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[char]));
const sitemapSize = 5000;
const seoFilter = { ...publicTender, demo: false };
function xml(res, tag, body) {
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><${tag} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body}</${tag}>`);
}

export function publicRouter(config) {
  const router = Router();
  const visibility = config.production ? seoFilter : publicTender;
  router.get('/', async (_req, res) => {
    const todayIst = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Kolkata' }).format(new Date());
    const [notices, groups, totalCount, openCount, activeClosingCount] = await Promise.all([
      Tender.find(visibility, listFields).sort({ publishedAt: -1, _id: -1 }).limit(6).lean(),
      directories(homeDirectory, 5, visibility),
      Tender.countDocuments(visibility).maxTimeMS(3000),
      Tender.countDocuments({ ...visibility, status: 'open' }).maxTimeMS(3000),
      Tender.countDocuments({ ...visibility, status: 'open', closingDay: { $gte: todayIst } }).maxTimeMS(3000),
    ]);
    res.page('home', { title: 'Find tenders in India', description: 'Search Indian tender notices by keyword, reference, location or issuing authority.',
      canonical: '/', index: true, notices, groups, stats: { totalCount, openCount, activeClosingCount }, section: 'home' });
  });
  router.get('/tenders', async (req, res) => {
    const results = await findTenders(req.query, config.searchMode, {}, !config.production);
    const hasFilters = Object.keys(results.filters).length || results.sort !== 'latest' || results.page !== 1;
    res.page('search', { title: 'Tender search', description: 'Browse published tender notices and filter by location, authority, category and closing date.',
      canonical: '/tenders', index: !hasFilters, section: 'tenders', results, heading: 'Find tenders', path: '/tenders', fixed: {} });
  });
  router.get('/tenders/:slug', async (req, res) => {
    if (!/^[a-z0-9-]{1,110}$/.test(req.params.slug)) return missing(res);
    const tender = await Tender.findOne({ ...visibility, slug: req.params.slug }, publicFields).lean();
    if (!tender) return missing(res);
    const attachments = !tender.demo ? await Attachment.find({ tender: tender._id, scan: 'clean', released: true }, 'label').limit(100).lean() : [];
    res.page('detail', { title: tender.title, description: tender.summary?.slice(0, 155) || `${tender.authority} tender notice. View key dates and the official source.`,
      canonical: `/tenders/${tender.slug}`, index: !tender.demo, section: 'tenders', tender, attachments });
  });
  router.get('/tenders/:slug/documents/:id', async (req, res) => {
    if (!objectId(req.params.id)) return missing(res);
    const notice = await Tender.findOne({ ...visibility, demo: false, slug: req.params.slug }, '_id').lean();
    if (!notice) return missing(res);
    const document = await Attachment.findOne({ _id: req.params.id, tender: notice._id, scan: 'clean', released: true }).select('+bytes');
    return document ? sendPdf(res, document) : missing(res);
  });
  router.get('/browse', async (_req, res) => res.page('browse', { title: 'Browse tenders', section: 'browse',
    description: 'Find notices by state, city, category, issuing authority or source.', canonical: '/browse', index: true,
    groups: await directories(Object.keys(directoryKinds), 16, visibility) }));
  router.get('/browse/:kind', async (req, res) => {
    const { kind } = req.params;
    if (!Object.hasOwn(directoryKinds, kind)) return missing(res);
    res.page('browse', { title: browseLabels[kind], section: 'browse', groups: await directories([kind], 200, visibility),
      index: false, canonical: `/browse/${kind}` });
  });
  router.get('/browse/:kind/:slug', async (req, res) => {
    const { kind, slug } = req.params;
    if (!Object.hasOwn(directoryKinds, kind) || !slug || slugify(slug) !== slug) return missing(res);
    const record = await Directory.findOne({ kind, slug }, 'name slug').lean();
    if (!record) return missing(res);
    const fixed = { [directoryKinds[kind]]: record.name };
    const results = await findTenders(req.query, config.searchMode, fixed, !config.production);
    const path = `/browse/${kind}/${slug}`;
    const unfiltered = Object.keys(results.filters).length === 1 && results.page === 1 && results.sort === 'latest';
    const genuine = unfiltered && results.total >= 3
      && await Tender.countDocuments({ ...seoFilter, [directoryKinds[kind]]: record.name }).maxTimeMS(3000) >= 3;
    res.page('search', { title: `Tenders · ${record.name}`, heading: `Tenders in ${record.name}`, path, index: genuine, canonical: path,
      section: 'browse', results, fixed });
  });

  for (const [slug, title] of Object.entries(contentTitles)) {
    router.get(`/${slug}`, async (_req, res) => {
      const content = await Content.findOne({ slug, publishedAt: { $ne: null } }, 'title body').lean();
      const body = content?.body || contentDefaults[slug] || 'This policy is awaiting approval and publication.';
      res.page('content', { title: content?.title || title, index: Boolean(content || contentDefaults[slug]), canonical: `/${slug}`,
        section: slug === 'help' ? 'help' : '', body });
    });
  }
  for (const kind of ['contact', 'callback']) {
    const callback = kind === 'callback';
    const form = (res) => ({ title: callback ? 'Request a callback' : `Contact ${res.locals.site.siteName}`,
      showCompanyContact: true, action: `/${kind}`, submit: 'Send request', fields: [
      { name: 'name', label: 'Name', max: 100, autocomplete: 'name' },
      { name: 'email', label: 'Email address', type: 'email', max: 254, autocomplete: 'email' },
      ...(callback ? [{ name: 'phone', label: 'Phone number', type: 'tel', max: 25, autocomplete: 'tel' }] : []),
      { name: 'message', label: callback ? 'What would you like to discuss?' : 'Message', type: 'textarea', max: 2000 },
    ] });
    router.get(`/${kind}`, (_req, res) => res.page('form', form(res)));
    router.post(`/${kind}`, throttle(8), async (req, res) => {
      const result = z.object({ name: nameField, email: emailField,
        message: z.string().trim().min(5).max(2000),
        ...(callback ? { phone: z.string().trim().regex(/^\+?[\d ()-]{7,24}$/).refine((value) => value.replace(/\D/g, '').length >= 7) } : {}),
      }).safeParse(req.body);
      if (!result.success) return res.status(422).page('form', { ...form(res), error: 'Check the fields and enter a message of 5 to 2,000 characters.', values: req.body });
      await Enquiry.create({ ...result.data, kind });
      res.redirect(303, '/contact/received');
    });
  }
  router.get('/contact/received', (_req, res) => res.page('message', { title: 'Request received', message: `Your enquiry has been sent to ${res.locals.site.siteName} support.` }));

  router.get('/robots.txt', (_req, res) => {
    const rules = config.indexing ? `Disallow: /admin\nDisallow: /super-admin\nDisallow: /account\nDisallow: /staff\nSitemap: ${config.origin}/sitemap.xml` : 'Disallow: /';
    res.type('text/plain').send(`User-agent: *\n${rules}\n`);
  });
  router.get('/sitemap.xml', async (_req, res) => {
    if (!config.indexing) return xml(res, 'urlset', '');
    const count = await Tender.countDocuments(seoFilter).maxTimeMS(5000);
    const parts = ['pages', ...Array.from({ length: Math.ceil(count / sitemapSize) }, (_, index) => String(index + 1))];
    xml(res, 'sitemapindex', parts.map((part) => `<sitemap><loc>${xmlEscape(config.origin + '/sitemaps/' + part + '.xml')}</loc></sitemap>`).join(''));
  });
  router.get('/sitemaps/:part.xml', async (req, res) => {
    if (!config.indexing) return xml(res, 'urlset', '');
    const entries = [];
    const { part } = req.params;
    if (part === 'pages') {
      entries.push(['/', null], ['/tenders', null], ['/browse', null], ['/about', null], ['/help', null]);
      const content = await Content.find({ publishedAt: { $ne: null }, slug: { $nin: ['about', 'help'] } }, 'slug publishedAt').lean();
      entries.push(...content.map((page) => [`/${page.slug}`, page.publishedAt]));
      for (const kind of Object.keys(directoryKinds)) {
        const values = await Directory.find({ kind }, 'name slug').limit(300).lean();
        const eligible = await Tender.aggregate([{ $match: { ...seoFilter, [kind]: { $in: values.map((value) => value.name) } } },
          { $group: { _id: `$${kind}`, count: { $sum: 1 } } }, { $match: { count: { $gte: 3 } } }]).option({ maxTimeMS: 3000 });
        const names = new Set(eligible.map((value) => value._id));
        entries.push(...values.filter((value) => names.has(value.name)).map((value) => [`/browse/${kind}/${value.slug}`, null]));
      }
    } else if (/^[1-9]\d{0,5}$/.test(part)) {
      const notices = await Tender.find(seoFilter, 'slug updatedAt').sort({ _id: 1 })
        .skip((Number(part) - 1) * sitemapSize).limit(sitemapSize).maxTimeMS(5000).lean();
      entries.push(...notices.map((notice) => [`/tenders/${notice.slug}`, notice.updatedAt]));
    } else return missing(res);
    xml(res, 'urlset', entries.map(([path, date]) => `<url><loc>${xmlEscape(config.origin + path)}</loc>`
      + (date ? `<lastmod>${date.toISOString()}</lastmod>` : '') + '</url>').join(''));
  });
  return router;
}
