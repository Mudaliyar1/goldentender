import { Router } from 'express';
import { publicOrigin } from './public-origin.js';
import { Content, Tender } from './db.js';
import { formatDate, formatMoney, publicNotice, publicScope, publicTender, searchUrl } from './tenders.js';
import { tenderGuides } from './tender-guides.js';

export const seoFilter = { ...publicTender, demo: false };
export const seoScope = (now = new Date()) => ({ ...publicScope(now), demo: false });
const sitemapSize = 5000;
const sitemapNoticeFilter = (now = new Date()) => ({ ...seoScope(now), slug: /^[a-z0-9-]{1,110}$/ });

const stateIsoCodes = new Map([
  ['andhra pradesh', 'IN-AP'], ['arunachal pradesh', 'IN-AR'], ['assam', 'IN-AS'], ['bihar', 'IN-BR'],
  ['chhattisgarh', 'IN-CT'], ['goa', 'IN-GA'], ['gujarat', 'IN-GJ'], ['haryana', 'IN-HR'],
  ['himachal pradesh', 'IN-HP'], ['jharkhand', 'IN-JH'], ['karnataka', 'IN-KA'], ['kerala', 'IN-KL'],
  ['madhya pradesh', 'IN-MP'], ['maharashtra', 'IN-MH'], ['manipur', 'IN-MN'], ['meghalaya', 'IN-ML'],
  ['mizoram', 'IN-MZ'], ['nagaland', 'IN-NL'], ['odisha', 'IN-OR'], ['orissa', 'IN-OR'],
  ['punjab', 'IN-PB'], ['rajasthan', 'IN-RJ'], ['sikkim', 'IN-SK'], ['tamil nadu', 'IN-TN'],
  ['telangana', 'IN-TG'], ['tripura', 'IN-TR'], ['uttar pradesh', 'IN-UP'], ['uttarakhand', 'IN-UT'],
  ['west bengal', 'IN-WB'], ['andaman and nicobar islands', 'IN-AN'], ['chandigarh', 'IN-CH'],
  ['dadra and nagar haveli and daman and diu', 'IN-DH'], ['delhi', 'IN-DL'], ['nct of delhi', 'IN-DL'],
  ['new delhi', 'IN-DL'], ['jammu and kashmir', 'IN-JK'], ['jammu & kashmir', 'IN-JK'],
  ['ladakh', 'IN-LA'], ['lakshadweep', 'IN-LD'], ['puducherry', 'IN-PY'], ['pondicherry', 'IN-PY'],
]);

export function geoMeta({ state = '', city = '', placename = '' } = {}) {
  const normalizedState = typeof state === 'string' ? state.trim().toLowerCase() : '';
  const region = stateIsoCodes.get(normalizedState) || 'IN';
  const parts = [city, state, 'India'].map((part) => (typeof part === 'string' ? part.trim() : '')).filter(Boolean);
  const resolvedPlace = placename || (parts.length > 1 ? parts.join(', ') : 'India');
  return { region, country: 'IN', placename: resolvedPlace };
}

const xmlEscape = (value) => String(value).replace(/[<>&"']/g, (char) => ({
  '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
}[char]));

function formatLastmod(value) {
  if (!value) return '';
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : '';
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : '';
  }
  return '';
}

function sitemapHints(path) {
  if (path === '/') return ['daily', '1.0'];
  if (path === '/tenders') return ['daily', '0.9'];
  if (path.startsWith('/tenders/')) return ['weekly', '0.7'];
  return ['monthly', '0.5'];
}

