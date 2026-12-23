import { model } from './helpers.js';

export const DeletedAccount = model('DeletedAccount', {
  originalUserId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  email: { type: String, required: true },
  role: { type: String, required: true },
  employeeId: String,
  staffDuty: String,
  firstName: String,
  lastName: String,
  businessName: String,
  gstNumber: String,
  phone: String,
  city: String,
  state: String,
  verifiedAt: Date,
  accountCreatedAt: Date,
  alerts: Boolean,
  alertsConsentAt: Date,
  mfaPersonalEnabled: Boolean,
  deletionMethod: { type: String, enum: ['self', 'superadmin'], required: true },
  deletedAt: { type: Date, required: true, default: Date.now },
  deletedByName: String,
  deletedByEmail: String,
});
DeletedAccount.schema.index({ deletedAt: -1, _id: -1 });
