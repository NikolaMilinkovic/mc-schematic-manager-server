const {
  Schematic,
  Collection,
  parseCsvParam,
  resolveStudioContext,
} = require('./shared');
const { editableCollection, membershipFailure } = require('../../../utils/collectionMembership');
const { generatePresignedGetUrl } = require('../../../utils/S3');
const { resolveAssetTags, tagSearchCondition, tagFilterIds, tagFailure } = require('../../../utils/studioTags');

async function getAllSchematics(req, res) {
  try {
    const context = await resolveStudioContext(req);
    const { studio } = context;
    let membershipIds;
    if (req.query.membershipCollectionId !== undefined) {
      const { collection } = await editableCollection(req, req.query.membershipCollectionId, { context, includeMembers: true });
      membershipIds = new Set((collection.schematics || []).map(String));
    }
    if (!studio) {
      return res.status(200).json({ schematics: [], totalCount: 0, page: 1, pageSize: 100 });
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 100));
    const search = req.query.search?.trim() || '';
    const tagIds = await tagFilterIds(studio._id, req.query);
    const collections = parseCsvParam(req.query.collections);

    const filter = { studio_id: studio._id };

    if (collections.length > 0) {
      const matchedCollections = await Collection.find({ _id: { $in: collections } })
        .select('schematics')
        .lean();

      const collectionSchematicIds = matchedCollections.flatMap((collection) => collection.schematics || []);
      filter._id = { $in: collectionSchematicIds };
    }

    if (search) {
      Object.assign(filter, await tagSearchCondition(studio._id, search));
    }

    if (tagIds !== undefined) filter.tag_ids = { $in: tagIds };

    const [schematicDocs, totalCount] = await Promise.all([
      Schematic.find(filter)
        .select('-file -fawe_string')
        .sort({ created_at: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .lean()
        .exec(),
      Schematic.countDocuments(filter),
    ]);

    const schematics = await Promise.all(
      (await resolveAssetTags(schematicDocs, studio._id)).map(async (s) => {
        if (s.image?.key) {
          s.image.url = await generatePresignedGetUrl(s.image.key);
        }
        if (membershipIds) s.isInCollection = membershipIds.has(String(s._id));
        return s;
      }),
    );

    return res.status(200).json({ schematics, totalCount, page, pageSize });
  } catch (err) {
    if (req.query.membershipCollectionId !== undefined) return membershipFailure(res, err);
    return tagFailure(res, err, 'Error while fetching schematics.');
  }
}

module.exports = getAllSchematics;
