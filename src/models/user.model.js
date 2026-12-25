import { model } from './helpers.js';

export const staffRoles = ['staff', 'salesman', 'admin', 'superadmin'];
export const accountRoles = ['user', ...staffRoles];

export const User = model('User', {
  email: { type: String, unique: true, required: true }, name: { type: String, required: true },
  passwordHash: { type: String, select: false },
  googleSubject: { type: String, select: false },
  role: { type: String, enum: accountRoles, default: 'user' },
  staffDuty: { type: String, enum: ['enquiries', 'tenders'] },
  featurePermissions: { type: [String], default: undefined },
  employeeId: String, phone: String, state: String, city: String,
  firstName: String, lastName: String, businessName: String, gstNumber: String,
  verifiedAt: Date, suspendedAt: Date, sessionVersion: { type: Number, default: 0 },
  alerts: { type: Boolean, default: false }, alertsConsentAt: Date,
  accountConsent: {
    acceptedAt: Date, withdrawnAt: Date, version: String,
    termsTitle: String, termsBody: String, termsFormat: String,
    noticeSnapshot: String,
  },
  verification: { hash: String, expiresAt: Date, issuedAt: Date },
  verificationCode: { challenge: String, hash: String, attempts: Number, expiresAt: Date, issuedAt: Date },
  emailChange: { pendingEmail: String, challenge: String, hash: String, attempts: Number, expiresAt: Date, issuedAt: Date,
    status: String, oldEmail: String, newEmail: String, completedAt: Date },
  recovery: { hash: String, expiresAt: Date, issuedAt: Date },
  staffInvite: { hash: { type: String, select: false }, expiresAt: Date },
  mfaPersonalEnabled: { type: Boolean, default: false },
  mfaSecret: { type: String, select: false }, mfaStep: { type: Number, default: -1 },
});
User.schema.index({ 'verification.hash': 1 }, { sparse: true });
User.schema.index({ 'recovery.hash': 1 }, { sparse: true });
User.schema.index({ 'staffInvite.hash': 1 }, { sparse: true });
User.schema.index({ 'emailChange.status': 1, 'emailChange.completedAt': 1 });
User.schema.index({ googleSubject: 1 }, { unique: true, partialFilterExpression: { googleSubject: { $type: 'string' } } });
User.schema.index({ employeeId: 1 }, { unique: true, partialFilterExpression: { employeeId: { $type: 'string' } } });

export async function migrateMfaPreferences() {
  await User.updateMany({ mfaPersonalEnabled: { $exists: false }, mfaSecret: { $type: 'string' } },
    { $set: { mfaPersonalEnabled: true } }, { timestamps: false });
}

export async function migrateAccountRoles() {
  const result = await User.bulkWrite([
    { updateMany: { filter: { role: 'subscriber' }, update: { $set: { role: 'user' } }, timestamps: false } },
    { updateMany: { filter: { role: 'support' }, update: { $set: { role: 'staff', staffDuty: 'enquiries' } }, timestamps: false } },
    { updateMany: { filter: { role: 'operator' }, update: { $set: { role: 'staff', staffDuty: 'tenders' } }, timestamps: false } },
  ]);
  return result.modifiedCount;
}
