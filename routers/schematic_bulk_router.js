const express = require('express');
const {
  schematicIds,
  requirePermission,
  studioContext,
  moveSchematics,
  deleteSchematics,
  committed,
  bulkFailure,
} = require('../utils/schematicBulk');
const {
  archiveLimits,
  prepareArchive,
  sendArchive,
} = require('../utils/schematicArchive');
const { membershipError } = require('../utils/collectionMembership');
const router = express.Router();
let archiveBusy = false;

router.post('/bulk-delete', async (req, res) => {
  let ids = [];
  try {
    ids = schematicIds(req.body?.schematicIds);
    const warnings = await deleteSchematics(req, ids);
    res.json(committed(ids, 'Schematics deleted.', warnings));
  } catch (error) {
    bulkFailure(res, error, ids);
  }
});

router.post('/bulk-move', async (req, res) => {
  let ids = [];
  try {
    ids = schematicIds(req.body?.schematicIds);
    await moveSchematics(
      req,
      ids,
      req.body.sourceCollectionId,
      req.body.destinationCollectionId,
    );
    res.json(committed(ids, 'Schematics moved.'));
  } catch (error) {
    bulkFailure(res, error, ids);
  }
});

router.post('/bulk-download', async (req, res) => {
  let ids = [],
    archive,
    timer,
    ownsSlot = false;
  const controller = new AbortController();
  const disconnect = () => {
    if (!res.writableFinished)
      controller.abort(new Error('Download cancelled.'));
  };
  res.on('close', disconnect);
  try {
    requirePermission(req, 'schematic', 'download_schematic');
    ids = schematicIds(req.body?.schematicIds, archiveLimits.items);
    const { studio } = await studioContext(req);
    if (archiveBusy)
      throw membershipError(
        503,
        'Another archive is being prepared. Try again shortly.',
      );
    archiveBusy = ownsSlot = true;
    timer = setTimeout(
      () =>
        controller.abort(
          membershipError(
            503,
            'Archive preparation timed out. Select fewer schematics.',
          ),
        ),
      120000,
    );
    archive = await prepareArchive(ids, studio._id, controller.signal);
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new Error('Archive transfer timed out.')),
      120000,
    );
    await sendArchive(res, archive, controller.signal);
  } catch (error) {
    if (!res.headersSent && !res.destroyed) {
      res.set('X-Archive-Limits', JSON.stringify(archiveLimits));
      // Include limits in the JSON error, including failures before ID parsing.
      error.limits = archiveLimits;
      bulkFailure(res, error, ids);
    }
  } finally {
    clearTimeout(timer);
    res.off('close', disconnect);
    if (archive)
      await archive
        .cleanup()
        .catch((error) =>
          console.error('Archive cleanup failed', error.message),
        );
    if (ownsSlot) archiveBusy = false;
  }
});

module.exports = router;
