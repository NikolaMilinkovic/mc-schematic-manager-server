const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const { createHash } = require('node:crypto');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { join } = require('node:path');

let faweHook;
const external = {
  async getFAWEString() {
    if (faweHook) return faweHook();
    return { type: 'schem', upload: 'https://example.test/fresh' };
  },
  async deleteFromS3() {},
};
for (const path of ['../FAWE_string', '../utils/S3']) {
  const key = require.resolve(path);
  require.cache[key] = { id: key, filename: key, loaded: true, exports: external };
}
const User = require('../models/user');
const StudioUser = require('../models/studioUser');
const Schematic = require('../models/schematic');
const PersonalState = require('../models/schematicPersonalState');
const Receipt = require('../models/schematicRetrievalReceipt');
const libraryGuard = require('../utils/libraryGuard');
const {
  setFavorite, issueRetrievalReceipt, recordRetrieval, personalFailure,
} = require('../utils/schematicPersonalState');
const { deleteSchematics, updateMembership } = require('../utils/schematicBulk');
const { preparePersonalState } = require('../scripts/schematic-personal-state');

const uri = process.env.PERSONAL_WRITES_TEST_DB;
const integration = (name, run) => test(name, { skip: !uri, timeout: 20000 }, run);
const id = () => new mongoose.Types.ObjectId();
const digest = (value) => createHash('sha256').update(value).digest('hex');
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
let db, owner, member, reader, foreignOwner, studioId, foreignStudioId, assetIds, collectionId;
let server, endpoint;
const app = express();
app.locals.personalSchematics = { enabled: true, storageReady: true, apiReady: false };
app.use(express.json());
app.use(require('../routes/api/authenticateUser'));
app.use((req, res, next) => { res.vary('Origin'); res.vary('Accept-Encoding'); next(); });
app.use('/schematics', require('../routers/schematic_personal_router'));
app.use('/schematics', require('../routers/schematic_bulk_router'));
app.get('/schematics/:id/fawe-string', require('../controllers/schematics/methods/getSchematicFAWEString'));
app.delete('/schematics/:id', require('../controllers/schematics/methods/removeSchematic'));
app.use('/remove-studio-user', require('../routes/api/removeStudioUser'));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  return res.status(error.status || 500).json({ message: 'Invalid request.' });
});

