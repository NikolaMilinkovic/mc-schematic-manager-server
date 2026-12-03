const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
let removedImages = [];
const cloudinary = require.resolve('../services/cloudinary');
require.cache[cloudinary] = { id: cloudinary, filename: cloudinary, loaded: true, exports: {
  uploadToCloudinary: async () => ({ publicId: 'test-cover', url: 'https://example.test/cover' }),
  removeFromCloudinary: async key => { removedImages.push(key); },
} };
const { validateHierarchy, validatePlacement, moveInput, MAX_COLLECTION_DEPTH } = require('../utils/collectionHierarchy');
const uri = process.env.HIERARCHY_TEST_DB;
const integration = uri ? test : test.skip;
const id = () => new mongoose.Types.ObjectId();
const permissions = { collection: { add_collection: true, edit_collection: true, remove_collection: true } };
let db, server, endpoint, owner, member, rootId, childId, otherId, foreignId, schematicId;
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  const actor = req.headers['x-test-actor'];
  req.user = actor === 'none' ? undefined : actor === 'member' ? member
    : actor === 'denied' ? { ...member, permissions: { collection: {} } } : owner;
  next();
});
app.use('/collections', require('../routers/collections_router'));
app.use('/add-new-collection', require('../routes/api/collection/createCollection'));
app.use('/remove-collection', require('../routes/api/collection/removeCollection'));

test('legacy roots, missing parents, cycles and subtree depth are validated', () => {
  assert.doesNotThrow(() => validateHierarchy([{ _id: 'a' }, { _id: 'b', parent_id: null }]));
  assert.throws(() => validateHierarchy([{ _id: 'a', parent_id: 'missing' }]), { code: 'COLLECTION_PARENT_UNAVAILABLE' });
  assert.throws(() => validateHierarchy([{ _id: 'a', parent_id: 'a' }]), { code: 'COLLECTION_CYCLE' });
  const nodes = [{ _id: 'a' }, { _id: 'b', parent_id: 'a' }, { _id: 'c', parent_id: 'b' }];
  assert.throws(() => validatePlacement(nodes, 'a', 'c'), { code: 'COLLECTION_CYCLE' });
  assert.throws(() => validatePlacement(nodes, 'a', 'foreign'), { status: 404 });
  const deep = Array.from({ length: MAX_COLLECTION_DEPTH }, (_, i) => ({ _id: String(i), parent_id: i ? String(i - 1) : null }));
  assert.doesNotThrow(() => validateHierarchy(deep));
  assert.throws(() => validatePlacement(deep, 'new', String(MAX_COLLECTION_DEPTH - 1)), { code: 'COLLECTION_DEPTH_LIMIT' });
  assert.throws(() => validatePlacement([...deep, { _id: 'new' }, { _id: 'leaf', parent_id: 'new' }], 'new', String(MAX_COLLECTION_DEPTH - 2)), { code: 'COLLECTION_DEPTH_LIMIT' });
});

test('move input requires explicit root/parent and a nonnegative integer version', () => {
  for (const body of [undefined, {}, { parent_id: null }, { version: 0 }, { parent_id: null, version: -1 }, { parent_id: null, version: '0' }, { parent_id: {}, version: 0 }]) {
    assert.throws(() => moveInput(body), { status: 400 });
  }
  assert.deepEqual(moveInput({ parent_id: null, version: 0 }), { parent: null, version: 0 });
  assert.equal(String(moveInput({ parent_id: 'A'.repeat(24), version: 2 }).parent), 'a'.repeat(24));
});

