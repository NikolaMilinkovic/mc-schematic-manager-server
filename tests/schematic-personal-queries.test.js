const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/user');
const StudioUser = require('../models/studioUser');
const PersonalState = require('../models/schematicPersonalState');
const libraryGuard = require('../utils/libraryGuard');
const { preparePersonalState } = require('../scripts/schematic-personal-state');
let signedKeys = [];
const s3 = require.resolve('../utils/S3');
require.cache[s3] = { id: s3, filename: s3, loaded: true, exports: {
  async generatePresignedGetUrl(key) { signedKeys.push(key); return `https://signed.test/${key}`; },
} };
const { parseSchematicListQuery, personalListPipeline, PERSONAL_VIEWS } = require('../utils/schematicPersonalQueries');

test('bounded reconciliation intersects asset IDs with studio and readable collection membership', async () => {
  const Collection = require('../models/collection');
  const { schematicListFilter } = require('../utils/schematicPersonalQueries');
  const studio = id(), folder = id(), included = id(), excluded = id();
  const find = Collection.find;
  Collection.find = (filter) => {
    assert.deepEqual(filter._id.$in.map(String), [String(folder)]);
    return { select: () => ({ session: () => ({ lean: async () => [{ schematics: [included] }] }) }) };
  };
  try {
    const query = { ids: `${included},${excluded}`, collections: String(folder) };
    const filter = await schematicListFilter(studio, [folder], query, parseSchematicListQuery(query));
    assert.equal(String(filter.studio_id), String(studio));
    assert.deepEqual(filter._id.$in.map(String), [String(included)]);
  } finally { Collection.find = find; }
});

const uri = process.env.PERSONAL_QUERIES_TEST_DB;
const integration = (name, run) => test(name, { skip: !uri, timeout: 30000 }, run);
const id = () => new mongoose.Types.ObjectId();
const date = (value) => new Date(value * 1000);
const asStrings = (values) => values.map(String);
let db, server, endpoint, owner, member, foreignOwner, studioId, foreignStudioId, assets, collections, tags;
const app = express();
app.use(express.json());
app.use(require('../routes/api/authenticateUser'));
app.use('/schematics', require('../routers/schematic_personal_router'));
app.get('/schematics', require('../controllers/schematics/methods/getAllSchematics'));
app.use('/get-collection', require('../routes/api/collection/getCollection'));
app.use((error, req, res, next) => res.headersSent ? next(error) : res.status(error.status || 500).json({ message: 'Invalid request.' }));

