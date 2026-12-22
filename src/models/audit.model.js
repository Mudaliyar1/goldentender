import { model, ref } from './helpers.js';

export const Audit = model('Audit', {
  actor: ref('User'),
  actorName: String,
  actorEmail: String,
  actorRole: String,
  actorEmployeeId: String,
  ip: String,
  userAgent: String,
  action: String,
  target: String,
  detail: String,
});
Audit.schema.index({ createdAt: -1, _id: -1 });
Audit.schema.index({ actor: 1, createdAt: -1 });
Audit.schema.index({ action: 1, createdAt: -1 });
Audit.schema.index({ actorEmail: 1, createdAt: -1 });
Audit.schema.index({ actorRole: 1, createdAt: -1 });
