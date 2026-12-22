import { Schema, model, ref } from './helpers.js';

export const SavedSearch = model('SavedSearch', { owner: ref('User'), label: String, filters: Schema.Types.Mixed });
SavedSearch.schema.index({ owner: 1, createdAt: -1 });
