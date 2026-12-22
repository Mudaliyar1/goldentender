import { model, ref } from './helpers.js';

export const ClientRequest = model('ClientRequest', {
  submittedBy: ref('User'), reviewedBy: ref('User', false), client: ref('User', false),
  firstName: String, lastName: String, email: String, phone: String, state: String, city: String, businessName: String,
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  calledAt: Date, reviewedAt: Date, rejectionReason: String,
});
ClientRequest.schema.index({ email: 1 }, { unique: true, partialFilterExpression: { status: 'pending' } });
ClientRequest.schema.index({ submittedBy: 1, createdAt: -1, _id: -1 });
ClientRequest.schema.index({ status: 1, createdAt: -1, _id: -1 });
