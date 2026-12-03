const express = require('express');
const {
  resolveStudioContext,
} = require('../controllers/schematics/methods/shared');
const Schematic = require('../models/schematic');
const Collection = require('../models/collection');
const {
  Tag,
  tagName,
  tagId,
  tagError,
  tagTransaction,
  publicTag,
  tagFailure,
} = require('../utils/studioTags');

const router = express.Router();

router.use(async (req, res, next) => {
  try {
    if (!req.user) throw tagError(401, 'Authentication required.');
    const context = await resolveStudioContext(req);
    if (!context.studio) throw tagError(404, 'Studio not found.');
    req.tagStudio = context.studio;
    if (req.method !== 'GET' && req.user.role !== 'owner')
      throw tagError(403, 'Only studio owners can manage tags.');
    next();
  } catch (error) {
    tagFailure(res, error);
  }
});

router.get('/', async (req, res) => {
  try {
    const tags = await Tag.find({ studio_id: req.tagStudio._id })
      .sort({ name: 1, _id: 1 })
      .lean();
    res.json({
      tags: tags.map(publicTag),
      canManage: req.user.role === 'owner',
    });
  } catch (error) {
    tagFailure(res, error, 'Could not load tags.');
  }
});

router.post('/', async (req, res) => {
  try {
    const tag = await Tag.create({
      studio_id: req.tagStudio._id,
      ...tagName(req.body?.name),
    });
    res.status(201).json({ tag: publicTag(tag) });
  } catch (error) {
    tagFailure(res, error);
  }
});

function version(value) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw tagError(
      400,
      'A valid tag version is required.',
      'TAG_VERSION_REQUIRED',
    );
  return value;
}

router.patch('/:id', async (req, res) => {
  try {
    const id = tagId(req.params.id);
    const expected = version(req.body?.version);
    const names = tagName(req.body?.name);
    const filter = { _id: id, studio_id: req.tagStudio._id };
    const current = await Tag.findOne(filter).lean();
    if (!current) throw tagError(404, 'Tag not found.');
    if (current.__v !== expected)
      throw tagError(
        409,
        'This tag changed. Refresh before editing it.',
        'TAG_EDIT_CONFLICT',
      );
    if (current.name === names.name)
      return res.json({ tag: publicTag(current) });
    const tag = await Tag.findOneAndUpdate(
      { ...filter, __v: expected },
      { $set: names, $inc: { __v: 1 } },
      { new: true, runValidators: true },
    ).lean();
    if (!tag)
      throw tagError(
        409,
        'This tag changed. Refresh before editing it.',
        'TAG_EDIT_CONFLICT',
      );
    res.json({ tag: publicTag(tag) });
  } catch (error) {
    tagFailure(res, error);
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const id = tagId(req.params.id);
    const expected = version(req.body?.version);
    await tagTransaction(async (session) => {
      const tag = await Tag.findOneAndUpdate(
        { _id: id, studio_id: req.tagStudio._id },
        { $inc: { reference_revision: 1 } },
        { session, new: true, timestamps: false },
      ).lean();
      if (!tag) throw tagError(404, 'Tag not found.');
      if (tag.__v !== expected)
        throw tagError(
          409,
          'This tag changed. Refresh before deleting it.',
          'TAG_EDIT_CONFLICT',
        );
      if (
        (await Schematic.exists({ tag_ids: id }).session(session)) ||
        (await Collection.exists({ tag_ids: id }).session(session))
      ) {
        throw tagError(
          409,
          'This tag is used by a schematic or collection and cannot be deleted.',
          'TAG_IN_USE',
        );
      }
      await Tag.deleteOne(
        { _id: id, studio_id: req.tagStudio._id, __v: expected },
        { session },
      );
    });
    res.status(204).end();
  } catch (error) {
    tagFailure(res, error);
  }
});

module.exports = router;
