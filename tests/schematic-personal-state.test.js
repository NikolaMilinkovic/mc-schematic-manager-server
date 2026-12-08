const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const PersonalState = require('../models/schematicPersonalState');
const Receipt = require('../models/schematicRetrievalReceipt');
const {
  PERSONAL_COLLECTIONS,
  PERSONAL_STATE_COLLECTION,
  RETRIEVAL_RECEIPT_COLLECTION,
  assertPersonalIndexes,
} = require('../utils/schematicPersonalIndexes');
const { personalStateEnabled, initializePersonalState } = require('../utils/schematicPersonalReadiness');
const { preparePersonalState, parseArgs } = require('../scripts/schematic-personal-state');

const id = () => new mongoose.Types.ObjectId();
function identity(actor_kind = 'User') {
  return { studio_id: id(), actor_kind, actor_id: id(), schematic_id: id() };
}
function receipt(values = {}) {
  const issued_at = new Date();
  return {
    ...identity(), _id: 'a'.repeat(64), credential_digest: 'b'.repeat(64),
    purpose: 'fawe-copy', issued_at,
    expires_at: new Date(issued_at.getTime() + 600_000),
    purge_at: new Date(issued_at.getTime() + 900_000),
    ...values,
  };
}

function fakeDB() {
  const catalog = new Map(PERSONAL_COLLECTIONS.map(({ name, indexes }) => [
    name, structuredClone([{ name: '_id_', key: { _id: 1 } }, ...indexes]),
  ]));
  const calls = [];
  return {
    catalog, calls,
    admin: () => ({ command: async () => ({ setName: 'test', logicalSessionTimeoutMinutes: 30 }) }),
    async createCollection(name) { calls.push(['createCollection', name]); },
    collection(name) {
      return {
        listIndexes: () => ({ toArray: async () => {
          calls.push(['listIndexes', name]);
          if (!catalog.has(name)) throw Object.assign(new Error('missing'), { code: 26 });
          return catalog.get(name);
        } }),
        async createIndex(key, options) { calls.push(['createIndex', name, key, options]); },
      };
    },
  };
}

test('models disable implicit collection/index creation and shared asset timestamps', () => {
  for (const Model of [PersonalState, Receipt]) {
    assert.equal(Model.schema.options.autoCreate, false);
    assert.equal(Model.schema.options.autoIndex, false);
    assert.equal(Model.schema.options.versionKey, false);
    assert.equal(Model.schema.options.timestamps, undefined);
    assert.equal(Model.schema.options.strict, 'throw');
  }
  assert.equal(PersonalState.collection.name, PERSONAL_STATE_COLLECTION);
  assert.equal(Receipt.collection.name, RETRIEVAL_RECEIPT_COLLECTION);
});

test('personal state defaults and validation support both actor models', () => {
  for (const kind of ['User', 'StudioUser']) {
    const doc = new PersonalState(identity(kind));
    assert.equal(doc.validateSync(), undefined);
    assert.equal(doc.is_favorite, false);
    assert.equal(doc.favorited_at, null);
    assert.equal(doc.retrieval_count, 0);
    assert.equal(doc.last_retrieved_at, null);
    assert.equal(doc.revision, 0);
  }
  for (const key of ['retrieval_count', 'revision']) {
    for (const value of [-1, 0.1, Infinity, Number.MAX_SAFE_INTEGER + 1, null]) {
      assert.ok(new PersonalState({ ...identity(), [key]: value }).validateSync()?.errors[key]);
    }
    assert.equal(new PersonalState({ ...identity(), [key]: Number.MAX_SAFE_INTEGER }).validateSync(), undefined);
  }
  assert.ok(new PersonalState({ ...identity(), actor_kind: 'Other' }).validateSync());
  for (const key of ['studio_id', 'actor_id', 'schematic_id', 'actor_kind']) {
    assert.ok(new PersonalState({ ...identity(), [key]: undefined }).validateSync()?.errors[key]);
  }
});

test('receipt schema accepts only digests, bound identity/purpose and valid dates', () => {
  assert.equal(new Receipt(receipt()).validateSync(), undefined);
  assert.equal(new Receipt(receipt({ actor_kind: 'StudioUser' })).validateSync(), undefined);
  for (const key of ['_id', 'credential_digest']) {
    for (const value of ['raw-token', 'A'.repeat(64), '0'.repeat(63), undefined]) {
      assert.ok(new Receipt(receipt({ [key]: value })).validateSync()?.errors[key]);
    }
  }
  assert.ok(new Receipt(receipt({ purpose: 'preview' })).validateSync()?.errors.purpose);
  for (const key of ['issued_at', 'expires_at', 'purge_at']) {
    for (const value of [undefined, null, 'invalid-date']) {
      assert.ok(new Receipt(receipt({ [key]: value })).validateSync()?.errors[key]);
    }
  }
  assert.equal(new Receipt(receipt()).consumed_at, null);
  for (const Model of [PersonalState, Receipt]) {
    const values = Model === PersonalState ? identity() : receipt();
    assert.throws(() => new Model({ ...values, raw_token: 'secret' }), /strict mode/);
  }
});

