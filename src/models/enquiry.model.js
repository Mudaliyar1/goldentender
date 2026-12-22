import { model, ref } from './helpers.js';

export const Enquiry = model('Enquiry', {
  kind: { type: String, enum: ['contact', 'callback'] }, name: String, email: String, phone: String,
  state: String, city: String, message: String, assignedTo: ref('User', false),
  status: { type: String, enum: ['new', 'in-progress', 'resolved'], default: 'new' },
  deletedAt: Date,
});
Enquiry.schema.index({ deletedAt: 1, createdAt: -1, _id: -1 });
