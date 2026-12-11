const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const Project = require('../models/project');
const User = require('../models/user');
const StudioUser = require('../models/studioUser');
const Studio = require('../models/studio');
const { lockLibrary } = require('./libraryGuard');
const { tagTransaction } = require('./studioTags');
const { hasPlatformPermission } = require('./platformContracts');
const { projectInput, projectSearch, projectError } = require('./projectContracts');
const { escapeRegex } = require('../controllers/schematics/methods/shared');
const { projectCatalogAvailable } = require('./projectReadiness');

function failure(status, message, code = 'PROJECT_OPERATION_REJECTED') {
  return Object.assign(new Error(message), { status, code });
}

function projectId(raw) {
  if (typeof raw !== 'string' || !/^[a-f\d]{24}$/i.test(raw)) throw projectError('Invalid project or member ID.');
  return new mongoose.Types.ObjectId(raw);
}

function expectedRevision(body, fields = ['expected_revision']) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !fields.includes(key)) ||
      !Object.hasOwn(body, 'expected_revision') || !Number.isSafeInteger(body.expected_revision) || body.expected_revision < 0) {
    throw projectError('A nonnegative expected_revision integer is required.');
  }
  return body.expected_revision;
}

function publicProject(row) {
  return {
    _id: String(row._id), studio_id: String(row.studio_id), name: row.name,
    description: row.description, revision: row.revision,
    is_pinned: row.is_pinned === true,
    created_at: row.created_at, last_updated: row.last_updated,
  };
}

function incrementable(revision) {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
    throw failure(409, 'Project revision cannot be incremented safely.', 'PROJECT_REVISION_OVERFLOW');
  }
}

async function projectTransaction(req, action, work, { write = false } = {}) {
  const kind = req.user?.constructor?.modelName;
  const credential = req.headers?.authorization;
  if (!['User', 'StudioUser'].includes(kind) || typeof credential !== 'string' || !credential) {
    throw failure(401, 'Authentication required.');
  }
  if (!projectCatalogAvailable(req.app?.locals.projectCatalog)) {
    throw failure(503, 'Project catalog is unavailable.', 'PROJECT_CATALOG_UNAVAILABLE');
  }
  const actorId = req.user._id;
  const ownerId = kind === 'User' ? actorId : req.user.parent_user_id;
  if (!mongoose.isObjectIdOrHexString(ownerId)) throw failure(404, 'Studio not found.');
  try {
    return await tagTransaction(async session => {
      const owner = write ? await lockLibrary(ownerId, session)
        : await User.findById(ownerId).select('_id').session(session).lean();
      if (!owner) throw failure(404, 'Studio not found.');
      const Model = kind === 'User' ? User : StudioUser;
      const actor = await Model.findOne({ _id: actorId, session_id: credential })
        .select('_id role parent_user_id permissions').session(session);
      if (!actor) throw failure(401, 'The current session is no longer valid.');
      if (kind === 'StudioUser' && String(actor.parent_user_id) !== String(owner._id)) throw failure(404, 'Studio not found.');
      if (!hasPlatformPermission(actor, 'project', action)) throw failure(403, 'You do not have permission for this project action.');
      const studio = await Studio.findOne({ owner_user_id: owner._id, is_active: { $ne: false } })
        .select('_id').session(session).lean();
      if (!studio) throw failure(404, 'Studio not found.');
      return work({ kind, actorId, actor, owner, studio }, session);
    });
  } catch (error) {
    if (error.code === 'TAG_TRANSACTION_BUSY') throw failure(503, 'The library is busy. Try again shortly.', 'PROJECT_TRANSACTION_BUSY');
    throw error;
  }
}

async function listProjects(req) {
  const query = req.query || {};
  if (Object.keys(query).some(key => !['page', 'limit', 'search'].includes(key))) throw projectError('Unsupported project query.');
  function positive(raw, fallback, maximum) {
    if (raw === undefined) return fallback;
    if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > maximum) {
      throw projectError('Invalid project pagination.');
    }
    return Number(raw);
  }
  const page = positive(query.page, 1, 1000);
  const limit = positive(query.limit, 50, 100);
  const search = projectSearch(query.search);
  return projectTransaction(req, 'read', async ({ studio }, session) => {
    const filter = { studio_id: studio._id, deleted_at: null };
    if (search) {
      const text = { $regex: escapeRegex(search), $options: 'i' };
      filter.$or = [{ name: text }, { description: text }];
    }
    const total = await Project.countDocuments(filter).session(session);
    const rows = await Project.aggregate([
      { $match: filter },
      { $set: { is_pinned: { $ifNull: ['$is_pinned', false] } } },
      { $sort: { is_pinned: -1, created_at: -1, _id: -1 } },
      { $skip: (page - 1) * limit }, { $limit: limit },
    ]).session(session);
    return { projects: rows.map(publicProject), total, page, limit };
  });
}

async function getProject(req, id) {
  const _id = projectId(id);
  return projectTransaction(req, 'read', async ({ studio }, session) => {
    const row = await Project.findOne({ _id, studio_id: studio._id, deleted_at: null }).session(session).lean();
    if (!row) throw failure(404, 'Project not found.');
    return publicProject(row);
  });
}

