const router = require('express').Router();
const {
  requirePersonalStorage, setFavorite, recordRetrieval, personalFailure,
} = require('../utils/schematicPersonalState');
const { getPersonalMetadata } = require('../utils/schematicPersonalQueries');

function apiAvailable(req) {
  const state = req.app.locals.personalSchematics;
  return Boolean(state?.enabled && state.storageReady && state.apiReady);
}

router.post('/personal-state', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!apiAvailable(req)) return unavailable(req, res);
  try {
    return res.json(await getPersonalMetadata(req, singleField(req.body, 'schematicIds')));
  } catch (error) { return personalFailure(res, error); }
});

function singleField(body, field) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !Object.hasOwn(body, field)) {
    throw Object.assign(new Error(`Only ${field} is accepted.`), { status: 400 });
  }
  return body[field];
}

router.put('/:id/favorite', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    requirePersonalStorage(req);
    return res.json(await setFavorite(req, req.params.id, singleField(req.body, 'favorite')));
  } catch (error) { return personalFailure(res, error); }
});

router.post('/:id/retrievals', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    requirePersonalStorage(req);
    return res.json(await recordRetrieval(req, req.params.id, singleField(req.body, 'receipt')));
  } catch (error) { return personalFailure(res, error); }
});

function unavailable(req, res) {
  return res.status(503).json({
    code: 'PERSONAL_SCHEMATIC_STATE_UNAVAILABLE',
    message: req.app.locals.personalSchematics?.enabled
      ? 'Personal schematic features are not available in this API release.'
      : 'Personal schematic features are disabled.',
  });
}

router.get('/personal-capabilities', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!apiAvailable(req)) return unavailable(req, res);
  return res.json({ personal_state_version: 1, retrieval_receipts_version: 1 });
});

router.get('/', (req, res, next) => {
  const { view } = req.query;
  if (view === undefined || view === 'library') return next();
  if (view !== 'favorites' && view !== 'frequently-used') {
    return res.status(400).json({ message: 'Unsupported schematic view.' });
  }
  res.set('Cache-Control', 'private, no-store');
  if (apiAvailable(req)) return next();
  return unavailable(req, res);
});

module.exports = router;
