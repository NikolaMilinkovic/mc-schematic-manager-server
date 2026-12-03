const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');
const { collectionSummary } = require('../utils/collectionSummary');
const uri = process.env.SUMMARY_TEST_DB;
const integration = uri ? test : test.skip;
const id = () => new mongoose.Types.ObjectId();
let db, server, endpoint, owner, member, collectionId, foreignId, ids;
let imageCalls, failImageUpload, failImageDelete, studioId, stoneId, woodId, matchId;
const cloudinaryId = require.resolve('../services/cloudinary');
require.cache[cloudinaryId] = { id: cloudinaryId, filename: cloudinaryId, loaded: true, exports: {
  uploadToCloudinary: async () => {
    imageCalls.push('upload');
    if (failImageUpload) throw new Error('Simulated upload failure');
    return { publicId: 'test', url: 'https://example.test/image' };
  },
  removeFromCloudinary: async publicId => {
    imageCalls.push(`remove:${publicId}`);
    if (failImageDelete) throw new Error('Simulated cleanup failure');
  },
} };
const app = express(); app.use(express.json());
app.use((req, res, next) => {
  const actor = req.headers['x-test-actor'];
  req.user = actor === 'none' ? undefined : actor === 'member' ? member
    : actor === 'editor' ? { ...member, permissions: { collection: { edit_collection: true, remove_collection: false } } }
    : actor === 'remover' ? { ...member, permissions: { collection: { edit_collection: false, remove_collection: true } } }
    : actor === 'denied' ? { ...owner, permissions: { collection: { edit_collection: false, remove_collection: false } } }
    : owner;
  next();
});
app.use('/get-collections', require('../routes/api/collection/getCollections'));
app.use('/get-collection', require('../routes/api/collection/getCollection'));
app.use('/add-new-collection', require('../routes/api/collection/createCollection'));
app.use('/update-collection', require('../routes/api/collection/updateCollection'));
app.use('/remove-collection', require('../routes/api/collection/removeCollection'));
before(async () => {
  if (!uri) return;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/collection_summary_test(?:[?]|$)/);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false }); db = mongoose.connection.db;
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  if (!uri) return;
  await db.dropDatabase(); collectionId = id(); foreignId = id();
  imageCalls = []; failImageUpload = false; failImageDelete = false;
  owner = { _id: id(), role: 'owner', username: 'Test', password: 'test', session_id: 'test', collection_tags: [], collections: [collectionId], permissions: { collection: { add_collection: true, edit_collection: true, remove_collection: true } } };
  member = { _id: id(), role: 'studio_user', parent_user_id: owner._id, permissions: { collection: { edit_collection: false } } };
  await db.collection('users').insertOne(owner); await db.collection('studiousers').insertOne(member);
  studioId = id(); stoneId = id(); woodId = id(); matchId = id();
  await db.collection('studios').insertOne({ _id: studioId, owner_user_id: owner._id });
  await db.collection('tags').insertMany([[stoneId, 'stone'], [woodId, 'wood'], [matchId, 'match']].map(([_id, name]) => ({ _id, name, normalized_name: name, studio_id: studioId, __v: 0, reference_revision: 0 })));
  ids = Array.from({ length: 250 }, id);
  await db.collection('schematics').insertMany(ids.map((_id, i) => ({ _id, name: `Item ${i}`, studio_id: studioId, tag_ids: i < 3 ? [matchId] : [], tags: i < 3 ? ['match'] : [], file: 'secret' })));
  await db.collection('collections').insertMany([
    { _id: collectionId, name: 'Studio', tag_ids: [stoneId], tags: ['stone'], image: { publicId: 'x', url: 'https://example.test/x' }, schematics: ids, created_at: new Date(), secret: true },
    { _id: foreignId, name: 'Foreign', schematics: [] },
  ]);
});
after(async () => {
  if (!uri || !db) return;
  await new Promise(resolve => server.close(resolve)); await db.dropDatabase(); await mongoose.disconnect();
});
async function call(path, actor = 'owner') {
  const response = await fetch(endpoint + path, { headers: { 'X-Test-Actor': actor } });
  return { status: response.status, body: await response.json() };
}
test('creation serializer returns only summary metadata with a valid zero count', () => {
  const summary = collectionSummary({ _id: 'new', name: 'New', tags: [], image: {}, schematics: [], secret: 1 });
  assert.deepEqual(summary, { _id: 'new', name: 'New', tags: [], image: {}, schematicCount: 0 });
});
integration('summary list whitelists fields, searches and preserves read-only studio access', async () => {
  for (const actor of ['owner', 'member']) {
    const { status, body } = await call('/get-collections?pageSize=1000', actor);
    assert.equal(status, 200); assert.equal(body.pageSize, 100); assert.equal(body.totalCount, 1);
    assert.equal(body.collections[0].schematicCount, 250);
    assert.deepEqual(Object.keys(body.collections[0]).sort(), ['_id', 'name', 'tags', 'tag_ids', 'image', 'schematicCount'].sort());
  }
  await db.collection('users').updateOne({ _id: owner._id }, { $set: { collections: [String(collectionId)] } });
  assert.equal((await call('/get-collections?search=stone')).body.totalCount, 1);
  assert.equal((await call('/get-collections?search=missing')).body.totalCount, 0);
  assert.equal((await call('/get-collections', 'none')).status, 401);
});
integration('details guard ownership and IDs without requiring edit permission', async () => {
  assert.equal((await call(`/get-collection/${foreignId}`)).status, 403);
  assert.equal((await call('/get-collection/invalid')).status, 400);
  assert.equal((await call(`/get-collection/${collectionId}`, 'none')).status, 401);
  assert.equal((await call(`/get-collection/${collectionId}`, 'member')).status, 200);
});
integration('overall count survives pages and searches; detail pages remain bounded', async () => {
  for (const [query, total, length] of [['page=1&pageSize=999', 250, 100], ['page=3', 250, 50], ['search=match', 3, 3], ['search=missing', 0, 0]]) {
    const { status, body } = await call(`/get-collection/${collectionId}?${query}`);
    assert.equal(status, 200); assert.equal(body.collection.schematicCount, 250);
    assert.equal(body.totalCount, total); assert.equal(body.collection.schematics.length, length);
    assert.ok(body.collection.schematics.every(item => !Object.hasOwn(item, 'file')));
    assert.equal(body.collection.secret, undefined);
  }
});
integration('missing/null/empty arrays normalize for both detail queries and summary counts', async () => {
  for (const update of [{ $unset: { schematics: '' } }, { $set: { schematics: null } }, { $set: { schematics: [] } }]) {
    await db.collection('collections').updateOne({ _id: collectionId }, update);
    assert.equal((await call('/get-collections')).body.collections[0].schematicCount, 0);
    const detail = await call(`/get-collection/${collectionId}`);
    assert.equal(detail.status, 200); assert.equal(detail.body.collection.schematicCount, 0);
    assert.equal(detail.body.totalCount, 0); assert.deepEqual(detail.body.collection.schematics, []);
  }
});
integration('counts use stored references including dangling or duplicate references', async () => {
  await db.collection('collections').updateOne({ _id: collectionId }, { $set: { schematics: [ids[0], ids[0], id()] } });
  const detail = (await call(`/get-collection/${collectionId}`)).body;
  assert.equal(detail.collection.schematicCount, 3); assert.equal(detail.totalCount, 1);
});
integration('100-collection payload growth is bounded by count digits; stable pagination', async () => {
  await db.collection('collections').deleteMany({});
  const collections = Array.from({ length: 101 }, () => ({ _id: id(), name: 'Same', tag_ids: [], tags: [], image: {}, schematics: [ids[0]] }));
  await db.collection('collections').insertMany(collections);
  await db.collection('users').updateOne({ _id: owner._id }, { $set: { collections: collections.map(c => c._id).reverse() } });
  const small = (await call('/get-collections')).body;
  await db.collection('collections').updateMany({}, { $set: { schematics: Array(10000).fill(ids[0]) } });
  const large = (await call('/get-collections')).body;
  assert.equal(small.collections.length, 100); assert.equal(large.collections.length, 100);
  assert.equal(JSON.stringify(large).length - JSON.stringify(small).length, 400);
  assert.deepEqual(large.collections.map(c => c._id), small.collections.map(c => c._id));
  const second = (await call('/get-collections?page=2')).body;
  assert.equal(second.collections.length, 1); assert.equal(second.totalCount, 101);
  assert.ok(!small.collections.some(c => c._id === second.collections[0]._id));
  console.log(`100 summaries: ${JSON.stringify(small).length} bytes (1 member), ${JSON.stringify(large).length} bytes (10000 members)`);
});

