const express = require("express");
const { collectionSummary, readableCollectionIds } = require("../../../utils/collectionSummary");
const { objectId } = require("../../../utils/collectionMembership");
const Collection = require("../../../models/collection");
const Schematic = require("../../../models/schematic");
const { resolveStudioContext } = require('../../../controllers/schematics/methods/shared');
const { resolveAssetTags, tagSearchCondition, tagError } = require('../../../utils/studioTags');
const { SCHEMATIC_LIST_PROJECTION, enrichPersonalPage, signSchematicPage } = require('../../../utils/schematicPersonalQueries');
const router = express.Router();

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 100;

router.get("/:id", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.vary("Authorization");
  try {
    const { id } = req.params;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, parseInt(req.query.pageSize) || DEFAULT_PAGE_SIZE),
    );
    const search = req.query.search?.trim() || "";

    const collectionId = objectId(id);
    const collectionIds = await readableCollectionIds(req);
    const { studio } = await resolveStudioContext(req);
    if (!studio) throw tagError(404, 'Studio not found.');
    if (!collectionIds.some(ownedId => ownedId.equals(collectionId))) {
      return res.status(403).json({ message: "Collection not owned by this studio." });
    }
    const collection = await Collection.findOne({ _id: collectionId })
      .select("-file -created_at -last_updated")
      .lean();

    if (!collection) {
      return res
        .status(404)
        .json({ message: `Collection with ID: ${id} not found.` });
    }

    collection.schematics = collection.schematics || [];
    const schematicFilter = { _id: { $in: collection.schematics }, studio_id: studio._id };
    if (search) {
      Object.assign(schematicFilter, await tagSearchCondition(studio._id, search));
    }

    const [totalCount, schematics] = await Promise.all([
      Schematic.countDocuments(schematicFilter),
      Schematic.find(schematicFilter)
        .select(SCHEMATIC_LIST_PROJECTION)
        .sort({ _id: 1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .lean(),
    ]);

    const summary = (await resolveAssetTags([collectionSummary(collection)], studio._id))[0];
    const enriched = await enrichPersonalPage(req, schematics, studio._id);
    const pageSchematics = await signSchematicPage(await resolveAssetTags(enriched, studio._id));
    res.status(200).json({
      collection: {
        ...summary,
        schematics: pageSchematics,
      },
      totalCount,
      page,
      pageSize,
    });
  } catch (err) {
    if (!err.status) console.log(err);
    res.status(err.status || 500).json({ message: err.status ? err.message : "Error while fetching collection" });
  }
});

module.exports = router;
