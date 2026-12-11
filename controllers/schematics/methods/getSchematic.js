const { Schematic, resolveStudioContext } = require('./shared');
const { generatePresignedGetUrl } = require('../../../utils/S3');
const { resolveAssetTags, tagFailure } = require('../../../utils/studioTags');

async function getSchematic(req, res) {
  try {
    const { studio } = await resolveStudioContext(req);
    if (!studio) {
      return res.status(404).json({ message: 'Schematic not found' });
    }

    const schematic = await Schematic.findOne({ _id: req.params.id, studio_id: studio._id }).select("-file -fawe_string").lean();
    if (!schematic) {
      return res.status(404).json({ message: 'Schematic not found' });
    }

    schematic.__v ??= 0;
    schematic.project_id ??= null;
    if (schematic.image?.key) {
      schematic.image.url = await generatePresignedGetUrl(schematic.image.key);
    }

    return res.json((await resolveAssetTags([schematic], studio._id))[0]);
  } catch (err) {
    return tagFailure(res, err, 'Error while fetching schematics.');
  }
}

module.exports = getSchematic;
