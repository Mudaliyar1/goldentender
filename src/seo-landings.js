import { Tender } from './db.js';
import { createSeoCache, seoScope } from './seo.js';
import { slugify } from './tenders.js';

const kinds = { state: 50, city: 100, category: 80 };

export const landingPath = (kind, slug) => `/tenders/${kind}/${slug}`;

// Only promote populated, frequently used directories. Arbitrary filter
// combinations remain ordinary, non-indexable searches.
export function createLandingDirectory(ttl = 60_000) {
  const cache = createSeoCache(ttl);
  return () => cache('landing-directory', async () => {
    const groups = await Promise.all(Object.entries(kinds).map(async ([kind, limit]) => {
      const rows = await Tender.aggregate([
        { $match: { ...seoScope(), [kind]: { $type: 'string', $ne: '' } } },
        { $group: { _id: '$' + kind, count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } }, { $limit: limit * 2 },
      ]).option({ maxTimeMS: 4000 });
      const seen = new Set();
      const entries = [];
      for (const row of rows) {
        const slug = slugify(row._id);
        if (!slug || slug.length > 80 || seen.has(slug)) continue;
        seen.add(slug);
        entries.push({ kind, name: row._id, slug, count: row.count, href: landingPath(kind, slug) });
        if (entries.length === limit) break;
      }
      return entries;
    }));
    return groups.flat();
  });
}
