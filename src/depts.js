import { Audit, Directory, SavedSearch, Tender } from './db.js';
import { permit } from './security.js';
import { clean, slugify } from './tenders.js';
import { auditable, missingEntry, registerDeleteRoutes, taxonomyLock, workspaceError } from './workspace-data.js';
import { byName, byTime, deptControls, listPage, workspaceFilter } from './workspace-filters.js';

export const deptKind = 'dept';
const deptFilter = { kind: deptKind };
const route = '/depts';

export async function deptCatalog(session = null) {
  return Directory.find(deptFilter, 'name slug').session(session).sort({ name: 1 }).lean();
}

export function deptErrors(input) {
  const department = clean(input?.department, 240);
  if (department && !slugify(department)) {
    return { department: 'Enter a valid dept name using letters or numbers.' };
  }
  return {};
}

export async function ensureDepts(names = [], session = null, actor = null) {
  const uniqueByLower = new Map();
  for (const raw of names) {
    const name = clean(raw, 120);
    if (!name || !slugify(name)) continue;
    const lower = name.toLowerCase();
    if (!uniqueByLower.has(lower)) uniqueByLower.set(lower, name);
  }
  const existing = await Directory.find(deptFilter, 'name slug').session(session).lean();
  const byLower = new Map(existing.map((entry) => [entry.name.toLowerCase(), entry.name]));
  const usedSlugs = new Set(existing.map((entry) => entry.slug));
  const missing = [];
  for (const [lower, name] of uniqueByLower.entries()) {
    if (byLower.has(lower)) continue;
    const base = slugify(name);
    let slug = base;
    let suffix = 2;
    while (usedSlugs.has(slug)) slug = `${base}-${suffix++}`;
    usedSlugs.add(slug);
    byLower.set(lower, name);
    missing.push({ kind: deptKind, slug, name });
  }
  if (missing.length) {
    const created = await Directory.insertMany(missing, { session });
    if (actor) {
      await Audit.insertMany(created.map((doc) => ({
        actor, action: 'dept.created', target: String(doc._id), detail: doc.name,
      })), { session });
    }
  }
  return byLower;
}

async function updateDeptAssignments(currentName, nextName, session) {
  if (currentName === nextName) return;
  await Tender.updateMany({ department: currentName }, { $set: { department: nextName } }, { session });
  await SavedSearch.updateMany({ 'filters.department': currentName }, { $set: { 'filters.department': nextName } }, { session });
}

export function registerDeptRoutes(router) {
  const access = permit('depts');
  function form(res, record = {}, error, status = 200) {
    res.status(status).page('dept-form', { title: record._id ? 'Edit dept' : 'Create dept', record, error });
  }
  router.get(route, access, async (req, res) => {
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/depts', deptControls, deptFilter);
    const results = await listPage({
      model: Directory, filter, fields: 'name slug updatedAt',
      sort: !values.sort || values.sort === 'name' ? byName('name') : byTime('updatedAt', values.sort),
      query: req.query, panel,
    });
    res.page('dept-list', { title: 'Depts', ...results, workspaceFilters: panel });
  });
  router.get(route + '/new', access, (_req, res) => form(res));
  router.get(route + '/:id/edit', access, async (req, res) => {
    const record = await Directory.findOne({ ...deptFilter, _id: req.params.id }, 'name').lean();
    if (!record) throw missingEntry();
    return form(res, record);
  });
  async function save(req, res) {
    const { id } = req.params;
    const name = clean(req.body.name, 120);
    const record = { _id: id, name };
    const slug = slugify(name);
    if (!slug) return form(res, record, 'Enter a dept name.', 422);
    try {
      await auditable(req, id ? 'dept.updated' : 'dept.created', async (session) => {
        await taxonomyLock(session);
        const current = id && await Directory.findOne({ ...deptFilter, _id: id }).session(session).lean();
        if (id && !current) throw missingEntry();
        if (await Directory.exists({ ...deptFilter, name, ...(id ? { _id: { $ne: id } } : {}) })
          .collation({ locale: 'en', strength: 2 }).session(session)) {
          throw workspaceError(409, 'This dept already exists.');
        }
        if (!current) return (await Directory.create([{ kind: deptKind, slug, name }], { session }))[0]._id;
        await Directory.updateOne({ _id: id }, { $set: { name } }, { session });
        await updateDeptAssignments(current.name, name, session);
        return id;
      });
    } catch (error) {
      if ([409, 422].includes(error.status)) return form(res, record, error.publicMessage, error.status);
      if (error.code === 11000) return form(res, record, 'This dept name conflicts with an existing browse URL. Choose a different name.', 409);
      throw error;
    }
    res.redirect(303, '/admin/depts');
  }
  router.post(route + '/new', access, save);
  router.post(route + '/:id/edit', access, save);
  registerDeleteRoutes(router, {
    path: route, model: Directory, permission: access, name: 'dept', action: 'dept', base: deptFilter,
  });
}
