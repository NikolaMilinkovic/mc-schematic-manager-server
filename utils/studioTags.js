const mongoose = require('mongoose');
const Tag = require('../models/tag');

const TAG_MIGRATION = 'studio-tags-v1';
const TAG_INDEX = 'studio_tag_name_unique';
const TAG_REFERENCE_INDEX = 'tag_references';
const STARTER_TAGS = [
  'Building',
  'House',
  'Castle',
  'Tower',
  'Bridge',
  'Tree',
  'Bush',
  'Rock',
  'Terrain',
  'Decoration',
  'Furniture',
  'Interior',
  'Exterior',
  'Vehicle',
  'Ship',
  'Organic',
  'Statue',
  'Medieval',
  'Fantasy',
  'Modern',
  'Sci-fi',
  'Forest',
  'Desert',
  'Snow',
  'Tropical',
  'Pirate',
  'Halloween',
  'Christmas',
];

function tagError(status, message, code, details = {}) {
  return Object.assign(new Error(message), { status, code, ...details });
}

function tagName(value) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.trim().length > 80 ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw tagError(
      400,
      'Tag names must contain 1–80 characters without control characters.',
      'TAG_NAME_INVALID',
    );
  }
  const name = value.trim();
  return { name, normalized_name: name.toLowerCase() };
}

function tagId(value) {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) {
    throw tagError(400, 'Invalid tag ID.', 'TAG_ID_INVALID');
  }
  return new mongoose.Types.ObjectId(value);
}

function parseTagIds(value, { allowEmpty = false } = {}) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw tagError(400, 'Tag IDs must be a JSON array.', 'TAG_IDS_INVALID');
    }
  }
  if (!Array.isArray(value) || value.length > 100) {
    throw tagError(400, 'Select at most 100 tags.', 'TAG_IDS_INVALID');
  }
  const ids = [
    ...new Map(
      value.map((value) => {
        const id = tagId(value);
        return [String(id), id];
      }),
    ).values(),
  ].sort((a, b) => String(a).localeCompare(String(b)));
  if (!allowEmpty && !ids.length)
    throw tagError(400, 'Select at least one tag.', 'TAG_REQUIRED');
  return ids;
}

function assignmentIds(body, options) {
  if (
    !body ||
    !Object.hasOwn(body, 'tag_ids') ||
    Object.hasOwn(body, 'tags') ||
    Object.hasOwn(body, 'collection_tags')
  ) {
    throw tagError(
      409,
      'Reload this page before saving tags.',
      'TAG_PAYLOAD_OUTDATED',
    );
  }
  return parseTagIds(body.tag_ids, options);
}

async function validateTagIds(studioId, ids, session) {
  const tags = await Tag.find({ studio_id: studioId, _id: { $in: ids } })
    .select('_id name')
    .session(session || null)
    .lean();
  const available = new Set(tags.map((tag) => String(tag._id)));
  const invalidTagIds = ids.map(String).filter((id) => !available.has(id));
  if (invalidTagIds.length) {
    throw tagError(
      409,
      'Some selected tags are no longer available. Review your selections.',
      'TAG_SELECTION_UNAVAILABLE',
      { invalidTagIds },
    );
  }
  return tags;
}

async function touchTagIds(studioId, ids, session) {
  for (const id of ids) {
    const result = await Tag.updateOne(
      { _id: id, studio_id: studioId },
      { $inc: { reference_revision: 1 } },
      { session, timestamps: false },
    );
    if (!result.matchedCount) {
      throw tagError(
        409,
        'Some selected tags are no longer available. Review your selections.',
        'TAG_SELECTION_UNAVAILABLE',
        { invalidTagIds: [String(id)] },
      );
    }
  }
}

// The driver's transaction helper may retry the callback. External effects and
// success flags belong outside it. A failed commit can have an unknown outcome.
async function tagTransaction(work) {
  const session = await mongoose.startSession();
  const deadline = Date.now() + 15000;
  let callbackFinished = false;
  let callbackError;
  try {
    return await session.withTransaction(
      async () => {
        callbackFinished = false;
        callbackError = undefined;
        try {
          if (Date.now() >= deadline)
            throw tagError(
              503,
              'Tags are busy. Try saving again shortly.',
              'TAG_TRANSACTION_BUSY',
            );
          const result = await work(session);
          callbackFinished = true;
          return result;
        } catch (error) {
          callbackError = error;
          throw error;
        }
      },
      {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority', wtimeout: 5000 },
        readPreference: 'primary',
        maxCommitTimeMS: 5000,
      },
    );
  } catch (error) {
    error.commitUncertain = Boolean(
      error.hasErrorLabel?.('UnknownTransactionCommitResult') ||
        (callbackFinished && error !== callbackError),
    );
    error.definiteAbort = !error.commitUncertain;
    throw error;
  } finally {
    try {
      await session.endSession();
    } catch (error) {
      console.error('Tag session cleanup failed.', error.name);
    }
  }
}

function publicTag(tag) {
  return { _id: tag._id, name: tag.name, version: tag.__v ?? 0 };
}

