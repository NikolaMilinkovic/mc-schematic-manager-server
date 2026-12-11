const mongoose = require('mongoose');
const { lockLibrary } = require('../../../utils/libraryGuard');
const { getFAWEString } = require('../../../FAWE_string');
const { assignmentIds, validateTagIds, touchTagIds, tagTransaction, tagError } = require('../../../utils/studioTags');
const { uploadBase64ImageToS3 } = require('../../../utils/S3');
const { contentHash, isHashDuplicate } = require('../../../utils/schematicHash');
const {
  parseCollectionIds, assertOwnedCollections, linkCollections,
  cleanupImage, duplicateResponse,
} = require('../../../utils/schematicWrites');
const { Schematic, resolveStudioContext } = require('./shared');
const { schematicDescription } = require('../../../utils/schematicDescription');

async function updateSchematic(req, res) {
  let imageData;
  let writeAttempted = false;
  let committed = false;
  try {
    if (Object.hasOwn(req.body, 'project_id')) throw tagError(400, 'Use the project-assignment endpoint to change project ownership.', 'SCHEMATIC_PROJECT_PAYLOAD_INVALID');
    if (Object.hasOwn(req.body, 'expectedVersion') || Object.hasOwn(req.body, 'expectedCollectionIds'))
      return await require('../../../utils/schematicReview').updateReviewSchematic(req, res);
    if (!req.user?.permissions?.schematic?.edit_schematic) throw tagError(req.user ? 403 : 401, 'You do not have permission to edit schematics.');
    const { ownerUser, studio } = await resolveStudioContext(req);
    if (!ownerUser || !studio) return res.status(404).json({ message: 'Studio context not found for current user.' });
    const id = req.params.id;
    const schematic = await Schematic.findOne({ _id: id, studio_id: studio._id }).lean();
    if (!schematic) return res.status(404).json({ message: 'Schematic not found' });
    const { schematicName, blurHash, blurHashWidth, blurHashHeight, updatedCollections, removedCollections } = req.body;
    const tagIds = assignmentIds(req.body);
    await validateTagIds(studio._id, tagIds);
    const added = parseCollectionIds(updatedCollections);
    const removed = parseCollectionIds(removedCollections);
    assertOwnedCollections(ownerUser, added, removed);
    const changes = { name: schematicName, tag_ids: tagIds };
    if (Object.hasOwn(req.body, 'description')) changes.description = schematicDescription(req.body.description);
    if (blurHash) changes.blur_hash = { hash: blurHash, width: blurHashWidth, height: blurHashHeight };
    if (req.file) {
      const hash = contentHash(req.file.buffer);
      if (await Schematic.exists({ studio_id: studio._id, content_hash: hash, _id: { $ne: id } })) return duplicateResponse(res);
      const fawe = await getFAWEString(req.file.originalname, req.file.buffer, req, res);
      if (!fawe?.type || !fawe?.upload) throw new Error('Failed to extract FAWE string');
      Object.assign(changes, {
        original_file_name: req.file.originalname, file: req.file.buffer, content_hash: hash,
        fawe_string: `//schematic load ${fawe.type} url:${fawe.upload}`,
        last_updated: new Date(),
      });
    }
    if (req.body.image) {
      imageData = await uploadBase64ImageToS3(req.body.image, { keyPrefix: `clients/${studio._id}/schematics/images/` });
      changes.image = { key: imageData.key, url: imageData.url };
    }
    writeAttempted = true;
    const assignedTags = await tagTransaction(async session => {
      await lockLibrary(ownerUser._id, session);
      await touchTagIds(studio._id, tagIds, session);
      const tags = await validateTagIds(studio._id, tagIds, session);
      const result = await Schematic.updateOne(
        { _id: id, studio_id: studio._id, __v: schematic.__v },
        { $set: changes, $inc: { __v: 1 } }, { runValidators: true, session },
      );
      if (!result.matchedCount) throw tagError(409, 'This schematic changed while saving. Reload it and try again.', 'SCHEMATIC_EDIT_CONFLICT');
      return tags;
    });
    committed = true;
    const warnings = await linkCollections(id, added, removed, { ownerUser, studio });
    if (imageData && schematic.image?.key !== imageData.key) await cleanupImage(schematic.image?.key);
    const names = new Map(assignedTags.map(tag => [String(tag._id), tag.name]));
    return res.status(200).json({ message: 'Schematic updated successfully.', schematic_id: id,
      description: changes.description ?? schematic.description ?? '', tag_ids: tagIds.map(String), tags: tagIds.map(id => names.get(String(id))), warnings });
  } catch (error) {
    const definite = !error.commitUncertain && (!writeAttempted || error.definiteAbort || isHashDuplicate(error) || error instanceof mongoose.Error.ValidationError);
    if (!committed && definite) await cleanupImage(imageData?.key);
    else console.error('Schematic update outcome needs inspection', { schematicId: req.params.id, imageKey: imageData?.key, error: error.name });
    if (isHashDuplicate(error)) return duplicateResponse(res);
    return res.status(error.status || (error instanceof mongoose.Error.ValidationError ? 400 : 500)).json({
      message: error.status ? error.message : 'Could not complete update. Check the schematic before retrying.',
      ...(error.code && typeof error.code === 'string' ? { code: error.code } : {}),
      ...(error.invalidTagIds ? { invalidTagIds: error.invalidTagIds } : {}),
      ...(writeAttempted && !definite ? { code: 'SCHEMATIC_SAVE_UNCERTAIN', schematic_id: req.params.id } : {}),
    });
  }
}

module.exports = updateSchematic;
