const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');
for (const path of ['../utils/S3', '../FAWE_string']) {
  const key = require.resolve(path);
  require.cache[key] = { id: key, filename: key, loaded: true, exports: { generatePresignedGetUrl: async () => 'https://example.test/image', deleteFromS3: async () => {} } };
}
const { expectedVersion, assertVersion, versionFilter, updateReviewSchematic } = require('../utils/schematicReview');
const User = require('../models/user');
const Collection = require('../models/collection');
const Schematic = require('../models/schematic');
const uri = process.env.REVIEW_TEST_DB;
const integration = (name, run) => test(name, { skip: !uri, timeout: 20000 }, run);
const id = () => new mongoose.Types.ObjectId();
let db, server, endpoint, ownerId, studioId, assetId, tagId, first, second, foreign;
const app = express(); app.use(express.json()); app.use(require('../routes/api/authenticateUser'));
app.use('/schematics', require('../routers/schematics_router'));
before(async () => {
  if (!uri) return;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/schematic_review_test(?:\?|$)/);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 }); db = mongoose.connection.db;
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); endpoint = 'http://127.0.0.1:' + server.address().port;
});
beforeEach(async () => {
  if (!db) return;
  await db.dropDatabase(); ownerId = id(); studioId = id(); assetId = id(); tagId = id(); first = id(); second = id(); foreign = id();
  await db.collection('users').insertOne({ _id: ownerId, username: 'review-owner', role: 'owner', session_id: 'review-owner', collections: [first, second], schematics: [assetId], permissions: { schematic: { edit_schematic: true, remove_schematic: true } } });
  await db.collection('studiousers').insertOne({ _id: id(), role: 'studio_user', parent_user_id: ownerId, session_id: 'review-reader', permissions: { schematic: { edit_schematic: false, remove_schematic: false } } });
  await db.collection('studios').insertOne({ _id: studioId, owner_user_id: ownerId });
  await db.collection('tags').insertOne({ _id: tagId, studio_id: studioId, name: 'Building', normalized_name: 'building' });
  await db.collection('schematics').insertMany([
    { _id: assetId, studio_id: studioId, name: "Builder's &amp; <arch> 建物", description: 'Original', tag_ids: [tagId], tags: [], file: Buffer.from('preserved'), content_hash: 'a'.repeat(64), __v: 0 },
    { _id: foreign, studio_id: id(), name: 'Foreign', tag_ids: [], __v: 0 },
  ]);
  await db.collection('collections').insertMany([
    { _id: first, name: 'First', schematics: [] }, { _id: second, name: 'Second', schematics: [] },
    { _id: id(), name: 'Secret foreign collection', schematics: [foreign, assetId] },
  ]);
});
after(async () => { if (server) await new Promise(resolve => server.close(resolve)); if (db) { await db.dropDatabase(); await mongoose.disconnect(); } });
async function call(path, method = 'GET', body, credential = 'review-owner') {
  const result = await fetch(endpoint + path, { method, headers: { authorization: credential, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: result.status, data: await result.json() };
}
const payload = (extra = {}) => ({ expectedVersion: 0, schematicName: "Builder's &amp; <arch> 建物", description: '', tag_ids: [String(tagId)], ...extra });
const current = () => db.collection('schematics').findOne({ _id: assetId });
test('guard validation is strict and legacy version zero has an atomic predicate', () => {
  for (const value of [null, undefined, true, -1, 1.5, '1e2', '', Number.MAX_SAFE_INTEGER]) assert.throws(() => expectedVersion(value), { code: 'SCHEMATIC_VERSION_INVALID' });
  assert.equal(expectedVersion('0'), 0); assert.equal(expectedVersion(2), 2);
  assert.doesNotThrow(() => assertVersion({}, 0)); assert.throws(() => assertVersion({ __v: 2 }, 1), { code: 'SCHEMATIC_EDIT_CONFLICT' });
  assert.deepEqual(versionFilter(2), { __v: 2 }); assert.ok(versionFilter(0).$or);
});
integration('capability and scoped membership reads exclude foreign/missing assets and collection names', async () => {
  assert.equal((await call('/schematics/upload-capabilities')).data.review_contract_version, 1);
  const valid = await call('/schematics/' + assetId + '/collections'); assert.equal(valid.status, 200); assert.deepEqual(valid.data.currentCollections, []); assert.equal(valid.data.schematic_version, 0);
  assert.equal((await call('/schematics/' + foreign + '/collections')).status, 404);
  assert.equal((await call('/schematics/' + id() + '/collections')).status, 404);
  assert.equal((await call('/schematics/bad/collections')).status, 400);
});
integration('guarded metadata round-trips plain text and returns the next canonical version', async () => {
  const original = await current();
  const saved = await call('/schematics/' + assetId, 'PATCH', payload()); assert.equal(saved.status, 200); assert.equal(saved.data.name, original.name); assert.equal(saved.data.version, 1); assert.deepEqual(saved.data.currentCollections, []);
  assert.equal((await current()).name, original.name); assert.equal((await current()).description, ''); assert.deepEqual((await current()).file, original.file);
  const next = await call('/schematics/' + assetId, 'PATCH', payload({ expectedVersion: saved.data.version, description: 'Next' })); assert.equal(next.status, 200); assert.equal(next.data.version, 2); assert.equal((await current()).name, original.name);
});
integration('stale metadata and malformed guards reject before changing metadata or memberships', async () => {
  assert.equal((await call('/schematics/' + assetId, 'PATCH', payload({ expectedVersion: 1 }))).status, 409);
  assert.equal((await call('/schematics/' + assetId, 'PATCH', payload({ expectedVersion: true }))).status, 400);
  assert.equal((await call('/schematics/' + assetId, 'PATCH', payload({ expectedCollectionIds: [] }))).status, 400);
  assert.equal((await current()).description, 'Original'); assert.equal((await current()).__v, 0);
});
integration('guarded membership delta commits with metadata and rejects an obsolete set', async () => {
  const saved = await call('/schematics/' + assetId, 'PATCH', payload({ expectedCollectionIds: [], updatedCollections: [{ collection_id: String(first) }], removedCollections: [] }));
  assert.equal(saved.status, 200); assert.deepEqual(saved.data.currentCollections.map(item => item.collection_id), [String(first)]);
  const stale = await call('/schematics/' + assetId, 'PATCH', payload({ expectedVersion: 1, description: 'Must not save', expectedCollectionIds: [], updatedCollections: [{ collection_id: String(second) }], removedCollections: [] }));
  assert.equal(stale.status, 409); assert.equal(stale.data.code, 'SCHEMATIC_MEMBERSHIP_CONFLICT'); assert.equal((await current()).description, '');
  assert.deepEqual((await db.collection('collections').findOne({ _id: second })).schematics, []);
});
integration('a failed collection write rolls back the guarded metadata write', async t => {
  t.mock.method(Collection, 'updateMany', async () => { throw new Error('Injected membership write failure'); });
  const result = await call('/schematics/' + assetId, 'PATCH', payload({ expectedCollectionIds: [], updatedCollections: [{ collection_id: String(first) }], removedCollections: [] }));
  assert.equal(result.status, 500); assert.equal((await current()).description, 'Original'); assert.equal((await current()).__v, 0);
});
integration('concurrent copies of a guarded intent cannot both commit', async () => {
  const actor = await User.findById(ownerId);
  const execute = async () => {
    const req = { user: actor, headers: { authorization: actor.session_id }, params: { id: String(assetId) }, body: payload() };
    try { await updateReviewSchematic(req, { json: value => value }); return 200; } catch (error) { return error.status; }
  };
  assert.deepEqual((await Promise.all([execute(), execute()])).sort(), [200, 409]); assert.equal((await current()).__v, 1);
});
integration('delete checks version/permission in the transaction and keeps the bulk response contract', async () => {
  assert.equal((await call('/schematics/' + assetId, 'DELETE', { expectedVersion: 1 })).status, 409); assert.ok(await current());
  assert.equal((await call('/schematics/' + assetId, 'DELETE', { expectedVersion: 0 }, 'review-reader')).status, 403); assert.ok(await current());
  await db.collection('collections').updateOne({ _id: first }, { $set: { schematics: [assetId] } });
  const result = await call('/schematics/' + assetId, 'DELETE', { expectedVersion: 0 });
  assert.equal(result.status, 201); assert.equal(result.data.outcome, 'committed'); assert.deepEqual(result.data.succeededIds, [String(assetId)]); assert.equal(await current(), null);
  assert.deepEqual((await db.collection('collections').findOne({ _id: first })).schematics, []);
});
integration('current permissions and studio ownership are rechecked for guarded edits', async () => {
  assert.equal((await call('/schematics/' + assetId, 'PATCH', payload(), 'review-reader')).status, 403);
  assert.equal((await call('/schematics/' + foreign, 'PATCH', payload())).status, 404); assert.equal((await current()).description, 'Original');
});
integration('legacy documents without a stored version accept one guarded edit and reject its replay', async () => {
  await db.collection('schematics').updateOne({ _id: assetId }, { $unset: { __v: '' } });
  const record = await call('/schematics/' + assetId); assert.equal(record.data.__v, 0);
  const saved = await call('/schematics/' + assetId, 'PATCH', payload()); assert.equal(saved.status, 200); assert.equal(saved.data.version, 1);
  assert.equal((await call('/schematics/' + assetId, 'PATCH', payload())).status, 409); assert.equal((await current()).__v, 1);
});
integration('browser-style multipart review fields preserve the guard and membership delta', async () => {
  const form = new FormData();
  for (const [key, value] of Object.entries(payload({ expectedCollectionIds: [], updatedCollections: [{ collection_id: String(first) }], removedCollections: [] }))) form.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
  const result = await fetch(endpoint + '/schematics/' + assetId, { method: 'PATCH', headers: { authorization: 'review-owner' }, body: form });
  const data = await result.json(); assert.equal(result.status, 200); assert.equal(data.version, 1); assert.equal(data.name, payload().schematicName);
  assert.deepEqual(data.currentCollections.map(item => item.collection_id), [String(first)]);
});
