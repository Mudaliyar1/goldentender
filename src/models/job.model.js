import { model, ref } from './helpers.js';

export const Job = model('Job', {
  key: { type: String, unique: true }, kind: String, user: ref('User', false), subscriber: ref('Subscriber', false), tender: ref('Tender', false),
  payload: String, linkOrigin: String, status: { type: String, default: 'queued' }, nextAt: Date,
  leaseUntil: Date, leaseId: String, attempts: { type: Number, default: 0 }, outcome: String,
  providerId: String, mailSubject: String, firstAttemptAt: Date, expiresAt: Date, priority: { type: Number, default: 0 }, channel: String,
});
Job.schema.index({ status: 1, nextAt: 1 });
Job.schema.index({ channel: 1, status: 1, priority: -1, nextAt: 1 });
Job.schema.index({ status: 1, leaseUntil: 1 });
Job.schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
Job.schema.index({ providerId: 1 }, { sparse: true });