async function resolveAssetTags(assets, studioId, session) {
  const ids = new Map();
  for (const asset of assets) {
    if (!Array.isArray(asset.tag_ids))
      throw tagError(
        503,
        'Tag data needs migration before this library can be opened.',
        'TAG_DATA_NOT_READY',
      );
    for (const id of asset.tag_ids) ids.set(String(id), id);
  }
  const tags = await Tag.find({
    studio_id: studioId,
    _id: { $in: [...ids.values()] },
  })
    .select('_id name')
    .session(session ?? null)
    .lean();
  const names = new Map(tags.map((tag) => [String(tag._id), tag.name]));
  return assets.map((asset) => {
    const tag_ids = asset.tag_ids.map(String);
    if (tag_ids.some((id) => !names.has(id)))
      throw tagError(
        503,
        'A library tag reference needs repair.',
        'TAG_REFERENCE_INVALID',
      );
    return { ...asset, tag_ids, tags: tag_ids.map((id) => names.get(id)) };
  });
}

function escapeTagSearch(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function tagSearchCondition(studioId, search, session) {
  const tags = await Tag.find({
    studio_id: studioId,
    name: { $regex: escapeTagSearch(search), $options: 'i' },
  })
    .select('_id')
    .session(session ?? null)
    .lean();
  return {
    $or: [
      { name: { $regex: escapeTagSearch(search), $options: 'i' } },
      { tag_ids: { $in: tags.map((tag) => tag._id) } },
    ],
  };
}

async function tagFilterIds(studioId, query, session) {
  if (query.tag_ids !== undefined && query.tags !== undefined)
    throw tagError(
      400,
      'Use only one tag filter format.',
      'TAG_FILTER_INVALID',
    );
  if (query.tag_ids !== undefined) {
    if (typeof query.tag_ids !== 'string' || !query.tag_ids.trim())
      throw tagError(400, 'Invalid tag filter.', 'TAG_FILTER_INVALID');
    return parseTagIds(query.tag_ids.split(','), { allowEmpty: false });
  }
  if (query.tags !== undefined) {
    if (typeof query.tags !== 'string')
      throw tagError(400, 'Invalid tag filter.', 'TAG_FILTER_INVALID');
    const names = query.tags
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean);
    if (!names.length) return undefined;
    const tags = await Tag.find({
      studio_id: studioId,
      normalized_name: { $in: names },
    })
      .select('_id')
      .session(session ?? null)
      .lean();
    return tags.map((tag) => tag._id);
  }
  return undefined;
}

function tagFailure(
  res,
  error,
  fallback = 'Could not save tags. Please try again.',
) {
  const duplicate = error.code === 11000;
  return res.status(duplicate ? 409 : error.status || 500).json({
    message: duplicate
      ? 'A tag with this name already exists.'
      : error.status
        ? error.message
        : fallback,
    ...(duplicate
      ? { code: 'TAG_NAME_EXISTS' }
      : error.code && typeof error.code === 'string'
        ? { code: error.code }
        : {}),
    ...(error.invalidTagIds ? { invalidTagIds: error.invalidTagIds } : {}),
    ...(error.commitUncertain
      ? {
          code: 'TAG_SAVE_UNCERTAIN',
          message:
            'Save outcome is uncertain. Refresh the library before retrying.',
        }
      : {}),
  });
}

async function seedStudioTags(studioId, session) {
  await Tag.insertMany(
    STARTER_TAGS.map((name) => ({ studio_id: studioId, ...tagName(name) })),
    { session },
  );
}

async function assertTagIndexes(db) {
  for (const [name, indexName, expected, unique] of [
    ['tags', TAG_INDEX, { studio_id: 1, normalized_name: 1 }, true],
    ['schematics', TAG_REFERENCE_INDEX, { tag_ids: 1 }, false],
    ['collections', TAG_REFERENCE_INDEX, { tag_ids: 1 }, false],
  ]) {
    const index = (await db.collection(name).listIndexes().toArray()).find(
      (index) => index.name === indexName,
    );
    if (
      !index ||
      JSON.stringify(index.key) !== JSON.stringify(expected) ||
      Boolean(index.unique) !== unique ||
      index.sparse ||
      index.partialFilterExpression ||
      (index.collation && index.collation.locale !== 'simple')
    ) {
      throw new Error('Required studio tag index is missing or incompatible.');
    }
  }
}

async function assertTransactionSupport(db) {
  const hello = await db.admin().command({ hello: 1 });
  if (
    hello.logicalSessionTimeoutMinutes == null ||
    (!hello.setName && hello.msg !== 'isdbgrid')
  ) {
    throw new Error(
      'Studio tags require a transaction-capable replica set or sharded cluster.',
    );
  }
}

async function assertTagsReady(db) {
  const migration = await db
    .collection('app_migrations')
    .findOne({ _id: TAG_MIGRATION });
  if (!migration?.complete)
    throw new Error(
      'Studio tag migration is not finalized. See docs/studio-tags.md.',
    );
  await assertTagIndexes(db);
  await assertTransactionSupport(db);
}

module.exports = {
  Tag,
  TAG_MIGRATION,
  TAG_INDEX,
  TAG_REFERENCE_INDEX,
  STARTER_TAGS,
  tagError,
  tagName,
  tagId,
  parseTagIds,
  assignmentIds,
  validateTagIds,
  touchTagIds,
  tagTransaction,
  publicTag,
  resolveAssetTags,
  tagSearchCondition,
  tagFilterIds,
  tagFailure,
  seedStudioTags,
  assertTagsReady,
  assertTagIndexes,
  assertTransactionSupport,
};
