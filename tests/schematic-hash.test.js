const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, readFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const mongoose = require('mongoose');
const { contentHash, fileBytes, assertHashReady, HASH_INDEX, HASH_MIGRATION } = require('../utils/schematicHash');

// External services are faked; MongoDB queries and index enforcement are real.
let faweCalls = 0, imageCalls = 0, deletedImages = [], faweHook, imageHook, deleteHook;
const external = {
  async getFAWEString(...args) {
    faweCalls++;
    if (faweHook) await faweHook(...args);
    return { type: 'schem', upload: contentHash(args[1]) };
  },
  async uploadBase64ImageToS3() {
    if (imageHook) await imageHook();
    const key = `new-image-${++imageCalls}`;
    return { key, url: `https://example.test/${key}` };
  },
  async deleteFromS3(key) { if (deleteHook) await deleteHook(key); deletedImages.push(key); },
  async generatePresignedGetUrl(key) { return `https://example.test/${key}`; },
};
for (const path of ['../FAWE_string', '../utils/S3']) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports: external };
}
const Schematic = require('../models/schematic');
const User = require('../models/user');
const Collection = require('../models/collection');
const shared = require('../controllers/schematics/methods/shared');
let context, tagId;
shared.resolveStudioContext = async () => context;
const upload = require('../controllers/schematics/methods/uploadSchematic');
const update = require('../controllers/schematics/methods/updateSchematic');
const refresh = require('../controllers/schematics/methods/getSchematicFAWEString');
const { runMigration } = require('../scripts/schematic-content-hash');
const { schematicUpload, schematicHandler } = require('../middleware/schematicUpload');

function response() {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
    set() { return this; },
    vary() { return this; },
  });
}
function request(bytes = 'file-A', overrides = {}) {
  return { user: { _id: context.ownerUser._id, role: 'owner', permissions: { schematic: { edit_schematic: true } } }, file: { originalname: 'test.schem', buffer: Buffer.from(bytes) },
    body: { schematicName: 'Test', tag_ids: JSON.stringify([String(tagId)]), image: 'data:image/png;base64,eA==' }, ...overrides };
}
function document(bytes = 'file-A', values = {}) {
  return { name: 'Test', studio_id: context.studio._id, tags: ['stone'], tag_ids: [tagId], file: Buffer.from(bytes), content_hash: contentHash(Buffer.from(bytes)),
    image: { key: 'old-image', url: 'https://example.test/old-image' }, original_file_name: 'test.schem', __v: 0, ...values };
}
let reportDirectory;
let reportCounter = 0;
function migration(mode, extra = {}) {
  return runMigration(mongoose.connection.db, { mode, reportPath: join(reportDirectory, `${++reportCounter}.jsonl`), ...extra });
}
const uri = process.env.HASH_TEST_DB;
const integration = uri ? test : test.skip;
before(async () => {
  if (!uri) return;
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/schematic_hash_test(?:[?]|$)/.test(uri)) {
    throw new Error('HASH_TEST_DB must target local schematic_hash_test only.');
  }
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  reportDirectory = await mkdtemp(join(tmpdir(), 'hash-tests-'));
});
beforeEach(async () => {
  if (!uri) return;
  await mongoose.connection.dropDatabase();
  const ownerId = new mongoose.Types.ObjectId();
  const studioId = new mongoose.Types.ObjectId();
  const collectionId = new mongoose.Types.ObjectId();
  context = { ownerUser: { _id: ownerId, collections: [collectionId] }, studio: { _id: studioId } };
  await mongoose.connection.db.collection('users').insertOne({ _id: ownerId, schematics: [], collections: [collectionId] });
  await mongoose.connection.db.collection('studios').insertOne({ _id: studioId, owner_user_id: ownerId });
  await mongoose.connection.db.collection('collections').insertOne({ _id: collectionId, schematics: [] });
  tagId = new mongoose.Types.ObjectId();
  await mongoose.connection.db.collection('tags').insertOne({ _id: tagId, studio_id: studioId, name: 'stone', normalized_name: 'stone', __v: 0, reference_revision: 0 });
  await Schematic.collection.createIndex({ studio_id: 1, content_hash: 1 }, { unique: true, name: HASH_INDEX });
  faweCalls = imageCalls = 0; deletedImages = []; faweHook = imageHook = deleteHook = undefined;
});
after(async () => {
  if (!uri) return;
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await rm(reportDirectory, { recursive: true, force: true });
});

