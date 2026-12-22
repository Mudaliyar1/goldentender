import { model, ref } from './helpers.js';

export const AttendanceShiftAssignment = model('AttendanceShiftAssignment', {
  user: ref('User', false), shift: ref('AttendanceShift', false), effectiveFrom: { type: String, required: true },
});
AttendanceShiftAssignment.schema.index({ user: 1, effectiveFrom: 1 }, { unique: true });
