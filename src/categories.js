import { Directory, SavedSearch, Tender } from './db.js';
import { permit } from './security.js';
import { clean } from './tenders.js';
import { auditable, taxonomyLock, workspaceError } from './workspace-data.js';
import { tenderCategoryControls, workspaceFilter } from './workspace-filters.js';

const route = '/categories';
const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });
const pageSize = 30;

export async function tenderCategorySuggestions() {
  const [catRows, subRows] = await Promise.all([
    Tender.aggregate([
      { $match: { deletedAt: null, category: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
    ]).option({ maxTimeMS: 5000 }),
    Tender.aggregate([
      { $match: { deletedAt: null, subcategory: { $type: 'string', $ne: '' } } },
      { $group: { _id: { category: '$category', subcategory: '$subcategory' }, count: { $sum: 1 } } },
      { $sort: { count: -1, '_id.subcategory': 1 } },
    ]).option({ maxTimeMS: 5000 }),
  ]);
  return {
    categories: catRows.map((row) => row._id),
    pairs: subRows.map((row) => ({ category: row._id.category || '', subcategory: row._id.subcategory })),
  };
}

async function listTenderCategories() {
  const [categories, subcategories] = await Promise.all([
    Tender.aggregate([
      { $match: { deletedAt: null, category: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]).option({ maxTimeMS: 5000 }),
    Tender.aggregate([
      { $match: { deletedAt: null, subcategory: { $type: 'string', $ne: '' } } },
      { $group: { _id: { category: '$category', subcategory: '$subcategory' }, count: { $sum: 1 } } },
    ]).option({ maxTimeMS: 5000 }),
  ]);
  return [
    ...categories.map((row) => ({ kind: 'category', name: row._id, parent: '', count: row.count })),
    ...subcategories.map((row) => ({ kind: 'subcategory', name: row._id.subcategory, parent: row._id.category || '', count: row.count })),
  ];
}

function pageLink(panel, number) {
  const params = new URLSearchParams({ ...panel.preserve, ...panel.values, ...(number > 1 ? { page: String(number) } : {}) });
  const query = params.toString();
  return query ? `${panel.path}?${query}` : panel.path;
}

export function registerCategoryRoutes(router) {
  const access = permit('categories');

  router.get(route, access, async (req, res) => {
    const { panel, values } = workspaceFilter(req.query, '/admin/categories', tenderCategoryControls);
    const all = await listTenderCategories();
    const q = values.q?.toLowerCase() || '';
    const filtered = all.filter((item) => (!values.kind || item.kind === values.kind)
      && (!q || item.name.toLowerCase().includes(q) || item.parent.toLowerCase().includes(q)));
    filtered.sort((a, b) => values.sort === 'name'
      ? collator.compare(a.name, b.name) || collator.compare(a.kind, b.kind)
      : b.count - a.count || collator.compare(a.name, b.name));
    const requested = clean(req.query.page, 12);
    const page = /^\d{1,4}$/.test(requested) ? Math.min(200, Math.max(1, Number(requested))) : 1;
    const start = (page - 1) * pageSize;
    const records = filtered.slice(start, start + pageSize);
    const pager = {
      page,
      previous: page > 1 ? pageLink(panel, page - 1) : '',
      next: filtered.length > start + pageSize && page < 200 ? pageLink(panel, page + 1) : '',
    };
    res.page('category-list', {
      title: 'Categories', records, pager, workspaceFilters: panel,
      statusMessage: clean(req.query.status, 40), error: clean(req.query.error, 200),
    });
  });

  router.post(route + '/rename', access, async (req, res) => {
    const kind = clean(req.body.kind);
    const currentName = clean(req.body.currentName, 240);
    const currentParent = clean(req.body.currentParent, 240);
    const nextName = clean(req.body.name, 240);
    const nextParent = kind === 'subcategory' ? clean(req.body.parent, 240) : '';
    if (!['category', 'subcategory'].includes(kind) || !currentName || !nextName) {
      return res.redirect(303, '/admin/categories?error=' + encodeURIComponent('Enter a valid category or subcategory name.'));
    }
    try {
      await auditable(req, 'category.updated', async (session) => {
        await taxonomyLock(session);
        if (kind === 'category') {
          const result = await Tender.updateMany(
            { deletedAt: null, category: currentName },
            { $set: { category: nextName } },
            { session },
          );
          if (!result.matchedCount) throw workspaceError(404, 'No tenders match that category.');
          await SavedSearch.updateMany({ 'filters.category': currentName }, { $set: { 'filters.category': nextName } }, { session });
          await Directory.updateMany({ kind: 'category', name: currentName }, { $set: { name: nextName } }, { session });
          await Directory.updateMany({ kind: 'subcategory', parent: currentName }, { $set: { parent: nextName } }, { session });
          return `category:${currentName}->${nextName}`;
        }
        const scope = { deletedAt: null, subcategory: currentName, category: currentParent || null };
        const update = { subcategory: nextName, ...(nextParent ? { category: nextParent } : currentParent ? { category: null } : {}) };
        const result = await Tender.updateMany(scope, { $set: update }, { session });
        if (!result.matchedCount) throw workspaceError(404, 'No tenders match that subcategory.');
        await SavedSearch.updateMany(
          { 'filters.subcategory': currentName, ...(currentParent ? { 'filters.category': currentParent } : {}) },
          { $set: { 'filters.subcategory': nextName, ...(nextParent ? { 'filters.category': nextParent } : {}) } },
          { session },
        );
        return `subcategory:${currentName}->${nextName}`;
      });
    } catch (error) {
      if (error.status) return res.redirect(303, '/admin/categories?error=' + encodeURIComponent(error.publicMessage));
      throw error;
    }
    return res.redirect(303, '/admin/categories?status=renamed');
  });

  async function clearEntries(req, items) {
    return auditable(req, 'category.removed', async (session) => {
      await taxonomyLock(session);
      let count = 0;
      for (const { kind, name, parent } of items) {
        const scope = kind === 'category' ? { category: name } : { category: parent || null, subcategory: name };
        const fields = kind === 'category' ? { category: null, subcategory: null } : { subcategory: null };
        const result = await Tender.updateMany({ ...scope, deletedAt: null }, { $set: fields }, { session });
        count += result.modifiedCount;
      }
      return count ? `${count} tender assignments` : null;
    });
  }
  function entry(kind, name, parent) {
    kind = clean(kind);
    name = clean(name, 240);
    return ['category', 'subcategory'].includes(kind) && name ? { kind, name, parent: clean(parent, 240) } : null;
  }
  router.post(route + '/remove', access, async (req, res) => {
    const item = entry(req.body.kind, req.body.currentName, req.body.currentParent);
    if (!item) return res.redirect(303, '/admin/categories?error=' + encodeURIComponent('Select a category entry to remove.'));
    await clearEntries(req, [item]);
    return res.redirect(303, '/admin/categories?status=removed');
  });
  router.post(route + '/bulk-remove', access, async (req, res) => {
    const items = [req.body.items].flat().slice(0, 100).flatMap(value => {
      try {
        const { kind, name, parent } = JSON.parse(value);
        return entry(kind, name, parent) || [];
      } catch { return []; }
    });
    if (items.length) await clearEntries(req, items);
    return res.redirect(303, '/admin/categories?status=removed');
  });
}