test('SHA-256 hashes exact bytes and BSON binary without unused capacity', () => {
  const bytes = Buffer.from('abc');
  assert.equal(contentHash(bytes), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.notEqual(contentHash(bytes), contentHash(Buffer.from('abd')));
  const binary = new mongoose.mongo.Binary(); binary.put(97); binary.put(98); binary.put(99);
  assert.equal(binary.buffer.length > binary.position, true);
  assert.deepEqual(fileBytes(binary), bytes);
  assert.equal(contentHash(binary), contentHash(bytes));
  assert.throws(() => contentHash({ data: [97] }));
});

integration('upload persists hash; early duplicate reads only ID and skips external work', async () => {
  const first = response(); await upload(request(), first); assert.equal(first.statusCode, 201);
  assert.equal(await Schematic.countDocuments(), 1);
  const queries = [];
  mongoose.set('debug', (collection, method, ...args) => { if (collection === 'schematics') queries.push({ method, args }); });
  try {
    const second = response(); await upload(request(), second);
    assert.equal(second.statusCode, 400); assert.equal(second.body.code, 'SCHEMATIC_DUPLICATE');
  } finally { mongoose.set('debug', false); }
  assert.equal(faweCalls, 1); assert.equal(imageCalls, 1);
  assert.equal(queries.some(q => q.method === 'find'), false);
  const lookup = queries.find(q => q.method === 'findOne');
  assert.deepEqual(lookup.args[1].projection, { _id: 1 });
});

integration('actual unique index permits same bytes across studios and rejects concurrent same-studio uploads', async () => {
  let waiting = 0, unblock;
  const barrier = new Promise(resolve => { unblock = resolve; });
  faweHook = async () => { if (++waiting === 2) unblock(); await barrier; };
  const responses = [response(), response()];
  await Promise.all(responses.map(r => upload(request(), r)));
  assert.deepEqual(responses.map(r => r.statusCode).sort(), [201, 400]);
  assert.equal(await Schematic.countDocuments(), 1); assert.equal(deletedImages.length, 1);
  faweHook = undefined;
  context = { ...context, studio: { _id: new mongoose.Types.ObjectId() } };
  tagId = new mongoose.Types.ObjectId();
  await mongoose.connection.db.collection('tags').insertOne({ _id: tagId, studio_id: context.studio._id, name: 'stone', normalized_name: 'stone', __v: 0, reference_revision: 0 });
  const other = response(); await upload(request(), other); assert.equal(other.statusCode, 201);
  assert.equal(await Schematic.countDocuments(), 2);
});

integration('replacement with own bytes succeeds; duplicate replacement has no membership/image effects', async () => {
  const a = await Schematic.create(document());
  await Schematic.create(document('file-B'));
  const own = response(); await update(request('file-A', { params: { id: a._id } }), own);
  assert.equal(own.statusCode, 200);
  const images = imageCalls, deletes = deletedImages.length;
  const duplicate = response();
  await update(request('file-B', { params: { id: a._id }, body: { ...request().body, updatedCollections: JSON.stringify([{ collection_id: String(context.ownerUser.collections[0]) }]) } }), duplicate);
  assert.equal(duplicate.body.code, 'SCHEMATIC_DUPLICATE');
  assert.equal(imageCalls, images); assert.equal(deletedImages.length, deletes);
  assert.equal((await Collection.findById(context.ownerUser.collections[0]).lean()).schematics.length, 0);
});

integration('stale same-byte replacement is rejected; file/hash/FAWE stay together', async () => {
  const a = await Schematic.create(document());
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  faweHook = async (_, bytes) => { if (bytes.toString() === 'file-A') { entered(); await gate; } };
  const stale = response(); const pending = update(request('file-A', { params: { id: a._id } }), stale);
  await started;
  const winner = response(); await update(request('file-B', { params: { id: a._id } }), winner);
  assert.equal(winner.statusCode, 200); release(); await pending;
  assert.equal(stale.body.code, 'SCHEMATIC_EDIT_CONFLICT');
  const stored = await Schematic.findById(a._id);
  assert.equal(stored.file.toString(), 'file-B'); assert.equal(stored.content_hash, contentHash(stored.file));
  assert.ok(stored.fawe_string.endsWith(contentHash(stored.file)));
  assert.ok(!deletedImages.includes(stored.image.key));
});

integration('stale FAWE refresh cannot overwrite a replacement string', async () => {
  const a = await Schematic.create(document('file-A', { last_updated: new Date(0) }));
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  faweHook = async (_, bytes) => { if (bytes.toString() === 'file-A') { entered(); await gate; } };
  const stale = response(); const pending = refresh({ user: { permissions: { schematic: { get_schematic: true } } }, params: { id: String(a._id) } }, stale);
  await started;
  await update(request('file-B', { params: { id: a._id } }), response());
  release(); await pending;
  assert.equal(stale.statusCode, 409);
  const stored = await Schematic.findById(a._id);
  assert.ok(stored.fawe_string.endsWith(contentHash(stored.file)));
});

integration('metadata-only edit retains hash and does not call FAWE', async () => {
  const a = await Schematic.create(document());
  const result = response(); await update({ ...request(), file: undefined, params: { id: a._id }, body: { schematicName: 'Renamed', tag_ids: [String(tagId)] } }, result);
  assert.equal(result.statusCode, 200); assert.equal(faweCalls, 0);
  const stored = await Schematic.findById(a._id);
  assert.equal(stored.content_hash, a.content_hash);
  assert.equal(stored.last_updated.getTime(), a.last_updated.getTime());
});

integration('unowned collection is rejected before external work', async () => {
  const result = response();
  await upload(request('A', { body: { ...request().body, collectionsList: JSON.stringify([{ collection_id: String(new mongoose.Types.ObjectId()) }]) } }), result);
  assert.equal(result.statusCode, 403); assert.equal(faweCalls, 0); assert.equal(imageCalls, 0);
});

integration('failed collection linking returns saved status and warning after exactly one retry', async () => {
  const original = Collection.updateOne; let calls = 0;
  Collection.updateOne = async () => { calls++; throw new Error('simulated link failure'); };
  try {
    const result = response();
    await upload(request('A', { body: { ...request().body, collectionsList: JSON.stringify([{ collection_id: String(context.ownerUser.collections[0]) }]) } }), result);
    assert.equal(result.statusCode, 201); assert.equal(result.body.warnings.length, 1); assert.equal(calls, 2);
    const saved = await Schematic.findById(result.body.schematic_id); assert.ok(saved); assert.ok(!deletedImages.includes(saved.image.key));
  } finally { Collection.updateOne = original; }
});

integration('save committed but acknowledgment failed: retain its image and report uncertainty', async () => {
  const original = mongoose.startSession;
  mongoose.startSession = async function (...args) {
    const session = await original.apply(this, args);
    const commit = session.commitTransaction.bind(session);
    session.commitTransaction = async () => { await commit(); throw new Error('simulated lost acknowledgment'); };
    return session;
  };
  try {
    const result = response(); await upload(request(), result);
    assert.equal(result.statusCode, 500); assert.equal(result.body.code, 'SCHEMATIC_SAVE_UNCERTAIN');
    const stored = await Schematic.findById(result.body.schematic_id); assert.ok(stored); assert.deepEqual(deletedImages, []);
  } finally { mongoose.startSession = original; }
});

integration('definite validation failure cleans new image, FAWE failure uploads none', async () => {
  const result = response(); await upload(request('A', { body: { ...request().body, schematicName: '' } }), result);
  assert.equal(result.statusCode, 400); assert.equal(await Schematic.countDocuments(), 0); assert.equal(deletedImages.length, 1);
  faweHook = async () => { throw new Error('simulated FAWE failure'); };
  const next = response(); await upload(request('B'), next); assert.equal(next.statusCode, 500); assert.equal(imageCalls, 1);
});

integration('migration backfills exact binary, initializes version, verifies and unlocks readiness', async () => {
  await Schematic.collection.dropIndex(HASH_INDEX);
  const initial = document('migration'); delete initial.content_hash; delete initial.__v;
  const inserted = await Schematic.collection.insertOne(initial);
  await assert.rejects(assertHashReady(mongoose.connection.db));
  const audit = await migration('audit'); assert.equal(audit.missingVersions, 1);
  assert.equal((await Schematic.collection.findOne({ _id: inserted.insertedId })).content_hash, undefined);
  await assert.rejects(migration('backfill'), /--offline/);
  await migration('backfill', { offline: true });
  const stored = await Schematic.findById(inserted.insertedId).lean();
  assert.equal(stored.content_hash, contentHash(Buffer.from('migration'))); assert.equal(stored.__v, 0);
  assert.equal(stored.image.key, initial.image.key);
  await migration('verify'); await migration('finalize', { offline: true });
  await assertHashReady(mongoose.connection.db);
  await migration('backfill', { offline: true });
  await assert.rejects(assertHashReady(mongoose.connection.db));
});

integration('migration detects duplicates, invalid ownership, and invalid binary without deleting records', async () => {
  await Schematic.collection.dropIndex(HASH_INDEX);
  const a = document('dupe'); delete a.content_hash;
  await Schematic.collection.insertMany([a, { ...a, _id: new mongoose.Types.ObjectId() }, { ...document('bad'), studio_id: null }, { ...document(), file: 'not binary' }]);
  await assert.rejects(migration('audit'), error => error.summary.errors === 2 && error.summary.duplicates === 1);
  assert.equal(await Schematic.countDocuments(), 4);
  const report = await readFile(join(reportDirectory, `${reportCounter}.jsonl`), 'utf8');
  assert.ok(report.includes('duplicate')); assert.ok(!report.includes('not binary'));
  await assert.rejects(migration('finalize', { offline: true }));
  assert.equal((await mongoose.connection.db.collection('app_migrations').findOne({ _id: HASH_MIGRATION })).complete, false);
});

integration('migration detects stale hash and restart recomputes it', async () => {
  const a = await Schematic.create(document());
  await Schematic.collection.updateOne({ _id: a._id }, { $set: { content_hash: '0'.repeat(64) } });
  await assert.rejects(migration('verify'));
  await migration('backfill', { offline: true });
  await migration('verify');
});

integration('readiness rejects incorrect index even with completed marker', async () => {
  await mongoose.connection.db.collection('app_migrations').insertOne({ _id: HASH_MIGRATION, complete: true });
  await assertHashReady(mongoose.connection.db);
  await Schematic.collection.dropIndex(HASH_INDEX);
  await Schematic.collection.createIndex({ studio_id: 1, content_hash: 1 }, { name: HASH_INDEX });
  await assert.rejects(assertHashReady(mongoose.connection.db));
});

function multipart(bytes) {
  const boundary = 'hash-test-boundary';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="schematicFile"; filename="test.schem"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const req = new PassThrough(); req.headers = { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length) }; req.method = 'POST';
  return { req, body };
}