test('gate defaults off, accepts exact booleans and rejects configuration typos', async () => {
  for (const value of [undefined, '', 'false']) {
    const env = { PERSONAL_SCHEMATIC_STATE_ENABLED: value };
    assert.equal(personalStateEnabled(env), false);
    const state = await initializePersonalState(null, env);
    assert.deepEqual(state, { enabled: false, storageReady: false, apiReady: false });
    assert.ok(Object.isFrozen(state));
  }
  assert.equal(personalStateEnabled({ PERSONAL_SCHEMATIC_STATE_ENABLED: 'true' }), true);
  for (const value of ['1', 'TRUE', 'false ', 'yes']) {
    assert.throws(() => personalStateEnabled({ PERSONAL_SCHEMATIC_STATE_ENABLED: value }), /must be true or false/);
  }
});

test('enabled readiness advertises implemented APIs only after storage/topology verification', async () => {
  const db = fakeDB();
  const state = await initializePersonalState(db, { PERSONAL_SCHEMATIC_STATE_ENABLED: 'true' });
  assert.deepEqual(state, { enabled: true, storageReady: true, apiReady: true });
  assert.equal(db.calls.filter(([method]) => method !== 'listIndexes').length, 0);
  db.admin = () => ({ command: async () => ({ logicalSessionTimeoutMinutes: 30 }) });
  await assert.rejects(initializePersonalState(db, { PERSONAL_SCHEMATIC_STATE_ENABLED: 'true' }), /transaction-capable/);
  db.catalog.get(PERSONAL_STATE_COLLECTION).splice(1, 1);
  await assert.rejects(initializePersonalState(db, { PERSONAL_SCHEMATIC_STATE_ENABLED: 'true' }), /personal_actor_schematic_unique/);
});

test('readiness requires every exact named index and rejects weakened or hidden options', async () => {
  for (const { name, indexes } of PERSONAL_COLLECTIONS) {
    for (const expected of [{ name: '_id_', key: { _id: 1 } }, ...indexes]) {
      const changes = [
        () => undefined,
        (index) => ({ ...index, name: 'wrong-name' }),
        (index) => ({ ...index, key: { unrelated: 1 } }),
        (index) => ({ ...index, unique: !(expected.unique || expected.name === '_id_') }),
        (index) => ({ ...index, sparse: true }),
        (index) => ({ ...index, partialFilterExpression: { actor_kind: 'User' } }),
        (index) => ({ ...index, hidden: true }),
        (index) => ({ ...index, collation: { locale: 'en' } }),
        (index) => ({ ...index, expireAfterSeconds: expected.expireAfterSeconds === 0 ? 60 : 0 }),
      ];
      for (const change of changes) {
        const db = fakeDB();
        db.catalog.set(name, db.catalog.get(name)
          .map((index) => index.name === expected.name ? change(index) : index).filter(Boolean));
        await assert.rejects(assertPersonalIndexes(db), new RegExp(expected.name));
      }
      if (Object.keys(expected.key).length > 1) {
        const db = fakeDB();
        db.catalog.get(name).find((index) => index.name === expected.name).key =
          Object.fromEntries(Object.entries(expected.key).reverse());
        await assert.rejects(assertPersonalIndexes(db), new RegExp(expected.name));
      }
    }
  }
  const db = fakeDB();
  db.catalog.delete(RETRIEVAL_RECEIPT_COLLECTION);
  await assert.rejects(assertPersonalIndexes(db), /Missing personal schematic collection/);
  db.collection = () => ({ listIndexes() { throw new Error('connection failed'); } });
  await assert.rejects(assertPersonalIndexes(db), /connection failed/);
});

test('preparation requires offline acknowledgment; never drops/replaces indexes', async () => {
  const db = fakeDB();
  await assert.rejects(preparePersonalState(db), /requires --offline/);
  assert.deepEqual(db.calls, []);
  await preparePersonalState(db, { offline: true });
  assert.equal(db.calls.filter(([method]) => method === 'createCollection').length, 2);
  assert.equal(db.calls.filter(([method]) => method === 'createIndex').length, 7);
  db.calls.length = 0;
  db.admin = () => ({ command: async () => ({}) });
  await assert.rejects(preparePersonalState(db, { offline: true }), /transaction-capable/);
  assert.deepEqual(db.calls, []);
});

test('CLI rejects unknown/unsafe arguments before opening a connection', () => {
  assert.deepEqual(parseArgs(['check']), { mode: 'check', offline: false });
  assert.deepEqual(parseArgs(['prepare', '--offline']), { mode: 'prepare', offline: true });
  for (const args of [[], ['prepare'], ['check', '--offline'], ['drop'],
    ['prepare', '--force'], ['prepare', '--offline', '--offline']]) {
    assert.throws(() => parseArgs(args), /Usage:/);
  }
});

