const { randomBytes, createHash } = require('node:crypto');
const mongoose = require('mongoose');
const User = require('../models/user');
const StudioUser = require('../models/studioUser');
const Studio = require('../models/studio');
const Schematic = require('../models/schematic');
const PersonalState = require('../models/schematicPersonalState');
const Receipt = require('../models/schematicRetrievalReceipt');
const libraryGuard = require('./libraryGuard');
const { tagTransaction } = require('./studioTags');
const { objectId } = require('./collectionMembership');
const { deletePersonalForActor } = require('./schematicPersonalCleanup');

const RETRIEVAL_RECEIPT_HEADER = 'X-Schematic-Retrieval-Receipt';
const RECEIPT_LIFETIME_MS = 10 * 60 * 1000;
const RECEIPT_RETENTION_MS = 5 * 60 * 1000;
const digest = (value) => createHash('sha256').update(value).digest('hex');

function personalError(status, message, code = 'PERSONAL_OPERATION_REJECTED') {
  return Object.assign(new Error(message), { status, code });
}

function personalStorageReady(req) {
  const state = req.app?.locals.personalSchematics;
  return Boolean(state?.enabled && state.storageReady);
}

function requirePersonalStorage(req) {
  if (!personalStorageReady(req)) {
    throw personalError(503, 'Personal schematic features are unavailable.', 'PERSONAL_SCHEMATIC_STATE_UNAVAILABLE');
  }
}

function captureActor(req) {
  const kind = req.user?.constructor.modelName;
  const credential = req.headers?.authorization;
  if (!['User', 'StudioUser'].includes(kind) || typeof credential !== 'string' || !credential) {
    throw personalError(401, 'Authentication required.');
  }
  const ownerId = kind === 'User' ? req.user._id : req.user.parent_user_id;
  if (!mongoose.isObjectIdOrHexString(ownerId)) throw personalError(404, 'Studio not found.');
  return { kind, actorId: req.user._id, ownerId, credential };
}

async function personalTransaction(req, work, { readOnly = false } = {}) {
  const captured = captureActor(req);
  try {
    return await tagTransaction(async (session) => {
      const owner = readOnly
        ? await User.findById(captured.ownerId).select('_id collections').session(session).lean()
        : await libraryGuard.lockLibrary(captured.ownerId, session);
      if (!owner) throw personalError(404, 'Studio owner not found.');
      const Model = captured.kind === 'User' ? User : StudioUser;
      const actor = await Model.findOne({ _id: captured.actorId, session_id: captured.credential })
        .select('_id role parent_user_id permissions').session(session);
      if (!actor) throw personalError(401, 'The current session is no longer valid.');
      if (captured.kind === 'StudioUser' && String(actor.parent_user_id) !== String(owner._id)) {
        throw personalError(404, 'Studio not found.');
      }
      const studio = await Studio.findOne({ owner_user_id: owner._id }).select('_id').session(session).lean();
      if (!studio) throw personalError(404, 'Studio not found.');
      return work({ ...captured, actor, owner, studio }, session);
    });
  } catch (error) {
    if (error.code === 'TAG_TRANSACTION_BUSY') {
      error.code = 'PERSONAL_TRANSACTION_BUSY';
      error.message = 'The library is busy. Try again shortly.';
    }
    throw error;
  }
}

function personalReadTransaction(req, work) {
  return personalTransaction(req, work, { readOnly: true });
}

function identity(context, schematicId) {
  return {
    studio_id: context.studio._id, actor_kind: context.kind,
    actor_id: context.actorId, schematic_id: schematicId,
  };
}

async function requireAsset(context, schematicId, session, retrieval = false) {
  if (retrieval && !context.actor.permissions?.schematic?.get_schematic) {
    throw personalError(403, 'You do not have permission to retrieve schematics.');
  }
  if (!await Schematic.exists({ _id: schematicId, studio_id: context.studio._id }).session(session)) {
    throw personalError(404, 'Schematic not found.');
  }
}

function publicPersonalState(schematicId, row) {
  return {
    schematic_id: String(schematicId),
    is_favorite: row?.is_favorite ?? false,
    favorited_at: row?.favorited_at ?? null,
    retrieval_count: row?.retrieval_count ?? 0,
    last_retrieved_at: row?.last_retrieved_at ?? null,
    personal_revision: row?.revision ?? 0,
  };
}

function requireIncrement(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) {
    throw personalError(409, 'Personal state cannot be incremented safely.', 'PERSONAL_COUNTER_OVERFLOW');
  }
}

async function setFavorite(req, id, favorite) {
  requirePersonalStorage(req);
  const schematicId = objectId(id);
  if (typeof favorite !== 'boolean') throw personalError(400, 'favorite must be a boolean.');
  return personalTransaction(req, async (context, session) => {
    await requireAsset(context, schematicId, session);
    const filter = identity(context, schematicId);
    const current = await PersonalState.findOne(filter).session(session).lean();
    if ((current?.is_favorite ?? false) === favorite) return publicPersonalState(schematicId, current);
    requireIncrement(current?.revision ?? 0);
    const row = await PersonalState.findOneAndUpdate(filter, {
      $set: { is_favorite: favorite, ...(!favorite ? { favorited_at: null } : {}) },
      ...(favorite ? { $currentDate: { favorited_at: true } } : {}),
      $inc: { revision: 1 },
      $setOnInsert: { retrieval_count: 0, last_retrieved_at: null },
    }, { new: true, upsert: true, session, setDefaultsOnInsert: false }).lean();
    return publicPersonalState(schematicId, row);
  });
}

