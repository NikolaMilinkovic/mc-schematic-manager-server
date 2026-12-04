const express = require('express');
const {
  uploadToCloudinary,
  removeFromCloudinary,
} = require('../../../services/cloudinary');
const multer = require('multer');
const { body, validationResult } = require('express-validator');
const Collection = require('../../../models/collection');
const { editableCollection } = require('../../../utils/collectionMembership');
const {
  assignmentIds,
  validateTagIds,
  touchTagIds,
  tagTransaction,
  tagError,
  tagFailure,
} = require('../../../utils/studioTags');
const router = express.Router();
const upload = multer();
const { hierarchySnapshot, requireNode } = require('../../../utils/collectionHierarchy');
const { bumpLayout } = require('../../../utils/collectionOrdering');

router.post(
  '/:id',
  upload.single('avatar'),
  [body('name').notEmpty().withMessage('Name is required').escape()],
  async (req, res) => {
    let image;
    let attempted = false;
    let committed = false;
    try {
      const { collection, studio, ownerUser } = await editableCollection(
        req,
        req.params.id,
        { fields: '_id image' },
      );
      const errors = validationResult(req);
      if (!errors.isEmpty())
        return res.status(400).json({ errors: errors.array() });
      const tagIds = assignmentIds(req.body, { allowEmpty: true });
      await validateTagIds(studio._id, tagIds);
      const { avatar, name, blurHash, blurHashWidth, blurHashHeight } =
        req.body;
      const changes = { name, tag_ids: tagIds };
      if (blurHash)
        changes.blur_hash = {
          hash: blurHash,
          width: blurHashWidth,
          height: blurHashHeight,
        };
      if (avatar) {
        image = await uploadToCloudinary(avatar, 'mc-schematic-manager-images');
        changes.image = image;
      }
      attempted = true;
      const assignedTags = await tagTransaction(async (session) => {
        const nodes = await hierarchySnapshot(ownerUser._id, session, { lock: true });
        const current = requireNode(nodes, collection._id);
        await touchTagIds(studio._id, tagIds, session);
        const tags = await validateTagIds(studio._id, tagIds, session);
        const saved = await Collection.updateOne(
          { _id: collection._id },
          { $set: changes },
          { runValidators: true, session },
        );
        if (!saved.matchedCount) throw tagError(404, 'Collection not found.');
        if (current.name !== name) await bumpLayout(ownerUser._id, session);
        return tags;
      });
      committed = true;
      let cleanupWarning = false;
      if (
        image &&
        collection.image?.publicId &&
        collection.image.publicId !== image.publicId
      ) {
        try {
          await removeFromCloudinary(collection.image.publicId);
        } catch {
          cleanupWarning = true;
          console.error('Collection saved; old image cleanup failed.');
        }
      }
      const names = new Map(
        assignedTags.map((tag) => [String(tag._id), tag.name]),
      );
      return res.status(200).json({
        message: cleanupWarning
          ? 'Collection saved; old image cleanup needs attention.'
          : 'Collection updated successfully!',
        tag_ids: tagIds.map(String),
        tags: tagIds.map((id) => names.get(String(id))),
        status: 200,
      });
    } catch (error) {
      if (attempted && !error.definiteAbort && !committed) {
        console.error('Collection update outcome needs inspection.', {
          collectionId: req.params.id,
          imagePublicId: image?.publicId,
          error: error.name,
        });
      }
      if (
        !committed &&
        (!attempted || error.definiteAbort) &&
        image?.publicId
      ) {
        try {
          await removeFromCloudinary(image.publicId);
        } catch {
          console.error('Unused collection image needs cleanup.');
        }
      }
      return tagFailure(
        res,
        error,
        'Could not update collection. Refresh the library before retrying.',
      );
    }
  },
);

module.exports = router;