function renderSitemapXml(origin, index, entries) {
  const root = index ? 'sitemapindex' : 'urlset';
  const item = index ? 'sitemap' : 'url';
  const items = entries.map(([path, date]) => {
    const lastmod = formatLastmod(date);
    const [changefreq, priority] = index ? [] : sitemapHints(path);
    return [
      `  <${item}>`,
      `    <loc>${xmlEscape(origin + path)}</loc>`,
      ...(lastmod ? [`    <lastmod>${lastmod}</lastmod>`] : []),
      ...(index ? [] : [`    <changefreq>${changefreq}</changefreq>`, `    <priority>${priority}</priority>`]),
      `  </${item}>`,
    ].join('\n');
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
    ...items,
    `</${root}>`,
    '',
  ].join('\n');
}

function renderRobotsTxt(indexing, origin) {
  if (!indexing) {
    return 'User-agent: *\nDisallow: /\n';
  }
  const disallowed = [
    '/admin', '/super-admin', '/salesman', '/staff', '/staff-auth', '/staff-invite',
    '/account', '/api', '/auth/', '/cookie-settings', '/login', '/register', '/recover',
    '/resend', '/reset', '/verify', '/verify-code', '/unsubscribe',
  ];
  const sharedRules = ['Allow: /', ...disallowed.map((path) => `Disallow: ${path}`)].join('\n');
  const aiSearchBots = ['OAI-SearchBot', 'ChatGPT-User', 'PerplexityBot', 'Claude-SearchBot', 'Google-Extended'];
  const botBlocks = aiSearchBots.map((agent) => `User-agent: ${agent}\n${sharedRules}`).join('\n\n');
  return `User-agent: *\n${sharedRules}\n\n${botBlocks}\n\nSitemap: ${origin}/sitemap.xml\n`;
}

export const safeJsonLd = (payload) => JSON.stringify(payload)
  .replace(/</g, '\\u003c')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');

export function buildJsonLd({ origin, canonical, title, description, site, breadcrumbs = [], jsonLd = null, images = [] }) {
  if (!canonical) return '';
  const url = origin + canonical;
  const orgId = `${origin}/#organization`;
  const websiteId = `${origin}/#website`;
  const graph = [];
  const imageObjects = images.filter(image => /^\/page-media\/[a-z0-9-]+\/[a-f0-9]{24}$/i.test(image.path))
    .map(image => ({ '@type': 'ImageObject', contentUrl: origin + image.path + '?w=960', name: image.name }));

  const organization = {
    '@type': 'Organization',
    '@id': orgId,
    name: site.siteName || 'Golden Tender',
    url: `${origin}/`,
    areaServed: { '@type': 'Country', name: 'India' },
  };
  if (site.legalName) organization.legalName = site.legalName;
  if (site.logoUrl) organization.logo = origin + site.logoUrl;
  if (site.contactEmail) organization.email = site.contactEmail;
  if (site.phone) organization.telephone = site.phone;
  if (site.address) {
    organization.address = { '@type': 'PostalAddress', streetAddress: site.address.replace(/\s+/g, ', '), addressCountry: 'IN' };
  }
  if (site.profiles?.length) organization.sameAs = site.profiles.map((profile) => profile.url);
  graph.push(organization);

  if (canonical === '/') {
    graph.push({
      '@type': 'WebSite',
      '@id': websiteId,
      url: `${origin}/`,
      name: site.siteName || 'Golden Tender',
      description,
      inLanguage: 'en-IN',
      publisher: { '@id': orgId },
      potentialAction: {
        '@type': 'SearchAction',
        target: `${origin}/tenders?q={search_term_string}`,
        'query-input': 'required name=search_term_string',
      },
    });
  }

  if (breadcrumbs.length > 1) {
    graph.push({
      '@type': 'BreadcrumbList',
      itemListElement: breadcrumbs.map((crumb, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        name: crumb.name,
        item: origin + crumb.href,
      })),
    });
  }

  if (jsonLd) {
    const items = Array.isArray(jsonLd) ? jsonLd : [jsonLd];
    for (const entry of items) {
      graph.push({
        url,
        inLanguage: 'en-IN',
        isPartOf: { '@id': websiteId },
        publisher: { '@id': orgId },
        ...(imageObjects.length ? { image: imageObjects } : {}),
        ...entry,
      });
    }
  } else if (canonical !== '/') {
    graph.push({
      '@type': 'WebPage',
      name: title,
      description,
      url,
      inLanguage: 'en-IN',
      publisher: { '@id': orgId },
    });
  }

  return safeJsonLd({ '@context': 'https://schema.org', '@graph': graph });
}

