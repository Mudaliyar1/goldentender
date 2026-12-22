import { model, ref } from './helpers.js';

export const AttendanceSession = model('AttendanceSession', {
  _id: String, user: ref('User'), role: String, version: Number,
  loginAt: Date, firstSeenAt: Date, lastSeenAt: Date, signedOutAt: Date, awayAt: Date,
  segments: [{ from: Date, to: Date, _id: false }],
});
AttendanceSession.schema.index({ user: 1, firstSeenAt: 1, lastSeenAt: 1 });
AttendanceSession.schema.index({ lastSeenAt: -1, signedOutAt: 1 });
AttendanceSession.schema.index({ firstSeenAt: 1 });