test('multipart admission rejects busy before buffering, enforces size, and releases handler slot', async () => {
  const first = multipart(Buffer.from('abc')); const res = response();
  const parsed = new Promise(resolve => schematicUpload(first.req, res, resolve)); first.req.end(first.body); await parsed;
  assert.equal(first.req.file.buffer.toString(), 'abc');
  const second = multipart(Buffer.from('xyz')); const rejected = response(); schematicUpload(second.req, rejected, () => assert.fail('busy upload admitted'));
  assert.equal(rejected.statusCode, 503); assert.equal(second.req.readableLength, 0);
  // Client disconnect does not release a still-running handler.
  res.emit('close');
  const third = response(); schematicUpload(multipart(Buffer.from('x')).req, third, () => assert.fail()); assert.equal(third.statusCode, 503);
  await new Promise(resolve => {
    schematicHandler(async () => {})(first.req, res, assert.fail);
    setImmediate(resolve);
  });
  const oversized = multipart(Buffer.alloc(10 * 1024 * 1024 + 1)); const limit = response();
  const done = new Promise(resolve => { limit.json = function (body) { this.body = body; resolve(); return this; }; });
  schematicUpload(oversized.req, limit, () => assert.fail('oversize admitted')); oversized.req.end(oversized.body); await done;
  assert.equal(limit.statusCode, 413);
  const valid = multipart(Buffer.alloc(10 * 1024 * 1024)); const finalRes = response();
  const finalParsed = new Promise(resolve => schematicUpload(valid.req, finalRes, resolve)); valid.req.end(valid.body); await finalParsed;
  assert.equal(valid.req.file.buffer.length, 10 * 1024 * 1024);
  const atLimit = response(); schematicUpload(multipart(Buffer.from('x')).req, atLimit, () => assert.fail('second max-size operation admitted'));
  assert.equal(atLimit.statusCode, 503);
  valid.req.finishSchematicOperation();
});

