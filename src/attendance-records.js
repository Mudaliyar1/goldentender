import { createHash } from 'node:crypto';
import { AttendancePolicy, AttendanceSession, staffRoles } from './db.js';

export const defaultIdleMinutes = 5;
export const idleTimeoutUnits = { minutes: 1, hours: 60, days: 1440 };
export const maxIdleMinutes = 365 * idleTimeoutUnits.days;
export const defaultAttendancePolicy = { workingDays: [1, 2, 3, 4, 5], dailyMinutes: 480, idleMinutes: defaultIdleMinutes };
export const attendanceSessionKey = req => req.session.attendanceKey || createHash('sha256').update(req.sessionID).digest('hex');

export function resolveIdleMinutes(policy) {
  const value = Number(policy?.idleMinutes);
  return Number.isSafeInteger(value) && value >= 1 && value <= maxIdleMinutes ? value : defaultIdleMinutes;
}

export function idleTimeoutInput(policy) {
  const minutes = resolveIdleMinutes(policy);
  const unit = Object.hasOwn(idleTimeoutUnits, policy?.idleUnit) ? policy.idleUnit
    : minutes % idleTimeoutUnits.days === 0 ? 'days' : minutes % idleTimeoutUnits.hours === 0 ? 'hours' : 'minutes';
  return { amount: minutes / idleTimeoutUnits[unit], unit };
}

export async function getAttendanceIdleMs() {
  const policy = await AttendancePolicy.findById('company', 'idleMinutes').lean();
  return resolveIdleMinutes(policy) * 60_000;
}

// The same authenticated browser session can be used in several tabs. A single
// database update extends its activity interval or starts a new one after an idle/offline gap.
export async function observeAttendance(req, user = req.user, { now = new Date(), closing = false, away = false, idleMs } = {}) {
  if (!staffRoles.includes(user?.role) || !req.sessionID) return;
  const effectiveIdleMs = typeof idleMs === 'number' && idleMs > 0 ? idleMs : await getAttendanceIdleMs();
  // Keep recorded work intervals bounded by evidence of active website use, even when the presence grace lasts days.
  const cutoff = new Date(now.getTime() - Math.min(effectiveIdleMs, 120_000));
  const prior = { $ifNull: ['$segments', []] };
  const end = { $max: [{ $ifNull: ['$lastSeenAt', now] }, now] };
  const alreadyAway = { $ne: [{ $ifNull: ['$awayAt', null] }, null] };
  const idle = { $or: [{ $lt: [{ $ifNull: ['$lastSeenAt', new Date(0)] }, cutoff] }, alreadyAway, { $eq: [{ $size: prior }, 0] }] };
  const segments = {
    $let: { vars: { prior }, in: { $cond: [idle,
      closing ? '$$prior' : { $concatArrays: ['$$prior', [{ from: now, to: now }]] },
      { $concatArrays: [
        { $slice: ['$$prior', { $max: [0, { $subtract: [{ $size: '$$prior' }, 1] }] }] },
        [{ $mergeObjects: [{ $arrayElemAt: ['$$prior', -1] }, { to: end }] }],
      ] },
    ] } },
  };
  const update = { $set: {
    user: { $ifNull: ['$user', user._id] }, role: { $ifNull: ['$role', user.role] },
    version: { $max: [{ $ifNull: ['$version', user.sessionVersion] }, user.sessionVersion] },
    loginAt: { $ifNull: ['$loginAt', new Date(req.session.authenticatedAt || now.getTime())] },
    firstSeenAt: { $ifNull: ['$firstSeenAt', now] },
    lastSeenAt: closing ? { $cond: [idle, '$lastSeenAt', end] } : away ? { $cond: [alreadyAway, '$lastSeenAt', end] } : end,
    awayAt: away && !closing ? { $ifNull: ['$awayAt', now] } : null,
    segments: away ? { $cond: [alreadyAway, prior, segments] } : segments,
    ...(closing ? { signedOutAt: now } : {}),
  } };
  try {
    const result = await AttendanceSession.updateOne({ _id: attendanceSessionKey(req), signedOutAt: null }, [update],
      { upsert: !closing, updatePipeline: true });
    if (result.upsertedCount) {
      const policyUpdate = { $setOnInsert: defaultAttendancePolicy, $min: { trackingStartedAt: now } };
      try {
        await AttendancePolicy.updateOne({ _id: 'company' }, policyUpdate, { upsert: true });
      } catch (error) {
        if (error.code !== 11000) throw error;
        await AttendancePolicy.updateOne({ _id: 'company' }, { $min: { trackingStartedAt: now } });
      }
    }
  } catch (error) {
    // A concurrent logout must not reopen a closed attendance session.
    if (error.code !== 11000) throw error;
  }
}

export async function recordAttendance(req, user = req.user, options) {
  try {
    await observeAttendance(req, user, options);
  } catch (error) {
    console.error('Attendance recording failed', { type: error.name, code: error.code });
  }
}
