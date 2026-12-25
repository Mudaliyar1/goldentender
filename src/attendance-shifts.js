import { Router } from 'express';
import { AccessLock, AttendanceShift, AttendanceShiftAssignment, User, staffRoles } from './db.js';
import { objectId, permit, requireUser, roleLabel } from './security.js';
import { auditable, missingEntry, workspaceError } from './workspace-data.js';
import { guard } from './traffic.js';

export const dayMs = 86_400_000;
export const indiaOffset = 330 * 60_000;
export const dateKey = date => new Date(date.getTime() + indiaOffset).toISOString().slice(0, 10);
export const dayStart = key => new Date(key + 'T00:00:00+05:30');
export const validDate = value => typeof value === 'string' && /^(?:19|20|21)\d{2}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(dayStart(value).getTime()) && dateKey(dayStart(value)) === value;
const minuteMs = 60_000;
const path = '/admin/attendance/shifts';
const staffFilter = { role: { $in: staffRoles } };
const employeeFields = 'name email role employeeId';
const shiftAccess = [requireUser, permit('attendance-shifts')];

const timeInput = value => value == null ? '' : `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
const clockLabel = value => `${Math.floor(value / 60) % 12 || 12}:${String(value % 60).padStart(2, '0')} ${value < 720 ? 'am' : 'pm'}`;
const spanMinutes = (start, end) => (end - start + 1440) % 1440;
const parseTime = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
  ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3)) : null;
export const shiftTimeLabel = shift => shift ? `${clockLabel(shift.startMinute)} – ${clockLabel(shift.endMinute)}${shift.endMinute < shift.startMinute ? ' (next day)' : ''}` : 'No shift assigned';
export const shiftLunchLabel = shift => shift?.lunchStartMinute != null ? `${clockLabel(shift.lunchStartMinute)} – ${clockLabel(shift.lunchEndMinute)}` : 'No scheduled lunch';
export const shiftMinutes = shift => spanMinutes(shift.startMinute, shift.endMinute) - (shift.lunchStartMinute != null ? spanMinutes(shift.lunchStartMinute, shift.lunchEndMinute) : 0);
const minutesLabel = minutes => [Math.floor(minutes / 60) ? `${Math.floor(minutes / 60)} hr` : '', minutes % 60 ? `${minutes % 60} min` : ''].filter(Boolean).join(' ') || '0 min';
const latestAt = (rows, date) => rows.filter(row => row.effectiveFrom <= date).at(-1);
const ordered = rows => [...rows].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));

function shiftAt(shift, date) {
  const version = shift && latestAt(ordered(shift.versions || []), date);
  return version ? { ...version, _id: shift._id, name: shift.name, archivedAt: shift.archivedAt } : null;
}

export async function loadShiftContext(ids, through) {
  const assignments = await AttendanceShiftAssignment.find({ user: { $in: [null, ...ids] }, effectiveFrom: { $lte: through } }).sort({ effectiveFrom: 1 }).lean();
  const shifts = await AttendanceShift.find({ _id: { $in: assignments.map(assignment => assignment.shift).filter(Boolean) } }).lean();
  const byShift = new Map(shifts.map(shift => [String(shift._id), shift]));
  const byUser = new Map();
  for (const assignment of assignments) {
    const key = String(assignment.user || 'company');
    if (!byUser.has(key)) byUser.set(key, []);
    byUser.get(key).push(assignment);
  }
  return {
    shiftFor(user, date) {
      const individual = user === 'company' ? undefined : latestAt(byUser.get(String(user)) || [], date);
      const assignment = individual?.shift ? individual : latestAt(byUser.get('company') || [], date);
      const shift = shiftAt(byShift.get(String(assignment?.shift)), date);
      return shift ? { ...shift, assignmentSource: individual?.shift ? 'Individual shift' : 'Company default' } : null;
    },
  };
}

function union(intervals) {
  const merged = [];
  for (const [from, to] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}
const length = intervals => intervals.reduce((sum, [from, to]) => sum + to - from, 0);
function intersection(first, second) {
  const result = [];
  for (const [from, to] of first) for (const [start, end] of second) {
    if (Math.max(from, start) < Math.min(to, end)) result.push([Math.max(from, start), Math.min(to, end)]);
  }
  return union(result);
}
function subtract(first, second) {
  let remaining = first;
  for (const [start, end] of second) {
    remaining = remaining.flatMap(([from, to]) => end <= from || start >= to ? [[from, to]] : [
      ...(from < start ? [[from, start]] : []), ...(end < to ? [[end, to]] : []),
    ]);
  }
  return remaining;
}

function shiftWindows(shift, date, company) {
  const start = dayStart(date).getTime();
  const weekday = new Date(start + indiaOffset).getUTCDay();
  if (!shift || !company.policy.workingDays.includes(weekday) || company.holidayKeys.has(date)) return { regular: [], lunch: [] };
  const shiftStart = start + shift.startMinute * minuteMs;
  const shiftEnd = shiftStart + spanMinutes(shift.startMinute, shift.endMinute) * minuteMs;
  if (shift.lunchStartMinute == null) return { regular: [[shiftStart, shiftEnd]], lunch: [] };
  const lunchStart = shiftStart + spanMinutes(shift.startMinute, shift.lunchStartMinute) * minuteMs;
  const lunchEnd = lunchStart + spanMinutes(shift.lunchStartMinute, shift.lunchEndMinute) * minuteMs;
  const lunch = [[lunchStart, lunchEnd]];
  return { regular: subtract([[shiftStart, shiftEnd]], lunch), lunch };
}

export function scheduledDay(user, day, company, shifts) {
  const shift = shifts.shiftFor(user, day.key);
  const previousDate = dateKey(new Date(day.start.getTime() - dayMs));
  const previous = shifts.shiftFor(user, previousDate);
  const windows = [shiftWindows(shift, day.key, company), shiftWindows(previous, previousDate, company)];
  const bounds = [[day.start.getTime(), day.end.getTime()]];
  const lunch = intersection(union(windows.flatMap(window => window.lunch)), bounds);
  const regular = subtract(intersection(union(windows.flatMap(window => window.regular)), bounds), lunch);
  const scheduledMs = shift ? length(regular) : (day.working ? company.policy.dailyMinutes * minuteMs : length(regular));
  return { shift, configured: Boolean(shift), regular, lunch, scheduledMs };
}

const elapsedLunch = (schedule, now) => schedule.lunch.map(([from, to]) => [from, Math.min(to, now.getTime())]).filter(([from, to]) => to > from);

export function classifyWork(intervals, schedule, now = new Date(), countLunch = true) {
  const actual = union(intervals);
  const trackedMs = length(actual);
  const lunchActivityMs = length(intersection(actual, schedule.lunch));
  const lunch = countLunch ? elapsedLunch(schedule, now) : [];
  const regularMs = schedule.configured ? length(intersection(actual, schedule.regular)) : trackedMs - lunchActivityMs;
  const gaps = actual.slice(1).map(([from], index) => [actual[index][1], from]);
  return { trackedMs, regularMs, overtimeMs: Math.max(0, trackedMs - regularMs - lunchActivityMs),
    lunchMs: length(lunch), lunchActivityMs, inactiveMs: length(subtract(gaps, schedule.lunch)), workedMs: trackedMs - lunchActivityMs };
}

export function classifyWindows(windows, schedule, now = new Date(), countLunch = true) {
  const lunch = countLunch ? elapsedLunch(schedule, now) : [];
  const boundaries = [...schedule.regular, ...schedule.lunch].flat().sort((a, b) => a - b);
  const within = (time, intervals) => intervals.some(([start, end]) => time >= start && time < end);
  const timeline = lunch.map(([from, to]) => ({ from: new Date(from), to: new Date(to), durationMs: to - from, workType: 'lunch' }));
  for (const window of windows) {
    if (window.gapBeforeMs) {
      for (const [from, to] of subtract([[window.gapStart.getTime(), window.from.getTime()]], schedule.lunch)) {
        if (to > from) timeline.push({ from: new Date(from), to: new Date(to), durationMs: to - from, workType: 'inactive' });
      }
    }
    const start = window.from.getTime(), end = window.to.getTime();
    if (!window.durationMs) {
      if (!within(start, schedule.lunch)) timeline.push({ ...window, workType: 'active' });
      continue;
    }
    const points = [...new Set([start, ...boundaries.filter(point => point > start && point < end), end])];
    for (const [index, from] of points.slice(0, -1).entries()) {
      const to = points[index + 1];
      if (within(from, schedule.lunch)) continue;
      const workType = !schedule.configured ? 'active' : within(from, schedule.regular) ? 'regular' : 'overtime';
      timeline.push({ ...window, from: new Date(from), to: new Date(to), durationMs: to - from, workType,
        continuedFromPreviousDay: !index && window.continuedFromPreviousDay });
    }
  }
  return timeline.sort((a, b) => a.from - b.from || a.to - b.to);
}

function readShift(body) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const startMinute = parseTime(body.startTime), endMinute = parseTime(body.endTime);
  const lunchStartMinute = body.lunchStart ? parseTime(body.lunchStart) : null;
  const lunchEndMinute = body.lunchEnd ? parseTime(body.lunchEnd) : null;
  if (!name || name.length > 80 || !validDate(body.effectiveFrom) || startMinute == null || endMinute == null || startMinute === endMinute) return null;
  if ((body.lunchStart || body.lunchEnd) && (lunchStartMinute == null || lunchEndMinute == null)) return null;
  if (lunchStartMinute != null) {
    const shiftLength = spanMinutes(startMinute, endMinute);
    const lunchLength = spanMinutes(lunchStartMinute, lunchEndMinute);
    if (!lunchLength || lunchLength >= shiftLength || spanMinutes(startMinute, lunchStartMinute) + lunchLength > shiftLength) return null;
  }
  return { name, nameKey: name.toLowerCase(), version: { effectiveFrom: body.effectiveFrom, startMinute, endMinute, lunchStartMinute, lunchEndMinute } };
}

const viewFields = { shiftTimeLabel, shiftLunchLabel, shiftMinutes, minutesLabel, roleLabel, timeInput };
const assignmentHref = user => user ? `${path}/assign/${user}` : `${path}/assign/company`;

export function attendanceShiftRouter() {
  const router = Router();
  const write = guard('STAFF_WRITE');
  router.get(path, ...shiftAccess, async (req, res) => {
    const today = dateKey(new Date());
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const filter = { ...staffFilter };
    if (q) {
      const pattern = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: pattern }, { email: pattern }, { employeeId: pattern }];
    }
    const [shifts, count] = await Promise.all([AttendanceShift.find().sort({ archivedAt: 1, name: 1 }).lean(), User.countDocuments(filter)]);
    const shiftPageSize = 12;
    const shiftPages = Math.max(1, Math.ceil(shifts.length / shiftPageSize));
    const shiftPage = Math.max(1, Math.min(shiftPages, Number.parseInt(req.query.shiftPage, 10) || 1));
    const visibleShifts = shifts.slice((shiftPage - 1) * shiftPageSize, shiftPage * shiftPageSize);
    const shiftLink = number => `${path}?${new URLSearchParams({ q, ...(req.query.page ? { page: String(req.query.page) } : {}), shiftPage: String(number) })}`;
    const pages = Math.max(1, Math.ceil(count / 25));
    const page = Math.max(1, Math.min(pages, Number.parseInt(req.query.page, 10) || 1));
    const employees = await User.find(filter, employeeFields).sort({ name: 1, _id: 1 }).skip((page - 1) * 25).limit(25).lean();
    const context = await loadShiftContext(employees.map(employee => employee._id), today);
    const pageLink = number => `${path}?${new URLSearchParams({ q, page: String(number), ...(shiftPage > 1 ? { shiftPage: String(shiftPage) } : {}) })}`;
    res.page('attendance-shifts', { title: 'Shifts and lunch breaks', today, q, count,
      shifts: visibleShifts.map(shift => ({ ...shift, current: shiftAt(shift, today), upcoming: ordered(shift.versions).find(version => version.effectiveFrom > today) })),
      shiftPagination: { page: shiftPage, pages: shiftPages, total: shifts.length, previous: shiftPage > 1 ? shiftLink(shiftPage - 1) : '', next: shiftPage < shiftPages ? shiftLink(shiftPage + 1) : '' },
      companyShift: context.shiftFor('company', today), employees: employees.map(employee => ({ ...employee, shift: context.shiftFor(employee._id, today) })),
      pagination: { page, pages, previous: page > 1 ? pageLink(page - 1) : '', next: page < pages ? pageLink(page + 1) : '' }, saved: req.query.saved === '1', deleted: req.query.deleted === '1', ...viewFields });
  });

  const showForm = (res, shift, values, status = 200, error = '') => res.status(status).page('attendance-shift-form', {
    title: shift ? 'Edit shift' : 'Create shift', shift, values, error, ...viewFields,
  });
  const formValues = (shift, today) => {
    const latest = shift && (shiftAt(shift, today) || ordered(shift.versions)[0]);
    return { name: shift?.name || '', effectiveFrom: today, startTime: latest ? timeInput(latest.startMinute) : '', endTime: latest ? timeInput(latest.endMinute) : '',
      lunchStart: latest ? timeInput(latest.lunchStartMinute) : '', lunchEnd: latest ? timeInput(latest.lunchEndMinute) : '' };
  };
  const findShift = async id => {
    const shift = objectId(id) && await AttendanceShift.findById(id).lean();
    if (!shift) throw missingEntry();
    return shift;
  };
  router.get(path + '/new', ...shiftAccess, (_req, res) => showForm(res, null, formValues(null, dateKey(new Date()))));
  router.get(path + '/:id/edit', ...shiftAccess, async (req, res) => {
    const shift = await findShift(req.params.id);
    return showForm(res, shift, formValues(shift, dateKey(new Date())));
  });
  const saveShift = async (req, res, shift) => {
    const parsed = readShift(req.body);
    if (!parsed) return showForm(res, shift, req.body, 422, 'Enter a shift name, different start and end times, and an optional lunch break that fits inside the shift.');
    try {
      await auditable(req, shift ? 'attendance.shift.updated' : 'attendance.shift.created', async session => {
        if (!shift) {
          const [created] = await AttendanceShift.create([{ name: parsed.name, nameKey: parsed.nameKey, versions: [parsed.version] }], { session });
          return created._id;
        }
        const current = await AttendanceShift.findById(shift._id).session(session).lean();
        if (!current) throw missingEntry();
        const versions = ordered([...current.versions.filter(version => version.effectiveFrom !== parsed.version.effectiveFrom), parsed.version]);
        await AttendanceShift.updateOne({ _id: shift._id }, { $set: { name: parsed.name, nameKey: parsed.nameKey, versions } }, { session });
        return shift._id;
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      return showForm(res, shift, req.body, 409, 'A shift with this name already exists.');
    }
    return res.redirect(303, path + '?saved=1');
  };
  router.post(path + '/new', ...shiftAccess, write, (req, res) => saveShift(req, res, null));
  router.post(path + '/:id/edit', ...shiftAccess, write, async (req, res) => saveShift(req, res, await findShift(req.params.id)));
  router.post(path + '/:id/status', ...shiftAccess, write, async (req, res) => {
    const shift = await findShift(req.params.id);
    if (!['archive', 'restore'].includes(req.body.action)) return res.status(422).page('message', { title: 'Invalid shift action', message: 'Choose archive or restore.' });
    await auditable(req, `attendance.shift.${req.body.action}`, async session => {
      await AttendanceShift.updateOne({ _id: shift._id }, req.body.action === 'archive' ? { $set: { archivedAt: new Date() } } : { $unset: { archivedAt: '' } }, { session });
      return shift._id;
    });
    return res.redirect(303, path + '?saved=1');
  });
  router.post(path + '/:id/delete', ...shiftAccess, write, async (req, res) => {
    const shift = await findShift(req.params.id);
    await auditable(req, 'attendance.shift.deleted', async session => {
      await AccessLock.updateOne({ _id: 'staff-access' }, { $inc: { revision: 1 } }, { upsert: true, session });
      await AttendanceShiftAssignment.deleteMany({ shift: shift._id }, { session });
      await AttendanceShift.deleteOne({ _id: shift._id }, { session });
      return shift._id;
    });
    return res.redirect(303, path + '?deleted=1');
  });

  async function findEmployee(id) {
    if (id === 'company') return null;
    const employee = objectId(id) && await User.findOne({ _id: id, ...staffFilter }, employeeFields).lean();
    if (!employee) throw missingEntry();
    return employee;
  }
  async function showAssignment(req, res, employee, values = {}, status = 200, error = '') {
    const today = dateKey(new Date());
    const user = employee?._id || null;
    const [shifts, history, context] = await Promise.all([AttendanceShift.find().sort({ name: 1 }).lean(),
      AttendanceShiftAssignment.find({ user }).sort({ effectiveFrom: -1 }).lean(), loadShiftContext(user ? [user] : [], today)]);
    const names = new Map(shifts.map(shift => [String(shift._id), shift.name]));
    res.status(status).page('attendance-shift-assign', { title: employee ? 'Assign employee shift' : 'Set company default shift', employee,
      today, shifts: shifts.filter(shift => !shift.archivedAt), history: history.map(item => ({ ...item, name: item.shift ? names.get(String(item.shift)) || 'Unavailable shift' : employee ? 'Company default' : 'No default shift' })),
      current: context.shiftFor(user || 'company', today), values: { effectiveFrom: today, ...values }, error,
      action: assignmentHref(employee?._id), ...viewFields });
  }
  router.get(path + '/assign/:id', ...shiftAccess, async (req, res) => showAssignment(req, res, await findEmployee(req.params.id)));
  router.post(path + '/assign/:id', ...shiftAccess, write, async (req, res) => {
    const employee = await findEmployee(req.params.id);
    const { effectiveFrom, shift: shiftId } = req.body;
    const shift = objectId(shiftId) ? await AttendanceShift.findOne({ _id: shiftId, archivedAt: null }).lean() : null;
    if (!validDate(effectiveFrom) || (shiftId !== '' && (!shift || !shiftAt(shift, effectiveFrom)))) {
      return showAssignment(req, res, employee, req.body, 422, 'Choose an available shift and an effective date on or after the shift starts.');
    }
    await auditable(req, employee ? 'attendance.shift.assigned' : 'attendance.shift.default.updated', async session => {
      const user = employee?._id || null;
      await AccessLock.updateOne({ _id: 'staff-access' }, { $inc: { revision: 1 } }, { upsert: true, session });
      if (user && !await User.exists({ _id: user, ...staffFilter }).session(session)) throw missingEntry();
      if (shift && !await AttendanceShift.exists({ _id: shift._id, archivedAt: null }).session(session)) {
        throw workspaceError(409, 'This shift is no longer available. Choose another shift.');
      }
      await AttendanceShiftAssignment.updateOne({ user, effectiveFrom }, { $set: { shift: shift?._id || null } }, { session, upsert: true });
      return employee?._id || 'company';
    });
    return res.redirect(303, path + '?saved=1');
  });
  return router;
}
