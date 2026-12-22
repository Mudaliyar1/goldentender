import { model } from './helpers.js';

export const AttendancePolicy = model('AttendancePolicy', {
  _id: String, workingDays: [Number], dailyMinutes: Number, idleMinutes: Number, trackingStartedAt: Date,
});
