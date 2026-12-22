import { z } from 'zod';
import { activeWindow, clean, oldWindow, statuses } from './tenders.js';
import { objectId, roleLabel } from './security.js';

const isoDay = z.iso.date();
const day = (value) => new Date(value + 'T00:00:00+05:30');
const nextDay = (value) => new Date(day(value).getTime() + 86_400_000);
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pretty = (value) => value.split(/[-_]/).map((word) => word[0]?.toUpperCase() + word.slice(1)).join(' ');
const makeOptions = (values) => Array.isArray(values) ? Object.fromEntries(values.map((value) => [value, pretty(value)])) : values;
const rawOptions = (values) => Object.fromEntries(values.map((value) => [value, value]));
export const textFilter = (name, label, match, type = 'search', parse) => ({ name, label, type, match, parse });
export const keyword = (columns, name = 'q', label = 'Search') => textFilter(name, label, (value) => ({
  $or: columns.map((column) => ({ [column]: new RegExp(escape(value), 'i') })),
}));
const exact = (name, label, column = name) => textFilter(name, label, (value) => ({ [column]: value }));
export const choice = (name, label, options, match = (value) => ({ [name]: value })) => ({
  name, label, type: 'select', options: makeOptions(options), match,
});
export const dates = (column, label) => [
  textFilter('from', `${label} from (IST)`, (value) => ({ [column]: { $gte: day(value) } }), 'date', validDate),
  textFilter('to', `${label} through (IST)`, (value) => ({ [column]: { $lt: nextDay(value) } }), 'date', validDate),
];
function validDate(value) {
  return isoDay.safeParse(value).success ? value : '';
}
const sortModes = {
  newest: 'Newest first', oldest: 'Oldest first',
};
export const sortControl = (options = sortModes) => choice('sort', 'Sort by', options, () => null);
export const byTime = (field, mode) => mode === 'oldest' ? { [field]: 1, _id: 1 } : { [field]: -1, _id: -1 };
export const byName = (field) => ({ [field]: 1, _id: 1 });

export function workspaceFilter(query, path, fields, base = {}, preserve = {}) {
  const values = {};
  const clauses = [base];
  for (const field of fields) {
    const raw = clean(query[field.name], 240);
    const value = field.options ? Object.hasOwn(field.options, raw) ? raw : '' : field.parse ? field.parse(raw) : raw;
    if (!value) continue;
    values[field.name] = value;
    const clause = field.match(value);
    if (clause) clauses.push(clause);
  }
  const count = Object.keys(values).length;
  const panel = { path, fields, values, preserve, count, clear: filterUrl(path, preserve) };
  return { panel, values, filter: clauses.length > 1 ? { $and: clauses } : base };
}

function filterUrl(path, values) {
  const query = new URLSearchParams(values).toString();
  return query ? `${path}?${query}` : path;
}

export async function listPage({ model, filter, fields, sort, query, panel, size = 20 }) {
  const requested = clean(query.page, 12);
  const total = await model.countDocuments(filter).maxTimeMS(5000);
  const pages = Math.max(1, Math.min(200, Math.ceil(total / size)));
  const page = /^\d{1,4}$/.test(requested) ? Math.min(pages, Math.max(1, Number(requested))) : 1;
  const rows = await model.find(filter, fields).sort(sort).skip((page - 1) * size).limit(size).maxTimeMS(5000).lean();
  const link = (number) => filterUrl(panel.path, { ...panel.preserve, ...panel.values, ...(number > 1 ? { page: number } : {}) });
  return { records: rows, pager: { page, pages, total, previous: page > 1 ? link(page - 1) : '', next: page < pages ? link(page + 1) : '' } };
}

export function buildTenderControls({ departments = [], categories = [], subcategories = [], states = [], cities = [] } = {}) {
  const selectOrExact = (name, label, values) => values.length
    ? choice(name, label, rawOptions(values), (value) => ({ [name]: value }))
    : exact(name, label);
  return [
    keyword(['title', 'reference', 'referenceHistory', 'publicReference', 'publicReferenceHistory', 'authority'], 'q', 'Title, original or public reference'),
    choice('lifecycle', 'Tender period', { active: 'Active tenders', old: 'Old tenders (closed ≤ 1 month)' }, (value) => value === 'old' ? oldWindow() : activeWindow()),
    choice('publication', 'Publication', ['draft', 'published', 'archived']),
    choice('status', 'Tender status', statuses), choice('visibility', 'Visibility', ['public', 'restricted']),
    selectOrExact('department', 'Dept', departments),
    selectOrExact('category', 'Category', categories),
    selectOrExact('subcategory', 'Subcategory', subcategories),
    selectOrExact('state', 'State', states),
    selectOrExact('city', 'City or district', cities),
    ...dates('updatedAt', 'Last updated'),
    sortControl({ ...sortModes, title: 'Title A–Z' }),
  ];
}
export const tenderControls = buildTenderControls();
export function enquiryControls(staff, actor, { states = [], cities = [] } = {}) {
  const assignees = { mine: 'Assigned to me', unassigned: 'Unassigned' };
  for (const person of staff) assignees[person._id] = person.name;
  return [
    keyword(['name', 'email', 'phone', 'state', 'city'], 'q', 'Name, email, phone, state or city'),
    choice('kind', 'Request type', { contact: 'Contact', callback: 'Callback' }),
    choice('status', 'Status', ['new', 'in-progress', 'resolved']),
    choice('assignee', 'Assigned to', assignees, (value) => ({ assignedTo: value === 'mine' ? actor : value === 'unassigned' ? null : value })),
    ...(states.length ? [choice('state', 'State', rawOptions(states), (value) => ({ state: value }))] : []),
    ...(cities.length ? [choice('city', 'City', rawOptions(cities), (value) => ({ city: value }))] : []),
    ...dates('createdAt', 'Received'), sortControl(),
  ];
}
export function clientRequestControls({ submitters = [], states = [], cities = [], plans = [], showSubmitter = true } = {}) {
  const submitterOptions = Object.fromEntries(submitters.map((person) => [
    String(person._id),
    person.email ? `${person.name} (${person.email})` : person.name,
  ]));
  return [
    keyword(['firstName', 'lastName', 'businessName', 'email', 'phone', 'city', 'state', 'plan.name', 'paymentNote'], 'q', 'Client, business, email, phone or package'),
    choice('status', 'Request status', ['pending', 'approved', 'rejected']),
    ...(showSubmitter && Object.keys(submitterOptions).length
      ? [choice('submittedBy', 'Submitted by', submitterOptions, (value) => ({ submittedBy: value }))] : []),
    ...(plans.length ? [choice('plan', 'Package', rawOptions(plans), (value) => ({ 'plan.name': value }))] : []),
    ...(states.length ? [choice('state', 'State', rawOptions(states), (value) => ({ state: value }))] : []),
    ...(cities.length ? [choice('city', 'City', rawOptions(cities), (value) => ({ city: value }))] : []),
    ...dates('createdAt', 'Submitted'),
    sortControl(),
  ];
}
const accountStates = {
  active: { suspendedAt: null, verifiedAt: { $ne: null } },
  pending: { suspendedAt: null, verifiedAt: null, 'staffInvite.expiresAt': null },
  invited: { suspendedAt: null, verifiedAt: null, 'staffInvite.expiresAt': { $ne: null } },
  suspended: { suspendedAt: { $ne: null } },
};
export const accountStatusLabels = { active: 'Active', pending: 'Awaiting verification', invited: 'Invited', suspended: 'Suspended' };
export const accountStatus = (account) => account.suspendedAt ? 'suspended'
  : account.verifiedAt ? 'active' : account.staffInvite?.expiresAt ? 'invited' : 'pending';
