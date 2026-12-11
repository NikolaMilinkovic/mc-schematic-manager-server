const mongoose = require('mongoose');
const { lockLibrary } = require('../../../utils/libraryGuard');
const { getFAWEString } = require('../../../FAWE_string');
const { assignmentIds, validateTagIds, touchTagIds, tagTransaction } = require('../../../utils/studioTags');
const { uploadBase64ImageToS3 } = require('../../../utils/S3');
const { contentHash, isHashDuplicate } = require('../../../utils/schematicHash');
const {
  parseCollectionIds, assertOwnedCollections, linkCollections,
  cleanupImage, duplicateResponse,
} = require('../../../utils/schematicWrites');
const { Schematic, User, resolveStudioContext } = require('./shared');
const { schematicDescription } = require('../../../utils/schematicDescription');
const { projectTarget, preflightProjectUpload, validateProjectUpload } = require('../../../utils/schematicProjects');

async function uploadSchematic(req, res) {
  let imageData;
  let schematicId;
  let writeAttempted = false;
  let committed = false;
  try {
    if (!req.file) return res.status(400).json({ message: 'Missing schematic file.' });
    const scoped = Object.hasOwn(req.body, 'project_id');
    const targetProject = scoped ? projectTarget(req.body.project_id, { multipart: true }) : null;
    if (scoped) await preflightProjectUpload(req, targetProject);
    const { ownerUser, studio } = await resolveStudioContext(req);
    if (!ownerUser || !studio) return res.status(404).json({ message: 'Studio context not found for current user.' });
    const { originalname, buffer } = req.file;
    const { schematicName, image, blurHash, blurHashWidth, blurHashHeight, collectionsList } = req.body;
    const tagIds = assignmentIds(req.body);
    const description = Object.hasOwn(req.body, 'description') ? schematicDescription(req.body.description) : '';
    await validateTagIds(studio._id, tagIds);
    if (!image) return res.status(400).json({ message: 'Schematic image is required.' });
    const collectionIds = parseCollectionIds(collectionsList);
    assertOwnedCollections(ownerUser, collectionIds);
    const hash = contentHash(buffer);
    if (await Schematic.exists({ studio_id: studio._id, content_hash: hash })) return duplicateResponse(res);

    const fawe = await getFAWEString(originalname, buffer, req, res);
    if (!fawe?.type || !fawe?.upload) throw new Error('Failed to extract FAWE string');
    imageData = await uploadBase64ImageToS3(image, { keyPrefix: `clients/${studio._id}/schematics/images/` });
    schematicId = new mongoose.Types.ObjectId();
    const values = {
      _id: schematicId,
      name: schematicName, description, studio_id: studio._id, content_hash: hash,
      project_id: targetProject,
      tag_ids: tagIds, original_file_name: originalname, file: buffer,
      fawe_string: `//schematic load ${fawe.type} url:${fawe.upload}`,
      image: { key: imageData.key, url: imageData.url },
      blur_hash: { hash: blurHash, width: blurHashWidth, height: blurHashHeight },
    };
    writeAttempted = true;
    const assignedTags = await tagTransaction(async session => {
      await lockLibrary(ownerUser._id, session);
      if (scoped) await validateProjectUpload(req, { ownerId: ownerUser._id, studioId: studio._id, target: targetProject }, session);
      await touchTagIds(studio._id, tagIds, session);
      const tags = await validateTagIds(studio._id, tagIds, session);
      await Schematic.create([values], { session });
      await User.updateOne({ _id: ownerUser._id }, { $addToSet: { schematics: schematicId } }, { session });
      return tags;
    });
    committed = true;

    const warnings = await linkCollections(schematicId, collectionIds, [], { ownerUser, studio });
    const names = new Map(assignedTags.map(tag => [String(tag._id), tag.name]));
    return res.status(201).json({ message: 'Schematic uploaded successfully.', schematic_id: schematicId,
      project_id: targetProject ? String(targetProject) : null, version: 0,
      description, tag_ids: tagIds.map(String), tags: tagIds.map(id => names.get(String(id))), warnings });
  } catch (error) {
    const definite = !error.commitUncertain && (!writeAttempted || error.definiteAbort || isHashDuplicate(error) || error instanceof mongoose.Error.ValidationError);
    if (!committed && definite) await cleanupImage(imageData?.key);
    else console.error('Schematic write outcome needs inspection', { schematicId, imageKey: imageData?.key, error: error.name });
    if (isHashDuplicate(error)) return duplicateResponse(res);
    return res.status(error.status || (error instanceof mongoose.Error.ValidationError ? 400 : 500)).json({
      message: error.status ? error.message : 'Could not complete upload. If the save outcome is uncertain, check the library before retrying.',
      ...(error.code && typeof error.code === 'string' ? { code: error.code } : {}),
      ...(error.invalidTagIds ? { invalidTagIds: error.invalidTagIds } : {}),
      ...(writeAttempted && !definite ? { code: 'SCHEMATIC_SAVE_UNCERTAIN', schematic_id: schematicId } : {}),
    });
  }
}

module.exports = uploadSchematic;
