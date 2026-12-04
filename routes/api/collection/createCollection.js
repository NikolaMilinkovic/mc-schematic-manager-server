const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const User = require('../../../models/user');
const Collection = require('../../../models/collection');
const { parentId, hierarchySnapshot, validatePlacement } = require('../../../utils/collectionHierarchy');
const {
  uploadToCloudinary,
  removeFromCloudinary,
} = require('../../../services/cloudinary');
const { collectionSummary } = require('../../../utils/collectionSummary');
const {
  resolveStudioContext,
} = require('../../../controllers/schematics/methods/shared');
const {
  assignmentIds,
  validateTagIds,
  touchTagIds,
  tagTransaction,
  tagError,
  tagFailure,
} = require('../../../utils/studioTags');
const router = express.Router();
const { newCollectionOrder, bumpLayout } = require('../../../utils/collectionOrdering');
const upload = multer();

router.post('/', upload.single('avatar'), async (req, res) => {
  let image;
  let attempted = false;
  let committed = false;
  const collectionId = new mongoose.Types.ObjectId();
  try {
    if (!req.user?.permissions?.collection?.add_collection)
      throw tagError(
        req.user ? 403 : 401,
        'You do not have permission to create collections.',
      );
    const { ownerUser, studio } = await resolveStudioContext(req);
    if (!ownerUser || !studio) throw tagError(404, 'Studio not found.');
    const name =
      typeof req.body.collection_name === 'string'
        ? req.body.collection_name.trim()
        : '';
    if (!name) throw tagError(400, 'Collection name is required.');
    const parent = Object.hasOwn(req.body, 'parent_id') ? parentId(req.body.parent_id === '' ? null : req.body.parent_id) : null;
    if (!req.body.avatar) throw tagError(400, 'Collection image is required.');
    const tagIds = assignmentIds(req.body, { allowEmpty: true });
    await validateTagIds(studio._id, tagIds);
    image = await uploadToCloudinary(
      req.body.avatar,
      'mc-schematic-manager-images',
    );
    attempted = true;
    const collection = await tagTransaction(async (session) => {
      const nodes = await hierarchySnapshot(ownerUser._id, session, { lock: true });
      validatePlacement(nodes, collectionId, parent);
      const order = await newCollectionOrder(ownerUser._id, nodes, parent, session);
      await touchTagIds(studio._id, tagIds, session);
      const tags = await validateTagIds(studio._id, tagIds, session);
      const [created] = await Collection.create(
        [{ _id: collectionId, name, parent_id: parent, ...order, tag_ids: tagIds, schematics: [], image }],
        { session },
      );
      const linked = await User.updateOne(
        { _id: ownerUser._id },
        { $addToSet: { collections: collectionId } },
        { session },
      );
      if (!linked.matchedCount)
        throw tagError(404, 'Studio owner no longer exists.');
      await bumpLayout(ownerUser._id, session);
      const names = new Map(tags.map((tag) => [String(tag._id), tag.name]));
      return {
        ...collectionSummary(created.toObject({ minimize: false })),
        tag_ids: tagIds.map(String),
        tags: tagIds.map((id) => names.get(String(id))),
      };
    });
    committed = true;
    return res
      .status(201)
      .json({ message: 'New collection created successfully!', collection });
  } catch (error) {
    if (attempted && !error.definiteAbort && !committed) {
      console.error('Collection save outcome needs inspection.', {
        collectionId,
        imagePublicId: image?.publicId,
        error: error.name,
      });
    }
    if (!committed && (!attempted || error.definiteAbort) && image?.publicId) {
      try {
        await removeFromCloudinary(image.publicId);
      } catch {
        console.error('Unused collection image needs cleanup.', {
          collectionId,
        });
      }
    }
    return tagFailure(
      res,
      error,
      'Could not create collection. Refresh the library before retrying.',
    );
  }
});

module.exports = router;
