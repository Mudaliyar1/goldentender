import { Directory, SavedSearch, Tender } from './db.js';
import { permit } from './security.js';
import { clean, slugify } from './tenders.js';
import { auditable, taxonomyLock, workspaceError } from './workspace-data.js';
import { deptControls, workspaceFilter } from './workspace-filters.js';

export const deptKind = 'dept';
const route = '/depts';
const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });
const pageSize = 30;

export async function deptCatalog(session = null) {
  const query = Tender.aggregate([
    { $match: { deletedAt: null, department: { $type: 'string', $ne: '' } } },
    { $group: { _id: '$department', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
  ]).option({ maxTimeMS: 5000 });
  if (session) query.session(session);
  const rows = await query;
  return rows.map((row) => ({ name: row._id, count: row.count }));
}

export function deptErrors(input) {
  const department = clean(input?.department, 240);
  if (department && !slugify(department)) {
    return { department: 'Enter a valid dept name using letters or numbers.' };
  }
  return {};
}

export async function ensureDepts(names = [], session = null) {
  const existing = await deptCatalog(session);
  const byLower = new Map(existing.map((entry) => [entry.name.toLowerCase(), entry.name]));
  for (const raw of names) {
    const name = clean(raw, 120);
    if (!name || !slugify(name)) continue;
    const lower = name.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, name);
  }
  return byLower;
}

function pageLink(panel, number) {
  const params = new URLSearchParams({ ...panel.preserve, ...panel.values, ...(number > 1 ? { page: String(number) } : {}) });
  const query = params.toString();
  return query ? `${panel.path}?${query}` : panel.path;
}

export function registerDeptRoutes(router) {
  const access = permit('depts');

  router.get(route, access, async (req, res) => {
    const { panel, values } = workspaceFilter(req.query, '/admin/depts', deptControls);
    const all = await deptCatalog();
    const q = values.q?.toLowerCase() || '';
    const filtered = all.filter((item) => !q || item.name.toLowerCase().includes(q));
    filtered.sort((a, b) => values.sort === 'name'
      ? collator.compare(a.name, b.name)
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
    res.page('dept-list', {
      title: 'Depts',
      records,
      pager,
      workspaceFilters: panel,
      statusMessage: clean(req.query.status, 40),
      error: clean(req.query.error, 200),
    });
  });

  router.post(route + '/rename', access, async (req, res) => {
    const currentName = clean(req.body.currentName, 240);
    const nextName = clean(req.body.name, 120);
    if (!currentName || !nextName || !slugify(nextName)) {
      return res.redirect(303, '/admin/depts?error=' + encodeURIComponent('Enter a valid dept name using letters or numbers.'));
    }
    try {
      await auditable(req, 'dept.updated', async (session) => {
        await taxonomyLock(session);
        const result = await Tender.updateMany(
          { deletedAt: null, department: currentName },
          { $set: { department: nextName } },
          { session },
        );
        if (!result.matchedCount) throw workspaceError(404, 'No tenders match that dept.');
        await SavedSearch.updateMany({ 'filters.department': currentName }, { $set: { 'filters.department': nextName } }, { session });
        await Directory.updateMany({ kind: deptKind, name: currentName }, { $set: { name: nextName } }, { session });
        return `${currentName}->${nextName}`;
      });
    } catch (error) {
      if (error.status) return res.redirect(303, '/admin/depts?error=' + encodeURIComponent(error.publicMessage));
      throw error;
    }
    return res.redirect(303, '/admin/depts?status=renamed');
  });

  async function clearDepts(req, names) {
    return auditable(req, 'dept.removed', async (session) => {
      await taxonomyLock(session);
      const result = await Tender.updateMany(
        { deletedAt: null, department: { $in: names } },
        { $set: { department: null } },
        { session },
      );
      await Directory.deleteMany({ kind: deptKind, name: { $in: names } }, { session });
      return result.modifiedCount ? `${result.modifiedCount} tender assignments` : null;
    });
  }

  router.post(route + '/remove', access, async (req, res) => {
    const name = clean(req.body.currentName, 240);
    if (!name) return res.redirect(303, '/admin/depts?error=' + encodeURIComponent('Select a dept to clear.'));
    await clearDepts(req, [name]);
    return res.redirect(303, '/admin/depts?status=removed');
  });

  router.post(route + '/bulk-remove', access, async (req, res) => {
    const names = [...new Set([req.body.items].flat().map((value) => clean(value, 240)).filter(Boolean))].slice(0, 100);
    if (names.length) await clearDepts(req, names);
    return res.redirect(303, '/admin/depts?status=removed');
  });
}
