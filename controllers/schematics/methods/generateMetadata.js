const { resolveStudioContext } = require('./shared');
const { Tag, validateTagIds } = require('../../../utils/studioTags');
const { generateSchematicMetadata, validateMetadataImages, metadataError } = require('../../../utils/schematicMetadata');

function createMetadataHandler({
  resolveContext = resolveStudioContext,
  loadTags = studioId => Tag.find({ studio_id: studioId }).select('_id name').sort({ name: 1, _id: 1 }).lean(),
  validateTags = validateTagIds,
  generate = generateSchematicMetadata,
  getApiKey = () => process.env.OPENAI_API_KEY,
  now = Date.now,
} = {}) {
  const active = new Set();
  const windows = new Map();
  return async (req, res) => {
    const controller = new AbortController();
    const disconnect = () => { if (!res.writableFinished) controller.abort(); };
    res.on('close', disconnect);
    let studioKey;
    let ownsSlot = false;
    try {
      if (!req.user) throw metadataError(401, 'Authentication required.');
      if (req.user.role !== 'owner' && !req.user.permissions?.schematic?.edit_schematic)
        throw metadataError(403, 'You do not have permission to generate schematic details.');
      const images = validateMetadataImages(req.body?.images);
      const apiKey = getApiKey();
      if (!apiKey) throw metadataError(503, 'Automatic details are unavailable. Please enter them manually.', 'SCHEMATIC_METADATA_CONFIGURATION');
      const { studio } = await resolveContext(req);
      if (!studio) throw metadataError(404, 'Studio not found.');
      studioKey = String(studio._id);
      const time = now();
      for (const [key, window] of windows) if (window.expires <= time) windows.delete(key);
      const window = windows.get(studioKey) || { count: 0, expires: time + 60000 };
      if (active.has(studioKey) || window.count >= 10) {
        res.set('Retry-After', String(active.has(studioKey) ? 5 : Math.max(1, Math.ceil((window.expires - time) / 1000))));
        throw metadataError(429, 'Generation is busy. Please retry shortly.', 'SCHEMATIC_METADATA_BUSY');
      }
      active.add(studioKey);
      ownsSlot = true;
      window.count++;
      windows.set(studioKey, window);
      const tags = await loadTags(studio._id);
      controller.signal.throwIfAborted();
      const metadata = await generate({ images, tags, apiKey, signal: controller.signal });
      controller.signal.throwIfAborted();
      // A tag may have been removed while the model was responding.
      await validateTags(studio._id, metadata.tag_ids);
      if (!controller.signal.aborted) res.json(metadata);
    } catch (error) {
      if (controller.signal.aborted || res.destroyed) return;
      const status = error.status || (error.code === 'ECONNABORTED' ? 504 : 502);
      if (Number.isFinite(error.retryAfterSeconds) && error.retryAfterSeconds > 0)
        res.set('Retry-After', String(Math.ceil(error.retryAfterSeconds)));
      res.status(status).json({
        code: /^SCHEMATIC_METADATA_[A-Z_]+$/.test(error.code || '') ? error.code : 'SCHEMATIC_METADATA_FAILED',
        retryable: ![400, 401, 403, 404].includes(status) && !['SCHEMATIC_METADATA_CONFIGURATION', 'SCHEMATIC_METADATA_QUOTA', 'SCHEMATIC_METADATA_INVALID'].includes(error.code),
        message: error.status ? error.message : 'Could not generate details. Please retry or enter them manually.',
      });
    } finally {
      if (ownsSlot) active.delete(studioKey);
      res.off('close', disconnect);
    }
  };
}

module.exports = { createMetadataHandler, generateMetadata: createMetadataHandler() };
