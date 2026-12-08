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
const { orderedChildren, placementInput, placeCollection, setPinned } = require('../utils/collectionOrdering');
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
app.use('/update-collection', require('../routes/api/collection/updateCollection'));

test('ordering defaults to natural alphabetical order and manual ranks are explicit', () => {
  const nodes = [{ _id: 'a', name: 'Tree 10', sort_order: 0 }, { _id: 'b', name: 'tree 2', sort_order: 1 }];
  assert.deepEqual(orderedChildren(nodes, null).map(node => node._id), ['b', 'a']);
  assert.deepEqual(orderedChildren(nodes, null, 'manual').map(node => node._id), ['a', 'b']);
  for (const body of [{}, { parent_id: null, placement: { type: 'auto' } }, { parent_id: null, placement: { type: 'before', collection_id: 'bad' }, layout_version: 0 }, { parent_id: null, placement: { type: 'end', collection_id: 'a' }, layout_version: 0 }])
    assert.throws(() => placementInput(body), { status: 400 });
});

test('multiple pins precede unpinned siblings under alphabetical and manual sorting', () => {
  const nodes = [
    { _id: 'a', name: 'Alpha', sort_order: 0 },
    { _id: 'b', name: 'Zulu', sort_order: 1, is_pinned: true },
    { _id: 'c', name: 'Beta', sort_order: 2, is_pinned: true },
    { _id: 'd', name: 'Nested pin', parent_id: 'a', is_pinned: true },
    { _id: 'e', name: 'A child', parent_id: 'a' },
  ];
  assert.deepEqual(orderedChildren(nodes, null).map(n => n._id), ['c', 'b', 'a']);
  assert.deepEqual(orderedChildren(nodes, null, 'manual').map(n => n._id), ['b', 'c', 'a']);
  assert.deepEqual(orderedChildren(nodes, 'a').map(n => n._id), ['d', 'e']);
});

test('pin writes validate versions and scope, preserve other fields and avoid no-op revision bumps', async t => {
  const User = require('../models/user');
  const Collection = require('../models/collection');
  const ownerId = id();
  const nodes = [{ _id: id(), name: 'Root', parent_id: null, sort_order: 3, schematics: ['preserved'] }];
  const owner = { collections: nodes.map(n => n._id), collection_layout_revision: 0 };
  const session = {};
  const query = value => ({ select() { return this; }, session() { return this; }, lean: async () => value });
  t.mock.method(User, 'findOneAndUpdate', () => query(owner));
  t.mock.method(User, 'findById', () => query(owner));
  t.mock.method(Collection, 'find', () => query(nodes));
  const writes = [];
  t.mock.method(Collection, 'updateOne', async (filter, update, options) => {
    assert.equal(String(filter._id), String(nodes[0]._id));
    assert.equal(options.session, session);
    writes.push(update);
    Object.assign(nodes[0], update.$set);
  });
  t.mock.method(User, 'updateOne', async (filter, update, options) => {
    assert.equal(String(filter._id), String(ownerId));
    assert.equal(options.session, session);
    owner.collection_layout_revision += update.$inc.collection_layout_revision;
  });
  assert.deepEqual(await setPinned(ownerId, nodes[0]._id, true, 0, session), { layout_version: 1, changed: true });
  assert.deepEqual(writes, [{ $set: { is_pinned: true } }]);
  assert.deepEqual(await setPinned(ownerId, nodes[0]._id, true, 1, session), { layout_version: 1, changed: false });
  assert.equal(writes.length, 1);
  const unpinned = { _id: id(), name: 'Unpinned', parent_id: null };
  nodes.push(unpinned);
  owner.collections.push(unpinned._id);
  await assert.rejects(placeCollection(ownerId, unpinned._id, {
    parent: null, placement: { type: 'before', before: nodes[0]._id }, layoutVersion: 1,
  }, session), { status: 400 });
  await assert.rejects(placeCollection(ownerId, nodes[0]._id, {
    parent: null, placement: { type: 'end' }, layoutVersion: 1,
  }, session), { status: 400 });
  await assert.rejects(setPinned(ownerId, nodes[0]._id, false, 0, session), { status: 409 });
  await assert.rejects(setPinned(ownerId, id(), true, 1, session), { status: 404 });
  for (const value of [undefined, null, 'true', 1])
    await assert.rejects(setPinned(ownerId, nodes[0]._id, value, 1, session), { status: 400 });
  await assert.rejects(setPinned(ownerId, nodes[0]._id, false, undefined, session), { status: 400 });
  assert.deepEqual(await setPinned(ownerId, nodes[0]._id, false, 1, session), { layout_version: 2, changed: true });
  assert.equal(nodes[0].sort_order, 3);
  assert.deepEqual(nodes[0].schematics, ['preserved']);
});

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
    assert.equal(result.body.ordering_version, 1);
    assert.equal(result.body.root_sort_mode, 'alphabetical');
    assert.equal(result.body.layout_version, 0);
    for (const node of result.body.collections) assert.deepEqual(Object.keys(node).sort(), ['_id', 'name', 'parent_id', 'hierarchy_version', 'child_sort_mode', 'is_pinned'].sort());
  }
  assert.equal((await call('/collections/tree', { actor: 'none' })).status, 401);
});