integration('creation endpoint returns zero-count summary without membership or DB internals', async () => {
  const response = await fetch(endpoint + '/add-new-collection', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ collection_name: 'New', tag_ids: [String(stoneId)], avatar: 'test-image' }),
  });
  assert.equal(response.status, 201);
  const { collection } = await response.json();
  assert.equal(collection.schematicCount, 0);
  assert.equal(collection.name, 'New');
  assert.deepEqual(Object.keys(collection).sort(), ['_id', 'name', 'tags', 'tag_ids', 'image', 'blur_hash', 'schematicCount'].sort());
  assert.equal((await db.collection('collections').findOne({ _id: new mongoose.Types.ObjectId(collection._id) })).schematics.length, 0);
});
async function mutate(route, target = collectionId, actor = 'owner', body = {}) {
  const response = await fetch(`${endpoint}/${route}/${target}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Test-Actor': actor },
    body: JSON.stringify({ name: 'Renamed', tag_ids: [String(stoneId), String(woodId)], ...body }),
  });
  return { status: response.status, body: await response.json() };
}
integration('metadata and delete routes reject foreign collections before any DB or image writes', async () => {
  for (const actor of ['owner', 'editor']) {
    assert.equal((await mutate('update-collection', foreignId, actor, { avatar: 'new-image' })).status, 403);
  }
  for (const actor of ['owner', 'remover']) {
    assert.equal((await mutate('remove-collection', foreignId, actor)).status, 403);
  }
  assert.deepEqual(imageCalls, []);
  const foreign = await db.collection('collections').findOne({ _id: foreignId });
  assert.equal(foreign.name, 'Foreign');
  assert.deepEqual((await db.collection('users').findOne({ _id: owner._id })).collections, [collectionId]);
});
integration('write routes enforce each action permission and authentication on owned collections', async () => {
  for (const route of ['update-collection', 'remove-collection']) {
    for (const actor of ['member', 'denied', 'none']) {
      assert.equal((await mutate(route, collectionId, actor, { avatar: 'new-image' })).status, actor === 'none' ? 401 : 403);
    }
    assert.equal((await mutate(route, 'bad-id')).status, 400);
  }
  assert.equal((await mutate('remove-collection', collectionId, 'editor')).status, 403);
  assert.equal((await mutate('update-collection', collectionId, 'remover')).status, 403);
  assert.deepEqual(imageCalls, []);
  assert.equal((await db.collection('collections').findOne({ _id: collectionId })).name, 'Studio');
});
integration('permitted owner and studio editor save metadata without changing membership', async () => {
  for (const actor of ['owner', 'editor']) {
    assert.equal((await mutate('update-collection', collectionId, actor, { name: actor })).status, 200);
    const saved = await db.collection('collections').findOne({ _id: collectionId });
    assert.equal(saved.name, actor); assert.deepEqual(saved.schematics, ids);
    assert.deepEqual(saved.tags, ['stone']);
    assert.deepEqual(saved.tag_ids.map(String).sort(), [String(stoneId), String(woodId)].sort());
  }
  assert.deepEqual((await db.collection('users').findOne({ _id: owner._id })).collection_tags, []);
});
integration('remove-only studio user can remove owned collection, unlinking only that collection', async () => {
  const extra = id();
  await db.collection('collections').insertOne({ _id: extra, name: 'Keep' });
  await db.collection('users').updateOne({ _id: owner._id }, { $push: { collections: extra } });
  assert.equal((await mutate('remove-collection', collectionId, 'remover')).status, 200);
  assert.equal(await db.collection('collections').findOne({ _id: collectionId }), null);
  assert.deepEqual((await db.collection('users').findOne({ _id: owner._id })).collections, [extra]);
  assert.ok(await db.collection('collections').findOne({ _id: extra }));
  assert.deepEqual(imageCalls, ['remove:x']);
});
integration('write routes return 404 for owned IDs with missing documents', async () => {
  const missing = id();
  await db.collection('users').updateOne({ _id: owner._id }, { $push: { collections: missing } });
  assert.equal((await mutate('update-collection', missing)).status, 404);
  assert.equal((await mutate('remove-collection', missing)).status, 404);
  assert.deepEqual(imageCalls, []);
});
integration('metadata response waits for DB write; immediate read sees saved name', async () => {
  const Collection = require('../models/collection');
  const original = Collection.updateOne;
  let release, signalEntered;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { signalEntered = resolve; });
  Collection.updateOne = async function (...args) { signalEntered(); await gate; return original.apply(this, args); };
  let responded = false;
  const pending = mutate('update-collection').then(result => { responded = true; return result; });
  try {
    await entered; assert.equal(responded, false);
    assert.equal((await db.collection('collections').findOne({ _id: collectionId })).name, 'Studio');
    release(); assert.equal((await pending).status, 200);
    assert.equal((await call(`/get-collection/${collectionId}`)).body.collection.name, 'Renamed');
  } finally { release(); Collection.updateOne = original; }
});
integration('image upload failure retains old image; successful replacement cleans old image after save', async () => {
  failImageUpload = true;
  assert.equal((await mutate('update-collection', collectionId, 'owner', { avatar: 'new-image' })).status, 500);
  assert.equal((await db.collection('collections').findOne({ _id: collectionId })).image.publicId, 'x');
  assert.deepEqual(imageCalls, ['upload']);
  failImageUpload = false; imageCalls = [];
  assert.equal((await mutate('update-collection', collectionId, 'owner', { avatar: 'new-image' })).status, 200);
  assert.equal((await db.collection('collections').findOne({ _id: collectionId })).image.publicId, 'test');
  assert.deepEqual(imageCalls, ['upload', 'remove:x']);
});
integration('image cleanup failure cannot turn saved metadata or deletion into failed writes', async () => {
  failImageDelete = true;
  let result = await mutate('update-collection', collectionId, 'owner', { avatar: 'new-image' });
  assert.equal(result.status, 200); assert.match(result.body.message, /cleanup/);
  assert.equal((await db.collection('collections').findOne({ _id: collectionId })).name, 'Renamed');
  result = await mutate('remove-collection');
  assert.equal(result.status, 200); assert.match(result.body.message, /cleanup/);
  assert.equal(await db.collection('collections').findOne({ _id: collectionId }), null);
});