async function sitemapPages(contentSlugs) {
  const staticPaths = ['/', '/tenders', '/services', '/pricing', '/about', '/help', '/contact', '/dpdp-policy', '/site-map',
    '/guides', ...tenderGuides.map(guide => '/guides/' + guide.slug)];
  const builtInSlugs = contentSlugs.filter((slug) => !['about', 'help', 'dpdp-policy'].includes(slug));
  const content = await Content.find(
    {
      publishedAt: { $ne: null },
      $or: [{ isCustom: { $ne: true }, slug: { $in: builtInSlugs } }, { isCustom: true }],
    },
    'slug publishedAt updatedAt',
  ).lean();
  const contentDates = new Map(content.map(page => [`/${page.slug}`, page.updatedAt || page.publishedAt]));
  const entries = [...new Set([...staticPaths, ...contentDates.keys()])].map(path => [path, contentDates.get(path) || null]);
  return entries;
}

const activeCaches = new Set();
export function invalidateSeoCache() {
  for (const entries of activeCaches) entries.clear();
}

export function createSeoCache(ttl) {
  const entries = new Map();
  activeCaches.add(entries);
  return async (key, load) => {
    const now = Date.now();
    const existing = entries.get(key);
    if (existing?.expires > now) return existing.value;
    const value = Promise.resolve().then(load);
    if (!ttl) return value;
    if (entries.size >= 32) entries.delete(entries.keys().next().value);
    entries.set(key, { value, expires: now + ttl });
    try { return await value; } catch (error) {
      if (entries.get(key)?.value === value) entries.delete(key);
      throw error;
    }
  };
}

