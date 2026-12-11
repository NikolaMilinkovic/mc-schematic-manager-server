const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const { createHash, randomUUID } = require('node:crypto');
let faweHook, faweCalls = 0, imageCalls = 0, deletedImages = [];
for (const [name, exports] of [
  ['../FAWE_string', { async getFAWEString() { faweCalls++; if (faweHook) await faweHook(); return { type: 'schem', upload: 'test-upload' }; } }],
  ['../utils/S3', { async uploadBase64ImageToS3() { return { key: `new-image-${++imageCalls}`, url: 'https://example.test/image' }; },
    async deleteFromS3(key) { deletedImages.push(key); }, async generatePresignedGetUrl(key) { return `https://example.test/${key}`; } }],
]) { const key = require.resolve(name); require.cache[key] = { id: key, filename: key, loaded: true, exports }; }

const { parseSchematicListQuery } = require('../utils/schematicPersonalQueries');
const { prepareProjectStorage } = require('../scripts/project-storage');
const { prepareSchematicProjects, checkSchematicProjects } = require('../scripts/schematic-project-storage');
const { preparePersonalState } = require('../scripts/schematic-personal-state');
const { initializeProjectCatalog } = require('../utils/projectReadiness');
const { assignSchematics } = require('../utils/schematicProjects');
const User = require('../models/user');
const Schematic = require('../models/schematic');
const uri = process.env.SCHEMATIC_PROJECT_TEST_DB;
const integration = (name, work) => test(name, { skip: !uri, timeout: 30000 }, work);
const id = () => new mongoose.Types.ObjectId();
let db, server, endpoint, ownerId, studioId, memberId, projectA, projectB, emptyProject, foreignProject, assets, tagId, collectionId;
const app = express(); app.use(express.json()); app.use(require('../routes/api/authenticateUser'));
app.use('/schematics', require('../routers/schematics_router'));
app.use('/projects', require('../routers/projects_router'));
app.use('/platform', require('../routers/platform_router'));
app.use('/get-collection', require('../routes/api/collection/getCollection'));
app.use('/upload-schematic-to-collection', require('../routes/api/collection/uploadSchematicToCollection'));

