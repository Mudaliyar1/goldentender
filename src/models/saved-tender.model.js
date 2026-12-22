import { model, ref } from './helpers.js';

export const SavedTender = model('SavedTender', { owner: ref('User'), tender: ref('Tender') });
SavedTender.schema.index({ owner: 1, tender: 1 }, { unique: true });