test('capability/view routes fail closed while legacy Library remains available', async () => {
  const app = express();
  // Production mounts this router after authenticateUser, before /:id.
  app.use((req, res, next) => req.headers.authorization ? next() : res.sendStatus(401));
  app.use('/schematics', require('../routers/schematic_personal_router'));
  app.get('/schematics', (req, res) => res.json({ view: 'library' }));
  app.get('/schematics/:id', (req, res) => res.json({ id: req.params.id }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/schematics`;
  const get = (path = '', auth = true) => fetch(`${endpoint}${path}`, {
    headers: auth ? { authorization: 'test' } : {},
  });
  try {
    assert.equal((await get('/personal-capabilities', false)).status, 401);
    for (const state of [undefined, { enabled: false }, { enabled: true, storageReady: true, apiReady: false }]) {
      app.locals.personalSchematics = state;
      const capability = await get('/personal-capabilities');
      assert.equal(capability.status, 503);
      assert.equal(capability.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(Object.keys(await capability.json()).sort(), ['code', 'message']);
      for (const view of ['favorites', 'frequently-used']) {
        const res = await get(`?view=${view}`);
        assert.equal(res.status, 503);
        assert.equal((await res.json()).code, 'PERSONAL_SCHEMATIC_STATE_UNAVAILABLE');
      }
    }
    assert.deepEqual(await (await get()).json(), { view: 'library' });
    assert.deepEqual(await (await get('?view=library')).json(), { view: 'library' });
    for (const query of ['view=unknown', 'view=', 'view[]=favorites', 'view=library&view=favorites', 'view[name]=library']) {
      assert.equal((await get(`?${query}`)).status, 400);
    }
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

const uri = process.env.PERSONAL_TEST_DB;
const integration = uri ? test : test.skip;
let db;
before(async () => {
  if (!uri) return;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/schematic_personal_state_test(?:\?[^#]*)?$/,
    'PERSONAL_TEST_DB must target local schematic_personal_state_test only.');
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  db = mongoose.connection.db;
});
beforeEach(async () => {
  if (db) await db.dropDatabase();
});
after(async () => {
  try { if (db) await db.dropDatabase(); }
  finally { await mongoose.disconnect(); }
});

integration('explicit preparation is idempotent, preserves records and verifies real indexes', async () => {
  const asset = { _id: id(), file: Buffer.from('unchanged'), last_updated: new Date(0), __v: 3 };
  await db.collection('schematics').insertOne(asset);
  const beforeAsset = await db.collection('schematics').findOne({ _id: asset._id });
  await preparePersonalState(db, { offline: true });
  const state = await PersonalState.create(identity());
  const token = await Receipt.create(receipt());
  await preparePersonalState(db, { offline: true });
  await assertPersonalIndexes(db);
  assert.deepEqual(await db.collection('schematics').findOne({ _id: asset._id }), beforeAsset);
  assert.deepEqual(await PersonalState.findById(state._id).lean(), state.toObject());
  assert.deepEqual(await Receipt.findById(token._id).lean(), token.toObject());
  assert.deepEqual(await initializePersonalState(db, { PERSONAL_SCHEMATIC_STATE_ENABLED: 'true' }),
    { enabled: true, storageReady: true, apiReady: true });
});

integration('real identity index deduplicates concurrent first writes and isolates all identity dimensions', async () => {
  await preparePersonalState(db, { offline: true });
  const base = identity();
  const results = await Promise.allSettled([PersonalState.create(base), PersonalState.create(base)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.code, 11000);
  await PersonalState.create([
    { ...base, actor_kind: 'StudioUser' }, { ...base, actor_id: id() },
    { ...base, studio_id: id() }, { ...base, schematic_id: id() },
  ]);
  assert.equal(await PersonalState.countDocuments(), 5);
});

integration('receipt digest deduplicates writes; expiry retention uses the exact purge TTL', async () => {
  await preparePersonalState(db, { offline: true });
  const doc = receipt();
  await Receipt.create(doc);
  await assert.rejects(Receipt.create(doc), (error) => error.code === 11000);
  const indexes = await Receipt.collection.listIndexes().toArray();
  const ttl = indexes.find((index) => index.name === 'retrieval_receipt_purge_ttl');
  assert.deepEqual(ttl.key, { purge_at: 1 });
  assert.equal(ttl.expireAfterSeconds, 0);
});

integration('readiness rejects missing/wrong unique/ranking/TTL indexes without repairing them', async () => {
  await preparePersonalState(db, { offline: true });
  for (const { name, indexes } of PERSONAL_COLLECTIONS) {
    for (const expected of indexes) {
      const collection = db.collection(name);
      const { key, ...options } = expected;
      await collection.dropIndex(expected.name);
      await assert.rejects(assertPersonalIndexes(db), new RegExp(expected.name));
      await collection.createIndex(key, {
        ...options,
        ...(expected.unique ? { unique: false }
          : expected.expireAfterSeconds === 0 ? { expireAfterSeconds: 60 }
            : { hidden: true }),
      });
      await assert.rejects(assertPersonalIndexes(db), new RegExp(expected.name));
      await collection.dropIndex(expected.name);
      await collection.createIndex(key, options);
    }
  }
  await assertPersonalIndexes(db);
});
