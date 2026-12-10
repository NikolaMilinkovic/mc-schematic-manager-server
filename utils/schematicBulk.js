const {
  Schematic,
  User,
  Collection,
  resolveStudioContext,
} = require('../controllers/schematics/methods/shared');
const { tagTransaction } = require('./studioTags');
const { lockLibrary } = require('./libraryGuard');
const {
  objectId,
  editableCollection,
  membershipError,
} = require('./collectionMembership');
const { deleteFromS3 } = require('./S3');
const { deletePersonalForAssets } = require('./schematicPersonalCleanup');
const { personalTransaction } = require('./schematicPersonalState');

function schematicIds(values, limit = 500) {
  if (!Array.isArray(values) || !values.length || values.length > limit) {
    throw membershipError(400, `Select between 1 and ${limit} schematics.`, {
      code: 'BULK_ID_LIMIT',
    });
  }
  return [
    ...new Map(
      values.map((value) => {
        const id = objectId(value);
        return [String(id), id];
      }),
    ).values(),
  ];
}

function requirePermission(req, group, permission) {
  if (!req.user) throw membershipError(401, 'Authentication required.');
  if (!req.user.permissions?.[group]?.[permission]) {
    throw membershipError(403, 'You do not have permission for this action.', {
      code: 'FORBIDDEN',
    });
  }
}

async function studioContext(req) {
  const context = await resolveStudioContext(req);
  if (!context.ownerUser || !context.studio)
    throw membershipError(404, 'Studio not found.');
  return context;
}

async function libraryTransaction(req, group, permission, work) {
  requirePermission(req, group, permission);
  const context = await studioContext(req);
  return tagTransaction(async (session) => {
    const ownerUser = await lockLibrary(context.ownerUser._id, session);
    return work({ ...context, ownerUser }, session);
  });
}

async function availableSchematics(ids, studioId, session, fields = '_id') {
  const rows = await Schematic.find({ _id: { $in: ids }, studio_id: studioId })
    .select(fields)
    .session(session ?? null)
    .lean();
  const available = new Set(rows.map((row) => String(row._id)));
  const unavailableIds = ids.map(String).filter((id) => !available.has(id));
  if (unavailableIds.length) {
    throw membershipError(
      409,
      'Some selected schematics are unavailable. No changes were applied.',
      {
        code: 'SCHEMATICS_UNAVAILABLE',
        unavailableIds,
      },
    );
  }
  return rows;
}

function membershipUpdate(added, removed) {
  return [
    {
      $set: {
        schematics: {
          $setUnion: [
            { $setDifference: [{ $ifNull: ['$schematics', []] }, removed] },
            added,
          ],
        },
        last_updated: '$$NOW',
      },
    },
  ];
}

async function updateMembership(req, collectionId, added, removed) {
  return libraryTransaction(
    req,
    'collection',
    'edit_collection',
    async (context, session) => {
      const { collection } = await editableCollection(req, collectionId, {
        context,
        session,
      });
      if (added.length) {
        try {
          await availableSchematics(added, context.studio._id, session);
        } catch (error) {
          if (error.unavailableIds) {
            error.code = 'COLLECTION_ADDITIONS_UNAVAILABLE';
            error.invalidAddedSchematicIds = error.unavailableIds;
          }
          throw error;
        }
      }
      if (added.length || removed.length) {
        const result = await Collection.updateOne(
          { _id: collection._id },
          membershipUpdate(added, removed),
          { session },
        );
        if (!result.matchedCount)
          throw membershipError(404, 'Collection not found.');
      }
      return collection._id;
    },
  );
}