before(async () => {
  if (!uri) return;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/schematic_project_scope_test(?:\?|$)/);
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false, serverSelectionTimeoutMS: 5000 });
  db = mongoose.connection.db;
  assert.equal((await db.admin().command({ hello: 1 })).setName, 'studioPlatformProjectsTest');
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  endpoint = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  if (!db) return;
  await db.dropDatabase();
  faweHook = undefined; faweCalls = 0; imageCalls = 0; deletedImages = [];
  ownerId = id(); studioId = id(); memberId = id(); tagId = id(); collectionId = id();
  projectA = id(); projectB = id(); emptyProject = id(); foreignProject = id(); assets = [id(), id(), id(), id()];
  await db.collection('users').insertOne({ _id: ownerId, role: 'owner', username: 'scope-owner', password: 'test', session_id: 'scope-owner',
    schematics: assets, collections: [collectionId], studio: { users: [memberId] }, collection_tree_revision: 0 });
  await db.collection('studios').insertOne({ _id: studioId, name: 'Scope studio', owner_user_id: ownerId });
  await db.collection('studiousers').insertOne({ _id: memberId, role: 'studio_user', username: 'scope-member', custom_id: 'scope-member', password: 'test',
    parent_user_id: ownerId, session_id: 'scope-member', permissions: { schematic: { get_schematic: true, edit_schematic: true }, project: {} } });
  await db.collection('tags').insertOne({ _id: tagId, studio_id: studioId, name: 'Stone', normalized_name: 'stone', reference_revision: 0 });
  await db.collection('collections').insertOne({ _id: collectionId, name: 'Legacy collection', tags: [], tag_ids: [], schematics: assets });
  await db.collection('schematics').insertMany(assets.map((_id, i) => ({
    _id, studio_id: studioId, name: `Asset ${i}`, description: '', tag_ids: [tagId], created_at: new Date(2026, 0, i + 1),
    last_updated: new Date('2026-01-01'), file: Buffer.from(`original-${i}`), content_hash: createHash('sha256').update(`original-${i}`).digest('hex'),
    original_file_name: `asset-${i}.schem`, fawe_string: '//schematic load schem url:fixture', image: { key: `original-${i}` },
    ...(i ? { __v: 0, project_id: [null, null, projectA, projectB][i] } : {}),
  })));
  await db.collection('schematics').createIndex({ studio_id: 1, content_hash: 1 }, { unique: true, name: 'studio_content_hash_unique' });
  await prepareProjectStorage(db, { offline: true });
  await db.collection('projects').insertMany([projectA, projectB, emptyProject, foreignProject].map((_id, i) => ({
    _id, studio_id: i === 3 ? id() : studioId, name: `Project ${i}`, description: '', revision: 0, deleted_at: null,
    created_at: new Date(), last_updated: new Date(), creator_kind: 'User', creator_id: ownerId, create_key: randomUUID(), create_fingerprint: 'a'.repeat(64),
  })));
  await prepareSchematicProjects(db, { offline: true });
  await preparePersonalState(db, { offline: true });
  await db.collection('schematicpersonalstates').insertMany(assets.map((schematic_id, i) => ({
    studio_id: studioId, actor_kind: 'User', actor_id: ownerId, schematic_id, is_favorite: true, favorited_at: new Date(),
    retrieval_count: i + 1, last_retrieved_at: new Date(), revision: 0,
  })));
  app.locals.projectCatalog = await initializeProjectCatalog(db, { PROJECT_CATALOG_ENABLED: 'true', PROJECT_SCHEMATICS_ENABLED: 'true' });
  app.locals.personalSchematics = { enabled: true, storageReady: true, apiReady: true };
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (db) { await db.dropDatabase(); await mongoose.disconnect(); }
});
async function call(path, method = 'GET', body, token = 'scope-owner') {
  const response = await fetch(endpoint + path, { method, headers: { authorization: token,
    ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, data: await response.json() };
}
async function upload(project, { path = '/schematics/upload', token = 'scope-owner', bytes = randomUUID(), includeProject = true } = {}) {
  const form = new FormData();
  form.set('schematicFile', new Blob([bytes]), 'new.schem'); form.set('schematicName', 'New upload');
  form.set('image', 'data:image/png;base64,eA=='); form.set('tag_ids', JSON.stringify([String(tagId)]));
  form.set('collectionsList', '[]'); if (includeProject) form.set('project_id', project === null ? 'null' : String(project));
  const response = await fetch(endpoint + path, { method: 'POST', headers: { authorization: token }, body: form });
  return { status: response.status, data: await response.json() };
}
const assignment = project_id => ({ project_id: project_id === null ? null : String(project_id), expectedVersion: 0 });

test('project query values reject injection and preserve explicit all/none/ID distinctions', () => {
  assert.deepEqual(parseSchematicListQuery({ project: 'all' }).projectFilter, {});
  assert.deepEqual(parseSchematicListQuery({ project: 'none' }).projectFilter, { project_id: null });
  const value = String(id()); assert.equal(String(parseSchematicListQuery({ project: value }).projectFilter.project_id), value);
  for (const project of ['', 'null', [], { $ne: null }, 'bad']) assert.throws(() => parseSchematicListQuery({ project }), { status: 400 });
});

integration('Library, Favorites and Frequently Used intersect project filters before paging/counts', async () => {
  for (const view of ['library', 'favorites', 'frequently-used']) {
    const root = `/schematics?view=${view}`;
    assert.equal((await call(root + '&project=all')).data.totalCount, 4);
    const independent = await call(root + '&project=none');
    assert.equal(independent.status, 200); assert.equal(independent.data.totalCount, 2);
    assert.ok(independent.data.schematics.every(row => row.project_id === null && row.__v === 0));
    const scoped = await call(root + `&project=${projectA}&pageSize=1`);
    assert.equal(scoped.status, 200); assert.equal(scoped.data.totalCount, 1);
    assert.equal(scoped.data.schematics[0]._id, String(assets[2]));
    assert.equal(scoped.data.schematics[0].project_id, String(projectA));
    assert.equal((await call(root + `&project=${projectA}&collections=${collectionId}&ids=${assets[3]}`)).data.totalCount, 0);
    assert.equal((await call(root + `&project=${projectA}&search=does-not-exist`)).data.totalCount, 0);
  }
  assert.equal(Object.hasOwn(await db.collection('schematics').findOne({ _id: assets[0] }), 'project_id'), false);
});

integration('project assignment preserves identity, file/timestamp, legacy memberships and personal state', async () => {
  const original = await db.collection('schematics').findOne({ _id: assets[0] });
  const personal = await db.collection('schematicpersonalstates').findOne({ schematic_id: assets[0] });
  const assigned = await call(`/schematics/${assets[0]}/project`, 'PUT', assignment(projectA));
  assert.equal(assigned.status, 200); assert.equal(assigned.data.schematics[0].version, 1);
  const moved = await db.collection('schematics').findOne({ _id: assets[0] });
  assert.equal(String(moved.project_id), String(projectA)); assert.deepEqual(moved.file, original.file); assert.deepEqual(moved.last_updated, original.last_updated);
  assert.deepEqual(await db.collection('schematicpersonalstates').findOne({ schematic_id: assets[0] }), personal);
  assert.deepEqual((await db.collection('collections').findOne({ _id: collectionId })).schematics, assets);
  assert.equal((await call(`/schematics/${assets[0]}`)).data.project_id, String(projectA));
  const file = await fetch(`${endpoint}/schematics/${assets[0]}/file`, { headers: { authorization: 'scope-owner' } });
  assert.equal(file.status, 200); assert.equal(Buffer.from(await file.arrayBuffer()).toString(), 'original-0');
  const legacy = await call(`/get-collection/${collectionId}`); assert.equal(legacy.status, 200); assert.equal(legacy.data.totalCount, 4);
  const unassigned = await call(`/schematics/${assets[0]}/project`, 'PUT', { project_id: null, expectedVersion: 1 });
  assert.equal(unassigned.status, 200); assert.equal(unassigned.data.schematics[0].project_id, null);
});

integration('batch assignment validates every version and rolls back the whole batch', async () => {
  const payload = { project_id: String(projectA), schematics: [{ id: String(assets[0]), expectedVersion: 0 }, { id: String(assets[1]), expectedVersion: 2 }] };
  assert.equal((await call('/schematics/projects', 'PUT', payload)).status, 409);
  assert.equal((await Schematic.findById(assets[0]).lean()).project_id, undefined);
  payload.schematics[1].expectedVersion = 0;
  const saved = await call('/schematics/projects', 'PUT', payload); assert.equal(saved.status, 200); assert.equal(saved.data.schematics.length, 2);
  assert.equal((await call('/schematics/projects', 'PUT', payload)).status, 409);
  payload.schematics = [{ id: String(assets[2]), expectedVersion: 0 }];
  const unchanged = await call('/schematics/projects', 'PUT', payload); assert.equal(unchanged.status, 200); assert.equal(unchanged.data.schematics[0].version, 0);
});

integration('concurrent moves commit one version, and assignment races cannot leave references to deleted projects', async () => {
  const path = `/schematics/${assets[0]}/project`;
  const results = await Promise.all([call(path, 'PUT', assignment(projectA)), call(path, 'PUT', assignment(projectB))]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const secondPath = `/schematics/${assets[1]}/project`;
  await Promise.all([call(secondPath, 'PUT', assignment(emptyProject)), call(`/projects/${emptyProject}`, 'DELETE', { expected_revision: 0 })]);
  const project = await db.collection('projects').findOne({ _id: emptyProject });
  const count = await Schematic.countDocuments({ project_id: emptyProject });
  assert.equal(Boolean(project.deleted_at) && count > 0, false);
});

integration('500-schematic assignment commits atomically and rejects oversized or repeated selections', async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ _id: id(), studio_id: studioId, project_id: null,
    name: `Batch ${i}`, __v: 0, file: Buffer.from(`batch-${i}`),
    content_hash: createHash('sha256').update(`batch-${i}`).digest('hex'), image: { key: `batch-${i}` }, tag_ids: [tagId] }));
  await db.collection('schematics').insertMany(rows);
  const payload = { project_id: String(projectB), schematics: rows.map(row => ({ id: String(row._id), expectedVersion: 0 })) };
  assert.equal((await call('/schematics/projects', 'PUT', { ...payload, schematics: [...payload.schematics, payload.schematics[0]] })).status, 400);
  assert.equal((await call('/schematics/projects', 'PUT', { ...payload, schematics: [payload.schematics[0], payload.schematics[0]] })).status, 400);
  const saved = await call('/schematics/projects', 'PUT', payload);
  assert.equal(saved.status, 200); assert.equal(saved.data.schematics.length, 500);
  assert.equal(await Schematic.countDocuments({ _id: { $in: rows.map(row => row._id) }, project_id: projectB, __v: 1 }), 500);
});

