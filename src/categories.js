import { Directory, SavedSearch, Tender } from './db.js';
import { permit } from './security.js';
import { clean, slugify } from './tenders.js';
import { auditable, missingEntry, registerTrashRoutes, taxonomyLock, trashFilter, workspaceError } from './workspace-data.js';
import { byName, byTime, directoryControls, listPage, workspaceFilter } from './workspace-filters.js';

export const taxonomyKinds = ['category', 'subcategory'];
const taxonomy = { kind: { $in: taxonomyKinds } };
const route = '/categories';

export async function categoryCatalog(session = null) {
  return Directory.find({ ...taxonomy, deletedAt: null }, 'kind name parent').session(session).sort({ name: 1 }).lean();
}

export function taxonomyErrors(input, entries, existing = {}) {
  const { category, subcategory } = input;
  const errors = {};
  const unc = (value) => value || null;
  if (category && unc(existing.category) !== category
    && !entries.some((entry) => entry.kind === 'category' && entry.name === category)) {
    errors.category = 'Choose an active category from Categories.';
  }
  if (subcategory && (unc(existing.category) !== unc(category) || unc(existing.subcategory) !== subcategory)
    && !entries.some((entry) => entry.kind === 'subcategory' && entry.name === subcategory && entry.parent === category)) {
    errors.subcategory = 'Choose an active subcategory that belongs to this category.';
  }
  return errors;
}

async function activeParent(name, session) {
  return Directory.exists({ kind: 'category', name, deletedAt: null }).session(session);
}

async function updateAssignments(record, name, parent, session) {
  if (record.kind === 'category' && record.name !== name) {
    await Directory.updateMany({ kind: 'subcategory', parent: record.name }, { $set: { parent: name } }, { session });
    await Tender.updateMany({ category: record.name }, { $set: { category: name } }, { session });
    await SavedSearch.updateMany({ 'filters.category': record.name }, { $set: { 'filters.category': name } }, { session });
  } else if (record.kind === 'subcategory' && (record.name !== name || record.parent !== parent)) {
    await Tender.updateMany({ category: record.parent, subcategory: record.name }, { $set: { category: parent, subcategory: name } }, { session });
    await SavedSearch.updateMany({ 'filters.category': record.parent, 'filters.subcategory': record.name }, {
      $set: { 'filters.category': parent, 'filters.subcategory': name },
    }, { session });
    await SavedSearch.updateMany({ 'filters.category': null, 'filters.subcategory': record.name }, { $set: { 'filters.subcategory': name } }, { session });
  }
}

export function registerCategoryRoutes(router) {
  const access = permit('categories');
  async function form(res, record = {}, error, status = 200) {
    res.status(status).page('category-form', { title: record._id ? 'Edit category entry' : 'Create category entry',
      record, entries: await categoryCatalog(), error });
  }
  router.get(route, access, async (req, res) => {
    const trash = req.query.view === 'trash';
    const base = { ...taxonomy, ...trashFilter(trash) };
    const { panel, filter, values } = workspaceFilter(req.query, '/admin/categories', directoryControls(taxonomyKinds), base,
      trash ? { view: 'trash' } : {});
    const results = await listPage({ model: Directory, filter, fields: 'kind name parent',
      sort: !values.sort || values.sort === 'name' ? { kind: 1, ...byName('name') } : byTime('updatedAt', values.sort), query: req.query, panel });
    res.page('category-list', { title: trash ? 'Category trash' : 'Categories', ...results, workspaceFilters: panel, trash });
  });
  router.get(route + '/new', access, (_req, res) => form(res));
  router.get(route + '/:id/edit', access, async (req, res) => {
    const record = await Directory.findOne({ ...taxonomy, _id: req.params.id, deletedAt: null }, 'kind name parent').lean();
    if (!record) throw missingEntry();
    return form(res, record);
  });
  async function save(req, res) {
    const { id } = req.params;
    const name = clean(req.body.name, 120);
    const parentInput = clean(req.body.parent, 120);
    const record = { _id: id, name, parent: parentInput, kind: clean(req.body.kind) };
    const slug = slugify(name);
    if (!slug || !taxonomyKinds.includes(record.kind)) return form(res, record, 'Enter a category name and select its type.', 422);
    try {
      await auditable(req, id ? 'category.updated' : 'category.created', async (session) => {
        await taxonomyLock(session);
        const current = id && await Directory.findOne({ ...taxonomy, _id: id, deletedAt: null }).session(session).lean();
        if (id && !current) throw missingEntry();
        const kind = current?.kind || record.kind;
        const parent = kind === 'subcategory' ? parentInput : '';
        if (kind === 'subcategory' && !await activeParent(parent, session)) {
          throw workspaceError(422, 'Choose an active parent category for this subcategory.');
        }
        if (await Directory.exists({ kind, name, ...(id ? { _id: { $ne: id } } : {}) }).collation({ locale: 'en', strength: 2 }).session(session)) {
          throw workspaceError(409, 'This name already exists. If it is in Trash, restore it there.');
        }
        if (!current) return (await Directory.create([{ kind, slug, name, parent }], { session }))[0]._id;
        await Directory.updateOne({ _id: id }, { $set: { name, parent } }, { session });
        await updateAssignments(current, name, parent, session);
        return id;
      });
    } catch (error) {
      if ([409, 422].includes(error.status)) return form(res, record, error.publicMessage, error.status);
      if (error.code === 11000) return form(res, record, 'This category name conflicts with an existing browse URL. Choose a different name.', 409);
      throw error;
    }
    res.redirect(303, '/admin/categories');
  }
  router.post(route + '/new', access, save);
  router.post(route + '/:id/edit', access, save);
  registerTrashRoutes(router, {
    path: route, model: Directory, permission: access, name: 'category entry', action: 'category', base: taxonomy,
    async onChange(record, restoring, session) {
      if (!restoring && record.kind === 'category'
        && await Directory.exists({ kind: 'subcategory', parent: record.name, deletedAt: null }).session(session)) {
        throw workspaceError(409, 'Move or delete the active subcategories before deleting their parent.');
      }
      if (restoring && record.kind === 'subcategory' && !await activeParent(record.parent, session)) {
        throw workspaceError(409, 'Restore the parent category before restoring this subcategory.');
      }
    },
  });
}
