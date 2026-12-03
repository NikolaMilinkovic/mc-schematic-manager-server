const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');
const { membershipDelta } = require('../utils/collectionMembership');
// Only signing is stubbed; route authorization, BSON IDs, queries and writes use real MongoDB.
const s3Id = require.resolve('../utils/S3');
require.cache[s3Id] = { id: s3Id, filename: s3Id, loaded: true, exports: { generatePresignedGetUrl: async key => `https://example.test/${key}` } };
const Collection = require('../models/collection');
const Schematic = require('../models/schematic');
const User = require('../models/user');

const uri = process.env.MEMBERSHIP_TEST_DB;
const integration = uri ? test : test.skip;
let db, server, endpoint, owner, member, foreignCollection, collectionId, studioId, ids;
const id = () => new mongoose.Types.ObjectId();
const strings = values => values.map(String).sort();
const originalDate = new Date('2024-01-01');
const app = express(); app.use(express.json());
app.use((req, res, next) => {
  const actor = req.headers['x-test-actor'];
  req.user = actor === 'none' ? undefined : actor === 'member' ? member : actor === 'denied' ? { ...owner, permissions: { collection: { edit_collection: false } } } : owner;
  next();
});
app.use('/add-schematics-to-collection', require('../routes/api/collection/addSchematicsToCollection'));
app.use('/remove-schematic-from-collection', require('../routes/api/collection/removeSchematicFromCollection'));
app.get('/schematics', require('../controllers/schematics/methods/getAllSchematics'));
app.use('/get-collection', require('../routes/api/collection/getCollection'));