async function call(path, { actor = owner, body } = {}) {
  const res = await fetch(endpoint + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: actor.session_id, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
}
function scope(actor = owner) {
  return { studio_id: studioId, actor_kind: actor.constructor.modelName, actor_id: actor._id };
}
function row(schematicId, values = {}) {
  return { ...scope(), schematic_id: schematicId, is_favorite: true, favorited_at: date(20),
    retrieval_count: 3, last_retrieved_at: date(10), revision: 2, ...values };
}
function personalPath(view, query = '') { return `/schematics?view=${view}${query}`; }

test('query parsing validates views/IDs and preserves bounded pagination', () => {
  const bounded = id().toString();
  assert.equal(String(parseSchematicListQuery({ ids: bounded }).ids[0]), bounded);
  for (const ids of ['', 'bad', [bounded], `${bounded},${bounded}`, Array.from({ length: 101 }, () => id().toString()).join(',')])
    assert.throws(() => parseSchematicListQuery({ ids }), { status: 400 });
  assert.equal(parseSchematicListQuery({}).view, 'library');
  assert.deepEqual(parseSchematicListQuery({ page: '-1', pageSize: '1000' }),
    { view: 'library', page: 1, pageSize: 100, search: '', collectionIds: [] });
  for (const value of ['', 'unknown', ['library'], { name: 'favorites' }]) {
    assert.throws(() => parseSchematicListQuery({ view: value }), { status: 400 });
  }
  for (const query of [{ collections: 'bad' }, { collections: ['a'] }, { search: ['a'] }, { page: '999999999999999999' }]) {
    assert.throws(() => parseSchematicListQuery(query), { status: 400 });
  }
  const parsed = parseSchematicListQuery({ collections: `${id()},${id()}`, view: 'favorites', pageSize: '2' });
  assert.equal(parsed.collectionIds.length, 2);
  assert.ok(parsed.collectionIds.every((value) => value instanceof mongoose.Types.ObjectId));
});

before(async () => {
  if (!uri) return;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/schematic_personal_queries_test(?:\?[^#]*)?$/,
    'Use isolated local schematic_personal_queries_test only.');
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
  signedKeys = [];
  app.locals.personalSchematics = { enabled: true, storageReady: true, apiReady: true };
  studioId = id(); foreignStudioId = id(); collections = [id(), id(), id()]; tags = [id(), id(), id()];
  assets = Array.from({ length: 10 }, (_, index) => new mongoose.Types.ObjectId((index + 1).toString(16).padStart(24, '0')));
  owner = User.hydrate({ _id: id(), role: 'owner', session_id: 'owner-query', collections: collections.slice(0, 2) });
  // Same ObjectId in different account models must still mean separate actors.
  member = StudioUser.hydrate({ _id: owner._id, role: 'studio_user', session_id: 'member-query', parent_user_id: owner._id,
    permissions: { schematic: { get_schematic: false, edit_schematic: false }, collection: { edit_collection: false } } });
  foreignOwner = User.hydrate({ _id: id(), role: 'owner', session_id: 'foreign-query', collections: [collections[2]] });
  await db.collection('users').insertMany([owner.toObject(), foreignOwner.toObject()]);
  await db.collection('studiousers').insertOne(member.toObject());
  await db.collection('studios').insertMany([
    { _id: studioId, owner_user_id: owner._id }, { _id: foreignStudioId, owner_user_id: foreignOwner._id },
  ]);
  await db.collection('tags').insertMany(tags.map((_id, index) => ({
    _id, studio_id: index === 2 ? foreignStudioId : studioId,
    name: ['Stone', 'Wood', 'Stone'][index], normalized_name: ['stone', 'wood', 'stone'][index],
  })));
  await db.collection('schematics').insertMany(assets.slice(0, 9).map((_id, index) => ({
    _id, studio_id: index === 8 ? foreignStudioId : studioId,
    name: index === 0 ? 'Literal [tree]' : `Asset ${index}`, description: 'description',
    tag_ids: [tags[index === 8 ? 2 : index % 2]], tags: ['stale label'],
    file: Buffer.alloc(8192), fawe_string: 'SECRET COMMAND', content_hash: 'SECRET HASH',
    secret: 'SECRET FIELD', created_at: date(index), last_updated: date(index),
    original_file_name: 'asset.schem', image: { key: `image-${index}`, url: 'SECRET OLD URL', secret: 'SECRET IMAGE' },
    blur_hash: { hash: 'hash', width: 1, height: 1, secret: 'SECRET BLUR' },
  })));
  await db.collection('collections').insertMany([
    { _id: collections[0], name: 'First', tag_ids: [], schematics: assets.slice(0, 3) },
    { _id: collections[1], name: 'Second', tag_ids: [], schematics: [assets[3], assets[4]] },
    // A foreign filter must not reveal even a same-studio asset reference.
    { _id: collections[2], name: 'Foreign', tag_ids: [], schematics: [assets[0], assets[8]] },
  ]);
  await db.collection(PersonalState.collection.name).insertMany([
    row(assets[0]), row(assets[1], { favorited_at: date(30), retrieval_count: 5, revision: 5 }),
    row(assets[2], { favorited_at: date(30), retrieval_count: 5, last_retrieved_at: date(20), revision: 9 }),
    row(assets[3], { is_favorite: false, favorited_at: null, retrieval_count: 5, last_retrieved_at: date(20), revision: 6 }),
    row(assets[5], { favorited_at: date(40), retrieval_count: 0, last_retrieved_at: null }),
    row(assets[7], { is_favorite: false, favorited_at: null, retrieval_count: 0, last_retrieved_at: null, revision: 17 }),
    row(assets[8], { favorited_at: date(100), retrieval_count: 100 }),
    row(assets[9], { favorited_at: date(200), retrieval_count: 200 }),
    row(assets[0], { ...scope(member), favorited_at: date(999), retrieval_count: 99, revision: 99 }),
    row(assets[8], { studio_id: foreignStudioId, actor_id: foreignOwner._id, revision: 1000 }),
  ]);
});
after(async () => {
  try {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (db) await db.dropDatabase();
  } finally { await mongoose.disconnect(); }
});

integration('personal views sort deterministically and remove foreign/stale assets before count/page', async () => {
  const favorites = await call(personalPath('favorites', '&pageSize=2'));
  assert.equal(favorites.status, 200);
  assert.equal(favorites.body.totalCount, 4);
  assert.deepEqual(favorites.body.schematics.map((asset) => asset._id), asStrings([assets[5], assets[1]]));
  const page2 = await call(personalPath('favorites', '&pageSize=2&page=2'));
  assert.deepEqual(page2.body.schematics.map((asset) => asset._id), asStrings([assets[2], assets[0]]));
  const frequent = await call(personalPath('frequently-used'));
  assert.equal(frequent.body.totalCount, 4);
  assert.deepEqual(frequent.body.schematics.map((asset) => asset._id), asStrings([assets[2], assets[3], assets[1], assets[0]]));
});

integration('metadata stays private across models with identical IDs, studios and read-only members', async () => {
  const ownerPage = await call(personalPath('favorites'));
  const memberPage = await call(personalPath('favorites'), { actor: member });
  const foreignPage = await call(personalPath('favorites'), { actor: foreignOwner });
  assert.equal(memberPage.status, 200);
  assert.equal(memberPage.body.totalCount, 1);
  assert.equal(memberPage.body.schematics[0].personal_revision, 99);
  assert.equal(ownerPage.body.schematics.find((asset) => asset._id === String(assets[0])).personal_revision, 2);
  assert.deepEqual(foreignPage.body.schematics.map((asset) => asset._id), asStrings([assets[8]]));
  assert.equal(foreignPage.body.schematics[0].personal_revision, 1000);
});

integration('all list payloads use safe fields and sign only returned page image keys', async () => {
  for (const path of [personalPath('favorites', '&pageSize=2'), '/schematics?pageSize=2', `/get-collection/${collections[0]}?pageSize=2`]) {
    signedKeys = [];
    const result = await call(path);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.ok(result.headers.get('vary').includes('Authorization'));
    const rows = result.body.schematics || result.body.collection.schematics;
    assert.equal(signedKeys.length, 2);
    assert.ok(!JSON.stringify(rows).includes('SECRET'));
    for (const asset of rows) {
      assert.equal(asset.image.url, `https://signed.test/${asset.image.key}`);
      assert.ok(!['file', 'fawe_string', 'studio_id', 'actor_id', 'actor_kind', 'credential_digest', 'receipt', 'secret', 'schematic_id'].some((key) => key in asset));
      assert.deepEqual(asset.tags, [String(asset.tag_ids[0]) === String(tags[0]) ? 'Stone' : 'Wood']);
    }
  }
});

integration('collection filters use readable ownership/union semantics and unknown IDs never broaden views', async () => {
  for (const view of ['library', 'favorites', 'frequently-used']) {
    const prefix = personalPath(view);
    assert.equal((await call(`${prefix}&collections=${collections[2]}`)).body.totalCount, 0);
    assert.equal((await call(`${prefix}&collections=${id()}`)).body.totalCount, 0);
    const own = await call(`${prefix}&collections=${collections[0]},${collections[1]},${collections[2]}`);
    assert.equal(own.status, 200);
    assert.ok(own.body.schematics.every((asset) => asStrings(assets.slice(0, 5)).includes(asset._id)));
    assert.equal(own.body.totalCount, view === 'library' ? 5 : view === 'favorites' ? 3 : 4);
    assert.equal((await call(`${prefix}&collections=bad`)).status, 400);
  }
});

integration('search and tag filters intersect current personal view and use current studio labels', async () => {
  const base = personalPath('frequently-used');
  assert.equal((await call(`${base}&search=${encodeURIComponent('[tree]')}`)).body.totalCount, 1);
  assert.equal((await call(`${base}&search=Stone`)).body.totalCount, 2);
  assert.equal((await call(`${base}&tag_ids=${tags[1]}`)).body.totalCount, 2);
  assert.equal((await call(`${base}&tag_ids=${tags[2]}`)).body.totalCount, 0);
  assert.equal((await call(`${base}&tags=wood,unknown`)).body.totalCount, 2);
  assert.equal((await call(`${base}&tags=unknown`)).body.totalCount, 0);
  assert.equal((await call(`${base}&tag_ids=bad`)).status, 400);
  assert.equal((await call(`${base}&tag_ids=${tags[0]}&tags=Stone`)).status, 400);
});

integration('metadata endpoint is bounded, keeps requested order and returns only accessible metadata', async (t) => {
  t.mock.method(PersonalState, 'aggregate', () => { throw new Error('Metadata must not fetch ranked queries.'); });
  const ids = [assets[7], assets[4], assets[0], assets[8], assets[9]];
  const result = await call('/schematics/personal-state', { body: { schematicIds: asStrings(ids) } });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.unavailableIds, asStrings([assets[8], assets[9]]));
  assert.deepEqual(result.body.personalStates.map((state) => state.schematic_id), asStrings(ids.slice(0, 3)));
  assert.equal(result.body.personalStates[0].personal_revision, 17);
  assert.deepEqual(result.body.personalStates[1], {
    schematic_id: String(assets[4]), is_favorite: false, favorited_at: null,
    retrieval_count: 0, last_retrieved_at: null, personal_revision: 0,
  });
  assert.equal(signedKeys.length, 0);
  const other = await call('/schematics/personal-state', { actor: member, body: { schematicIds: [String(assets[0])] } });
  assert.equal(other.body.personalStates[0].personal_revision, 99);
  for (const body of [{ schematicIds: [] }, { schematicIds: ['bad'] }, { schematicIds: Array(101).fill(String(assets[0])) },
    { schematicIds: [String(assets[0]), String(assets[0]).toUpperCase()] }, { schematicIds: [String(assets[0])], actor_id: String(member._id) }]) {
    assert.equal((await call('/schematics/personal-state', { body })).status, 400);
  }
});

integration('Library/collection enrichment uses one page-bounded personal lookup and preserves ordinary order', async () => {
  const queries = [];
  mongoose.set('debug', (collection, method, ...args) => {
    if (collection === PersonalState.collection.name) queries.push({ method, args });
  });
  try {
    const library = await call('/schematics?pageSize=3');
    assert.deepEqual(library.body.schematics.map((asset) => asset._id), asStrings([assets[7], assets[6], assets[5]]));
    assert.equal(library.body.schematics[0].personal_revision, 17);
    const detail = await call(`/get-collection/${collections[0]}?pageSize=2`);
    assert.deepEqual(detail.body.collection.schematics.map((asset) => asset._id), asStrings(assets.slice(0, 2)));
    assert.equal(detail.body.collection.schematics[0].personal_revision, 2);
  } finally { mongoose.set('debug', false); }
  assert.equal(queries.length, 2);
  assert.ok(queries.every((query) => query.method === 'find' && query.args[0].schematic_id.$in.length <= 3));
  assert.ok(queries.every((query) => String(query.args[0].actor_id) === String(owner._id) && query.args[0].actor_kind === 'User'));
});

integration('read snapshots share count/page/tag filters without taking the library write guard', async (t) => {
  t.mock.method(libraryGuard, 'lockLibrary', () => { throw new Error('Reads must not acquire a write guard.'); });
  const original = PersonalState.aggregate;
  let inserted = false;
  t.mock.method(PersonalState, 'aggregate', function (...args) {
    const aggregate = original.apply(this, args);
    const exec = aggregate.exec.bind(aggregate);
    aggregate.exec = async () => {
      if (!inserted) {
        inserted = true;
        // Context/filter reads already established the transaction snapshot.
        await PersonalState.collection.insertOne(row(assets[4], { favorited_at: date(500) }));
      }
      assert.equal(aggregate.options.session.inTransaction(), true);
      return exec();
    };
    return aggregate;
  });
  const page = await call(personalPath('favorites', '&pageSize=2'));
  assert.equal(page.body.totalCount, 4);
  assert.deepEqual(page.body.schematics.map((asset) => asset._id), asStrings([assets[5], assets[1]]));
  const later = await call(personalPath('favorites', '&pageSize=2'));
  assert.equal(later.body.totalCount, 5);
  const before = (await User.findById(owner._id).lean()).collection_tree_revision;
  await call('/schematics/personal-state', { body: { schematicIds: [String(assets[0])] } });
  assert.equal((await User.findById(owner._id).lean()).collection_tree_revision, before);
});

integration('out-of-range personal pages clamp once; later navigation sees live ranks', async () => {
  const page = await call(personalPath('favorites', '&page=999&pageSize=3'));
  assert.equal(page.body.page, 2);
  assert.equal(page.body.totalCount, 4);
  assert.deepEqual(page.body.schematics.map((asset) => asset._id), asStrings([assets[0]]));
  await PersonalState.updateOne({ ...scope(), schematic_id: assets[0] }, { $set: { retrieval_count: 100 } });
  const fresh = await call(personalPath('frequently-used', '&pageSize=1'));
  assert.equal(fresh.body.schematics[0]._id, String(assets[0]));
  await PersonalState.deleteMany(scope());
  const empty = await call(personalPath('favorites', '&page=99'));
  assert.deepEqual(empty.body, { schematics: [], totalCount: 0, page: 1, pageSize: 100 });
});

integration('enabled capabilities match available reads; disabled/unknown views never fall through to Library', async () => {
  assert.deepEqual((await call('/schematics/personal-capabilities')).body,
    { personal_state_version: 1, retrieval_receipts_version: 1 });
  for (const query of ['view=unknown', 'view=', 'view[]=favorites']) {
    assert.equal((await call(`/schematics?${query}`)).status, 400);
  }
  app.locals.personalSchematics = { enabled: false, storageReady: false, apiReady: false };
  assert.equal((await call('/schematics/personal-capabilities')).status, 503);
  assert.equal((await call(personalPath('favorites'))).status, 503);
  assert.equal((await call('/schematics/personal-state', { body: { schematicIds: [String(assets[0])] } })).status, 503);
  assert.equal((await call('/schematics')).status, 200);
});

integration('personal paging includes every positive-count asset beyond the first hundred', async () => {
  const extra = Array.from({ length: 205 }, id);
  await db.collection('schematics').insertMany(extra.map((_id) => ({ _id, name: 'Extra', studio_id: studioId, tag_ids: [] })));
  await PersonalState.collection.insertMany(extra.map((asset) => row(asset, { retrieval_count: 1 })));
  const page = await call(personalPath('frequently-used', '&page=3&pageSize=1000'));
  assert.equal(page.body.totalCount, 209);
  assert.equal(page.body.pageSize, 100);
  assert.equal(page.body.schematics.length, 9);
});

integration('representative ranking plans use personal and asset indexes without scanning other actors', async (t) => {
  await PersonalState.deleteMany({});
  const extra = Array.from({ length: 3000 }, id);
  await db.collection('schematics').insertMany(extra.map((_id) => ({
    _id, studio_id: studioId, name: 'Fixture', tag_ids: [], file: Buffer.alloc(8192), fawe_string: 'SECRET',
  })));
  const states = extra.map((asset, index) => row(asset, {
    is_favorite: index % 2 === 0, retrieval_count: index % 9, favorited_at: date(index),
  }));
  await PersonalState.collection.insertMany([
    ...states, ...states.map((state) => ({ ...state, actor_kind: 'StudioUser' })),
    ...states.map((state) => ({ ...state, studio_id: foreignStudioId })),
  ]);
  for (const view of ['favorites', 'frequently-used']) {
    const query = { ...parseSchematicListQuery({ view, pageSize: '25' }) };
    const pipeline = personalListPipeline(scope(), { studio_id: studioId }, query);
    const explain = await PersonalState.aggregate(pipeline).hint(PERSONAL_VIEWS[view].index).explain('executionStats');
    const cursor = explain.stages.find((stage) => stage.$cursor).$cursor;
    const lookup = explain.stages.find((stage) => stage.$lookup);
    assert.ok(JSON.stringify(cursor.queryPlanner.winningPlan).includes(PERSONAL_VIEWS[view].index));
    assert.ok(!JSON.stringify(cursor.queryPlanner.winningPlan).includes('"stage":"SORT"'));
    assert.ok(cursor.executionStats.totalKeysExamined <= 3001);
    assert.ok(cursor.executionStats.totalDocsExamined <= 3000);
    assert.ok(lookup.indexesUsed.includes('_id_'));
    assert.ok(lookup.totalDocsExamined <= 3000);
    const page = await call(personalPath(view, '&pageSize=25'));
    assert.equal(page.status, 200);
    assert.equal(page.body.schematics.length, 25);
    assert.equal(page.body.totalCount, view === 'favorites' ? 1500 : 2666);
    assert.ok(JSON.stringify(page.body).length < 25000);
    t.diagnostic(`${view}: source keys=${cursor.executionStats.totalKeysExamined}, source docs=${cursor.executionStats.totalDocsExamined}, lookup docs=${lookup.totalDocsExamined}, ${cursor.executionStats.executionTimeMillis} ms explain; 3,000 scoped assets, 9,000 personal rows.`);
  }
});