integration('foreign/missing/deleted projects and foreign assets cannot be used for scope or assignment', async () => {
  await db.collection('projects').updateOne({ _id: emptyProject }, { $set: { deleted_at: new Date() } });
  for (const project of [foreignProject, emptyProject, id()]) {
    assert.equal((await call(`/schematics?project=${project}`)).status, 404);
    assert.equal((await call(`/schematics/${assets[0]}/project`, 'PUT', assignment(project))).status, 404);
    assert.equal((await upload(project)).status, 404);
  }
  assert.equal(faweCalls, 0); assert.equal(imageCalls, 0);
  const foreignAsset = id(); await db.collection('schematics').insertOne({ _id: foreignAsset, studio_id: id() });
  const batch = { project_id: String(projectA), schematics: [{ id: String(assets[0]), expectedVersion: 0 }, { id: String(foreignAsset), expectedVersion: 0 }] };
  assert.equal((await call('/schematics/projects', 'PUT', batch)).status, 404);
  assert.equal((await Schematic.findById(assets[0]).lean()).project_id, undefined);
});

integration('new scope fails closed while omitted legacy queries and uploads remain usable', async () => {
  app.locals.projectCatalog = { enabled: true, storageReady: true, apiReady: true, schematicScopeReady: false };
  assert.equal((await call('/schematics?project=all')).status, 503);
  assert.equal((await call(`/schematics/${assets[0]}/project`, 'PUT', assignment(projectA))).status, 503);
  assert.equal((await upload(null)).status, 503);
  assert.equal((await call('/schematics')).data.totalCount, 4);
  assert.equal((await upload(null, { includeProject: false })).status, 201);
  const catalog = await call('/platform/capabilities'); assert.equal(catalog.data.features.projects, false); assert.equal(catalog.data.features.project_catalog, true);
});