function req(actor = owner) {
  return { user: actor, headers: { authorization: actor.session_id }, app };
}
function personalIdentity(actor = owner, schematicId = assetIds[0]) {
  return {
    studio_id: studioId, actor_kind: actor.constructor.modelName,
    actor_id: actor._id, schematic_id: schematicId,
  };
}
async function call(method, path, body, credential = owner.session_id) {
  return fetch(`${endpoint}${path}`, {
    method, headers: { authorization: credential, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

before(async () => {
  if (!uri) return;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/schematic_personal_writes_test(?:\?[^#]*)?$/,
    'PERSONAL_WRITES_TEST_DB must target local schematic_personal_writes_test only.');
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  db = mongoose.connection.db;
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  if (!db) return;
  await db.dropDatabase();
  await preparePersonalState(db, { offline: true });
  faweHook = undefined;
  app.locals.personalSchematics = { enabled: true, storageReady: true, apiReady: false };
  studioId = id(); foreignStudioId = id(); collectionId = id(); assetIds = [id(), id()];
  const permissions = { schematic: { get_schematic: true, edit_schematic: false, remove_schematic: true } };
  owner = User.hydrate({ _id: id(), username: 'owner', password: 'test', session_id: 'owner-token',
    role: 'owner', permissions, collections: [collectionId], schematics: assetIds });
  foreignOwner = User.hydrate({ _id: id(), username: 'foreign', password: 'test', session_id: 'foreign-token',
    role: 'owner', permissions, collections: [], schematics: [] });
  member = StudioUser.hydrate({ _id: id(), username: 'member', password: 'test', custom_id: 'member-custom',
    role: 'studio_user', session_id: 'member-token', parent_user_id: owner._id, permissions });
  reader = StudioUser.hydrate({ _id: id(), username: 'reader', password: 'test', custom_id: 'reader-custom',
    role: 'studio_user', session_id: 'reader-token', parent_user_id: owner._id,
    permissions: { schematic: { get_schematic: false, edit_schematic: false, remove_schematic: false } } });
  owner.studio.users = [member._id, reader._id];
  await db.collection('users').insertMany([owner.toObject(), foreignOwner.toObject()]);
  await db.collection('studiousers').insertMany([member.toObject(), reader.toObject()]);
  await db.collection('studios').insertMany([
    { _id: studioId, owner_user_id: owner._id }, { _id: foreignStudioId, owner_user_id: foreignOwner._id },
  ]);
  await db.collection('schematics').insertMany(assetIds.map((_id) => ({
    _id, studio_id: studioId, name: 'Asset', file: Buffer.from('bytes'), fawe_string: '//schematic load test',
    original_file_name: 'test.schem', image: { key: 'image', url: 'https://example.test/image' },
    last_updated: new Date(), created_at: new Date(0), __v: 7,
  })));
  await db.collection('collections').insertOne({ _id: collectionId, schematics: assetIds, __v: 2, last_updated: new Date(0) });
});
after(async () => {
  try {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (db) await db.dropDatabase();
  } finally { await mongoose.disconnect(); }
});

test('personal errors distinguish uncertain outcomes and sanitize internal errors', () => {
  const response = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  personalFailure(response, Object.assign(new Error('secret'), { commitUncertain: true }));
  assert.equal(response.code, 503);
  assert.equal(response.body.code, 'PERSONAL_OUTCOME_UNKNOWN');
  assert.ok(!JSON.stringify(response.body).includes('secret'));
  personalFailure(response, new Error('secret'));
  assert.equal(response.code, 500);
  assert.ok(!JSON.stringify(response.body).includes('secret'));
});

integration('favorite desired state is idempotent, private and preserves usage/assets/memberships', async () => {
  const beforeAssets = await db.collection('schematics').find().toArray();
  const beforeCollection = await db.collection('collections').findOne({ _id: collectionId });
  const unset = await setFavorite(req(), String(assetIds[0]), false);
  assert.equal(unset.personal_revision, 0);
  assert.equal(await PersonalState.countDocuments(), 0);
  const first = await setFavorite(req(), String(assetIds[0]), true);
  assert.equal(first.is_favorite, true);
  assert.equal(first.personal_revision, 1);
  assert.deepEqual(await setFavorite(req(), String(assetIds[0]), true), first);
  await setFavorite(req(member), String(assetIds[0]), true);
  await setFavorite(req(reader), String(assetIds[0]), true);
  const token = await issueRetrievalReceipt(req(), String(assetIds[0]));
  const counted = await recordRetrieval(req(), String(assetIds[0]), token);
  assert.equal(counted.is_favorite, true);
  assert.equal(counted.personal_revision, 2);
  const removed = await setFavorite(req(), String(assetIds[0]), false);
  assert.equal(removed.favorited_at, null);
  assert.equal(removed.retrieval_count, 1);
  assert.equal(removed.personal_revision, 3);
  assert.deepEqual(await setFavorite(req(), String(assetIds[0]), false), removed);
  const readded = await setFavorite(req(), String(assetIds[0]), true);
  assert.equal(readded.personal_revision, 4);
  assert.ok(readded.favorited_at >= first.favorited_at);
  assert.equal(await PersonalState.countDocuments(), 3);
  assert.deepEqual(await db.collection('schematics').find().toArray(), beforeAssets);
  assert.deepEqual(await db.collection('collections').findOne({ _id: collectionId }), beforeCollection);
  const afterOwner = await User.findById(owner._id).lean();
  assert.equal(afterOwner.collection_layout_revision, owner.collection_layout_revision);
});

integration('concurrent first writes and desired-state changes retain one row and monotonic revision', async () => {
  const same = await Promise.all(Array.from({ length: 8 }, () => setFavorite(req(), String(assetIds[0]), true)));
  assert.ok(same.every((row) => row.personal_revision === 1));
  await Promise.all(Array.from({ length: 8 }, (_, index) => setFavorite(req(), String(assetIds[0]), Boolean(index % 2))));
  assert.equal(await PersonalState.countDocuments(), 1);
  const row = await PersonalState.findOne(personalIdentity()).lean();
  assert.ok(row.revision >= 2 && row.revision <= 9);
});

integration('mutation routes reject malformed payloads/IDs and foreign assets without leaking identity', async () => {
  const path = `/schematics/${assetIds[0]}/favorite`;
  for (const body of [{}, null, [], { favorite: 'true' }, { favorite: true, actor_id: String(foreignOwner._id) }]) {
    assert.equal((await call('PUT', path, body)).status, 400);
  }
  assert.equal((await call('PUT', '/schematics/bad/favorite', { favorite: true })).status, 400);
  assert.equal((await call('PUT', path, { favorite: true }, foreignOwner.session_id)).status, 404);
  assert.equal((await call('PUT', path, { favorite: true }, 'invalid-token')).status, 401);
  const res = await call('PUT', path, { favorite: true }, reader.session_id);
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(await res.json()).sort(), [
    'schematic_id', 'is_favorite', 'favorited_at', 'retrieval_count', 'last_retrieved_at', 'personal_revision',
  ].sort());
  for (const body of [{}, { receipt: 'bad' }, { receipt: 'a'.repeat(43), count: 99 }]) {
    assert.equal((await call('POST', `/schematics/${assetIds[0]}/retrievals`, body)).status, 400);
  }
  app.locals.personalSchematics.enabled = false;
  assert.equal((await call('PUT', path, { favorite: true })).status, 503);
  assert.equal((await call('POST', `/schematics/${assetIds[0]}/retrievals`, { receipt: 'a'.repeat(43) })).status, 503);
});

integration('distinct receipts count separately; duplicate/concurrent acknowledgments preserve count/time/revision', async () => {
  const tokens = await Promise.all([issueRetrievalReceipt(req(), String(assetIds[0])), issueRetrievalReceipt(req(), String(assetIds[0]))]);
  assert.notEqual(tokens[0], tokens[1]);
  const stored = await Receipt.findById(digest(tokens[0])).lean();
  assert.equal(stored.credential_digest, digest(owner.session_id));
  assert.equal(stored.expires_at - stored.issued_at, 600_000);
  assert.equal(stored.purge_at - stored.expires_at, 300_000);
  assert.ok(!JSON.stringify(stored).includes(tokens[0]));
  const copies = await Promise.all(Array.from({ length: 6 }, () => recordRetrieval(req(), String(assetIds[0]), tokens[1])));
  assert.ok(copies.every((row) => row.retrieval_count === 1 && row.personal_revision === 1));
  const time = copies[0].last_retrieved_at;
  assert.ok(copies.every((row) => Number(row.last_retrieved_at) === Number(time)));
  assert.deepEqual(await recordRetrieval(req(), String(assetIds[0]), tokens[1]), copies[0]);
  const second = await recordRetrieval(req(), String(assetIds[0]), tokens[0]);
  assert.equal(second.retrieval_count, 2);
  assert.ok(second.last_retrieved_at >= time);
  const duplicate = await recordRetrieval(req(), String(assetIds[0]), tokens[1]);
  assert.deepEqual(duplicate, second);
});

integration('receipts reject actor/session/asset/purpose mismatch, tampering, expiry and deleted records', async () => {
  const token = await issueRetrievalReceipt(req(), String(assetIds[0]));
  for (const [actor, asset] of [[member, assetIds[0]], [foreignOwner, assetIds[0]], [owner, assetIds[1]]]) {
    await assert.rejects(recordRetrieval(req(actor), String(asset), token), (error) => error.status === 404);
  }
  await assert.rejects(recordRetrieval(req(), String(assetIds[0]), 'z'.repeat(43)), (error) => [400, 404].includes(error.status));
  await Receipt.updateOne({ _id: digest(token) }, { $set: { purpose: 'preview' } });
  await assert.rejects(recordRetrieval(req(), String(assetIds[0]), token), (error) => error.status === 404);
  await Receipt.updateOne({ _id: digest(token) }, { $set: { purpose: 'fawe-copy', expires_at: new Date(0) } });
  await assert.rejects(recordRetrieval(req(), String(assetIds[0]), token), (error) => error.status === 410);
  await Receipt.deleteOne({ _id: digest(token) });
  await assert.rejects(recordRetrieval(req(), String(assetIds[0]), token), (error) => error.status === 404);
  assert.equal(await PersonalState.countDocuments(), 0);
  assert.equal(await Receipt.countDocuments(), 0);
  const oldToken = await issueRetrievalReceipt(req(), String(assetIds[0]));
  await User.updateOne({ _id: owner._id }, { $set: { session_id: 'new-session' } });
  await assert.rejects(recordRetrieval(req(), String(assetIds[0]), oldToken), (error) => error.status === 401);
  const current = User.hydrate({ ...owner.toObject(), session_id: 'new-session' });
  await assert.rejects(recordRetrieval(req(current), String(assetIds[0]), oldToken), (error) => error.status === 404);
});

integration('current retrieval permission is required for owners/members, including duplicate acknowledgments', async () => {
  const token = await issueRetrievalReceipt(req(), String(assetIds[0]));
  await recordRetrieval(req(), String(assetIds[0]), token);
  await User.updateOne({ _id: owner._id }, { $set: { 'permissions.schematic.get_schematic': false } });
  await assert.rejects(recordRetrieval(req(), String(assetIds[0]), token), (error) => error.status === 403);
  await assert.rejects(issueRetrievalReceipt(req(), String(assetIds[0])), (error) => error.status === 403);
  await assert.rejects(issueRetrievalReceipt(req(reader), String(assetIds[0])), (error) => error.status === 403);
  assert.equal((await call('GET', `/schematics/${assetIds[0]}/fawe-string`)).status, 403);
});

integration('counter overflow and write failures roll back receipt consumption', async (t) => {
  const token = await issueRetrievalReceipt(req(), String(assetIds[0]));
  await PersonalState.create({ ...personalIdentity(), retrieval_count: Number.MAX_SAFE_INTEGER });
  await assert.rejects(recordRetrieval(req(), String(assetIds[0]), token), (error) => error.code === 'PERSONAL_COUNTER_OVERFLOW');
  assert.equal((await Receipt.findById(digest(token)).lean()).consumed_at, null);
  await PersonalState.updateOne(personalIdentity(), { $set: { retrieval_count: 0, revision: Number.MAX_SAFE_INTEGER } });
  await assert.rejects(setFavorite(req(), String(assetIds[0]), true), (error) => error.code === 'PERSONAL_COUNTER_OVERFLOW');
  await PersonalState.updateOne(personalIdentity(), { $set: { revision: 0 } });
  const original = PersonalState.findOneAndUpdate;
  t.mock.method(PersonalState, 'findOneAndUpdate', () => { throw new Error('forced personal write failure'); });
  await assert.rejects(recordRetrieval(req(), String(assetIds[0]), token), /forced personal write failure/);
  assert.equal((await Receipt.findById(digest(token)).lean()).consumed_at, null);
  PersonalState.findOneAndUpdate = original;
  assert.equal((await recordRetrieval(req(), String(assetIds[0]), token)).retrieval_count, 1);
});

integration('last-retrieved time is monotonic even when an existing timestamp is ahead of DB time', async () => {
  const future = new Date(Date.now() + 86_400_000);
  await PersonalState.create({ ...personalIdentity(), retrieval_count: 2, revision: 2, last_retrieved_at: future });
  const token = await issueRetrievalReceipt(req(), String(assetIds[0]));
  const row = await recordRetrieval(req(), String(assetIds[0]), token);
  assert.equal(row.retrieval_count, 3);
  assert.deepEqual(row.last_retrieved_at, future);
});

integration('lost commit acknowledgment reports uncertainty; retrying persisted receipt does not increment twice', async (t) => {
  const token = await issueRetrievalReceipt(req(), String(assetIds[0]));
  const startSession = mongoose.startSession;
  t.mock.method(mongoose, 'startSession', async (...args) => {
    const session = await startSession.apply(mongoose, args);
    const commit = session.commitTransaction.bind(session);
    session.commitTransaction = async () => { await commit(); throw new Error('lost commit acknowledgment'); };
    return session;
  });
  await assert.rejects(recordRetrieval(req(), String(assetIds[0]), token), (error) => error.commitUncertain === true);
  mongoose.startSession = startSession;
  const committed = await PersonalState.findOne(personalIdentity()).lean();
  assert.equal(committed.retrieval_count, 1);
  assert.ok((await Receipt.findById(digest(token)).lean()).consumed_at);
  const retried = await recordRetrieval(req(), String(assetIds[0]), token);
  assert.equal(retried.retrieval_count, 1);
  assert.equal(retried.personal_revision, committed.revision);
  assert.deepEqual(retried.last_retrieved_at, committed.last_retrieved_at);
});

integration('expired consumed receipt cannot be replayed while TTL record remains', async () => {
  const token = await issueRetrievalReceipt(req(), String(assetIds[0]));
  const first = await recordRetrieval(req(), String(assetIds[0]), token);
  await Receipt.updateOne({ _id: digest(token) }, { $set: { expires_at: new Date(0) } });
  await assert.rejects(recordRetrieval(req(), String(assetIds[0]), token), (error) => error.status === 410);
  const stored = await PersonalState.findOne(personalIdentity()).lean();
  assert.equal(stored.retrieval_count, 1);
  assert.deepEqual(stored.last_retrieved_at, first.last_retrieved_at);
});

integration('FAWE responses stay text, private/no-store, merge Vary and issue fresh receipts with caching enabled', async () => {
  const path = `/schematics/${assetIds[0]}/fawe-string`;
  const a = await call('GET', path), b = await call('GET', path);
  assert.equal(a.status, 200);
  assert.equal(await a.text(), '//schematic load test');
  assert.equal(a.headers.get('cache-control'), 'private, no-store');
  const vary = a.headers.get('vary').toLowerCase();
  assert.ok(['origin', 'accept-encoding', 'authorization'].every((name) => vary.includes(name)));
  assert.ok(a.headers.get('x-schematic-retrieval-receipt'));
  assert.notEqual(a.headers.get('x-schematic-retrieval-receipt'), b.headers.get('x-schematic-retrieval-receipt'));
  assert.equal(await PersonalState.countDocuments(), 0);
  app.locals.personalSchematics.enabled = false;
  const disabled = await call('GET', path);
  assert.equal(disabled.status, 200);
  assert.equal(disabled.headers.get('x-schematic-retrieval-receipt'), null);
});

integration('receipt issuance failure after FAWE generation leaves the generated command usable', async () => {
  await Schematic.updateOne({ _id: assetIds[0] }, { $set: { last_updated: new Date(0) } });
  faweHook = async () => {
    await User.updateOne({ _id: owner._id }, { $set: { session_id: 'replaced-session' } });
    return { type: 'schem', upload: 'https://example.test/fresh' };
  };
  const res = await call('GET', `/schematics/${assetIds[0]}/fawe-string`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '//schematic load schem url:https://example.test/fresh');
  assert.equal(res.headers.get('x-schematic-retrieval-receipt'), null);
  assert.equal(await Receipt.countDocuments(), 0);
});

integration('empty, failed and unavailable FAWE retrievals never issue a receipt', async () => {
  await Schematic.updateOne({ _id: assetIds[0] }, { $set: { fawe_string: '' } });
  const empty = await call('GET', `/schematics/${assetIds[0]}/fawe-string`);
  assert.equal(empty.status, 200);
  assert.equal(await empty.text(), '');
  assert.equal(empty.headers.get('x-schematic-retrieval-receipt'), null);
  await Schematic.updateOne({ _id: assetIds[0] }, { $set: { last_updated: new Date(0) } });
  faweHook = async () => null;
  const failed = await call('GET', `/schematics/${assetIds[0]}/fawe-string`);
  assert.equal(failed.status, 500);
  assert.equal(failed.headers.get('x-schematic-retrieval-receipt'), null);
  assert.equal((await call('GET', `/schematics/${id()}/fawe-string`)).status, 404);
  assert.equal(await Receipt.countDocuments(), 0);
});

integration('single/bulk deletion cleans all actors atomically and leaves other assets/studios intact', async () => {
  for (const actor of [owner, member]) {
    for (const asset of assetIds) {
      await setFavorite(req(actor), String(asset), true);
      await issueRetrievalReceipt(req(actor), String(asset));
    }
  }
  const foreignIdentity = { ...personalIdentity(), studio_id: foreignStudioId, actor_id: foreignOwner._id };
  await PersonalState.create(foreignIdentity);
  assert.equal((await call('DELETE', `/schematics/${assetIds[0]}`)).status, 201);
  assert.equal(await PersonalState.countDocuments({ studio_id: studioId, schematic_id: assetIds[0] }), 0);
  assert.equal(await Receipt.countDocuments({ schematic_id: assetIds[0] }), 0);
  assert.equal(await PersonalState.countDocuments({ schematic_id: assetIds[1] }), 2);
  assert.equal((await call('POST', '/schematics/bulk-delete', { schematicIds: [String(assetIds[1])] })).status, 200);
  assert.equal(await PersonalState.countDocuments(), 1);
  assert.equal(await Receipt.countDocuments(), 0);
  assert.equal(await PersonalState.countDocuments(foreignIdentity), 1);
});

integration('failed asset deletion rolls back personal/receipt cleanup and asset deletion together', async (t) => {
  await setFavorite(req(), String(assetIds[0]), true);
  await issueRetrievalReceipt(req(), String(assetIds[0]));
  t.mock.method(Schematic, 'deleteMany', async () => { throw new Error('delete failure'); });
  await assert.rejects(deleteSchematics(req(), [assetIds[0]]), /delete failure/);
  assert.equal(await PersonalState.countDocuments(), 1);
  assert.equal(await Receipt.countDocuments(), 1);
  assert.ok(await Schematic.exists({ _id: assetIds[0] }));
});

integration('mounted member deletion removes target rows/receipts and owner membership only', async () => {
  await setFavorite(req(member), String(assetIds[0]), true);
  await setFavorite(req(), String(assetIds[0]), true);
  await issueRetrievalReceipt(req(member), String(assetIds[0]));
  await issueRetrievalReceipt(req(), String(assetIds[0]));
  const beforeAssets = await db.collection('schematics').find().toArray();
  assert.equal((await call('POST', '/remove-studio-user', { customId: member.custom_id }, foreignOwner.session_id)).status, 404);
  assert.equal((await call('POST', '/remove-studio-user', { customId: reader.custom_id }, member.session_id)).status, 403);
  assert.equal((await call('POST', '/remove-studio-user', { customId: member.custom_id })).status, 200);
  assert.equal(await StudioUser.exists({ _id: member._id }), null);
  assert.equal(await PersonalState.countDocuments({ actor_id: member._id }), 0);
  assert.equal(await Receipt.countDocuments({ actor_id: member._id }), 0);
  assert.equal(await PersonalState.countDocuments({ actor_id: owner._id }), 1);
  assert.equal(await Receipt.countDocuments({ actor_id: owner._id }), 1);
  assert.deepEqual((await User.findById(owner._id).lean()).studio.users, [reader._id]);
  assert.deepEqual(await db.collection('schematics').find().toArray(), beforeAssets);
});

integration('member cleanup failure rolls back deletion/membership; moved targets remain unavailable', async (t) => {
  await setFavorite(req(member), String(assetIds[0]), true);
  await issueRetrievalReceipt(req(member), String(assetIds[0]));
  const removeReceipts = Receipt.deleteMany;
  t.mock.method(Receipt, 'deleteMany', async () => { throw new Error('receipt cleanup failure'); });
  assert.equal((await call('POST', '/remove-studio-user', { customId: member.custom_id })).status, 500);
  assert.ok(await StudioUser.exists({ _id: member._id }));
  assert.equal(await PersonalState.countDocuments(), 1);
  assert.equal(await Receipt.countDocuments(), 1);
  assert.ok((await User.findById(owner._id).lean()).studio.users.some((value) => String(value) === String(member._id)));
  Receipt.deleteMany = removeReceipts;
  await StudioUser.updateOne({ _id: member._id }, { $set: { parent_user_id: foreignOwner._id } });
  assert.equal((await call('POST', '/remove-studio-user', { customId: member.custom_id })).status, 404);
  assert.ok(await StudioUser.exists({ _id: member._id }));
});

for (const operation of ['favorite', 'issue', 'consume']) {
  for (const target of ['asset', 'member']) {
    integration(`${operation} paused before guard cannot recreate rows after ${target} deletion`, async (t) => {
      const actor = target === 'member' ? member : owner;
      const request = req(actor);
      const token = operation === 'consume' ? await issueRetrievalReceipt(request, String(assetIds[0])) : null;
      const entered = deferred(), release = deferred();
      const original = libraryGuard.lockLibrary;
      let paused = false;
      t.mock.method(libraryGuard, 'lockLibrary', async (...args) => {
        if (!paused) { paused = true; entered.resolve(); await release.promise; }
        return original(...args);
      });
      const write = operation === 'favorite' ? setFavorite(request, String(assetIds[0]), true)
        : operation === 'issue' ? issueRetrievalReceipt(request, String(assetIds[0]))
          : recordRetrieval(request, String(assetIds[0]), token);
      const outcome = write.then(() => null, (error) => error);
      await entered.promise;
      try {
        if (target === 'asset') await deleteSchematics(req(), [assetIds[0]]);
        else assert.equal((await call('POST', '/remove-studio-user', { customId: member.custom_id })).status, 200);
      } finally { release.resolve(); }
      assert.ok([401, 404].includes((await outcome)?.status));
      assert.equal(await PersonalState.countDocuments(), 0);
      assert.equal(await Receipt.countDocuments(), 0);
    });
  }
}

for (const operation of ['favorite', 'issue', 'consume']) {
  for (const target of ['asset', 'member']) {
    integration(`${operation} winning the guard is cleaned by ${target} deletion without deadlock`, async (t) => {
      const request = req(target === 'member' ? member : owner);
      const token = operation === 'consume' ? await issueRetrievalReceipt(request, String(assetIds[0])) : null;
      const entered = deferred(), release = deferred();
      const original = libraryGuard.lockLibrary;
      let paused = false;
      t.mock.method(libraryGuard, 'lockLibrary', async (...args) => {
        const locked = await original(...args);
        if (!paused) { paused = true; entered.resolve(); await release.promise; }
        return locked;
      });
      const write = operation === 'favorite' ? setFavorite(request, String(assetIds[0]), true)
        : operation === 'issue' ? issueRetrievalReceipt(request, String(assetIds[0]))
          : recordRetrieval(request, String(assetIds[0]), token);
      await entered.promise;
      const deletion = target === 'asset' ? deleteSchematics(req(), [assetIds[0]])
        : call('POST', '/remove-studio-user', { customId: member.custom_id });
      release.resolve();
      const [, result] = await Promise.all([write, deletion]);
      if (target === 'member') assert.equal(result.status, 200);
      assert.equal(await PersonalState.countDocuments(), 0);
      assert.equal(await Receipt.countDocuments(), 0);
    });
  }
}

integration('actor/session/studio relationship is revalidated after locking', async () => {
  const old = req(member);
  await StudioUser.updateOne({ _id: member._id }, { $set: { parent_user_id: foreignOwner._id } });
  await assert.rejects(setFavorite(old, String(assetIds[0]), true), (error) => error.status === 404);
  await User.updateOne({ _id: owner._id }, { $set: { session_id: 'changed-token' } });
  await assert.rejects(setFavorite(req(), String(assetIds[0]), true), (error) => error.status === 401);
  assert.equal(await PersonalState.countDocuments(), 0);
});

integration('asset deletion revalidates permission/session after acquiring its lifecycle guard', async () => {
  const stale = req();
  await User.updateOne({ _id: owner._id }, { $set: { 'permissions.schematic.remove_schematic': false } });
  await assert.rejects(deleteSchematics(stale, [assetIds[0]]), (error) => error.status === 403);
  await User.updateOne({ _id: owner._id }, { $set: { session_id: 'changed-session' } });
  await assert.rejects(deleteSchematics(stale, [assetIds[0]]), (error) => error.status === 401);
  assert.equal(await Schematic.countDocuments(), 2);
});

integration('revalidation preserves authentication-model permission defaults on legacy records', async () => {
  await User.updateOne({ _id: owner._id }, { $unset: {
    'permissions.schematic.get_schematic': '', 'permissions.schematic.remove_schematic': '',
  } });
  const authenticated = await User.findOne({ session_id: owner.session_id });
  assert.equal(authenticated.permissions.schematic.get_schematic, true);
  assert.equal(authenticated.permissions.schematic.remove_schematic, true);
  const token = await issueRetrievalReceipt(req(authenticated), String(assetIds[0]));
  assert.equal((await recordRetrieval(req(authenticated), String(assetIds[0]), token)).retrieval_count, 1);
  await deleteSchematics(req(authenticated), [assetIds[0]]);
  assert.equal(await PersonalState.countDocuments(), 0);
  assert.equal(await Receipt.countDocuments(), 0);
});

integration('concurrent personal and structural writes finish within the existing transaction budget', async (t) => {
  const tokens = await Promise.all(Array.from({ length: 6 }, () => issueRetrievalReceipt(req(), String(assetIds[0]))));
  const started = performance.now();
  await Promise.all([
    ...tokens.map((token) => recordRetrieval(req(), String(assetIds[0]), token)),
    ...Array.from({ length: 6 }, () => setFavorite(req(), String(assetIds[0]), true)),
    updateMembership(req(), String(collectionId), [], [assetIds[1]]),
  ]);
  const row = await PersonalState.findOne(personalIdentity()).lean();
  assert.equal(row.retrieval_count, 6);
  assert.equal(row.is_favorite, true);
  assert.deepEqual((await db.collection('collections').findOne({ _id: collectionId })).schematics, [assetIds[0]]);
  t.diagnostic(`13 concurrent personal/structural writes: ${Math.round(performance.now() - started)} ms on local fixture.`);
});

integration('a separate API process accepts persisted receipts and deduplicates after process replacement', async () => {
  const token = await issueRetrievalReceipt(req(), String(assetIds[0]));
  async function consumeInWorker() {
    const child = fork(join(__dirname, 'fixtures/personal-receipt-worker.cjs'), [], {
      env: { ...process.env, PERSONAL_WRITES_TEST_DB: uri }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const exited = once(child, 'exit');
    const nextMessage = () => Promise.race([
      once(child, 'message'),
      exited.then(([code]) => { throw new Error(`Receipt worker exited before its response (${code}).`); }),
    ]);
    try {
      assert.equal((await nextMessage())[0].type, 'ready');
      const result = nextMessage();
      child.send({ token, schematicId: String(assetIds[0]), credential: owner.session_id });
      const [message] = await result;
      assert.equal(message.type, 'result');
      assert.equal((await exited)[0], 0);
      return message.state;
    } finally { if (child.exitCode === null) child.kill(); }
  }
  const first = await consumeInWorker();
  const second = await consumeInWorker();
  assert.equal(first.retrieval_count, 1);
  assert.deepEqual(second, first);
  assert.equal((await PersonalState.findOne(personalIdentity()).lean()).retrieval_count, 1);
});
