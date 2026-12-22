import mongoose from 'mongoose';
import { AccessLock, Audit } from './db.js';
import { auditPayload } from './security.js';

export const workspaceError = (status, publicMessage) => Object.assign(new Error(publicMessage), { status, publicMessage });
export const missingEntry = () => workspaceError(404, 'The requested entry could not be found.');
export const taxonomyLock = (session) => AccessLock.updateOne({ _id: 'tender-taxonomy' }, { $inc: { revision: 1 } }, { upsert: true, session });

export function auditable(req, action, operation) {
  return mongoose.connection.transaction(async (session) => {
    const outcome = await operation(session);
    if (!outcome) return outcome;
    const isRich = typeof outcome === 'object' && outcome !== null && Object.hasOwn(outcome, 'target') && !(outcome instanceof mongoose.Types.ObjectId);
    const target = isRich ? outcome.target : outcome;
    const detail = isRich ? (outcome.detail || '') : '';
    await Audit.create([auditPayload(req, req.user, action, target, detail)], { session });
    return target;
  });
}

export function registerDeleteRoutes(router, { path, model, permission, name, action, label = 'name', base = {}, onDelete }) {
  const address = `/admin${path}`;
  const filter = (id) => ({ ...base, _id: id });
  router.get(`${path}/:id/delete`, permission, async (req, res) => {
    const record = await model.findOne(filter(req.params.id), label).lean();
    if (!record) throw missingEntry();
    res.page('admin-trash-confirm', {
      title: `Delete ${name}`, name, label: record[label], entry: `${address}/${record._id}`, returnPath: address,
    });
  });
  router.post(`${path}/:id/delete`, permission, async (req, res) => {
    let afterCommit;
    await auditable(req, `${action}.deleted`, async (session) => {
      const conditions = filter(req.params.id);
      const record = await model.findOne(conditions).session(session).lean();
      if (!record) throw missingEntry();
      if (onDelete) afterCommit = await onDelete(record, session);
      const removed = await model.deleteOne(conditions, { session });
      if (!removed.deletedCount) throw missingEntry();
      return req.params.id;
    });
    if (typeof afterCommit === 'function') await afterCommit();
    res.redirect(303, address);
  });
}
