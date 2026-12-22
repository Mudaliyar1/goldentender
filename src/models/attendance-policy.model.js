import { model } from './helpers.js';

export const AttendancePolicy = model('AttendancePolicy', {
  _id: String, workingDays: [Number], dailyMinutes: Number, idleMinutes: Number, idleUnit: { type: String, enum: ['minutes', 'hours', 'days'] }, trackingStartedAt: Date,
});
