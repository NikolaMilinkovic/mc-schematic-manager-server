const { conflictResponse } = require('../../../utils/schematicWrites');
const { getFAWEString } = require('../../../FAWE_string');
const { Schematic, resolveStudioContext } = require('./shared');
const { objectId } = require('../../../utils/collectionMembership');
const {
  RETRIEVAL_RECEIPT_HEADER, personalStorageReady, issueRetrievalReceipt,
} = require('../../../utils/schematicPersonalState');

async function getSchematicFAWEString(req, res) {
  res.set('Cache-Control', 'private, no-store');
  res.vary('Authorization');
  try {
    if (!req.user) return res.status(401).send('Authentication required.');
    if (!req.user.permissions?.schematic?.get_schematic) {
      return res.status(403).send('You do not have permission to retrieve schematics.');
    }
    const schematicId = objectId(req.params.id);
    const { studio } = await resolveStudioContext(req);
    if (!studio) {
      return res.status(404).send('Schematic not found');
    }

    const schematic = await Schematic.findOne({ _id: schematicId, studio_id: studio._id });
    if (!schematic) {
      return res.status(404).send('Schematic not found');
    }

    const currentDate = Date.now();
    const lastUpdated = new Date(schematic.last_updated);
    const daysDifference = (currentDate - lastUpdated) / (1000 * 60 * 60 * 24);

    if (daysDifference > 30) {
      const fawe = await getFAWEString(
        schematic.original_file_name,
        schematic.file,
        req,
        res,
      );

      if (!fawe) {
        return res.status(500).json({ error: 'Failed to retrieve redirect URL.' });
      }

      schematic.fawe_string = `//schematic load ${fawe.type} url:${fawe.upload}`;
      schematic.last_updated = new Date();
      const result = await Schematic.updateOne(
        { _id: schematic._id, studio_id: studio._id, __v: schematic.__v },
        { $set: { fawe_string: schematic.fawe_string, last_updated: schematic.last_updated }, $inc: { __v: 1 } },
      );
      if (!result.matchedCount) return conflictResponse(res);
    }

    if (personalStorageReady(req) && typeof schematic.fawe_string === 'string' && schematic.fawe_string.trim()) {
      try {
        const receipt = await issueRetrievalReceipt(req, String(schematic._id));
        res.set(RETRIEVAL_RECEIPT_HEADER, receipt);
      } catch {
        // The command remains usable when optional receipt issuance fails.
      }
    }
    return res.send(schematic.fawe_string);
  } catch (error) {
    return res.status(error.status || 500).send(error.status ? error.message : 'Could not retrieve schematic.');
  }
}

module.exports = getSchematicFAWEString;