integration('scoped uploads capture direct project ownership in both mounted upload paths', async () => {
  for (const path of ['/schematics/upload', '/upload-schematic-to-collection']) {
    const saved = await upload(projectA, { path }); assert.equal(saved.status, 201);
    const row = await Schematic.findById(saved.data.schematic_id).lean();
    assert.equal(String(row.project_id), String(projectA)); assert.equal(saved.data.project_id, String(projectA));
    assert.equal((await db.collection('collections').findOne({ _id: collectionId })).schematics.length, 4);
  }
  assert.equal((await call(`/schematics?project=${projectA}`)).data.totalCount, 3);
  assert.equal((await upload(null)).data.project_id, null);
});

integration('project deletion during external upload aborts attachment and cleans its thumbnail', async () => {
  let started, release;
  const entered = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  faweHook = async () => { started(); await gate; };
  const pending = upload(emptyProject);
  await entered;
  try { assert.equal((await call(`/projects/${emptyProject}`, 'DELETE', { expected_revision: 0 })).status, 200); }
  finally { release(); }
  const result = await pending; assert.equal(result.status, 404);
  assert.equal(await Schematic.countDocuments({ name: 'New upload' }), 0);
  assert.equal(deletedImages.length, 1);
});

integration('scoped reads/writes require current project and schematic permissions', async () => {
  assert.equal((await call(`/schematics?project=${projectA}`, 'GET', undefined, 'scope-member')).status, 403);
  assert.equal((await call(`/schematics/${assets[0]}/project`, 'PUT', assignment(projectA), 'scope-member')).status, 403);
  await db.collection('studiousers').updateOne({ _id: memberId }, { $set: { 'permissions.project': { read: true, edit: true } } });
  assert.equal((await call(`/schematics?project=${projectA}`, 'GET', undefined, 'scope-member')).status, 200);
  await db.collection('studiousers').updateOne({ _id: memberId }, { $set: { 'permissions.schematic.edit_schematic': false } });
  assert.equal((await upload(projectA, { token: 'scope-member' })).status, 403);
  assert.equal((await call(`/schematics/${assets[0]}/project`, 'PUT', assignment(projectA), 'scope-member')).status, 403);
  assert.equal(faweCalls, 0);
});