before(async () => {
  if (!uri) return;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/collection_hierarchy_test(?:[?]|$)/);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  db = mongoose.connection.db;
  assert.ok((await db.admin().command({ hello: 1 })).setName, 'An isolated replica set is required.');
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  if (!uri) return;
  await db.dropDatabase();
  removedImages = [];
  [rootId, childId, otherId, foreignId, schematicId] = Array.from({ length: 5 }, id);
  owner = { _id: id(), role: 'owner', session_id: 'test', permissions, collections: [rootId, childId, otherId] };
  member = { _id: id(), role: 'studio_user', parent_user_id: owner._id, permissions };
  await db.collection('users').insertOne(owner);
  await db.collection('studiousers').insertOne(member);
  await db.collection('studios').insertOne({ _id: id(), owner_user_id: owner._id });
  await db.collection('schematics').insertOne({ _id: schematicId, name: 'Preserved', file: Buffer.from('original bytes') });
  await db.collection('collections').insertMany([
    { _id: rootId, name: 'Root', schematics: [schematicId], image: { publicId: 'root-cover', url: 'x' } },
    { _id: childId, name: 'Child', parent_id: rootId, hierarchy_version: 0, schematics: [schematicId], image: { publicId: 'child-cover', url: 'x' } },
    { _id: otherId, name: 'Other', schematics: [schematicId] },
    { _id: foreignId, name: 'Foreign private name', schematics: [] },
  ]);
});

after(async () => {
  if (!uri || !db) return;
  if (server) await new Promise(resolve => server.close(resolve));
  await db.dropDatabase();
  await mongoose.disconnect();
});