before(async () => {
  if (!uri) return;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/collection_membership_test(?:[?]|$)/);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false }); db = mongoose.connection.db;
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  if (!uri) return;
  await db.dropDatabase();
  collectionId = id(); studioId = id(); foreignCollection = id();
  owner = { _id: id(), role: 'owner', session_id: 'owner', collections: [collectionId], permissions: { collection: { edit_collection: true } } };
  member = { _id: id(), role: 'studio_user', parent_user_id: owner._id, permissions: { collection: { edit_collection: true } } };
  await db.collection('users').insertOne(owner);
  await db.collection('studiousers').insertOne(member);
  await db.collection('studios').insertOne({ _id: studioId, owner_user_id: owner._id });
  ids = Array.from({ length: 300 }, id);
  await db.collection('schematics').insertMany(ids.map((_id, i) => ({ _id, studio_id: studioId, name: `Item ${String(i).padStart(3, '0')}`, tags: ['stone'], tag_ids: [], created_at: new Date(i) })));
  await db.collection('collections').insertMany([
    { _id: collectionId, tag_ids: [], schematics: ids.slice(0, 250), last_updated: originalDate },
    { _id: foreignCollection, tag_ids: [], schematics: [], last_updated: originalDate },
  ]);
});
after(async () => {
  if (!uri || !db) return;
  await new Promise(resolve => server.close(resolve));
  await db.dropDatabase(); await mongoose.disconnect();
});
async function call(path, { body, actor, method = body ? 'POST' : 'GET' } = {}) {
  const result = await fetch(endpoint + path, { method, headers: { 'Content-Type': 'application/json', ...(actor ? { 'X-Test-Actor': actor } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: result.status, body: await result.json() };
}
function save(added = [], removed = [], extra = {}) {
  return call(`/add-schematics-to-collection/${collectionId}`, { body: { addedSchematicIds: strings(added), removedSchematicIds: strings(removed) }, ...extra });
}
async function members() { return (await Collection.findById(collectionId).lean()).schematics; }

test('delta validation rejects old replacement payloads, malformed IDs, overlap, and cap overflow', () => {
  assert.throws(() => membershipDelta({ schematicIds: [] }));
  assert.throws(() => membershipDelta({ addedSchematicIds: [5], removedSchematicIds: [] }));
  const value = 'a'.repeat(24);
  assert.throws(() => membershipDelta({ addedSchematicIds: [value], removedSchematicIds: [value.toUpperCase()] }));
  assert.throws(() => membershipDelta({ addedSchematicIds: Array(501).fill(value), removedSchematicIds: [] }));
  const delta = membershipDelta({ addedSchematicIds: [value, value.toUpperCase()], removedSchematicIds: [] });
  assert.equal(delta.added.length, 1); assert.ok(delta.added[0] instanceof mongoose.Types.ObjectId);
});

integration('250-member regression: add one gives 251; remove one gives 249 with all untouched IDs preserved', async () => {
  let result = await save([ids[250]]); assert.equal(result.status, 200);
  assert.deepEqual(strings(await members()), strings(ids.slice(0, 251)));
  assert.equal(result.body.collection, undefined);
  await db.collection('collections').updateOne({ _id: collectionId }, { $set: { schematics: ids.slice(0, 250) } });
  result = await save([], [ids[130]]); assert.equal(result.status, 200);
  assert.deepEqual(strings(await members()), strings(ids.slice(0, 250).filter((_, i) => i !== 130)));
  const detail = await call(`/get-collection/${collectionId}?page=3&search=Item`);
  assert.equal(detail.body.totalCount, 249); assert.equal(detail.body.collection.schematics.length, 49);
});

integration('empty save preserves all members and timestamp', async () => {
  const result = await save(); assert.equal(result.status, 200);
  const stored = await Collection.findById(collectionId).lean();
  assert.deepEqual(strings(stored.schematics), strings(ids.slice(0, 250)));
  assert.equal(stored.last_updated.getTime(), originalDate.getTime());
});

integration('combined delta, duplicate adds and absent removals are safe and retain BSON IDs', async () => {
  const result = await save([ids[251], ids[251]], [ids[10], id()]); assert.equal(result.status, 200);
  const expected = ids.slice(0, 250).filter((_, i) => i !== 10).concat(ids[251]);
  assert.deepEqual(strings(await members()), strings(expected));
  await save([ids[251]], [ids[10]]);
  assert.deepEqual(strings(await members()), strings(expected));
  assert.ok((await members()).every(value => value instanceof mongoose.Types.ObjectId));
});

integration('concurrent disjoint deltas both survive; same-ID operations follow commit order', async () => {
  const responses = await Promise.all([save([ids[250]], [ids[0]]), save([ids[251]], [ids[1]])]);
  assert.ok(responses.every(r => r.status === 200));
  assert.deepEqual(strings(await members()), strings(ids.slice(2, 252)));
  await save([], [ids[250]]); await save([ids[250]]); assert.ok(strings(await members()).includes(String(ids[250])));
  await save([], [ids[250]]); assert.ok(!strings(await members()).includes(String(ids[250])));
});

integration('picker flags are correct on every page/search and ordinary browsing has no membership field', async () => {
  for (const page of [1, 2, 3]) {
    const result = await call(`/schematics?membershipCollectionId=${collectionId}&page=${page}`);
    assert.equal(result.status, 200); assert.equal(result.body.schematics.length, 100);
    for (const item of result.body.schematics) assert.equal(item.isInCollection, strings(ids.slice(0, 250)).includes(item._id));
    assert.equal(result.body.collection, undefined);
  }
  const filtered = await call(`/schematics?membershipCollectionId=${collectionId}&search=Item%20250`);
  assert.equal(filtered.body.schematics.length, 1); assert.equal(filtered.body.schematics[0].isInCollection, false);
  const normal = await call('/schematics?page=1'); assert.equal(normal.status, 200);
  assert.equal(Object.hasOwn(normal.body.schematics[0], 'isInCollection'), false);
});

integration('owner and permitted studio user work; all three membership paths enforce permission and ownership', async () => {
  assert.equal((await save([ids[250]], [], { actor: 'member' })).status, 200);
  for (const actor of ['denied', 'none']) {
    const status = actor === 'none' ? 401 : 403;
    assert.equal((await save([], [ids[0]], { actor })).status, status);
    assert.equal((await call(`/schematics?membershipCollectionId=${collectionId}`, { actor })).status, status);
    assert.equal((await call(`/remove-schematic-from-collection/${ids[0]}`, { body: { collectionId: String(collectionId) }, actor })).status, status);
  }
  assert.equal((await call(`/add-schematics-to-collection/${foreignCollection}`, { body: { addedSchematicIds: [], removedSchematicIds: [String(ids[0])] } })).status, 403);
  assert.equal((await call(`/schematics?membershipCollectionId=${foreignCollection}`)).status, 403);
  assert.equal((await call(`/remove-schematic-from-collection/${ids[0]}`, { body: { collectionId: String(foreignCollection) } })).status, 403);
  assert.ok(strings(await members()).includes(String(ids[0])));
});

integration('missing and foreign additions reject whole save and identify only submitted unavailable IDs', async () => {
  const missing = id(), foreign = id();
  await db.collection('schematics').insertOne({ _id: foreign, studio_id: id(), name: 'Other studio' });
  const result = await save([ids[250], missing, foreign], [ids[0]]);
  assert.equal(result.status, 409); assert.equal(result.body.code, 'COLLECTION_ADDITIONS_UNAVAILABLE');
  assert.deepEqual(result.body.invalidAddedSchematicIds.sort(), strings([missing, foreign]));
  assert.deepEqual(strings(await members()), strings(ids.slice(0, 250)));
  assert.equal((await save([ids[250]], [ids[0]])).status, 200);
});

integration('old/malformed/overlapping/oversized HTTP payloads do not mutate membership', async () => {
  for (const body of [
    { schematicIds: strings(ids.slice(0, 100)) },
    { addedSchematicIds: [], removedSchematicIds: [], schematicIds: [] },
    { addedSchematicIds: ['not-an-id'], removedSchematicIds: [] },
    { addedSchematicIds: [String(ids[0])], removedSchematicIds: [String(ids[0])] },
    { addedSchematicIds: Array(501).fill(String(ids[250])), removedSchematicIds: [] },
  ]) assert.equal((await call(`/add-schematics-to-collection/${collectionId}`, { body })).status, 400);
  assert.deepEqual(strings(await members()), strings(ids.slice(0, 250)));
});

integration('missing/deleted collection is 404, malformed target is 400, and missing legacy member array initializes safely', async () => {
  await Collection.deleteOne({ _id: collectionId });
  assert.equal((await save()).status, 404);
  assert.equal((await call(`/schematics?membershipCollectionId=${collectionId}`)).status, 404);
  assert.equal((await call('/schematics?membershipCollectionId=bad')).status, 400);
  await db.collection('collections').insertOne({ _id: collectionId });
  assert.equal((await save([ids[250]])).status, 200);
  assert.deepEqual(strings(await members()), [String(ids[250])]);
});

integration('collection deleted between validation and write returns 404, not success', async () => {
  const original = Collection.updateOne;
  Collection.updateOne = async function (...args) { await Collection.deleteOne({ _id: collectionId }); return original.apply(this, args); };
  try { assert.equal((await save([ids[250]])).status, 404); }
  finally { Collection.updateOne = original; }
});

integration('legacy single-remove route still accepts multipart requests with correct authorization', async () => {
  const body = new FormData(); body.set('collectionId', String(collectionId));
  const result = await fetch(`${endpoint}/remove-schematic-from-collection/${ids[0]}`, { method: 'POST', body });
  assert.equal(result.status, 200); assert.equal((await members()).length, 249);
});
