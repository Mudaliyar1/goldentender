import { Router } from 'express';
import { AttendanceHoliday, AttendancePolicy, AttendanceSession, Audit, User, staffRoles } from './db.js';
import { defaultAttendancePolicy, observeAttendance, resolveIdleMinutes } from './attendance-records.js';
import { classifyWindows, classifyWork, dateKey, dayMs, dayStart, indiaOffset, loadShiftContext, scheduledDay, shiftLunchLabel, shiftTimeLabel, validDate } from './attendance-shifts.js';
import { objectId, permit, requireUser, roleLabel } from './security.js';
import { auditable } from './workspace-data.js';
import { guard } from './traffic.js';

const companyPath = '/admin/attendance';
const ownPath = '/staff/attendance';
const settingsPath = companyPath + '/settings';
const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayLabel = date => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short' }).format(date);
const fullDayLabel = date => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' }).format(date);
const timeLabel = date => date ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true }).format(date) : '—';
const timeWithSeconds = date => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }).format(date);
const dateTimeLabel = date => date ? `${dayLabel(date)}, ${timeLabel(date)}` : '—';
function workDuration(milliseconds, precise = false) {
  if (!milliseconds) return '0 min';
  if (milliseconds < 1000) return 'Under 1 sec';
  const seconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const remainder = seconds % 60;
  const parts = [];
  if (hours) parts.push(`${hours} hr`);
  if (minutes) parts.push(`${minutes} min`);
  if (remainder && (precise || !hours && !minutes)) parts.push(`${remainder} sec`);
  return parts.join(' ');
}
const duration = minutes => workDuration(minutes * 60_000);
function activityTimeRange(from, to) {
  if (!from || !to) return 'Not recorded';
  if (from.getTime() === to.getTime()) return timeWithSeconds(from);
  const elapsed = to - from;
  const format = elapsed < 60_000 || elapsed % 60_000 >= 1000 ? timeWithSeconds : timeLabel;
  const start = format(from), end = format(to);
  return start === end ? start : `${start} – ${end}`;
}
const dayTime = (date, day) => date ? (day.trackedMs < 60_000 ? timeWithSeconds(date) : timeLabel(date)) : 'Not recorded';
const formatAction = value => {
  if (!value) return 'Activity';
  const text = String(value).replace(/[._-]+/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

function monthRange(value, now = new Date()) {
  const month = typeof value === 'string' && /^(?:19|20|21)\d{2}-(?:0[1-9]|1[0-2])$/.test(value) ? value : dateKey(now).slice(0, 7);
  const start = dayStart(month + '-01');
  const [year, number] = month.split('-').map(Number);
  const end = new Date(Date.UTC(year, number, 1) - indiaOffset);
  return { month, start, end, today: dateKey(now), now, label: new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', month: 'long', year: 'numeric' }).format(start) };
}

async function calendar(range) {
  const [policy, holidays, first] = await Promise.all([
    AttendancePolicy.findById('company').lean(),
    AttendanceHoliday.find({ _id: { $gte: dateKey(new Date(range.start.getTime() - 2 * dayMs)), $lt: dateKey(range.end) } }).sort({ _id: 1 }).lean(),
    AttendanceSession.findOne({}, 'firstSeenAt').sort({ firstSeenAt: 1 }).lean(),
  ]);
  const idleMinutes = resolveIdleMinutes(policy);
  const schedule = { ...defaultAttendancePolicy, ...(policy || {}), idleMinutes };
  const holidayMap = new Map(holidays.map(holiday => [holiday._id, holiday.name]));
  const days = [];
  for (let time = range.start.getTime(); time < range.end.getTime(); time += dayMs) {
    const start = new Date(time);
    const key = dateKey(start);
    const weekday = new Date(time + indiaOffset).getUTCDay();
    const holiday = holidayMap.get(key);
    const working = schedule.workingDays.includes(weekday) && !holiday;
    days.push({ key, start, end: new Date(time + dayMs), weekday, number: Number(key.slice(-2)), label: dayLabel(start), fullLabel: fullDayLabel(start), holiday, working });
  }
  const trackingDates = [policy?.trackingStartedAt, first?.firstSeenAt].filter(Boolean).sort((a, b) => a - b);
  return { policy: schedule, idleMs: idleMinutes * 60_000, holidays: holidays.filter(holiday => holiday._id >= dateKey(range.start)),
    holidayKeys: new Set(holidays.map(holiday => holiday._id)), days, trackingFrom: trackingDates.length ? dateKey(trackingDates[0]) : range.today };
}

function intervalsOnDay(sessions, day) {
  const intervals = [];
  for (const session of sessions) {
    for (const segment of session.segments || []) {
      const from = segment.from.getTime(), to = segment.to.getTime();
      if (from < day.end.getTime() && (to > day.start.getTime() || (from === to && from >= day.start.getTime()))) {
        intervals.push([Math.max(from, day.start.getTime()), Math.min(to, day.end.getTime())]);
      }
    }
  }
  return intervals.sort((first, second) => first[0] - second[0]);
}

function dayWindows(sessions, day) {
  const raw = [];
  for (const session of sessions) {
    for (const segment of session.segments || []) {
      const from = segment.from.getTime(), to = segment.to.getTime();
      if (from < day.end.getTime() && (to > day.start.getTime() || (from === to && from >= day.start.getTime()))) {
        const clampedFrom = Math.max(from, day.start.getTime());
        const clampedTo = Math.min(to, day.end.getTime());
        raw.push({ from: clampedFrom, to: clampedTo, loginAt: session.loginAt });
      }
    }
  }
  raw.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged = [];
  for (const item of raw) {
    const previous = merged.at(-1);
    if (previous && item.from <= previous.to) {
      previous.to = Math.max(previous.to, item.to);
      if (item.loginAt < previous.loginAt) previous.loginAt = item.loginAt;
    } else merged.push({ ...item });
  }
  return merged.map((item, index) => ({ from: new Date(item.from), to: new Date(item.to),
    continuedFromPreviousDay: item.from === day.start.getTime() && item.loginAt < day.start,
    durationMs: item.to - item.from,
    gapStart: index && item.from > merged[index - 1].to ? new Date(merged[index - 1].to) : null,
    gapBeforeMs: index ? item.from - merged[index - 1].to : 0,
  }));
}

function trackedMilliseconds(intervals) {
  let total = 0, coveredUntil = 0;
  for (const [from, to] of intervals) {
    total += Math.max(0, to - Math.max(from, coveredUntil));
    coveredUntil = Math.max(coveredUntil, to);
  }
  return total;
}

function monthlyRecord(employee, sessions, company, range, shifts) {
  const joined = dateKey(employee.verifiedAt || employee.createdAt || range.start);
  const days = company.days.map(day => {
    const intervals = intervalsOnDay(sessions, day);
    const within = value => value && value >= day.start && value < day.end;
    const logins = sessions.map(session => session.loginAt).filter(within).sort((a, b) => a - b);
    const logouts = sessions.map(session => session.signedOutAt).filter(within).sort((a, b) => a - b);
    const schedule = scheduledDay(employee._id, day, company, shifts);
    const countLunch = day.key >= joined || intervals.length > 0;
    const breakdown = classifyWork(intervals, schedule, range.now, countLunch);
    const firstActivity = intervals.length ? new Date(intervals[0][0]) : null;
    const lastActivity = intervals.length ? new Date(Math.max(...intervals.map(interval => interval[1]))) : null;
    const present = intervals.length > 0;
    const eligible = day.key >= joined && day.key >= company.trackingFrom;
    const elapsedWorking = day.working && eligible && day.key < range.today;
    const status = present ? 'Present' : day.key < joined ? 'Not joined' : day.holiday ? 'Holiday' : !day.working ? 'Weekly off'
      : day.key > range.today ? 'Upcoming' : day.key === range.today ? 'Today' : eligible ? 'No activity' : 'Untracked';
    return { ...day, ...breakdown, schedule, countLunch, present, status, elapsedWorking, intervalsCount: intervals.length, login: logins[0], logout: logouts.at(-1),
      firstActivity, lastActivity };
  });
  const totals = Object.fromEntries(['trackedMs', 'regularMs', 'overtimeMs', 'workedMs', 'lunchMs', 'lunchActivityMs'].map(field => [field, days.reduce((sum, day) => sum + day[field], 0)]));
  const latest = field => sessions.map(session => session[field]).filter(value => value && value >= range.start && value < range.end).sort((a, b) => b - a)[0];
  return { days, ...totals, scheduledMs: days.reduce((sum, day) => sum + day.schedule.scheduledMs, 0), present: days.filter(day => day.present).length,
    workingDays: days.filter(day => day.working).length, holidays: company.holidays.length,
    missed: days.filter(day => day.elapsedWorking && !day.present).length,
    latestLogin: latest('loginAt'), latestLogout: latest('signedOutAt') };
}

async function monthSessions(ids, range) {
  return AttendanceSession.find({ user: { $in: ids }, firstSeenAt: { $lt: range.end },
    $or: [{ lastSeenAt: { $gte: range.start } }, { signedOutAt: { $gte: range.start } }] })
    .sort({ loginAt: 1 }).lean();
}

async function livePresence(employees, now, company, shifts) {
  const today = company.days.find(day => day.key === dateKey(now));
  const yesterdayStart = new Date(today.start.getTime() - dayMs);
  const yesterday = { key: dateKey(yesterdayStart), start: yesterdayStart, end: today.start,
    working: company.policy.workingDays.includes(new Date(yesterdayStart.getTime() + indiaOffset).getUTCDay()) && !company.holidayKeys.has(dateKey(yesterdayStart)) };
  const current = now.getTime();
  const cutoffs = new Map(), lunch = new Set();
  for (const employee of employees) {
    const id = String(employee._id);
    const windows = [...scheduledDay(employee._id, yesterday, company, shifts).lunch, ...scheduledDay(employee._id, today, company, shifts).lunch];
    if (!employee.suspendedAt && windows.some(([from, to]) => current >= from && current < to)) lunch.add(id);
    // Pause the away timeout over completed scheduled lunch windows.
    let cutoff = current - company.idleMs;
    for (const [from, to] of [...windows].reverse()) if (to <= current && to >= cutoff) cutoff -= to - from;
    cutoffs.set(id, cutoff);
  }
  const earliest = Array.from(cutoffs.values()).reduce((minimum, cutoff) => Math.min(minimum, cutoff), current - company.idleMs);
  const sessions = await AttendanceSession.find({ user: { $in: employees.map(employee => employee._id) },
    lastSeenAt: { $gte: new Date(earliest) }, signedOutAt: null }, 'user version lastSeenAt').lean();
  const active = new Set(sessions.filter(session => session.lastSeenAt.getTime() >= cutoffs.get(String(session.user))).map(session => `${session.user}:${session.version}`));
  const online = new Set(employees.filter(employee => !employee.suspendedAt && !lunch.has(String(employee._id)) && active.has(`${employee._id}:${employee.sessionVersion}`)).map(employee => String(employee._id)));
  return { online, lunch, cutoffs };
}

const staffFields = 'name email role employeeId verifiedAt createdAt suspendedAt sessionVersion';
const roleFilter = { role: { $in: staffRoles }, verifiedAt: { $ne: null } };
const staffOnly = [requireUser, permit('staff')];
const managers = [requireUser, permit('attendance')];
const settingsAccess = [requireUser, permit('attendance-settings')];
const renderFields = { duration, workDuration, activityTimeRange, dayTime, timeLabel, dateTimeLabel, roleLabel, formatAction, shiftTimeLabel, shiftLunchLabel };

export function attendanceRouter() {
  const router = Router();
  const write = guard('STAFF_WRITE');
  router.post('/api/attendance/presence', async (req, res) => {
    if (!staffRoles.includes(req.user?.role)) return res.status(401).json({ error: 'Sign in required' });
    await observeAttendance(req, req.user, { idleMs: res.locals.attendanceIdleMs });
    return res.status(204).end();
  });

  router.get(companyPath, ...managers, async (req, res) => {
    const now = new Date();
    const selectedDate = validDate(req.query.date) ? req.query.date : '';
    const range = monthRange(selectedDate ? selectedDate.slice(0, 7) : req.query.month, now);
    const search = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const role = staffRoles.includes(req.query.role) ? req.query.role : '';
    const presence = ['online', 'offline', 'lunch'].includes(req.query.presence) ? req.query.presence : '';
    const filter = { ...roleFilter, ...(role ? { role } : {}) };
    if (search) {
      const pattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: pattern }, { email: pattern }, { employeeId: pattern }];
    }
    const [employees, company] = await Promise.all([User.find(filter, staffFields).sort({ name: 1, _id: 1 }).lean(), calendar(range)]);
    const currentRange = monthRange(undefined, now);
    const [currentCompany, shifts] = await Promise.all([currentRange.month === range.month ? company : calendar(currentRange),
      loadShiftContext(employees.map(employee => employee._id), dateKey(range.end > currentRange.end ? range.end : currentRange.end))]);
    const { online, lunch } = await livePresence(employees, now, currentCompany, shifts);
    const statusFor = employee => lunch.has(String(employee._id)) ? 'lunch' : online.has(String(employee._id)) ? 'online' : 'offline';
    const matching = employees.filter(employee => !presence || statusFor(employee) === presence);
    const pageSize = 25;
    const pages = Math.max(1, Math.ceil(matching.length / pageSize));
    const page = Math.max(1, Math.min(pages, Number.parseInt(req.query.page, 10) || 1));
    const visible = matching.slice((page - 1) * pageSize, page * pageSize);
    const selectedDay = selectedDate ? company.days.find(day => day.key === selectedDate) || null : null;
    const reportIds = (selectedDay ? matching : visible).map(employee => employee._id);
    const [sessions, actionCounts] = await Promise.all([
      monthSessions(reportIds, selectedDay || range),
      selectedDay && reportIds.length
        ? Audit.aggregate([
          { $match: { actor: { $in: reportIds }, createdAt: { $gte: selectedDay.start, $lt: selectedDay.end } } },
          { $group: { _id: '$actor', count: { $sum: 1 } } },
        ])
        : Promise.resolve([]),
    ]);
    const actionMap = new Map(actionCounts.map(item => [String(item._id), item.count]));
    const byEmployee = new Map();
    for (const session of sessions) {
      const key = String(session.user);
      if (!byEmployee.has(key)) byEmployee.set(key, []);
      byEmployee.get(key).push(session);
    }
    const rows = visible.map(employee => {
      const record = monthlyRecord(employee, byEmployee.get(String(employee._id)) || [], company, range, shifts);
      const dayRecord = selectedDay ? record.days.find(day => day.key === selectedDay.key) : null;
      return {
        employee,
        online: online.has(String(employee._id)),
        onLunch: lunch.has(String(employee._id)),
        ...record,
        dayRecord,
        currentShift: dayRecord ? dayRecord.schedule.shift : shifts.shiftFor(employee._id, range.today.startsWith(range.month) ? range.today : dateKey(new Date(range.end.getTime() - dayMs))),
        dayActions: actionMap.get(String(employee._id)) || 0,
      };
    });
    const link = number => companyPath + '?' + new URLSearchParams({
      month: range.month, ...(selectedDate ? { date: selectedDate } : {}), q: search, role, presence, page: String(number),
    });
    const viewLink = (date, month = range.month) => companyPath + '?' + new URLSearchParams({ month, ...(date ? { date } : {}), q: search, role, presence });
    const dayTotals = selectedDay ? matching.map(employee => {
      const intervals = intervalsOnDay(byEmployee.get(String(employee._id)) || [], selectedDay);
      return { ...classifyWork(intervals, scheduledDay(employee._id, selectedDay, company, shifts), now), present: intervals.length > 0 };
    }) : [];
    res.page('attendance-list', { title: 'Employee attendance', range, rows, company, search, role, presence,
      selectedDate, selectedDay,
      roles: staffRoles, total: matching.length, onlineCount: matching.filter(employee => online.has(String(employee._id))).length,
      lunchCount: matching.filter(employee => lunch.has(String(employee._id))).length,
      datePresentCount: dayTotals.filter(day => day.present).length,
      dateTrackedMs: dayTotals.reduce((sum, day) => sum + day.workedMs, 0),
      dateRegularMs: dayTotals.reduce((sum, day) => sum + day.regularMs, 0),
      dateOvertimeMs: dayTotals.reduce((sum, day) => sum + day.overtimeMs, 0),
      dateActionCount: actionCounts.reduce((sum, item) => sum + item.count, 0),
      monthLink: viewLink(''), dayLink: viewLink(selectedDate || (range.today.startsWith(range.month) ? range.today : range.month + '-01')),
      todayLink: viewLink(range.today, range.today.slice(0, 7)),
      pagination: { page, pages, previous: page > 1 ? link(page - 1) : '', next: page < pages ? link(page + 1) : '' },
      ...renderFields });
  });

  const showSettings = async (req, res, { status = 200, error = '' } = {}) => {
    const range = monthRange(req.query.month || req.body?.month);
    const company = await calendar(range);
    res.status(status).page('attendance-settings', { title: 'Attendance settings', range, company, dayNames, error,
      saved: req.query.saved === '1', ...renderFields });
  };
  router.get(settingsPath, ...settingsAccess, (req, res) => showSettings(req, res));
  router.post(settingsPath, ...settingsAccess, write, async (req, res) => {
    const days = [req.body.workingDays ?? []].flat().map(Number);
    const minutes = Number(req.body.dailyHours) * 60;
    const idleMinutes = req.body.idleMinutes === undefined ? defaultAttendancePolicy.idleMinutes : Number(req.body.idleMinutes);
    if (days.some(day => !Number.isInteger(day) || day < 0 || day > 6) || !Number.isInteger(minutes) || minutes < 15 || minutes > 1440
      || !Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 120) {
      return showSettings(req, res, { status: 422, error: 'Choose valid working days, daily hours (0.25–24), and away timeout (1–120 minutes).' });
    }
    await auditable(req, 'attendance.policy.updated', async session => {
      await AttendancePolicy.updateOne({ _id: 'company' }, { $set: { workingDays: [...new Set(days)], dailyMinutes: minutes, idleMinutes } }, { session, upsert: true });
      return 'company';
    });
    res.redirect(303, settingsPath + '?' + new URLSearchParams({ month: monthRange(req.body.month).month, saved: '1' }));
  });
  router.post(settingsPath + '/holiday', ...settingsAccess, write, async (req, res) => {
    const { date, action } = req.body;
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!validDate(date) || !['save', 'remove'].includes(action) || (action === 'save' && (!name || name.length > 100))) {
      return showSettings(req, res, { status: 422, error: 'Enter a valid holiday date and name of up to 100 characters.' });
    }
    await auditable(req, 'attendance.holiday.' + action, async session => {
      if (action === 'remove') await AttendanceHoliday.deleteOne({ _id: date }, { session });
      else await AttendanceHoliday.updateOne({ _id: date }, { $set: { name } }, { session, upsert: true });
      return date;
    });
    res.redirect(303, settingsPath + '?' + new URLSearchParams({ month: date.slice(0, 7), saved: '1' }));
  });

  async function detail(req, res, employee, personal) {
    const now = new Date();
    const requestedDate = validDate(req.query.date) ? req.query.date : '';
    const range = monthRange(requestedDate ? requestedDate.slice(0, 7) : req.query.month, now);
    const currentRange = monthRange(undefined, now);
    const [company, sessions, shifts] = await Promise.all([calendar(range), monthSessions([employee._id], range),
      loadShiftContext([employee._id], dateKey(range.end > currentRange.end ? range.end : currentRange.end))]);
    const currentCompany = currentRange.month === range.month ? company : await calendar(currentRange);
    const { online, lunch, cutoffs } = await livePresence([employee], now, currentCompany, shifts);
    const onLunch = lunch.has(String(employee._id));
    const record = monthlyRecord(employee, sessions, company, range, shifts);
    const activeDate = requestedDate || (record.days.some(day => day.key === range.today) ? range.today : record.days[0]?.key || '');
    const selectedIndex = record.days.findIndex(day => day.key === activeDate);
    const selectedDay = selectedIndex >= 0 ? record.days[selectedIndex] : null;
    const actionFilter = selectedDay ? { actor: employee._id, createdAt: { $gte: selectedDay.start, $lt: selectedDay.end } } : null;
    const actionCount = actionFilter ? await Audit.countDocuments(actionFilter) : 0;
    const actionPageSize = 20;
    const actionPages = Math.max(1, Math.ceil(actionCount / actionPageSize));
    const actionPage = Math.max(1, Math.min(actionPages, Number.parseInt(req.query.actionPage, 10) || 1));
    const dayActions = actionFilter ? await Audit.find(actionFilter, 'action target detail createdAt').sort({ createdAt: -1, _id: -1 })
      .skip((actionPage - 1) * actionPageSize).limit(actionPageSize).lean() : [];
    const listPath = personal ? ownPath : `${companyPath}/${employee._id}`;
    const actionLink = page => `${listPath}?${new URLSearchParams({ month: range.month, date: activeDate, actionPage: String(page) })}#recorded-actions`;
    const dayActivity = selectedDay ? {
      day: selectedDay,
      windows: classifyWindows(dayWindows(sessions, selectedDay), selectedDay.schedule, now, selectedDay.countLunch),
      actions: dayActions,
      actionCount,
      actionPagination: { page: actionPage, pages: actionPages, previous: actionPage > 1 ? actionLink(actionPage - 1) : '', next: actionPage < actionPages ? actionLink(actionPage + 1) : '' },
      prevDate: dateKey(new Date(selectedDay.start.getTime() - dayMs)),
      nextDate: dateKey(new Date(selectedDay.start.getTime() + dayMs)),
    } : null;
    const allSessionRows = sessions.map(session => ({ ...session,
      trackedMs: trackedMilliseconds(intervalsOnDay([session], range)),
      online: !employee.suspendedAt && session.version === employee.sessionVersion && !session.signedOutAt
        && !onLunch && session.lastSeenAt.getTime() >= cutoffs.get(String(employee._id)),
      onLunch: onLunch && session.version === employee.sessionVersion && !session.signedOutAt,
    }));
    const sessionPageSize = 15;
    const sessionPages = Math.max(1, Math.ceil(allSessionRows.length / sessionPageSize));
    const sessionPage = Math.max(1, Math.min(sessionPages, Number.parseInt(req.query.sessionPage, 10) || 1));
    const sessionRows = allSessionRows.slice((sessionPage - 1) * sessionPageSize, sessionPage * sessionPageSize);
    const sessionLink = (p) => `${listPath}?${new URLSearchParams({ month: range.month, ...(activeDate ? { date: activeDate } : {}), sessionPage: String(p) })}#session-history`;
    const sessionPagination = {
      page: sessionPage, pages: sessionPages, total: allSessionRows.length,
      previous: sessionPage > 1 ? sessionLink(sessionPage - 1) : '',
      next: sessionPage < sessionPages ? sessionLink(sessionPage + 1) : '',
    };
    res.page('attendance-detail', { title: personal ? 'My attendance' : 'Attendance details', employee, personal, range, company, record,
      selectedDate: activeDate, dayActivity,
      online: online.has(String(employee._id)), onLunch, sessions: sessionRows, sessionPagination, listPath, ...renderFields });
  }
  router.get(ownPath, ...staffOnly, async (req, res) => detail(req, res, await User.findById(req.user._id, staffFields).lean(), true));
  router.get(companyPath + '/:id', ...managers, async (req, res) => {
    const employee = objectId(req.params.id) && await User.findOne({ ...roleFilter, _id: req.params.id }, staffFields).lean();
    if (!employee) return res.status(404).page('message', { title: 'Employee not found', message: 'This staff account could not be found.' });
    return detail(req, res, employee, false);
  });
  return router;
}
