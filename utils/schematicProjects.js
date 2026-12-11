const Project = require('../models/project');
const Schematic = require('../models/schematic');
const User = require('../models/user');
const StudioUser = require('../models/studioUser');
const Studio = require('../models/studio');
const { personalTransaction, personalReadTransaction } = require('./schematicPersonalState');
const { expectedVersion, assertVersion, versionFilter } = require('./schematicReview');
const { objectId } = require('./collectionMembership');
const { hasPlatformPermission, projectFilterQuery } = require('./platformContracts');
const { schematicProjectsAvailable } = require('./projectReadiness');

function scopeError(status, message, code = 'SCHEMATIC_PROJECT_REJECTED') {
  return Object.assign(new Error(message), { status, code });
}

function requireSchematicProjects(req) {
  if (!schematicProjectsAvailable(req.app?.locals.projectCatalog)) {
    throw scopeError(503, 'Schematic projects are unavailable.', 'SCHEMATIC_PROJECTS_UNAVAILABLE');
  }
}

function projectTarget(value, { multipart = false } = {}) {
  if (value === null || (multipart && value === 'null')) return null;
  return objectId(value);
}

function parseProjectFilter(value) {
  const filter = projectFilterQuery(value);
  return filter.project_id ? { project_id: objectId(filter.project_id) } : filter;
}

async function activeProject(context, projectId, session, action) {
  if (projectId === null || projectId === undefined) return;
  if (!hasPlatformPermission(context.actor, 'project', action)) throw scopeError(403, 'You do not have permission for this project action.');
  if (!await Project.exists({ _id: projectId, studio_id: context.studio._id, deleted_at: null }).session(session)) {
    throw scopeError(404, 'Project not found.');
  }
}

async function activeStudio(context, session) {
  if (!await Studio.exists({ _id: context.studio._id, owner_user_id: context.owner._id, is_active: { $ne: false } }).session(session)) {
    throw scopeError(404, 'Studio not found.');
  }
}

async function authorizeProjectQuery(req, parsed, context, session) {
  if (!parsed.projectFilter) return;
  requireSchematicProjects(req);
  await activeStudio(context, session);
  if (!context.actor.permissions?.schematic?.get_schematic) throw scopeError(403, 'You do not have permission to view schematics.');
  await activeProject(context, parsed.projectFilter.project_id, session, 'read');
}

function requireSchematicEdit(actor) {
  if (!actor.permissions?.schematic?.edit_schematic) throw scopeError(403, 'You do not have permission to edit schematics.');
}

async function preflightProjectUpload(req, target) {
  requireSchematicProjects(req);
  return personalReadTransaction(req, async (context, session) => {
    await activeStudio(context, session);
    requireSchematicEdit(context.actor);
    await activeProject(context, target, session, 'edit');
  });
}

// Caller holds the owner library guard. Recheck after external upload/thumbnail work.
async function validateProjectUpload(req, { ownerId, studioId, target }, session) {
  requireSchematicProjects(req);
  const kind = req.user?.constructor?.modelName;
  const Model = kind === 'User' ? User : kind === 'StudioUser' ? StudioUser : null;
  if (!Model || typeof req.headers?.authorization !== 'string') throw scopeError(401, 'Authentication required.');
  const actor = await Model.findOne({ _id: req.user._id, session_id: req.headers.authorization })
    .select('_id role parent_user_id permissions').session(session);
  if (!actor) throw scopeError(401, 'The current session is no longer valid.');
  const actorOwner = kind === 'User' ? actor._id : actor.parent_user_id;
  if (String(actorOwner) !== String(ownerId) ||
      !await Studio.exists({ _id: studioId, owner_user_id: ownerId, is_active: { $ne: false } }).session(session)) {
    throw scopeError(404, 'Studio not found.');
  }
  requireSchematicEdit(actor);
  await activeProject({ actor, studio: { _id: studioId } }, target, session, 'edit');
}