integration('upload commit rechecks revoked project permissions and bulk deletion clears direct project assets safely', async () => {
  await db.collection('studiousers').updateOne({ _id: memberId }, { $set: { 'permissions.project': { read: true, edit: true } } });
  let started, release;
  const entered = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  faweHook = async () => { started(); await gate; };
  const pending = upload(emptyProject, { token: 'scope-member' });
  await entered;
  try {
    const revoked = await call(`/projects/member-permissions/${memberId}`, 'PUT', {
      permissions: { read: true, edit: false, create: false, delete: false }, expected_revision: 0,
    });
    assert.equal(revoked.status, 200);
  } finally { release(); }
  assert.equal((await pending).status, 403);
  assert.equal(await Schematic.countDocuments({ name: 'New upload' }), 0);
  assert.equal((await call('/schematics/bulk-delete', 'POST', { schematicIds: [String(assets[2])] })).status, 200);
  assert.equal((await call(`/projects/${projectA}`, 'DELETE', { expected_revision: 0 })).status, 200);
  assert.equal((await db.collection('collections').findOne({ _id: collectionId })).schematics.length, 3);
});

integration('assignment revalidates permission/session after the owner guard', async () => {
  const actor = await User.findById(ownerId);
  await db.collection('users').updateOne({ _id: ownerId }, { $set: { session_id: 'revoked' } });
  const req = { user: actor, headers: { authorization: 'scope-owner' }, body: assignment(projectA), app };
  await assert.rejects(() => assignSchematics(req, String(assets[0])), { status: 401 });
});

integration('inactive studios cannot use new scoped queries, assignments or upload preflight', async () => {
  await db.collection('studios').updateOne({ _id: studioId }, { $set: { is_active: false } });
  for (const project of ['all', 'none', String(projectA)]) assert.equal((await call(`/schematics?project=${project}`)).status, 404);
  assert.equal((await call(`/schematics/${assets[0]}/project`, 'PUT', assignment(projectA))).status, 404);
  assert.equal((await upload(projectA)).status, 404);
  assert.equal(faweCalls, 0); assert.equal(imageCalls, 0);
});

integration('metadata/review edits cannot silently assign projects and versioned edits conflict after moves', async () => {
  const idValue = assets[0];
  const fields = { schematicName: 'Edited', description: '', tag_ids: [String(tagId)] };
  assert.equal((await call(`/schematics/${idValue}`, 'PATCH', { ...fields, project_id: String(projectA) })).status, 400);
  assert.equal((await call(`/schematics/${idValue}/project`, 'PUT', assignment(projectA))).status, 200);
  assert.equal((await call(`/schematics/${idValue}`, 'PATCH', { ...fields, expectedVersion: 0 })).status, 409);
  assert.equal((await call(`/schematics/${idValue}`, 'PATCH', { ...fields, expectedVersion: 1 })).status, 200);
  assert.equal(String((await Schematic.findById(idValue).lean()).project_id), String(projectA));
});

integration('index preparation preserves documents, requires offline mode and rejects weakened readiness', async () => {
  const original = await db.collection('schematics').findOne({ _id: assets[0] });
  await assert.rejects(() => prepareSchematicProjects(db), /offline/);
  await prepareSchematicProjects(db, { offline: true }); await checkSchematicProjects(db);
  assert.deepEqual(await db.collection('schematics').findOne({ _id: assets[0] }), original);
  await db.collection('schematics').dropIndex('schematic_studio_project_created');
  await assert.rejects(() => initializeProjectCatalog(db, { PROJECT_CATALOG_ENABLED: 'true', PROJECT_SCHEMATICS_ENABLED: 'true' }));
  await db.collection('schematics').createIndex({ studio_id: 1, project_id: 1, created_at: -1, _id: -1 }, { name: 'schematic_studio_project_created', unique: true });
  await assert.rejects(() => checkSchematicProjects(db), /incompatible/);
});
