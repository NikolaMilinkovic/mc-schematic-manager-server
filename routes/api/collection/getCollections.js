const express = require("express");
const { summaryProjection, readableCollectionIds } = require("../../../utils/collectionSummary");
const Collection = require("../../../models/collection");
const { resolveStudioContext } = require('../../../controllers/schematics/methods/shared');
const { resolveAssetTags, tagSearchCondition, tagError } = require('../../../utils/studioTags');
const router = express.Router();

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 100;

router.get("/", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, parseInt(req.query.pageSize) || DEFAULT_PAGE_SIZE),
    );
    const search = req.query.search?.trim() || "";

    const collectionIds = await readableCollectionIds(req);
    const { studio } = await resolveStudioContext(req);
    if (!studio) throw tagError(404, 'Studio not found.');
    const collectionFilter = { _id: { $in: collectionIds } };
    if (search) {
      Object.assign(collectionFilter, await tagSearchCondition(studio._id, search));
    }

    const [totalCount, collections] = await Promise.all([
      Collection.countDocuments(collectionFilter),
      Collection.aggregate([
        { $match: collectionFilter },
        { $sort: { _id: 1 } },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize },
        { $project: summaryProjection },
      ]),
    ]);

    res.status(200).json({ collections: await resolveAssetTags(collections, studio._id), totalCount, page, pageSize });
  } catch (err) {
    if (!err.status) console.log(err);
    res.status(err.status || 500).json({ message: err.status ? err.message : "Error while fetching collections" });
  }
});

module.exports = router;
