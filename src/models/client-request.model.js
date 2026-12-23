import { Schema, model, ref } from './helpers.js';

const paymentProofSchema = new Schema({
  filename: String,
  mediaType: String,
  size: Number,
  checksum: String,
  storageId: Schema.Types.ObjectId,
  mediaAsset: Schema.Types.ObjectId,
  uploadedAt: Date,
}, { _id: false });

export const ClientRequest = model('ClientRequest', {
  submittedBy: ref('User', false), reviewedBy: ref('User', false), client: ref('User', false),
  source: { type: String, enum: ['staff', 'website'], default: 'staff' },
  firstName: String, lastName: String, email: String, phone: String, state: String, city: String, businessName: String, gstNumber: String,
  plan: { planId: String, name: String, priceMinor: Number, duration: String,
    gstMode: { type: String, enum: ['none', 'included', 'excluded'] }, gstRate: Number },
  paymentNote: String,
  paymentProof: paymentProofSchema,
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  calledAt: Date, reviewedAt: Date, rejectionReason: String,
});
ClientRequest.schema.index({ email: 1 }, { unique: true, partialFilterExpression: { status: 'pending' } });
ClientRequest.schema.index({ submittedBy: 1, createdAt: -1, _id: -1 });
ClientRequest.schema.index({ status: 1, createdAt: -1, _id: -1 });