async function buildLlmsDigest(origin, site, full = false, landings = []) {
  const activeFilter = seoScope();
  const [totalPublished, openCount, topStates, topCategories, topAuthorities, customPages, recentNotices] = await Promise.all([
    Tender.countDocuments(activeFilter).maxTimeMS(3000),
    Tender.countDocuments({ ...activeFilter, status: 'open' }).maxTimeMS(3000),
    Tender.aggregate([
      { $match: { ...activeFilter, state: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$state', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 12 },
    ]).option({ maxTimeMS: 3000 }),
    Tender.aggregate([
      { $match: { ...activeFilter, category: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$category', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 12 },
    ]).option({ maxTimeMS: 3000 }),
    Tender.aggregate([
      { $match: { ...activeFilter, authority: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$authority', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 10 },
    ]).option({ maxTimeMS: 3000 }),
    Content.find({ isCustom: true, publishedAt: { $ne: null } }, 'slug title seoDescription').sort({ createdAt: 1 }).limit(30).lean(),
    full
      ? Tender.find(sitemapNoticeFilter(), 'title slug reference referenceHistory publicReference authority department state city category status closingDate value summary publishedAt')
        .sort({ publishedAt: -1, _id: -1 }).limit(40).maxTimeMS(4000).lean()
      : Promise.resolve([]),
  ]);

  const linkFor = (kind, name) => origin + (landings.find(entry => entry.kind === kind && entry.name === name)?.href || searchUrl({ [kind]: name }));

  const name = site?.siteName || 'Golden Tender';
  const summary = site?.seoDescription || 'Indian public procurement tender search and research index.';
  const lines = [
    `# ${name}`,
    '',
    `> ${summary} ${name} indexes published Indian tender notices for research and discovery.`,
    '',
    `- **Canonical origin**: ${origin}`,
    `- **Digest generated (UTC)**: ${new Date().toISOString()}`,
    `- **Coverage**: India (\`en-IN\`)`,
    `- **Published notices**: ${totalPublished} published (${openCount} open)`,
    `- **Submission rule**: ${name} is a research index. Check the issuing authority's instructions before submitting a bid.`,
    '',
    '## Core Pages',
    `- [Search tenders](${origin}/tenders): Filter published notices by keyword, reference, state, city, category, authority, status, closing date, and value.`,
    `- [About](${origin}/about) | [Services](${origin}/services) | [Help & FAQ](${origin}/help) | [Contact](${origin}/contact)`,
    `- [Tender guides](${origin}/guides)`,
    ...customPages.map((page) => `- [${page.title}](${origin}/${page.slug})${page.seoDescription ? ': ' + page.seoDescription : ''}`),
    '',
  ];

  if (topStates.length) {
    lines.push('## States & Union Territories', ...topStates.map((item) => `- [${item._id}](${linkFor('state', item._id)}): ${item.count} notices`), '');
  }
  if (topCategories.length) {
    lines.push('## Categories', ...topCategories.map((item) => `- [${item._id}](${linkFor('category', item._id)}): ${item.count} notices`), '');
  }
  if (topAuthorities.length) {
    lines.push('## Issuing Authorities', ...topAuthorities.map((item) => `- [${item._id}](${linkFor('authority', item._id)}): ${item.count} notices`), '');
  }

  if (full && recentNotices.length) {
    lines.push('## Recently Published Notices');
    for (const notice of recentNotices.map(publicNotice)) {
      const location = [notice.city, notice.state].filter(Boolean).join(', ') || 'India';
      lines.push(
        `### [${notice.title}](${origin}/tenders/${notice.slug})`,
        `- Authority: ${notice.authority || 'Not provided by source'}`,
        `- Reference: ${notice.publicReference || 'Not provided'}`,
        `- Location: ${location}`,
        `- Category: ${notice.category || 'General'} | Status: ${notice.status}`,
        `- Closing date: ${formatDate(notice.closingDate)} | Estimated value: ${formatMoney(notice.value)}`,
        ...(notice.department ? [`- Dept: ${notice.department}`] : []),
        ...(notice.summary ? [`- Summary: ${notice.summary.replace(/\s+/g, ' ').slice(0, 260)}`] : []),
        '',
      );
    }
  }

  lines.push(
    '## Machine-Readable Endpoints',
    `- [XML Sitemap](${origin}/sitemap.xml)`,
    `- [Text Sitemap](${origin}/sitemap.txt)`,
    `- [Full LLM Digest](${origin}/llms-full.txt)`,
    `- [Robots Policy](${origin}/robots.txt)`,
    '',
  );
  return lines.join('\n');
}

export function createSeo(config, contentSlugs, landingDirectory = async () => []) {
  const router = Router();
  if (config.indexNowKey && /^[a-zA-Z0-9-]{8,128}$/.test(config.indexNowKey)) {
    router.get('/' + config.indexNowKey + '.txt', (_req, res) => res.type('text/plain').send(config.indexNowKey));
  }
  const cache = createSeoCache(config.sitemapCacheMs ?? 60_000);
  const sitemapCount = () => cache('count', () => Tender.countDocuments(sitemapNoticeFilter()).maxTimeMS(5000));
  const pageEntries = () => cache('page-entries', async () => [
    ...await sitemapPages(contentSlugs),
    ...(await landingDirectory()).map(entry => [entry.href, null]),
  ]);

  const sendXml = (res, index, entries) => {
    if (!config.indexing) res.set('X-Robots-Tag', 'noindex, nofollow');
    else res.set('Cache-Control', 'public, max-age=300');
    res.set('X-Content-Type-Options', 'nosniff');
    // Chromium uses inline styles and data-image fold markers in its built-in XML tree viewer.
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    return res.type('application/xml; charset=utf-8').send(renderSitemapXml(publicOrigin(res.req, config.origin), index, entries));
  };

  router.get('/robots.txt', (req, res) => {
    if (!config.indexing) res.set('X-Robots-Tag', 'noindex, nofollow');
    else res.set('Cache-Control', 'public, max-age=300');
    res.type('text/plain; charset=utf-8').send(renderRobotsTxt(config.indexing, publicOrigin(req, config.origin)));
  });

  router.get('/sitemap.xml', async (_req, res) => {
    if (!config.indexing) return sendXml(res, false, []);
    const pages = await pageEntries();
    const noticeCount = await sitemapCount();
    if (pages.length + noticeCount > 50_000) {
      const entries = [];
      for (let i = 0; i < Math.ceil(pages.length / sitemapSize); i++) entries.push([`/sitemaps/${i ? `pages-${i + 1}` : 'pages'}.xml`, null]);
      for (let i = 1; i <= Math.ceil(noticeCount / sitemapSize); i++) entries.push([`/sitemaps/${i}.xml`, null]);
      return sendXml(res, true, entries);
    }
    const entries = await cache('xml-urlset', async () => {
      const pages = (await pageEntries()).slice(0, 50_000);
      const remaining = 50_000 - pages.length;
      if (!remaining) return pages;
      const notices = await Tender.find(sitemapNoticeFilter(), 'slug publishedAt updatedAt').sort({ _id: 1 })
        .limit(remaining).maxTimeMS(5000).lean();
      return [...pages, ...notices.map((notice) => [`/tenders/${notice.slug}`, notice.updatedAt || notice.publishedAt])];
    });
    return sendXml(res, false, entries);
  });

  router.get('/sitemap.txt', async (req, res) => {
    if (!config.indexing) {
      res.set('X-Robots-Tag', 'noindex, nofollow');
      return res.type('text/plain; charset=utf-8').send('');
    }
    const origin = publicOrigin(req, config.origin);
    const body = await cache('text:' + origin, async () => {
      const paths = (await pageEntries()).slice(0, 50_000).map(([path]) => path);
      const remaining = 50_000 - paths.length;
      if (remaining) {
        const notices = await Tender.find(sitemapNoticeFilter(), 'slug').sort({ _id: 1 }).limit(remaining).maxTimeMS(5000).lean();
        paths.push(...notices.map((notice) => `/tenders/${notice.slug}`));
      }
      return paths.map((path) => origin + path).join('\n') + '\n';
    });
    res.set('Cache-Control', 'public, max-age=300');
    return res.type('text/plain; charset=utf-8').send(body);
  });

  router.get('/sitemaps/:part.xml', async (req, res, next) => {
    if (!config.indexing) return sendXml(res, false, []);
    const { part } = req.params;
    let entries;
    if (/^pages(?:-[1-9]\d{0,5})?$/.test(part)) {
      if (part === 'pages-1') return next();
      const page = part === 'pages' ? 1 : Number(part.slice(6));
      entries = (await pageEntries()).slice((page - 1) * sitemapSize, page * sitemapSize);
    } else if (/^[1-9]\d{0,5}$/.test(part)) {
      const offset = (Number(part) - 1) * sitemapSize;
      if (offset && offset >= await sitemapCount()) return next();
      entries = await cache(`tenders-${part}`, async () => {
        const notices = await Tender.find(sitemapNoticeFilter(), 'slug publishedAt updatedAt').sort({ _id: 1 })
          .skip(offset).limit(sitemapSize).maxTimeMS(5000).lean();
        return notices.map((notice) => [`/tenders/${notice.slug}`, notice.updatedAt || notice.publishedAt]);
      });
    } else return next();
    if (!entries.length && part !== '1') return next();
    return sendXml(res, false, entries);
  });

  router.get(['/llms.txt', '/.well-known/llms.txt'], async (req, res) => {
    if (!config.indexing) res.set('X-Robots-Tag', 'noindex, nofollow');
    else res.set('Cache-Control', 'public, max-age=300');
    const origin = publicOrigin(req, config.origin);
    const body = await cache('llms-txt:' + origin, async () => buildLlmsDigest(origin, res.locals.site, false, await landingDirectory()));
    res.type('text/plain; charset=utf-8').send(body);
  });

  router.get('/llms-full.txt', async (req, res) => {
    if (!config.indexing) res.set('X-Robots-Tag', 'noindex, nofollow');
    else res.set('Cache-Control', 'public, max-age=300');
    const origin = publicOrigin(req, config.origin);
    const body = await cache('llms-full-txt:' + origin, async () => buildLlmsDigest(origin, res.locals.site, true, await landingDirectory()));
    res.type('text/plain; charset=utf-8').send(body);
  });

  return { router };
}