async function call(path, { method = 'GET', body, actor = 'owner' } = {}) {
  const response = await fetch(endpoint + path, {
    method, headers: { 'Content-Type': 'application/json', 'X-Test-Actor': actor },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}
const move = (collection, parent, version = 0, actor) => call(`/collections/${collection}/parent`, { method: 'PATCH', body: { parent_id: parent, version }, actor });
const remove = (collection, actor) => call(`/remove-collection/${collection}`, { method: 'POST', actor });
const create = (parent, actor) => call('/add-new-collection', { method: 'POST', actor, body: {
  collection_name: 'Created', tag_ids: [], avatar: 'test-image', ...(parent === undefined ? {} : { parent_id: parent }),
} });
const getNode = nodeId => db.collection('collections').findOne({ _id: nodeId });

integration('tree reads all scoped metadata including legacy roots and read-only members', async () => {
  const extra = Array.from({ length: 105 }, (_, i) => ({ _id: id(), name: `Extra ${i}`, schematics: [] }));
  await db.collection('collections').insertMany(extra);
  await db.collection('users').updateOne({ _id: owner._id }, { $push: { collections: { $each: extra.map(node => node._id) } } });
  for (const actor of ['owner', 'member', 'denied']) {
    const result = await call('/collections/tree', { actor });
    assert.equal(result.status, 200);
    assert.equal(result.body.collections.length, 108);
    assert.ok(result.body.studio_id);
    assert.equal(result.body.collections.find(node => node._id === String(rootId)).parent_id, null);
    assert.equal(result.body.collections.find(node => node._id === String(rootId)).hierarchy_version, 0);
    assert.ok(!JSON.stringify(result.body).includes('Foreign private name'));
    for (const node of result.body.collections) assert.deepEqual(Object.keys(node).sort(), ['_id', 'name', 'parent_id', 'hierarchy_version'].sort());
  }
  assert.equal((await call('/collections/tree', { actor: 'none' })).status, 401);
});

integration('moves enforce ownership, permissions, IDs, cycles, versions and preserve memberships', async () => {
  assert.equal((await move(childId, null, 0, 'denied')).status, 403);
  assert.equal((await move(childId, null, 0, 'none')).status, 401);
  assert.equal((await move(foreignId, null)).status, 404);
  assert.equal((await move(childId, foreignId)).status, 404);
  assert.equal((await move('invalid', null)).status, 400);
  assert.equal((await move(childId, 'invalid')).status, 400);
  assert.equal((await move(rootId, childId)).body.code, 'COLLECTION_CYCLE');
  assert.equal((await move(childId, childId)).body.code, 'COLLECTION_CYCLE');
  assert.equal((await move(childId, otherId, 0, 'member')).status, 200);
  assert.equal(String((await getNode(childId)).parent_id), String(otherId));
  assert.equal((await move(childId, null)).body.code, 'COLLECTION_MOVE_CONFLICT');
  assert.equal((await move(childId, null, 1)).status, 200);
  assert.equal((await getNode(childId)).parent_id, null);
  assert.deepEqual((await getNode(childId)).schematics, [schematicId]);
  assert.deepEqual((await getNode(rootId)).schematics, [schematicId]);
});

integration('creation supports root/nested parents and rolls back invalid parent links', async () => {
  assert.equal((await create(undefined)).status, 201);
  const nested = await create(String(childId), 'member');
  assert.equal(nested.status, 201);
  const node = await getNode(new mongoose.Types.ObjectId(nested.body.collection._id));
  assert.equal(String(node.parent_id), String(childId));
  const before = await db.collection('collections').countDocuments();
  const ownerBefore = await db.collection('users').findOne({ _id: owner._id });
  assert.equal((await create(String(foreignId))).status, 404);
  assert.equal((await create('invalid')).status, 400);
  assert.equal((await create(null, 'denied')).status, 403);
  assert.equal(await db.collection('collections').countDocuments(), before);
  assert.deepEqual((await db.collection('users').findOne({ _id: owner._id })).collections, ownerBefore.collections);
  assert.equal((await db.collection('users').findOne({ _id: owner._id })).collection_tree_revision, ownerBefore.collection_tree_revision);
  assert.ok(removedImages.includes('test-cover'), 'Failed creation cleans its uploaded image');
});

integration('parent deletion is rejected; leaf deletion preserves assets and other memberships', async () => {
  assert.equal((await remove(rootId)).status, 409);
  assert.ok(await getNode(rootId));
  assert.deepEqual(removedImages, []);
  assert.equal((await remove(childId, 'denied')).status, 403);
  assert.equal((await remove(foreignId)).status, 403);
  assert.equal((await remove(childId, 'member')).status, 200);
  assert.equal(await getNode(childId), null);
  assert.ok(await db.collection('schematics').findOne({ _id: schematicId }));
  assert.deepEqual((await getNode(rootId)).schematics, [schematicId]);
  assert.deepEqual((await getNode(otherId)).schematics, [schematicId]);
  assert.ok(!(await db.collection('users').findOne({ _id: owner._id })).collections.some(value => value.equals(childId)));
  assert.deepEqual(removedImages, ['child-cover']);
});

integration('concurrent opposing moves cannot form a cycle', async () => {
  const results = await Promise.all([move(rootId, otherId), move(otherId, rootId)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const nodes = await db.collection('collections').find({ _id: { $in: owner.collections } }).toArray();
  assert.doesNotThrow(() => validateHierarchy(nodes));
});

integration('concurrent move intent uses CAS; only one stale-version save wins', async () => {
  const results = await Promise.all([move(childId, null), move(childId, otherId)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal(results.find(result => result.status === 409).body.code, 'COLLECTION_MOVE_CONFLICT');
});

integration('concurrent child creation/deletion never leaves a dangling parent', async () => {
  const results = await Promise.all([create(String(otherId)), remove(otherId)]);
  assert.equal(results.filter(result => result.status < 300).length, 1);
  const nodes = await db.collection('collections').find({ _id: { $in: (await db.collection('users').findOne({ _id: owner._id })).collections } }).toArray();
  assert.doesNotThrow(() => validateHierarchy(nodes));
});

integration('concurrent child move/deletion never leaves a dangling parent', async () => {
  const results = await Promise.all([move(childId, otherId), remove(otherId)]);
  assert.equal(results.filter(result => result.status < 300).length, 1);
  const nodes = await db.collection('collections').find({ _id: { $in: (await db.collection('users').findOne({ _id: owner._id })).collections } }).toArray();
  assert.doesNotThrow(() => validateHierarchy(nodes));
});
