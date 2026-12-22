import { model, ref } from './helpers.js';

export const Audit = model('Audit', { actor: ref('User'), action: String, target: String, detail: String });
Audit.schema.index({ createdAt: -1 });
Audit.schema.index({ actor: 1, createdAt: -1 });