integration('pins persist, enforce permissions and ownership, and survive alphabetical resets', async () => {
  const pin = (collection, pinned, version, actor) => call(`/collections/${collection}/pin`, {
    method: 'PATCH', body: { is_pinned: pinned, layout_version: version }, actor,
  });
  assert.equal((await pin(rootId, true, 0, 'none')).status, 401);
  assert.equal((await pin(rootId, true, 0, 'denied')).status, 403);
  assert.equal((await pin(foreignId, true, 0)).status, 404);
  assert.equal((await pin('invalid', true, 0)).status, 400);
  for (const invalid of [undefined, null, 'true', 1])
    assert.equal((await pin(rootId, invalid, 0)).status, 400);
  assert.equal((await pin(rootId, true, undefined)).status, 400);
  assert.equal((await pin(rootId, true, 0)).body.layout_version, 1);
  assert.equal((await pin(otherId, true, 1, 'member')).body.layout_version, 2);
  assert.equal((await pin(rootId, true, 2)).body.changed, false);
  assert.equal((await pin(rootId, false, 0)).status, 409);
  assert.equal((await getNode(rootId)).is_pinned, true);
  const snapshot = (await call('/collections/tree')).body;
  assert.equal(snapshot.collections.filter(n => n.is_pinned).length, 2);
  assert.deepEqual(orderedChildren(snapshot.collections, null).map(n => n.name), ['Other', 'Root']);
  await db.collection('users').updateOne({ _id: owner._id }, { $set: { root_collection_sort_mode: 'manual' } });
  assert.equal((await call('/collections/order', { method: 'PATCH', body: { parent_id: null, mode: 'alphabetical', layout_version: 2 } })).status, 200);
  assert.equal((await getNode(rootId)).is_pinned, true);
  assert.equal((await getNode(otherId)).is_pinned, true);
  assert.equal((await pin(rootId, false, 3)).status, 200);
  assert.equal((await getNode(rootId)).is_pinned, false);
  assert.deepEqual((await getNode(rootId)).schematics, [schematicId]);
  assert.equal((await getNode(rootId)).parent_id, undefined);
});