integration('both HTTP upload routes share validation, admission, and duplicate behavior', async () => {
  const express = require('express'); const app = express();
  app.use('/schematics', require('../routers/schematics_router'));
  app.use('/upload-schematic-to-collection', require('../routes/api/collection/uploadSchematicToCollection'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    function form() { const data = new FormData(); data.set('schematicFile', new Blob(['http-file']), 'http.schem'); data.set('tag_ids', JSON.stringify([String(tagId)])); data.set('schematicName', 'HTTP'); data.set('image', 'data:image/png;base64,eA=='); return data; }
    const one = await fetch(`${endpoint}/schematics/upload`, { method: 'POST', body: form() }); assert.equal(one.status, 201); await one.json();
    const two = await fetch(`${endpoint}/upload-schematic-to-collection`, { method: 'POST', body: form() }); assert.equal(two.status, 400); assert.equal((await two.json()).code, 'SCHEMATIC_DUPLICATE');
  } finally { await new Promise(resolve => server.close(resolve)); }
});


integration('uncertain replacement acknowledgment preserves both images for inspection', async () => {
  const saved = await Schematic.create(document());
  const original = mongoose.startSession;
  mongoose.startSession = async function (...args) {
    const session = await original.apply(this, args);
    const commit = session.commitTransaction.bind(session);
    session.commitTransaction = async () => { await commit(); throw new Error('simulated update acknowledgment loss'); };
    return session;
  };
  try {
    const result = response(); await update(request('new-bytes', { params: { id: saved._id } }), result);
    assert.equal(result.body.code, 'SCHEMATIC_SAVE_UNCERTAIN'); assert.deepEqual(deletedImages, []);
    const stored = await Schematic.findById(saved._id); assert.equal(stored.content_hash, contentHash(stored.file));
    assert.equal(stored.image.key, 'new-image-1');
  } finally { mongoose.startSession = original; }
});

integration('image service failure keeps original file and image; cleanup failure does not turn success into failure', async () => {
  const saved = await Schematic.create(document());
  imageHook = async () => { throw new Error('simulated S3 failure'); };
  const failed = response(); await update(request('new-bytes', { params: { id: saved._id } }), failed);
  assert.equal(failed.statusCode, 500);
  let stored = await Schematic.findById(saved._id); assert.equal(stored.file.toString(), 'file-A'); assert.deepEqual(deletedImages, []);
  imageHook = undefined;
  deleteHook = async () => { throw new Error('simulated image cleanup failure'); };
  const success = response(); await update(request('new-bytes', { params: { id: saved._id } }), success);
  assert.equal(success.statusCode, 200);
  stored = await Schematic.findById(saved._id); assert.equal(stored.image.key, 'new-image-1');
});

integration('interrupted backfill invalidates readiness and can restart safely', async () => {
  await Schematic.collection.dropIndex(HASH_INDEX);
  await Schematic.collection.insertMany([document('a'), document('b')].map(({content_hash, __v, ...d}) => d));
  const prototype = mongoose.mongo.Collection.prototype;
  const original = prototype.updateOne;
  let writes = 0;
  prototype.updateOne = async function (...args) { if (this.collectionName === 'schematics' && ++writes === 2) throw new Error('simulated migration interruption'); return original.apply(this, args); };
  try { await assert.rejects(migration('backfill', { offline: true })); }
  finally { prototype.updateOne = original; }
  await assert.rejects(assertHashReady(mongoose.connection.db));
  await migration('backfill', { offline: true }); await migration('finalize', { offline: true });
  await assertHashReady(mongoose.connection.db);
});

integration('failed index creation blocks readiness; rollback keeps records and unrelated indexes', async () => {
  await Schematic.create(document());
  await Schematic.collection.dropIndex(HASH_INDEX);
  await Schematic.collection.createIndex({ name: 1 }, { name: HASH_INDEX });
  await assert.rejects(migration('finalize', { offline: true }));
  assert.equal((await mongoose.connection.db.collection('app_migrations').findOne({ _id: HASH_MIGRATION })).complete, false);
  await assert.rejects(migration('rollback', { offline: true }), /unexpected index/);
  await Schematic.collection.dropIndex(HASH_INDEX);
  await Schematic.collection.createIndex({ name: 1 }, { name: 'keep_name' });
  await migration('finalize', { offline: true });
  await assert.rejects(migration('rollback'), /--offline/);
  await migration('rollback', { offline: true });
  assert.equal(await Schematic.countDocuments(), 1);
  assert.ok((await Schematic.collection.indexes()).some(index => index.name === 'keep_name'));
  await assert.rejects(assertHashReady(mongoose.connection.db));
});

test('aborted multipart request releases admission before any handler starts', async () => {
  const aborted = multipart(Buffer.from('partial')); const res = response();
  schematicUpload(aborted.req, res, () => assert.fail('aborted request reached handler'));
  aborted.req.emit('aborted'); aborted.req.destroy();
  const valid = multipart(Buffer.from('ok')); const next = response();
  const parsed = new Promise(resolve => schematicUpload(valid.req, next, resolve)); valid.req.end(valid.body); await parsed;
  aborted.req.finishSchematicOperation();
  const stillBusy = response(); schematicUpload(multipart(Buffer.from('x')).req, stillBusy, () => assert.fail('old cleanup released new request'));
  assert.equal(stillBusy.statusCode, 503);
  valid.req.finishSchematicOperation();
});

integration('descriptions save on upload/edit; older clients preserve them and can explicitly clear them', async () => {
  const created = response();
  await upload(request('description-file', { body: { ...request().body, description: '  Mossy bridge over water.  ' } }), created);
  assert.equal(created.statusCode, 201);
  const saved = await Schematic.findById(created.body.schematic_id).lean();
  assert.equal(saved.description, 'Mossy bridge over water.');
  const metadata = { ...request().body, schematicName: 'Renamed bridge' };
  const edited = response();
  await update(request(undefined, { file: undefined, params: { id: saved._id }, body: metadata }), edited);
  assert.equal(edited.statusCode, 200);
  assert.equal((await Schematic.findById(saved._id).lean()).description, saved.description);
  const clear = response();
  await update(request(undefined, { file: undefined, params: { id: saved._id }, body: { ...metadata, description: '' } }), clear);
  assert.equal(clear.statusCode, 200);
  assert.equal((await Schematic.findById(saved._id).lean()).description, '');
});

integration('invalid descriptions fail before external upload/replacement work', async () => {
  const created = response();
  await upload(request('bad-description', { body: { ...request().body, description: { invalid: true } } }), created);
  assert.equal(created.statusCode, 400);
  assert.equal(created.body.code, 'INVALID_SCHEMATIC_DESCRIPTION');
  const existing = await Schematic.create(document());
  const edited = response();
  await update(request('replacement', { params: { id: existing._id }, body: { ...request().body, description: 'x'.repeat(5001) } }), edited);
  assert.equal(edited.statusCode, 400);
  assert.equal(faweCalls, 0); assert.equal(imageCalls, 0);
  assert.equal((await Schematic.findById(existing._id).lean()).content_hash, existing.content_hash);
});
