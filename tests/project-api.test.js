const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const Project = require('../models/project');
const User = require('../models/user');
const StudioUser = require('../models/studioUser');
const { initializeProjectCatalog } = require('../utils/projectReadiness');
const { prepareProjectStorage } = require('../scripts/project-storage');
const service = require('../utils/projectService');
const { tagTransaction } = require('../utils/studioTags');
const { lockLibrary } = require('../utils/libraryGuard');
const uri = process.env.PROJECT_TEST_DB;
const integration = (name, work) => test(name, { skip: !uri, timeout: 25000 }, work);
const id = () => new mongoose.Types.ObjectId();
let db, server, endpoint, ownerId, studioId, memberId, foreignOwnerId, foreignStudioId;
const app = express();
app.use(express.json());
app.use(require('../routes/api/authenticateUser'));
app.use('/projects', require('../routers/projects_router'));
app.use('/platform', require('../routers/platform_router'));
app.use('/update-studio-users', require('../routes/api/updateStudioUsers'));

before(async () => {
  if (!uri) return;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/studio_project_test(?:\?|$)/,
    'PROJECT_TEST_DB must target a dedicated local studio_project_test database.');
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false, serverSelectionTimeoutMS: 5000 });
  db = mongoose.connection.db;
  const hello = await db.admin().command({ hello: 1 });
  assert.equal(hello.setName, 'studioPlatformProjectsTest', 'Use the isolated project-test replica set only.');
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  endpoint = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  if (!db) return;
  await db.dropDatabase();
  await prepareProjectStorage(db, { offline: true });
  app.locals.projectCatalog = await initializeProjectCatalog(db, { PROJECT_CATALOG_ENABLED: 'true' });
  ownerId = id(); studioId = id(); memberId = id(); foreignOwnerId = id(); foreignStudioId = id();
  await db.collection('users').insertMany([
    { _id: ownerId, role: 'owner', username: 'project-owner', password: 'test-hash', session_id: 'project-owner',
      studio: { users: [memberId] }, collections: [], schematics: [], collection_tree_revision: 0 },
    { _id: foreignOwnerId, role: 'owner', username: 'project-foreign', password: 'test-hash', session_id: 'project-foreign',
      studio: { users: [] }, collections: [], schematics: [], collection_tree_revision: 0 },
  ]);
  await db.collection('studios').insertMany([
    { _id: studioId, owner_user_id: ownerId, name: 'Project studio' },
    { _id: foreignStudioId, owner_user_id: foreignOwnerId, name: 'Foreign studio' },
  ]);
  await db.collection('studiousers').insertOne({ _id: memberId, username: 'project-member', password: 'test-hash',
    role: 'studio_user', custom_id: 'project-member', session_id: 'project-member', parent_user_id: ownerId,
    permissions: { schematic: { edit_schematic: true }, collection: {}, profile: {} } });
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (db) { await db.dropDatabase(); await mongoose.disconnect(); }
});

