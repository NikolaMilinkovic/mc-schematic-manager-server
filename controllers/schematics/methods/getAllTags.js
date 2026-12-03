const { Tag } = require('../../../utils/studioTags');
const { resolveStudioContext } = require('./shared');

async function getAllTags(req, res) {
  try {
    const { studio } = await resolveStudioContext(req);
    if (!studio) {
      return res.status(200).json([{ tags: [] }]);
    }

    const vocabulary = await Tag.find({ studio_id: studio._id }).select('name').sort({ name: 1 }).lean();
    const tags = vocabulary.map(tag => tag.name);
    return res.status(200).json([{ tags }]);
  } catch (err) {
    return res.status(500).send('Error while fetching schematics');
  }
}

module.exports = getAllTags;
