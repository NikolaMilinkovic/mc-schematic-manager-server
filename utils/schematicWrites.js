const mongoose = require('mongoose');
const Collection = require('../models/collection');
const { deleteFromS3 } = require('./S3');
const Schematic = require('../models/schematic');
const { tagTransaction } = require('./studioTags');
const { lockLibrary } = require('./libraryGuard');

function parseCollectionIds(raw) {
  let values = raw;
  if (typeof raw === 'string') {
    try { values = JSON.parse(raw); } catch { throw badRequest('Invalid collection list.'); }
  }
  if (values == null) return [];
  if (!Array.isArray(values)) throw badRequest('Invalid collection list.');
  const ids = values.map((item) => item?.collection_id);
  if (ids.some((id) => typeof id !== 'string' || !mongoose.isObjectIdOrHexString(id))) {
    throw badRequest('Invalid collection ID.');
  }
  return [...new Set(ids)];
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function assertOwnedCollections(owner, ...lists) {
  const owned = new Set((owner.collections || []).map(String));
  if (lists.flat().some((id) => !owned.has(String(id)))) {
    throw Object.assign(new Error('Collection not owned by this studio.'), { status: 403 });
  }
}

async function linkCollections(id, added, removed = [], context) {
  const warnings = [];
  for (const [ids, operator] of [[removed, '$pull'], [added, '$addToSet']]) {
    for (const collectionId of ids) {
      await retryLink(async () => {
        await tagTransaction(async session => {
          const owner = await lockLibrary(context.ownerUser._id, session);
          assertOwnedCollections(owner, [collectionId]);
          if (operator === '$addToSet' && !await Schematic.exists({ _id: id, studio_id: context.studio._id }).session(session)) {
            throw new Error('Schematic no longer exists.');
          }
          const result = await Collection.updateOne({ _id: collectionId }, { [operator]: { schematics: id }, $set: { last_updated: new Date() } }, { session });
          if (!result.matchedCount) throw new Error('Collection no longer exists.');
        });
      }, `Collection ${collectionId}`, warnings);
    }
  }
  return warnings;
}

async function retryLink(operation, label, warnings) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { await operation(); return; } catch (error) {
      if (attempt === 1 || error.commitUncertain) {
        console.error('Schematic membership update failed', { label, message: error.message });
        warnings.push(`${label}: link update failed.`);
      }
    }
  }
}

async function cleanupImage(key) {
  if (!key) return;
  try { await deleteFromS3(key); } catch (error) {
    console.error('Unused schematic image needs cleanup', { key, message: error.message });
  }
}

function duplicateResponse(res) {
  return res.status(400).json({ code: 'SCHEMATIC_DUPLICATE', message: 'This schematic already exists in this studio.' });
}

function conflictResponse(res) {
  return res.status(409).json({ code: 'SCHEMATIC_EDIT_CONFLICT', message: 'This schematic changed while saving. Reload it and try again.' });
}

module.exports = {
  parseCollectionIds, assertOwnedCollections, linkCollections, retryLink,
  cleanupImage, duplicateResponse, conflictResponse,
};
