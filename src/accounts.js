import { Router } from 'express';
import { SavedSearch, SavedTender, Tender, User } from './db.js';
import { clean, listFields, publicTender, readFilters } from './tenders.js';
import { equalText, objectId, requireUser, unsubscribeSignature } from './security.js';
import { guard } from './traffic.js';
import { nameField } from './auth.js';

export function accountRouter(config) {
  const router = Router();
  const visibility = config.production ? { ...publicTender, demo: false } : publicTender;
  router.use(requireUser);
  router.get('/', async (req, res) => {
    const [saves, searches, passwordAccount] = await Promise.all([
      SavedTender.find({ owner: req.user._id }, 'tender').sort({ createdAt: -1 }).limit(101).lean(),
      SavedSearch.find({ owner: req.user._id }, 'label filters').sort({ createdAt: -1 }).limit(51).lean(),
      User.exists({ _id: req.user._id, passwordHash: { $type: 'string' } }),
    ]);
    const records = await Tender.find({ ...visibility, _id: { $in: saves.map((save) => save.tender) } }, listFields).lean();
    const recordsById = new Map(records.map((record) => [String(record._id), record]));
    res.page('account', { title: 'Your account', passwordAccount, saves: saves.map((save) => ({ id: save._id, record: recordsById.get(String(save.tender)) })),
      searches: searches.map(({ _id, label, filters }) => ({ _id, label, filters: readFilters(filters || {}) })) });
  });
  router.post('/settings', guard('ACCOUNT_WRITE'), async (req, res) => {
    const name = nameField.safeParse(req.body.name);
    if (!name.success) return res.status(422).page('message', { title: 'Check your name', message: 'Enter a name of 1 to 100 characters.' });
    const alerts = req.body.alerts === 'yes';
    const update = { name: name.data, alerts };
    if (alerts && !req.user.alerts) update.alertsConsentAt = new Date();
    await User.updateOne({ _id: req.user._id, suspendedAt: null }, { $set: update });
    res.redirect(303, '/account#settings');
  });
  router.post('/tenders/save', guard('ACCOUNT_WRITE'), async (req, res) => {
    const slug = clean(req.body.slug, 110);
    const record = await Tender.findOne({ ...visibility, slug }, '_id').lean();
    if (!record) return res.status(404).page('message', { title: 'Tender unavailable', message: 'This tender is no longer available.' });
    if (await SavedTender.countDocuments({ owner: req.user._id }) < 100) {
      await SavedTender.updateOne({ owner: req.user._id, tender: record._id }, { $setOnInsert: { tender: record._id } }, { upsert: true })
        .catch((error) => { if (error.code !== 11000) throw error; });
    } else if (!await SavedTender.exists({ owner: req.user._id, tender: record._id })) {
      return res.status(422).page('message', { title: 'Saved tender limit reached', message: 'Remove a saved tender before adding another.' });
    }
    res.redirect(303, '/account#saved-tenders');
  });
  router.post('/searches/save', guard('ACCOUNT_WRITE'), async (req, res) => {
    const label = clean(req.body.label, 80);
    const filters = readFilters(req.body);
    if (!label || !Object.keys(filters).length) return res.status(422).page('message', { title: 'Search incomplete', message: 'Name your search and apply a search term or filter.' });
    if (await SavedSearch.countDocuments({ owner: req.user._id }) >= 50) {
      return res.status(422).page('message', { title: 'Saved search limit reached', message: 'Remove a saved search before adding another.' });
    }
    await SavedSearch.create({ owner: req.user._id, label, filters });
    res.redirect(303, '/account#saved-searches');
  });
  for (const [path, Model] of [['tenders', SavedTender], ['searches', SavedSearch]]) {
    router.post(`/${path}/:id/remove`, async (req, res) => {
      if (objectId(req.params.id)) await Model.deleteOne({ _id: req.params.id, owner: req.user._id });
      res.redirect(303, `/account#saved-${path}`);
    });
  }
  return router;
}

export function unsubscribeRouter(config) {
  const router = Router();
  const path = '/unsubscribe/:id/:signature';
  function signed(req, res, next) {
    const { id, signature } = req.params;
    if (!objectId(id) || !equalText(signature, unsubscribeSignature(id, config.sessionSecret))) {
      return res.status(404).page('message', { title: 'Link unavailable', message: 'This unsubscribe link is unavailable.' });
    }
    next();
  }
  router.get(path, signed, (req, res) => res.page('form', { title: 'Unsubscribe from tender alerts',
    action: `/unsubscribe/${req.params.id}/${req.params.signature}`, fields: [], submit: 'Unsubscribe', noCsrf: true }));
  router.post(path, guard('UNSUBSCRIBE'), signed, async (req, res) => {
    await User.updateOne({ _id: req.params.id }, { $set: { alerts: false } });
    res.page('message', { title: 'Tender alerts turned off', message: 'You can re-enable optional alerts in account settings.' });
  });
  return router;
}