async function call(path, method = 'GET', body, token = 'project-owner', key = 'project-create-key-0001') {
  const response = await fetch(endpoint + path, { method,
    headers: { authorization: token, ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(key ? { 'idempotency-key': key } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, data: await response.json(), cache: response.headers.get('cache-control') };
}
async function create(name = 'Bone Kingdom', token = 'project-owner', key = randomUUID()) {
  return call('/projects', 'POST', { name }, token, key);
}
const grants = { read: true, create: false, edit: false, delete: false };
async function grant(permissions = grants, revision = 0) {
  return call(`/projects/member-permissions/${memberId}`, 'PUT', { permissions, expected_revision: revision });
}

test('catalog is off by default and rejects invalid activation flags without touching DB', async () => {
  assert.deepEqual(await initializeProjectCatalog({}, {}), { enabled: false, storageReady: false, apiReady: false, schematicScopeReady: false });
  await assert.rejects(() => initializeProjectCatalog({}, { PROJECT_CATALOG_ENABLED: 'yes' }));
  await assert.rejects(() => initializeProjectCatalog({}, { PROJECT_SCHEMATICS_ENABLED: 'true' }));
  await assert.rejects(() => initializeProjectCatalog({}, { PROJECT_SCHEMATICS_ENABLED: 'yes' }));
});

test('uncertain commit and unexpected server errors return safe recovery instructions', () => {
  const response = { status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
  service.projectFailure(response, Object.assign(new Error('private connection detail'), { commitUncertain: true }));
  assert.equal(response.statusCode, 503);
  assert.equal(response.data.code, 'PROJECT_WRITE_UNCERTAIN');
  assert.match(response.data.message, /same Idempotency-Key/);
  service.projectFailure(response, new Error('private connection detail'));
  assert.equal(response.statusCode, 500);
  assert.equal(JSON.stringify(response.data).includes('private connection detail'), false);
});

integration('authentication, unavailable catalog and capabilities remain separate from project assignment', async () => {
  assert.equal((await call('/projects', 'GET', undefined, '')).status, 401);
  app.locals.projectCatalog = { enabled: true, storageReady: false, apiReady: true };
  assert.equal((await call('/projects')).status, 503);
  const capabilities = await call('/platform/capabilities');
  assert.equal(capabilities.data.features.project_catalog, false);
  assert.equal(capabilities.data.features.projects, false);
  assert.equal(await Project.countDocuments(), 0);
});

integration('create is retry-safe, rejects changed input, validates metadata and hides internal fields', async () => {
  const first = await create(' Bone Kingdom ', 'project-owner', 'request-project-create-01');
  assert.equal(first.status, 201);
  assert.equal(first.data.project.name, 'Bone Kingdom');
  const replay = await create('Bone Kingdom', 'project-owner', 'request-project-create-01');
  assert.equal(replay.status, 201);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.project._id, first.data.project._id);
  assert.equal(await Project.countDocuments(), 1);
  assert.equal((await create('Other', 'project-owner', 'request-project-create-01')).status, 409);
  assert.equal((await call('/projects', 'POST', { name: 'Missing key' }, 'project-owner', null)).status, 400);
  assert.equal((await call('/projects', 'POST', { name: 'Injected', studio_id: String(foreignStudioId) })).status, 400);
  assert.equal(JSON.stringify(first.data).includes('create_fingerprint'), false);
  assert.match(first.cache, /no-store/);
});

integration('concurrent create retries produce one record and the same stable ID', async () => {
  const responses = await Promise.all([create('One', 'project-owner', 'concurrent-create-key-01'), create('One', 'project-owner', 'concurrent-create-key-01')]);
  assert.deepEqual(responses.map(value => value.status), [201, 201]);
  assert.equal(responses[0].data.project._id, responses[1].data.project._id);
  assert.equal(await Project.countDocuments(), 1);
});

integration('lists paginate only studio projects and direct foreign IDs disclose nothing', async () => {
  const local = await create('Local');
  await create('Second');
  const foreign = await create('Foreign', 'project-foreign');
  const listing = await call('/projects?limit=1&page=2');
  assert.equal(listing.status, 200);
  assert.equal(listing.data.total, 2);
  assert.equal(listing.data.projects.length, 1);
  assert.equal(listing.data.projects[0].studio_id, String(studioId));
  assert.equal((await call('/projects/' + local.data.project._id)).status, 200);
  assert.equal((await call('/projects/' + foreign.data.project._id)).status, 404);
  for (const query of ['limit=101', 'page=0', 'page=1001', 'studio_id=foreign', 'limit[$ne]=1']) {
    assert.equal((await call('/projects?' + query)).status, 400);
  }
});

integration('updates preserve omitted fields, conflict on stale revisions and cannot change ownership', async () => {
  const created = await call('/projects', 'POST', { name: 'A', description: 'Preserve' });
  const path = '/projects/' + created.data.project._id;
  const updated = await call(path, 'PATCH', { name: 'B', expected_revision: 0 });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.revision, 1);
  assert.equal(updated.data.description, 'Preserve');
  assert.equal((await call(path, 'PATCH', { name: 'C', expected_revision: 0 })).status, 409);
  assert.equal((await call(path, 'PATCH', { studio_id: String(foreignStudioId), expected_revision: 1 })).status, 400);
  assert.equal((await call(path, 'PATCH', { name: 'C', expected_revision: Number.MAX_SAFE_INTEGER })).status, 409);
});

integration('pins persist, sort before pagination, normalize legacy fields and require edit access', async () => {
  const first = (await create('Old')).data.project;
  const legacy = (await create('Legacy')).data.project;
  const recent = (await create('Recent')).data.project;
  await db.collection('projects').updateOne({ _id: new mongoose.Types.ObjectId(legacy._id) }, { $unset: { is_pinned: '' } });
  const path = '/projects/' + first._id;
  const pinned = await call(path, 'PATCH', { is_pinned: true, expected_revision: 0 });
  assert.equal(pinned.status, 200);
  assert.equal(pinned.data.is_pinned, true);
  assert.equal(pinned.data.revision, 1);
  assert.equal((await call(path)).data.is_pinned, true);
  assert.equal((await call('/projects?limit=1')).data.projects[0]._id, first._id);
  const rows = (await call('/projects')).data.projects;
  assert.deepEqual(rows.map(row => row._id), [first._id, recent._id, legacy._id]);
  assert.equal(rows[2].is_pinned, false);
  assert.equal((await call(path, 'PATCH', { is_pinned: false, expected_revision: 0 })).status, 409);
  assert.equal((await call(path, 'PATCH', { is_pinned: 'false', expected_revision: 1 })).status, 400);
  assert.equal((await call(path, 'PATCH', { is_pinned: false, expected_revision: 1 }, 'project-foreign')).status, 404);
  await grant();
  assert.equal((await call(path, 'PATCH', { is_pinned: false, expected_revision: 1 }, 'project-member')).status, 403);
  await grant({ ...grants, edit: true }, 1);
  assert.equal((await call(path, 'PATCH', { is_pinned: false, expected_revision: 1 }, 'project-member')).status, 200);
  assert.equal((await call('/projects')).data.projects.at(-1)._id, first._id);
});

integration('project search is literal, studio-scoped, paginated and excludes deleted matches', async () => {
  await create('Foreign Dragon', 'project-foreign');
  const first = (await create('Dragon [A].*')).data.project;
  await create('DRAGON House');
  await call('/projects', 'POST', { name: 'Creature', description: 'dragon concept' }, 'project-owner', randomUUID());
  const literal = await call('/projects?search='+encodeURIComponent('[A].*'));
  assert.equal(literal.data.total, 1);
  assert.equal(literal.data.projects[0]._id, first._id);
  const results = await call('/projects?search=dragon&limit=1&page=2');
  assert.equal(results.status, 200);
  assert.equal(results.data.total, 3);
  assert.equal(results.data.projects.length, 1);
  assert.equal(results.data.projects[0].studio_id, String(studioId));
  await call('/projects/'+first._id, 'DELETE', { expected_revision: 0 });
  assert.equal((await call('/projects?search=dragon')).data.total, 2);
  assert.equal((await call('/projects?search='+encodeURIComponent('[A].*'))).data.total, 0);
  for (const query of ['search[$ne]=x', 'search=x&search=y', 'search='+('x'.repeat(121)), 'search=x%0A']) {
    assert.equal((await call('/projects?'+query)).status, 400);
  }
});

integration('concurrent pin and metadata edits cannot silently overwrite one another', async () => {
  const row = (await create()).data.project;
  const results = await Promise.all([
    call('/projects/'+row._id, 'PATCH', { is_pinned: true, expected_revision: 0 }),
    call('/projects/'+row._id, 'PATCH', { name: 'Changed', expected_revision: 0 }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal((await call('/projects/'+row._id)).data.revision, 1);
});

integration('two concurrent edits commit only one version', async () => {
  const created = await create(); const path = '/projects/' + created.data.project._id;
  const results = await Promise.all([call(path, 'PATCH', { name: 'First', expected_revision: 0 }), call(path, 'PATCH', { name: 'Second', expected_revision: 0 })]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal((await call(path)).data.revision, 1);
});

integration('deleting empty projects is guarded, replayable and cannot resurrect through create retry', async () => {
  const created = await create('A', 'project-owner', 'deleted-create-key-001'); const path = '/projects/' + created.data.project._id;
  assert.equal((await call(path, 'DELETE', { expected_revision: 1 })).status, 409);
  assert.equal((await call(path, 'DELETE', { expected_revision: 0 })).status, 200);
  assert.equal((await call(path, 'DELETE', { expected_revision: 0 })).status, 200);
  assert.equal((await call(path)).status, 404);
  assert.equal((await call('/projects')).data.total, 0);
  assert.equal((await create('A', 'project-owner', 'deleted-create-key-001')).status, 410);
  assert.equal(await Project.countDocuments(), 1);
});

integration('project contents block deletion; legacy studio-wide collections do not imply ownership', async () => {
  const created = await create(); const projectId = new mongoose.Types.ObjectId(created.data.project._id);
  const path = '/projects/' + projectId;
  await db.collection('collections').insertOne({ name: 'Legacy', schematics: [] });
  for (const collection of ['schematics', 'modelentities', 'assetcollections', 'assetfiles']) {
    await db.collection(collection).insertOne({ project_id: projectId, studio_id: studioId });
    const result = await call(path, 'DELETE', { expected_revision: 0 });
    assert.equal(result.status, 409, collection);
    assert.equal(result.data.code, 'PROJECT_NOT_EMPTY');
    await db.collection(collection).deleteMany({ project_id: projectId });
  }
  assert.equal((await call(path, 'DELETE', { expected_revision: 0 })).status, 200);
});

integration('shared owner guard prevents assignment racing deletion from leaving dangling assets', async () => {
  const created = await create(); const projectId = new mongoose.Types.ObjectId(created.data.project._id);
  const actor = await User.findById(ownerId);
  const req = { user: actor, headers: { authorization: 'project-owner' }, body: { expected_revision: 0 }, app };
  const result = await Promise.allSettled([
    service.deleteProject(req, String(projectId)),
    tagTransaction(async session => {
      await lockLibrary(ownerId, session);
      if (!await Project.exists({ _id: projectId, studio_id: studioId, deleted_at: null }).session(session)) return false;
      await db.collection('schematics').insertOne({ studio_id: studioId, project_id: projectId }, { session });
      return true;
    }),
  ]);
  assert.equal(result[1].status, 'fulfilled');
  const project = await Project.findById(projectId).lean();
  const assets = await db.collection('schematics').countDocuments({ project_id: projectId });
  assert.equal(Boolean(project.deleted_at) && assets > 0, false);
  if (assets) assert.equal(result[0].reason.code, 'PROJECT_NOT_EMPTY');
});

integration('managed members default to denied and owner-granted read does not grant writes', async () => {
  assert.equal((await call('/projects', 'GET', undefined, 'project-member')).status, 403);
  assert.equal((await create('Member', 'project-member')).status, 403);
  const result = await grant(); assert.equal(result.status, 200); assert.equal(result.data.revision, 1);
  assert.equal((await call('/projects', 'GET', undefined, 'project-member')).status, 200);
  assert.equal((await create('Member', 'project-member')).status, 403);
  assert.equal((await grant(grants, 0)).status, 409);
});

integration('members cannot grant permissions, and foreign members or unknown fields are rejected', async () => {
  await grant({ read: true, create: true, edit: true, delete: true });
  assert.equal((await call(`/projects/member-permissions/${memberId}`, 'PUT', { permissions: grants, expected_revision: 1 }, 'project-member')).status, 403);
  const foreignMember = id();
  await db.collection('studiousers').insertOne({ _id: foreignMember, parent_user_id: foreignOwnerId });
  assert.equal((await call(`/projects/member-permissions/${foreignMember}`, 'PUT', { permissions: grants, expected_revision: 0 })).status, 404);
  assert.equal((await grant({ ...grants, admin: true }, 1)).status, 400);
  assert.equal((await grant({ ...grants, read: 'true' }, 1)).status, 400);
});

integration('legacy managed-user edits preserve project grants and their permission revision', async () => {
  await grant();
  const response = await call('/update-studio-users', 'POST', [{ custom_id: 'project-member', username: 'renamed-member', password: 'test-hash',
    permissions: { schematic: { edit_schematic: false }, collection: {}, profile: {} },
  }]);
  assert.equal(response.status, 200);
  const row = await db.collection('studiousers').findOne({ _id: memberId });
  assert.deepEqual(row.permissions.project, grants);
  assert.equal(row.project_permission_revision, 1);
});

integration('transaction rechecks revoked sessions and permissions even with a stale authenticated object', async () => {
  await grant();
  const member = await StudioUser.findById(memberId);
  await db.collection('studiousers').updateOne({ _id: memberId }, { $set: { 'permissions.project.read': false } });
  const req = { user: member, headers: { authorization: 'project-member' }, query: {}, app };
  await assert.rejects(() => service.listProjects(req), { status: 403 });
  await db.collection('studiousers').updateOne({ _id: memberId }, { $set: { session_id: 'revoked' } });
  await assert.rejects(() => service.listProjects(req), { status: 401 });
});
