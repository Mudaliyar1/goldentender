import { model } from './helpers.js';

export const AttendanceShift = model('AttendanceShift', {
  name: { type: String, required: true }, nameKey: { type: String, required: true, unique: true }, archivedAt: Date,
  versions: [{ effectiveFrom: String, startMinute: Number, endMinute: Number, lunchStartMinute: Number, lunchEndMinute: Number, _id: false }],
});