function assignmentInput(body, singleId) {
  const allowed = singleId ? ['project_id', 'expectedVersion'] : ['project_id', 'schematics'];
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !allowed.includes(key)) || !Object.hasOwn(body, 'project_id')) {
    throw scopeError(400, 'Specify the project destination and expected schematic versions.');
  }
  const target = projectTarget(body.project_id);
  const values = singleId ? [{ id: singleId, expectedVersion: body.expectedVersion }] : body.schematics;
  if (!Array.isArray(values) || !values.length || values.length > 500) throw scopeError(400, 'Assign between 1 and 500 schematics.');
  const items = values.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
        !Object.hasOwn(value, 'id') || !Object.hasOwn(value, 'expectedVersion')) throw scopeError(400, 'Each schematic requires an ID and expectedVersion.');
    return { id: objectId(value.id), version: expectedVersion(value.expectedVersion) };
  });
  if (new Set(items.map(item => String(item.id))).size !== items.length) throw scopeError(400, 'Schematic IDs must be unique.');
  return { target, items };
}

async function assignSchematics(req, singleId) {
  requireSchematicProjects(req);
  const { target, items } = assignmentInput(req.body, singleId);
  return personalTransaction(req, async (context, session) => {
    await activeStudio(context, session);
    requireSchematicEdit(context.actor);
    if (!hasPlatformPermission(context.actor, 'project', 'edit')) throw scopeError(403, 'You do not have permission to assign projects.');
    await activeProject(context, target, session, 'edit');
    const rows = await Schematic.find({ _id: { $in: items.map(item => item.id) }, studio_id: context.studio._id })
      .select('_id project_id __v').session(session).lean();
    if (rows.length !== items.length) throw scopeError(404, 'Some schematics are unavailable. No assignment was applied.');
    const byId = new Map(rows.map(row => [String(row._id), row]));
    for (const item of items) assertVersion(byId.get(String(item.id)), item.version);
    for (const source of new Set(rows.filter(row => row.project_id).map(row => String(row.project_id)))) {
      await activeProject(context, objectId(source), session, 'edit');
    }
    // New related-asset modules must add their scope/required-link guards here before activation.
    const assigned = [];
    const writes = [];
    for (const item of items) {
      const row = byId.get(String(item.id));
      const changed = String(row.project_id ?? '') !== String(target ?? '');
      if (changed) {
        writes.push({ updateOne: {
          filter: { _id: row._id, studio_id: context.studio._id, ...versionFilter(item.version) },
          update: { $set: { project_id: target }, $inc: { __v: 1 } },
        } });
      }
      assigned.push({ schematic_id: String(row._id), project_id: target ? String(target) : null, version: item.version + (changed ? 1 : 0) });
    }
    if (writes.length) {
      const result = await Schematic.bulkWrite(writes, { session, ordered: true });
      if (result.modifiedCount !== writes.length) throw scopeError(409, 'A schematic changed. Reload before assigning.', 'SCHEMATIC_EDIT_CONFLICT');
    }
    return { outcome: 'committed', schematics: assigned };
  });
}

function assignmentFailure(res, error) {
  const known = [400, 401, 403, 404, 409, 503].includes(error.status);
  return res.status(error.commitUncertain ? 503 : known ? error.status : 500).json({
    code: error.commitUncertain ? 'SCHEMATIC_PROJECT_SAVE_UNCERTAIN' : known ? error.code || 'SCHEMATIC_PROJECT_REJECTED' : 'SCHEMATIC_PROJECT_FAILED',
    message: error.commitUncertain ? 'Project assignment outcome is uncertain. Check schematic state before retrying.'
      : known ? error.message : 'Could not assign schematic projects.',
  });
}

module.exports = { parseProjectFilter, projectTarget, authorizeProjectQuery, preflightProjectUpload,
  validateProjectUpload, assignSchematics, assignmentFailure, requireSchematicProjects };
