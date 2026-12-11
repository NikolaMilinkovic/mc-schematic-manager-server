const {
  Schematic,
  resolveStudioContext,
} = require('./shared');
const { editableCollection, membershipFailure } = require('../../../utils/collectionMembership');
const { resolveAssetTags, tagFailure } = require('../../../utils/studioTags');
const {
  SCHEMATIC_LIST_PROJECTION, parseSchematicListQuery, schematicListFilter,
  getPersonalSchematics, enrichPersonalPage, signSchematicPage, getScopedLibrarySchematics,
} = require('../../../utils/schematicPersonalQueries');
const { personalFailure } = require('../../../utils/schematicPersonalState');

async function getAllSchematics(req, res) {
  res.set('Cache-Control', 'private, no-store');
  res.vary('Authorization');
  try {
    const parsed = parseSchematicListQuery(req.query);
    if (parsed.view !== 'library') {
      return res.status(200).json(await getPersonalSchematics(req, parsed));
    }
    if (parsed.projectFilter) return res.json(await getScopedLibrarySchematics(req, parsed));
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

    const { page, pageSize } = parsed;
    const filter = await schematicListFilter(studio._id, context.ownerUser.collections, req.query, parsed);

    const [schematicDocs, totalCount] = await Promise.all([
      Schematic.find(filter)
        .select(SCHEMATIC_LIST_PROJECTION)
        .sort({ created_at: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .lean()
        .exec(),
      Schematic.countDocuments(filter),
    ]);

    const enriched = await enrichPersonalPage(req, schematicDocs, studio._id);
    const schematics = await signSchematicPage(await resolveAssetTags(enriched, studio._id));
    if (membershipIds) for (const schematic of schematics) schematic.isInCollection = membershipIds.has(String(schematic._id));

    return res.status(200).json({ schematics, totalCount, page, pageSize });
  } catch (err) {
    if (req.query.view === 'favorites' || req.query.view === 'frequently-used') return personalFailure(res, err);
    if (req.query.membershipCollectionId !== undefined) return membershipFailure(res, err);
    return tagFailure(res, err, 'Error while fetching schematics.');
  }
}

module.exports = getAllSchematics;