async function createProject(req) {
  const fields = projectInput(req.body);
  const key = req.headers?.['idempotency-key'];
  if (typeof key !== 'string' || !/^[a-z\d_-]{16,128}$/i.test(key)) throw projectError('A 16–128 character Idempotency-Key is required.');
  const fingerprint = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
  const _id = new mongoose.Types.ObjectId();
  return projectTransaction(req, 'create', async ({ studio, kind, actorId }, session) => {
    const identity = { studio_id: studio._id, creator_kind: kind, creator_id: actorId, create_key: key };
    const existing = await Project.findOne(identity).select('+create_fingerprint').session(session).lean();
    if (existing) {
      if (existing.create_fingerprint !== fingerprint) throw failure(409, 'This creation key was used with different input.', 'PROJECT_CREATE_KEY_CONFLICT');
      if (existing.deleted_at) throw failure(410, 'The project created by this request has been deleted.', 'PROJECT_CREATE_DELETED');
      return { project: publicProject(existing), replayed: true };
    }
    const [row] = await Project.create([{ _id, ...identity, ...fields, create_fingerprint: fingerprint }], { session });
    return { project: publicProject(row), replayed: false };
  }, { write: true });
}

async function updateProject(req, id) {
  const _id = projectId(id);
  const { fields, expected_revision } = projectInput(req.body, { update: true });
  incrementable(expected_revision);
  return projectTransaction(req, 'edit', async ({ studio }, session) => {
    const row = await Project.findOne({ _id, studio_id: studio._id, deleted_at: null }).session(session).lean();
    if (!row) throw failure(404, 'Project not found.');
    if (row.revision !== expected_revision) throw failure(409, 'Project changed. Reload before saving.', 'PROJECT_REVISION_CONFLICT');
    const updated = await Project.findOneAndUpdate({ _id, studio_id: studio._id, revision: expected_revision, deleted_at: null }, {
      $set: fields, $inc: { revision: 1 },
    }, { new: true, runValidators: true, session }).lean();
    if (!updated) throw failure(409, 'Project changed. Reload before saving.', 'PROJECT_REVISION_CONFLICT');
    return publicProject(updated);
  }, { write: true });
}

async function deleteProject(req, id) {
  const _id = projectId(id);
  const revision = expectedRevision(req.body);
  incrementable(revision);
  return projectTransaction(req, 'delete', async ({ studio }, session) => {
    const row = await Project.findOne({ _id, studio_id: studio._id }).session(session).lean();
    if (!row) throw failure(404, 'Project not found.');
    if (row.deleted_at && row.revision === revision + 1) return { deleted: true, project_id: String(_id), revision: row.revision };
    if (row.deleted_at || row.revision !== revision) throw failure(409, 'Project changed. Reload before deleting.', 'PROJECT_REVISION_CONFLICT');
    // Future project-assignment/file/collection writers must take the same owner guard.
    for (const collection of ['schematics', 'modelentities', 'assetcollections', 'assetfiles']) {
      const filter = { studio_id: studio._id, project_id: _id };
      if (collection === 'assetfiles') filter.state = { $ne: 'deleted' };
      if (await mongoose.connection.db.collection(collection).findOne(filter, { session, projection: { _id: 1 } })) {
        throw failure(409, 'Move or remove project assets before deleting this project.', 'PROJECT_NOT_EMPTY');
      }
    }
    const result = await Project.updateOne({ _id, studio_id: studio._id, revision, deleted_at: null }, {
      $set: { deleted_at: new Date() }, $inc: { revision: 1 },
    }, { session });
    if (result.modifiedCount !== 1) throw failure(409, 'Project changed. Reload before deleting.', 'PROJECT_REVISION_CONFLICT');
    return { deleted: true, project_id: String(_id), revision: revision + 1 };
  }, { write: true });
}

async function setMemberProjectPermissions(req, id) {
  const _id = projectId(id);
  const revision = expectedRevision(req.body, ['expected_revision', 'permissions']);
  incrementable(revision);
  const permissions = req.body.permissions;
  const actions = ['read', 'create', 'edit', 'delete'];
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions) ||
      Object.keys(permissions).length !== actions.length ||
      actions.some(key => !Object.hasOwn(permissions, key) || typeof permissions[key] !== 'boolean')) {
    throw projectError('Explicit boolean read/create/edit/delete permissions are required.');
  }
  return projectTransaction(req, 'edit', async ({ kind, owner }, session) => {
    if (kind !== 'User') throw failure(403, 'Only the studio owner can grant project permissions.');
    const member = await StudioUser.findOne({ _id, parent_user_id: owner._id }).session(session).lean();
    if (!member) throw failure(404, 'Studio member not found.');
    if ((member.project_permission_revision ?? 0) !== revision) throw failure(409, 'Member permissions changed. Reload before saving.', 'PROJECT_PERMISSION_CONFLICT');
    const result = await StudioUser.updateOne({ _id, parent_user_id: owner._id,
      $or: [{ project_permission_revision: revision }, ...(revision === 0 ? [{ project_permission_revision: { $exists: false } }] : [])],
    }, { $set: { 'permissions.project': permissions }, $inc: { project_permission_revision: 1 } }, { session });
    if (result.modifiedCount !== 1) throw failure(409, 'Member permissions changed. Reload before saving.', 'PROJECT_PERMISSION_CONFLICT');
    return { member_id: String(_id), permissions, revision: revision + 1 };
  }, { write: true });
}

function projectFailure(res, error) {
  if (error.commitUncertain) return res.status(503).json({
    code: 'PROJECT_WRITE_UNCERTAIN', message: 'Project save outcome is uncertain. Check state; retry creation with the same Idempotency-Key.',
  });
  const known = [400, 401, 403, 404, 409, 410, 503].includes(error.status);
  return res.status(known ? error.status : 500).json({
    code: known ? error.code || 'PROJECT_OPERATION_REJECTED' : 'PROJECT_OPERATION_FAILED',
    message: known ? error.message : 'Could not complete the project operation.',
  });
}

module.exports = { listProjects, getProject, createProject, updateProject, deleteProject, setMemberProjectPermissions, projectFailure };