async function issueRetrievalReceipt(req, id) {
  requirePersonalStorage(req);
  const schematicId = objectId(id);
  const token = randomBytes(32).toString('base64url');
  await personalTransaction(req, async (context, session) => {
    await requireAsset(context, schematicId, session, true);
    const [clock] = await User.aggregate([
      { $match: { _id: context.owner._id } }, { $project: { _id: 0, now: '$$NOW' } },
    ]).session(session);
    const issuedAt = clock.now;
    await Receipt.create([{
      _id: digest(token), ...identity(context, schematicId), purpose: 'fawe-copy',
      credential_digest: digest(context.credential), issued_at: issuedAt,
      expires_at: new Date(issuedAt.getTime() + RECEIPT_LIFETIME_MS),
      purge_at: new Date(issuedAt.getTime() + RECEIPT_LIFETIME_MS + RECEIPT_RETENTION_MS),
      consumed_at: null,
    }], { session });
  });
  return token;
}

async function recordRetrieval(req, id, token) {
  requirePersonalStorage(req);
  const schematicId = objectId(id);
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      Buffer.from(token, 'base64url').toString('base64url') !== token) {
    throw personalError(400, 'Invalid retrieval receipt.');
  }
  return personalTransaction(req, async (context, session) => {
    await requireAsset(context, schematicId, session, true);
    const filter = identity(context, schematicId);
    const binding = { _id: digest(token), ...filter, purpose: 'fawe-copy', credential_digest: digest(context.credential) };
    const receipt = await Receipt.findOne(binding).session(session).lean();
    if (!receipt) throw personalError(404, 'Retrieval receipt is unavailable.');
    const valid = { ...binding, $expr: { $gt: ['$expires_at', '$$NOW'] } };
    const current = await PersonalState.findOne(filter).session(session).lean();
    if (receipt.consumed_at) {
      if (!await Receipt.exists(valid).session(session)) throw personalError(410, 'Retrieval receipt has expired.');
      return publicPersonalState(schematicId, current);
    }
    const consumed = await Receipt.findOneAndUpdate(
      { ...valid, consumed_at: null }, [{ $set: { consumed_at: '$$NOW' } }],
      { new: true, session },
    ).lean();
    if (!consumed) throw personalError(410, 'Retrieval receipt has expired.');
    requireIncrement(current?.retrieval_count ?? 0);
    requireIncrement(current?.revision ?? 0);
    const row = await PersonalState.findOneAndUpdate(filter, {
      $inc: { retrieval_count: 1, revision: 1 },
      $max: { last_retrieved_at: consumed.consumed_at },
      $setOnInsert: { is_favorite: false, favorited_at: null },
    }, { new: true, upsert: true, session, setDefaultsOnInsert: false }).lean();
    return publicPersonalState(schematicId, row);
  });
}

async function removeStudioMember(req, customId) {
  if (typeof customId !== 'string' || !customId) throw personalError(400, 'customId is required.');
  return personalTransaction(req, async (context, session) => {
    // Preserve the mounted endpoint's owner-only behavior and customId payload.
    if (context.kind !== 'User') throw personalError(403, 'Only the studio owner can remove members.');
    const owner = await User.findById(context.owner._id).select('studio.users').session(session).lean();
    const target = await StudioUser.findOne({
      _id: { $in: owner.studio?.users || [] }, parent_user_id: owner._id, custom_id: customId,
    }).select('_id').session(session).lean();
    if (!target) throw personalError(404, 'User not found.');
    await deletePersonalForActor(context.studio._id, 'StudioUser', target._id, session);
    await StudioUser.deleteOne({ _id: target._id, parent_user_id: owner._id }, { session });
    await User.updateOne({ _id: owner._id }, { $pull: { 'studio.users': target._id } }, { session });
  });
}

function personalFailure(res, error) {
  const uncertain = error.commitUncertain;
  return res.status(uncertain ? 503 : error.status || 500).json({
    code: uncertain ? 'PERSONAL_OUTCOME_UNKNOWN'
      : typeof error.code === 'string' ? error.code : 'PERSONAL_OPERATION_REJECTED',
    message: uncertain ? 'Save outcome is uncertain. Refresh personal state before another change.'
      : error.status ? error.message : 'Could not complete the personal operation.',
  });
}

module.exports = {
  RETRIEVAL_RECEIPT_HEADER, personalStorageReady, requirePersonalStorage,
  captureActor, personalTransaction, personalReadTransaction, publicPersonalState, personalFailure,
  setFavorite, issueRetrievalReceipt, recordRetrieval, removeStudioMember,
};