integration('manual placement cannot cross the pin boundary', async () => {
  await db.collection('collections').updateOne({ _id: rootId }, { $set: { is_pinned: true } });
  const result = await call(`/collections/${otherId}/placement`, { method: 'PATCH', body: {
    parent_id: null, placement: { type: 'before', collection_id: String(rootId) }, layout_version: 0,
  } });
  assert.equal(result.status, 400);
  assert.match(result.body.message, /Pinned collections/);
  assert.equal((await call('/collections/tree')).body.layout_version, 0);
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

const place = (node, parent, placement, layout_version, actor) => call(`/collections/${node}/placement`, {
  method: 'PATCH', actor, body: { parent_id: parent, placement, layout_version },
});
const reset = (parent, layout_version) => call('/collections/order', { method: 'PATCH', body: { parent_id: parent, layout_version, mode: 'alphabetical' } });
const rename = (node, name) => call(`/update-collection/${node}`, { method: 'POST', body: { name, tag_ids: [] } });
const currentTree = async () => (await call('/collections/tree')).body;
const roots = tree => orderedChildren(tree.collections, null, tree.root_sort_mode).map(node => node._id);

integration('explicit reorder, same-parent compatibility, creation, rename and alphabetical reset preserve modes', async () => {
  const reordered = await place(rootId, null, { type: 'before', collection_id: String(otherId) }, 0);
  assert.equal(reordered.status, 200);
  assert.equal(reordered.body.layout_version, 1);
  assert.deepEqual(roots(await currentTree()), [String(rootId), String(otherId)]);
  const unchanged = await move(rootId, null);
  assert.equal(unchanged.body.changed, false);
  assert.equal(unchanged.body.layout_version, 1);
  const created = await create(null);
  assert.equal(created.status, 201);
  const newId = created.body.collection._id;
  assert.deepEqual(roots(await currentTree()), [String(rootId), String(otherId), newId]);
  assert.equal((await rename(rootId, 'Zoo')).status, 200);
  assert.deepEqual(roots(await currentTree()), [String(rootId), String(otherId), newId]);
  const beforeReset = await currentTree();
  assert.equal((await reset(null, beforeReset.layout_version)).status, 200);
  const alphabeticalTree = await currentTree();
  assert.equal(alphabeticalTree.root_sort_mode, 'alphabetical');
  assert.deepEqual(roots(alphabeticalTree), [newId, String(otherId), String(rootId)]);
  assert.ok(alphabeticalTree.collections.filter(node => node.parent_id === null).every(node => node.sort_order === undefined));
  assert.equal((await rename(rootId, 'Apple')).status, 200);
  assert.deepEqual(roots(await currentTree()), [String(rootId), newId, String(otherId)]);
});

integration('ordering rejects stale layouts, invalid anchors, cycles and unauthorized writes', async () => {
  assert.equal((await place(rootId, null, { type: 'end' }, 0, 'denied')).status, 403);
  assert.equal((await place(rootId, null, { type: 'end' }, 0, 'none')).status, 401);
  assert.equal((await place(foreignId, null, { type: 'end' }, 0)).status, 404);
  assert.equal((await place(rootId, childId, { type: 'auto' }, 0)).body.code, 'COLLECTION_CYCLE');
  assert.equal((await place(rootId, null, { type: 'before', collection_id: String(childId) }, 0)).status, 409);
  assert.equal((await place(rootId, null, { type: 'before', collection_id: String(foreignId) }, 0)).status, 409);
  assert.equal((await place(rootId, null, { type: 'before', collection_id: String(otherId) }, 0)).status, 200);
  assert.equal((await place(childId, null, { type: 'auto' }, 0)).body.code, 'COLLECTION_LAYOUT_CONFLICT');
  assert.equal((await reset(null, 0)).body.code, 'COLLECTION_LAYOUT_CONFLICT');
  assert.equal((await currentTree()).layout_version, 1);
  assert.equal(String((await getNode(childId)).parent_id), String(rootId));
});

integration('automatic reparent respects destination mode and never changes schematic membership', async () => {
  assert.equal((await place(rootId, null, { type: 'before', collection_id: String(otherId) }, 0)).status, 200);
  assert.equal((await place(childId, null, { type: 'auto' }, 1)).status, 200);
  assert.deepEqual(roots(await currentTree()), [String(rootId), String(otherId), String(childId)]);
  assert.equal((await place(childId, otherId, { type: 'auto' }, 2)).status, 200);
  assert.equal((await getNode(childId)).sort_order, undefined);
  assert.deepEqual((await getNode(childId)).schematics, [schematicId]);
});

integration('concurrent explicit placements allow only one stale-layout winner', async () => {
  const responses = await Promise.all([
    place(rootId, null, { type: 'before', collection_id: String(otherId) }, 0),
    place(childId, null, { type: 'end' }, 0),
  ]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  assert.equal((await currentTree()).layout_version, 1);
});

integration('rename and placement participate in the same atomic layout revision', async () => {
  const [renamed, placed] = await Promise.all([
    rename(rootId, 'Apple'),
    place(childId, null, { type: 'end' }, 0),
  ]);
  assert.equal(renamed.status, 200);
  assert.ok([200, 409].includes(placed.status));
  assert.equal((await currentTree()).layout_version, placed.status === 200 ? 2 : 1);
});

integration('failed rank writes roll back the parent, node version, mode and layout revision', async () => {
  const Collection = require('../models/collection');
  const write = Collection.bulkWrite;
  Collection.bulkWrite = async () => { throw new Error('Injected rank write failure'); };
  try { assert.equal((await place(childId, null, { type: 'end' }, 0)).status, 500); }
  finally { Collection.bulkWrite = write; }
  const child = await getNode(childId);
  assert.equal(String(child.parent_id), String(rootId));
  assert.equal(child.hierarchy_version, 0);
  const tree = await currentTree();
  assert.equal(tree.layout_version, 0);
  assert.equal(tree.root_sort_mode, 'alphabetical');
});