async function moveSchematics(req, ids, sourceId, destinationId) {
  const source = objectId(sourceId),
    destination = objectId(destinationId);
  if (String(source) === String(destination))
    throw membershipError(400, 'Choose a different destination collection.');
  return libraryTransaction(
    req,
    'collection',
    'edit_collection',
    async (context, session) => {
      const { collection } = await editableCollection(req, String(source), {
        context,
        session,
        includeMembers: true,
      });
      await editableCollection(req, String(destination), { context, session });
      await availableSchematics(ids, context.studio._id, session);
      const members = new Set((collection.schematics || []).map(String));
      if (ids.some((id) => !members.has(String(id)))) {
        throw membershipError(
          409,
          'Some schematics left the source collection. Review the selection.',
          { code: 'SOURCE_MEMBERSHIP_CONFLICT' },
        );
      }
      await Collection.updateOne(
        { _id: destination },
        membershipUpdate(ids, []),
        { session },
      );
      await Collection.updateOne({ _id: source }, membershipUpdate([], ids), {
        session,
      });
    },
  );
}

async function deleteSchematics(req, ids, options = {}) {
  const guarded = Object.hasOwn(options, 'expectedVersion');
  const review = guarded ? require('./schematicReview') : null;
  const version = guarded ? review.expectedVersion(options.expectedVersion) : undefined;
  if (guarded && ids.length !== 1) throw membershipError(400, 'Version guards require one schematic.');
  requirePermission(req, 'schematic', 'remove_schematic');
  const rows = await personalTransaction(
    req,
    async ({ actor, owner: ownerUser, studio }, session) => {
      requirePermission({ user: actor }, 'schematic', 'remove_schematic');
      const assets = await availableSchematics(
        ids,
        studio._id,
        session,
        '_id image.key __v',
      );
      if (guarded) review.assertVersion(assets[0], version);
      await User.updateOne(
        { _id: ownerUser._id },
        { $pull: { schematics: { $in: ids } } },
        { session },
      );
      await Collection.updateMany(
        { _id: { $in: ownerUser.collections || [] }, schematics: { $in: ids } },
        {
          $pull: { schematics: { $in: ids } },
          $set: { last_updated: new Date() },
        },
        { session },
      );
      await deletePersonalForAssets(studio._id, ids, session);
      await Schematic.deleteMany(
        { _id: { $in: ids }, studio_id: studio._id, ...(guarded ? review.versionFilter(version) : {}) },
        { session },
      );
      return assets;
    },
  );
  const warnings = [];
  for (const row of rows) {
    if (!row.image?.key) continue;
    try {
      await deleteFromS3(row.image.key);
    } catch (error) {
      console.error('Deleted schematic image needs cleanup', {
        schematicId: String(row._id),
        message: error.message,
      });
      warnings.push({ id: String(row._id), code: 'IMAGE_CLEANUP_FAILED' });
    }
  }
  return warnings;
}

function committed(ids, message, warnings = []) {
  return {
    outcome: 'committed',
    succeededIds: ids.map(String),
    failed: [],
    unknownIds: [],
    warnings,
    message,
  };
}

function bulkFailure(res, error, ids = []) {
  const unknown = Boolean(error.commitUncertain);
  const unavailable = new Set(error.unavailableIds || []);
  return res.status(unknown ? 503 : error.status || 500).json({
    outcome: unknown ? 'unknown' : 'rejected',
    succeededIds: [],
    failed: unknown
      ? []
      : ids.map((id) => ({
          id: String(id),
          code: unavailable.has(String(id))
            ? 'UNAVAILABLE'
            : unavailable.size
              ? 'BATCH_REJECTED'
              : error.code || 'BATCH_REJECTED',
        })),
    unknownIds: unknown ? ids.map(String) : [],
    warnings: [],
    message: unknown
      ? 'The result is uncertain. Reload and review before another action.'
      : error.status
        ? error.message
        : 'Could not complete the action. No changes were applied.',
    code: unknown ? 'BULK_OUTCOME_UNKNOWN' : error.code || 'BULK_REJECTED',
    ...(error.invalidAddedSchematicIds
      ? { invalidAddedSchematicIds: error.invalidAddedSchematicIds }
      : {}),
    ...(error.limits ? { limits: error.limits } : {}),
  });
}

module.exports = {
  schematicIds,
  requirePermission,
  studioContext,
  libraryTransaction,
  availableSchematics,
  membershipUpdate,
  updateMembership,
  moveSchematics,
  deleteSchematics,
  committed,
  bulkFailure,
};
