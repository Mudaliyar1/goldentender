import mongoose from 'mongoose';
import { AccessLock, Audit } from './db.js';

export const workspaceError = (status, publicMessage) => Object.assign(new Error(publicMessage), { status, publicMessage });
export const missingEntry = () => workspaceError(404, 'The requested entry could not be found.');
export const trashFilter = (trash) => ({ deletedAt: trash ? { $ne: null } : null });
export const taxonomyLock = (session) => AccessLock.updateOne({ _id: 'tender-taxonomy' }, { $inc: { revision: 1 } }, { upsert: true, session });

export function auditable(req, action, operation) {
  return mongoose.connection.transaction(async (session) => {
    const target = await operation(session);
    if (target) await Audit.create([{ actor: req.user._id, action, target: String(target) }], { session });
    return target;
  });
}

export function registerTrashRoutes(router, { path, model, permission, name, action, label = 'name', base = {}, onChange, values = {} }) {
  const address = `/admin${path}`;
  const filter = (id, trash) => ({ ...base, _id: id, ...trashFilter(trash) });
  router.get(path + '/:id/delete', permission, async (req, res) => {
    const record = await model.findOne(filter(req.params.id, false), label).lean();
    if (!record) throw missingEntry();
    res.page('admin-trash-confirm', {
      title: `Delete ${name}`, name, label: record[label], entry: `${address}/${record._id}`, returnPath: address,
    });
  });
  for (const restoring of [false, true]) {
    const verb = restoring ? 'restore' : 'delete';
    router.post(`${path}/:id/${verb}`, permission, async (req, res) => {
      await auditable(req, `${action}.${restoring ? 'restored' : 'trashed'}`, async (session) => {
        const conditions = filter(req.params.id, restoring);
        if (onChange) {
          await taxonomyLock(session);
          const record = await model.findOne(conditions).session(session).lean();
          if (!record) throw missingEntry();
          await onChange(record, restoring, session);
        }
        const update = { ...values, deletedAt: restoring ? null : new Date() };
        const saved = await model.updateOne(conditions, { $set: update }, { session });
        if (!saved.matchedCount) throw missingEntry();
        return req.params.id;
      });
      res.redirect(303, restoring ? address : address + '?view=trash');
    });
  }
}