export function accountControls(roles, staffOnly = false) {
  return [
    keyword(['name', 'email', 'businessName', 'phone', 'employeeId'], 'q', 'Name, email, business, phone or employee ID'),
    choice('role', 'Role', Object.fromEntries(roles.map((role) => [role, roleLabel(role)]))),
    choice('status', 'Account status', accountStatusLabels,
      (value) => accountStates[value]),
    ...(!staffOnly ? [choice('alerts', 'Optional alerts', { yes: 'Enabled', no: 'Disabled' }, (value) => ({ alerts: value === 'yes' ? true : { $ne: true } }))] : []),
    ...dates('createdAt', 'Account created'), sortControl({ ...sortModes, name: 'Name A–Z' }),
  ];
}

export const directoryControls = (types) => [
  keyword(['name', 'parent']), choice('kind', 'Entry type', types), exact('parent', 'Parent name'),
  ...dates('updatedAt', 'Last updated'), sortControl({ name: 'Name A–Z', ...sortModes }),
];
export const deptControls = [
  keyword(['name']), ...dates('updatedAt', 'Last updated'), sortControl({ name: 'Name A–Z', ...sortModes }),
];
export const tenderCategoryControls = [
  textFilter('q', 'Category or subcategory', () => null),
  choice('kind', 'Entry type', { category: 'Category', subcategory: 'Subcategory' }, () => null),
  sortControl({ count: 'Most used', name: 'Name A–Z' }),
];
export const importControls = [
  keyword(['name'], 'q', 'Filename'), choice('status', 'Import status', { preview: 'Preview', complete: 'Complete' }),
  ...dates('createdAt', 'Uploaded'), sortControl({ ...sortModes, name: 'Filename A–Z' }),
];
export const importRowControls = [
  textFilter('q', 'Title, reference or row number', () => null),
  choice('outcome', 'Row status', ['new', 'correction', 'review', 'rejected', 'created', 'updated', 'skipped'], () => null),
];
export const auditControls = [
  keyword(['action'], 'action', 'Action contains'), keyword(['target'], 'target', 'Target reference'),
  textFilter('actor', 'Actor account ID', (value) => ({ actor: value }), 'search', (value) => objectId(value) ? value : ''),
  ...dates('createdAt', 'Recorded'), sortControl(),
];
export const contentControls = [
  textFilter('q', 'Title or page address', () => null),
  choice('status', 'Visibility', { published: 'Published', draft: 'Draft only', unconfigured: 'Awaiting copy' }, () => null),
];
export function subscriberControls(sources = []) {
  return [
    keyword(['email'], 'q', 'Email address'),
    choice('status', 'Subscription status', { active: 'Active', unsubscribed: 'Unsubscribed' }),
    ...(sources.length ? [choice('source', 'Source', rawOptions(sources), (value) => ({ source: value }))] : []),
    ...dates('createdAt', 'Subscribed'),
    sortControl(),
  ];
}

export function activityFilter(query, path) {
  const fields = [
    choice('period', 'Activity period', { 7: 'Last 7 days', 30: 'Last 30 days', 90: 'Last 90 days' }, () => null),
    textFilter('from', 'Activity from (IST)', () => null, 'date', validDate),
    textFilter('to', 'Activity through (IST)', () => null, 'date', validDate),
  ];
  const { panel, values } = workspaceFilter(query, path, fields);
  const from = values.from ? day(values.from) : values.period ? new Date(Date.now() - Number(values.period) * 86_400_000) : null;
  const end = values.to ? nextDay(values.to) : null;
  return { panel, filter: (column) => from || end ? { [column]: {
    ...(from ? { $gte: from } : {}), ...(end ? { $lt: end } : {}),
  } } : {} };
}
