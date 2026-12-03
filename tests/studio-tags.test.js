const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, readFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const express = require('express');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const mongoose = require('mongoose');
const { contentHash, HASH_INDEX } = require('../utils/schematicHash');

let faweCalls = 0,
  imageCalls = 0,
  deletedImages = [],
  faweHook;
const external = {
  async getFAWEString(name, bytes) {
    faweCalls++;
    if (faweHook) await faweHook();
    return { type: 'schem', upload: contentHash(bytes) };
  },
  async uploadBase64ImageToS3() {
    const key = `new-${++imageCalls}`;
    return { key, url: `https://example.test/${key}` };
  },
  async deleteFromS3(key) {
    deletedImages.push(key);
  },
  async generatePresignedGetUrl(key) {
    return `https://example.test/${key}`;
  },
  async uploadToCloudinary() {
    return {
      publicId: `cover-${++imageCalls}`,
      url: 'https://example.test/cover',
    };
  },
  async removeFromCloudinary(key) {
    deletedImages.push(key);
  },
};
for (const path of [
  '../FAWE_string',
  '../utils/S3',
  '../services/cloudinary',
]) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports: external };
}
const {
  Tag,
  tagName,
  assignmentIds,
  parseTagIds,
  TAG_MIGRATION,
  TAG_INDEX,
  assertTagsReady,
  STARTER_TAGS,
} = require('../utils/studioTags');
const User = require('../models/user');
const Schematic = require('../models/schematic');
const { runMigration } = require('../scripts/studio-tags');
const uri = process.env.TAGS_TEST_DB;
const integration = uri ? test : test.skip;
const id = () => new mongoose.Types.ObjectId();
let db,
  server,
  endpoint,
  owner,
  member,
  foreignOwner,
  studioId,
  foreignStudioId,
  treeId,
  rockId,
  foreignTagId,
  collectionId,
  reports,
  reportNumber = 0;
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  req.user =
    req.headers['x-test-actor'] === 'none'
      ? undefined
      : req.headers['x-test-actor'] === 'member'
        ? member
        : req.headers['x-test-actor'] === 'foreign'
          ? foreignOwner
          : owner;
  next();
});
app.use('/tags', require('../routers/tags_router'));
app.use('/schematics', require('../routers/schematics_router'));
app.use(
  '/upload-schematic-to-collection',
  require('../routes/api/collection/uploadSchematicToCollection'),
);
app.use(
  '/add-new-collection',
  require('../routes/api/collection/createCollection'),
);
app.use(
  '/update-collection',
  require('../routes/api/collection/updateCollection'),
);
app.use('/get-collections', require('../routes/api/collection/getCollections'));
app.use('/get-collection', require('../routes/api/collection/getCollection'));
app.post('/register', require('../controllers/auth/authController').register);

before(async () => {
  if (!uri) return;
  assert.match(
    uri,
    /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/studio_tags_test(?:[?]|$)/,
  );
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  db = mongoose.connection.db;
  const hello = await db.admin().command({ hello: 1 });
  assert.ok(hello.setName, 'Tests require an isolated replica set.');
  reports = await mkdtemp(join(tmpdir(), 'tag-tests-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  if (!uri) return;
  await db.dropDatabase();
  studioId = id();
  foreignStudioId = id();
  treeId = id();
  rockId = id();
  foreignTagId = id();
  collectionId = id();
  const permissions = {
    collection: {
      add_collection: true,
      edit_collection: true,
      remove_collection: true,
    },
    schematic: { edit_schematic: true },
  };
  owner = {
    _id: id(),
    role: 'owner',
    username: 'Owner',
    password: 'test',
    session_id: 'owner',
    collections: [collectionId],
    collection_tags: [],
    permissions,
  };
  foreignOwner = {
    _id: id(),
    role: 'owner',
    username: 'Foreign',
    collections: [],
    collection_tags: [],
    permissions,
  };
  member = {
    _id: id(),
    role: 'studio_user',
    parent_user_id: owner._id,
    permissions,
  };
  await db.collection('users').insertMany([owner, foreignOwner]);
  await db.collection('studiousers').insertOne(member);
  await db.collection('studios').insertMany([
    { _id: studioId, owner_user_id: owner._id },
    { _id: foreignStudioId, owner_user_id: foreignOwner._id },
  ]);
  await db.collection('collections').insertOne({
    _id: collectionId,
    name: 'Trees',
    tags: [],
    tag_ids: [],
    schematics: [],
    image: { publicId: 'old', url: 'https://example.test/old' },
  });
  const date = new Date('2024-01-01');
  await db.collection('tags').insertMany(
    [
      [treeId, studioId, 'Tree'],
      [rockId, studioId, 'Rock'],
      [foreignTagId, foreignStudioId, 'Tree'],
    ].map(([_id, studio_id, name]) => ({
      _id,
      studio_id,
      name,
      normalized_name: name.toLowerCase(),
      reference_revision: 0,
      __v: 0,
      created_at: date,
      updated_at: date,
    })),
  );
  await db
    .collection('tags')
    .createIndex(
      { studio_id: 1, normalized_name: 1 },
      { unique: true, name: TAG_INDEX },
    );
  await db
    .collection('schematics')
    .createIndex(
      { studio_id: 1, content_hash: 1 },
      { unique: true, name: HASH_INDEX },
    );
  for (const name of ['schematics', 'collections'])
    await db
      .collection(name)
      .createIndex({ tag_ids: 1 }, { name: 'tag_references' });
  faweCalls = imageCalls = 0;
  deletedImages = [];
  faweHook = undefined;
});

after(async () => {
  if (!uri || !db) return;
  await new Promise((resolve) => server.close(resolve));
  await db.dropDatabase();
  await mongoose.disconnect();
  await rm(reports, { recursive: true, force: true });
});

async function call(path, { method = 'GET', body, actor = 'owner' } = {}) {
  const response = await fetch(endpoint + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Test-Actor': actor },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: response.status,
    body: response.status === 204 ? null : await response.json(),
  };
}
function form(bytes = 'file', values = {}) {
  const data = new FormData();
  data.set('schematicFile', new Blob([bytes]), 'test.schem');
  for (const [key, value] of Object.entries({
    schematicName: 'Test',
    image: 'data:image/png;base64,eA==',
    tag_ids: JSON.stringify([String(treeId)]),
    ...values,
  }))
    data.set(key, value);
  return data;
}
async function upload(bytes, values, path = '/schematics/upload') {
  const response = await fetch(endpoint + path, {
    method: 'POST',
    body: form(bytes, values),
  });
  return { status: response.status, body: await response.json() };
}
function migration(mode, options = {}) {
  return runMigration(db, {
    mode,
    reportPath: join(reports, `${++reportNumber}.jsonl`),
    ...options,
  });
}

test('names and ID payloads reject invalid input without implicit tag creation', () => {
  assert.deepEqual(tagName(' Tree '), {
    name: 'Tree',
    normalized_name: 'tree',
  });
  for (const name of ['', ' ', 5, 'x'.repeat(81), 'line\nbreak'])
    assert.throws(() => tagName(name));
  const value = 'a'.repeat(24);
  assert.equal(parseTagIds([value, value.toUpperCase()]).length, 1);
  for (const value of [
    'not json',
    '{}',
    [1],
    ['invalid'],
    [],
    Array(101).fill('a'.repeat(24)),
  ])
    assert.throws(() => parseTagIds(value));
  assert.deepEqual(parseTagIds([], { allowEmpty: true }), []);
  assert.throws(() => assignmentIds({ tags: 'Tree' }), {
    code: 'TAG_PAYLOAD_OUTDATED',
  });
  assert.throws(() => assignmentIds({ tags: 'Tree', tag_ids: [] }), {
    code: 'TAG_PAYLOAD_OUTDATED',
  });
});

integration(
  'vocabulary is studio-scoped; members read but cannot mutate; duplicate races preserve uniqueness',
  async () => {
    assert.equal((await call('/tags', { actor: 'none' })).status, 401);
    const list = await call('/tags', { actor: 'member' });
    assert.equal(list.body.canManage, false);
    assert.deepEqual(list.body.tags.map((tag) => tag.name).sort(), [
      'Rock',
      'Tree',
    ]);
    assert.equal(
      (
        await call('/tags', {
          method: 'POST',
          body: { name: 'New' },
          actor: 'member',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call(`/tags/${foreignTagId}`, {
          method: 'PATCH',
          body: { name: 'Other', version: 0 },
        })
      ).status,
      404,
    );
    const results = await Promise.all(
      ['Stone', ' stone '].map((name) =>
        call('/tags', { method: 'POST', body: { name } }),
      ),
    );
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
    assert.equal(
      await Tag.countDocuments({
        studio_id: studioId,
        normalized_name: 'stone',
      }),
      1,
    );
  },
);

integration(
  'rename preserves IDs and legacy snapshots; filters, searches, details and summaries use current names',
  async () => {
    const asset = await upload('rename-file');
    assert.equal(asset.status, 201);
    const assetId = new mongoose.Types.ObjectId(asset.body.schematic_id);
    await db
      .collection('schematics')
      .updateOne({ _id: assetId }, { $set: { tags: ['legacy'] } });
    await db.collection('collections').updateOne(
      { _id: collectionId },
      {
        $set: { tag_ids: [treeId], tags: ['legacy'], schematics: [assetId] },
      },
    );
    const rename = await call(`/tags/${treeId}`, {
      method: 'PATCH',
      body: { name: 'Oak + Tree', version: 0 },
    });
    assert.equal(rename.status, 200);
    assert.equal(rename.body.tag.version, 1);
    assert.equal(
      (
        await call(`/tags/${treeId}`, {
          method: 'PATCH',
          body: { name: 'Again', version: 0 },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await call(`/tags/${treeId}`, {
          method: 'PATCH',
          body: { name: 'Oak + Tree', version: 1 },
        })
      ).body.tag.version,
      1,
    );
    assert.deepEqual((await call(`/schematics/${assetId}`)).body.tags, [
      'Oak + Tree',
    ]);
    assert.equal(
      (await call(`/schematics?tag_ids=${treeId}`)).body.totalCount,
      1,
    );
    assert.equal(
      (await call('/schematics?tags=unknown,Oak%20%2B%20Tree')).body.totalCount,
      1,
    );
    assert.equal((await call('/schematics?tags=unknown')).body.totalCount, 0);
    assert.equal(
      (await call('/schematics?search=Oak%20%2B')).body.totalCount,
      1,
    );
    assert.equal((await call('/schematics?search=%5B')).body.totalCount, 0);
    assert.equal(
      (await call('/get-collections?search=Oak%20%2B')).body.totalCount,
      1,
    );
    const detail = await call(
      `/get-collection/${collectionId}?search=Oak%20%2B`,
    );
    assert.deepEqual(detail.body.collection.tags, ['Oak + Tree']);
    assert.equal(detail.body.totalCount, 1);
    assert.deepEqual(
      (await db.collection('schematics').findOne({ _id: assetId })).tags,
      ['legacy'],
    );
    assert.deepEqual(
      (await db.collection('collections').findOne({ _id: collectionId })).tags,
      ['legacy'],
    );
  },
);

integration(
  'used tags cannot be deleted, including collection-only and corrupt foreign references; stale versions conflict',
  async () => {
    await db
      .collection('collections')
      .updateOne({ _id: collectionId }, { $set: { tag_ids: [treeId] } });
    assert.equal(
      (
        await call(`/tags/${treeId}`, {
          method: 'DELETE',
          body: { version: 0 },
        })
      ).body.code,
      'TAG_IN_USE',
    );
    await db
      .collection('collections')
      .updateOne({ _id: collectionId }, { $set: { tag_ids: [] } });
    await db
      .collection('schematics')
      .insertOne({ studio_id: foreignStudioId, tag_ids: [treeId] });
    assert.equal(
      (
        await call(`/tags/${treeId}`, {
          method: 'DELETE',
          body: { version: 0 },
        })
      ).body.code,
      'TAG_IN_USE',
    );
    await db.collection('schematics').deleteMany({});
    await call(`/tags/${treeId}`, {
      method: 'PATCH',
      body: { name: 'Oak', version: 0 },
    });
    assert.equal(
      (
        await call(`/tags/${treeId}`, {
          method: 'DELETE',
          body: { version: 0 },
        })
      ).body.code,
      'TAG_EDIT_CONFLICT',
    );
    assert.equal(
      (
        await call(`/tags/${treeId}`, {
          method: 'DELETE',
          body: { version: 1 },
        })
      ).status,
      204,
    );
    assert.equal(await Tag.findById(treeId), null);
  },
);

integration(
  'all upload paths reject legacy, invalid, or foreign IDs before external work',
  async () => {
    const legacy = form('legacy');
    legacy.delete('tag_ids');
    legacy.set('tags', 'Tree');
    const response = await fetch(endpoint + '/upload-schematic-to-collection', {
      method: 'POST',
      body: legacy,
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'TAG_PAYLOAD_OUTDATED');
    assert.equal(
      (await upload('invalid', { tag_ids: 'not-json' })).status,
      400,
    );
    assert.equal(
      (
        await upload('foreign', {
          tag_ids: JSON.stringify([String(foreignTagId)]),
        })
      ).body.code,
      'TAG_SELECTION_UNAVAILABLE',
    );
    assert.equal(faweCalls, 0);
    assert.equal(imageCalls, 0);
    const valid = await upload('valid');
    assert.equal(valid.status, 201);
    assert.equal(
      (await upload('valid', {}, '/upload-schematic-to-collection')).body.code,
      'SCHEMATIC_DUPLICATE',
    );
    const tag = await Tag.findById(treeId).lean();
    assert.equal(tag.__v, 0);
    assert.equal(tag.updated_at.toISOString(), '2024-01-01T00:00:00.000Z');
  },
);

integration(
  'deletion during external upload work rejects assignment and keeps an actionable draft error',
  async () => {
    let release, entered;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    faweHook = async () => {
      entered();
      await gate;
    };
    const pending = upload('racing-delete');
    try {
      await started;
      assert.equal(
        (
          await call(`/tags/${treeId}`, {
            method: 'DELETE',
            body: { version: 0 },
          })
        ).status,
        204,
      );
    } finally {
      release();
    }
    const result = await pending;
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'TAG_SELECTION_UNAVAILABLE');
    assert.deepEqual(result.body.invalidTagIds, [String(treeId)]);
    assert.equal(await Schematic.countDocuments(), 0);
    assert.deepEqual(deletedImages, ['new-1']);
  },
);

integration(
  'assignment winning the shared-document race forces deletion to report in-use',
  async () => {
    const original = Tag.updateOne;
    let release,
      entered,
      paused = false;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    Tag.updateOne = async function (...args) {
      const result = await original.apply(this, args);
      if (!paused) {
        paused = true;
        entered();
        await gate;
      }
      return result;
    };
    try {
      const pending = upload('racing-assign');
      await started;
      const deletion = call(`/tags/${treeId}`, {
        method: 'DELETE',
        body: { version: 0 },
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      release();
      assert.equal((await pending).status, 201);
      assert.equal((await deletion).body.code, 'TAG_IN_USE');
      assert.ok(await Tag.findById(treeId));
    } finally {
      release();
      Tag.updateOne = original;
    }
  },
);

integration(
  'collection creation is atomic with owner linking; final assignment can be cleared',
  async () => {
    const original = User.updateOne;
    User.updateOne = async () => {
      throw new Error('Simulated owner link failure');
    };
    try {
      const failed = await call('/add-new-collection', {
        method: 'POST',
        body: {
          collection_name: 'New',
          tag_ids: [String(treeId)],
          avatar: 'image',
        },
      });
      assert.equal(failed.status, 500);
      assert.equal(await db.collection('collections').countDocuments(), 1);
      assert.equal((await Tag.findById(treeId)).reference_revision, 0);
      assert.deepEqual(deletedImages, ['cover-1']);
    } finally {
      User.updateOne = original;
    }
    const create = await call('/add-new-collection', {
      method: 'POST',
      body: {
        collection_name: 'New',
        tag_ids: [String(treeId)],
        avatar: 'image',
      },
    });
    assert.equal(create.status, 201);
    assert.deepEqual(create.body.collection.tags, ['Tree']);
    assert.equal(
      (
        await call(`/tags/${treeId}`, {
          method: 'DELETE',
          body: { version: 0 },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await call(`/update-collection/${create.body.collection._id}`, {
          method: 'POST',
          actor: 'member',
          body: { name: 'Empty', tag_ids: [] },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await call(`/tags/${treeId}`, {
          method: 'DELETE',
          body: { version: 0 },
        })
      ).status,
      204,
    );
    assert.deepEqual(
      (await db.collection('users').findOne({ _id: owner._id }))
        .collection_tags,
      [],
    );
  },
);

integration(
  'transaction retry repeats DB work without repeating FAWE or image uploads',
  async () => {
    const original = Schematic.create;
    let calls = 0;
    Schematic.create = async function (...args) {
      if (++calls === 1) {
        const error = new mongoose.mongo.MongoServerError({
          message: 'Simulated transient conflict',
          code: 112,
        });
        error.addErrorLabel('TransientTransactionError');
        throw error;
      }
      return original.apply(this, args);
    };
    try {
      const result = await upload('retry');
      assert.equal(result.status, 201);
      assert.equal(calls, 2);
      assert.equal(faweCalls, 1);
      assert.equal(imageCalls, 1);
      assert.equal((await Tag.findById(treeId)).reference_revision, 1);
    } finally {
      Schematic.create = original;
    }
  },
);

integration(
  'colliding rename and malformed filters are rejected without changing assignments',
  async () => {
    assert.equal(
      (
        await call(`/tags/${treeId}`, {
          method: 'PATCH',
          body: { name: ' rock ', version: 0 },
        })
      ).body.code,
      'TAG_NAME_EXISTS',
    );
    assert.equal((await Tag.findById(treeId)).name, 'Tree');
    assert.equal(
      (await call(`/schematics?tag_ids=${treeId}&tags=Tree`)).status,
      400,
    );
    assert.equal((await call('/schematics?tag_ids=broken')).status, 400);
    assert.equal(
      (await call(`/tags/${treeId}`, { method: 'DELETE', body: {} })).status,
      400,
    );
  },
);

integration(
  'new studio registration seeds once and rolls all records back when seeding fails',
  async () => {
    const created = await call('/register', {
      method: 'POST',
      body: {
        username: 'NewOwner',
        email: 'new@example.test',
        password: 'a-test-password',
        studio_name: 'New Studio',
      },
    });
    assert.equal(created.status, 200);
    const user = await db.collection('users').findOne({ username: 'NewOwner' });
    const studio = await db
      .collection('studios')
      .findOne({ owner_user_id: user._id });
    assert.equal(
      await Tag.countDocuments({ studio_id: studio._id }),
      STARTER_TAGS.length,
    );
    const original = Tag.insertMany;
    Tag.insertMany = async () => {
      throw new Error('Simulated seed failure');
    };
    try {
      assert.equal(
        (
          await call('/register', {
            method: 'POST',
            body: {
              username: 'FailedOwner',
              email: 'failed@example.test',
              password: 'a-test-password',
            },
          })
        ).status,
        500,
      );
      assert.equal(
        await db.collection('users').findOne({ username: 'FailedOwner' }),
        null,
      );
      assert.equal(await db.collection('studios').countDocuments(), 3);
    } finally {
      Tag.insertMany = original;
    }
  },
);

async function legacyFixture() {
  await db.collection('tags').deleteMany({});
  await db
    .collection('users')
    .updateOne({ _id: owner._id }, { $set: { collection_tags: ['Unused'] } });
  await db
    .collection('collections')
    .updateOne(
      { _id: collectionId },
      { $set: { tags: ['Tree', 'Bridge'] }, $unset: { tag_ids: '' } },
    );
  await db.collection('schematics').insertOne({
    _id: id(),
    studio_id: studioId,
    name: 'Legacy',
    tags: ['tree', 'Tree', 'A+B'],
    file: Buffer.from('untouched'),
    content_hash: 'snapshot-hash',
    __v: 7,
    created_at: new Date('2020-01-01'),
    last_updated: new Date('2021-01-01'),
  });
}

integration(
  'audit is read-only; migration preserves originals, resumes idempotently, finalizes and rejects later backfill',
  async () => {
    await legacyFixture();
    const original = await db.collection('schematics').findOne({});
    const audit = await migration('audit');
    assert.equal(audit.vocabulary, 4);
    assert.equal(audit.caseGroups, 1);
    assert.equal(await Tag.countDocuments(), 0);
    assert.equal(await db.collection('app_migrations').countDocuments(), 0);
    await assert.rejects(migration('backfill'), /offline/);
    const backfill = await migration('backfill', { offline: true });
    assert.equal(backfill.assigned, 2);
    const tagIds = (await Tag.find().lean())
      .map((tag) => String(tag._id))
      .sort();
    await migration('backfill', { offline: true });
    assert.deepEqual(
      (await Tag.find().lean()).map((tag) => String(tag._id)).sort(),
      tagIds,
    );
    const stored = await db.collection('schematics').findOne({});
    const { tag_ids, ...rest } = stored;
    assert.equal(tag_ids.length, 2);
    assert.deepEqual(rest, original);
    await migration('verify');
    await migration('finalize', { offline: true });
    await assertTagsReady(db);
    const tree = await Tag.findOne({ normalized_name: 'tree' });
    assert.equal(tree.name, 'Tree');
    await call(`/tags/${tree._id}`, {
      method: 'PATCH',
      body: { name: 'Renamed', version: 0 },
    });
    await migration('verify');
    await assert.rejects(migration('backfill', { offline: true }), /finalized/);
    const report = await readFile(
      join(reports, `${reportNumber - 1}.jsonl`),
      'utf8',
    );
    assert.match(report, /summary/);
  },
);

integration(
  'migration blocks orphan ownership, malformed labels and conflicting partial assignments without cleanup',
  async () => {
    await legacyFixture();
    await db
      .collection('collections')
      .insertOne({ _id: id(), tags: ['Orphan'] });
    await assert.rejects(migration('audit'), /audit failed/);
    assert.equal(await Tag.countDocuments(), 0);
    await db.collection('collections').deleteMany({ tags: ['Orphan'] });
    await db
      .collection('schematics')
      .updateOne({}, { $set: { tag_ids: [foreignTagId] } });
    await assert.rejects(migration('audit'), /audit failed/);
    assert.equal(await db.collection('schematics').countDocuments(), 1);
  },
);

integration(
  'interrupted backfill resumes with stable IDs and incomplete readiness; changed sources block resume',
  async () => {
    await legacyFixture();
    const prototype = Object.getPrototypeOf(db.collection('schematics'));
    const original = prototype.updateOne;
    let interrupted = false;
    prototype.updateOne = async function (...args) {
      if (
        this.collectionName === 'schematics' &&
        args[1]?.$set?.tag_ids &&
        !interrupted
      ) {
        interrupted = true;
        throw new Error('Simulated migration interruption');
      }
      return original.apply(this, args);
    };
    try {
      await assert.rejects(
        migration('backfill', { offline: true }),
        /verification failed/,
      );
    } finally {
      prototype.updateOne = original;
    }
    assert.equal(
      (await db.collection('app_migrations').findOne({ _id: TAG_MIGRATION }))
        .complete,
      false,
    );
    const ids = (await Tag.find().lean()).map((tag) => String(tag._id)).sort();
    await migration('backfill', { offline: true });
    assert.deepEqual(
      (await Tag.find().lean()).map((tag) => String(tag._id)).sort(),
      ids,
    );
    await db
      .collection('schematics')
      .updateOne({}, { $set: { name: 'Changed while stopped' } });
    await assert.rejects(
      migration('backfill', { offline: true }),
      /source data changed/,
    );
  },
);

integration(
  'finalization rejects a weakened unique index without publishing readiness',
  async () => {
    await legacyFixture();
    await migration('backfill', { offline: true });
    await db.collection('tags').dropIndex(TAG_INDEX);
    await db
      .collection('tags')
      .createIndex({ studio_id: 1, normalized_name: 1 }, { name: TAG_INDEX });
    await assert.rejects(migration('finalize', { offline: true }), /index/);
    assert.equal(
      (await db.collection('app_migrations').findOne({ _id: TAG_MIGRATION }))
        .complete,
      false,
    );
    await assert.rejects(assertTagsReady(db));
  },
);

integration(
  'session cleanup failure does not turn a confirmed save into a failed or uncertain write',
  async () => {
    const original = mongoose.startSession;
    mongoose.startSession = async function (...args) {
      const session = await original.apply(this, args);
      const end = session.endSession.bind(session);
      session.endSession = async () => {
        await end();
        throw new Error('Simulated session cleanup failure');
      };
      return session;
    };
    try {
      const result = await upload('cleanup-failure');
      assert.equal(result.status, 201);
      assert.equal(await Schematic.countDocuments(), 1);
      assert.deepEqual(deletedImages, []);
    } finally {
      mongoose.startSession = original;
    }
  },
);

integration(
  'independent API processes cannot commit a dangling reference during assignment/delete races',
  async () => {
    const children = [];
    async function worker() {
      const child = fork(join(__dirname, 'fixtures/tag-race-worker.cjs'), [], {
        execArgv: [],
        env: {
          ...process.env,
          TAGS_TEST_DB: uri,
          TAG_RACE_OWNER_ID: String(owner._id),
        },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      children.push(child);
      let timer;
      try {
        const [ready] = await Promise.race([
          once(child, 'message'),
          once(child, 'exit').then(() => {
            throw new Error('Race worker exited before starting.');
          }),
          new Promise((resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error('Race worker timed out.')),
              10000,
            );
          }),
        ]);
        assert.ok(ready.port, JSON.stringify(ready));
        return `http://127.0.0.1:${ready.port}`;
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      const [first, second] = await Promise.all([worker(), worker()]);
      for (let i = 0; i < 8; i++) {
        const tag = await Tag.create({
          studio_id: studioId,
          name: `Race ${i}`,
          normalized_name: `race ${i}`,
        });
        const [assignment, deletion] = await Promise.all([
          fetch(`${first}/update-collection/${collectionId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'Racing',
              tag_ids: [String(tag._id)],
            }),
          }),
          fetch(`${second}/tags/${tag._id}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ version: 0 }),
          }),
        ]);
        assert.ok(
          (assignment.status === 200 && deletion.status === 409) ||
            (assignment.status === 409 && deletion.status === 204),
          `${assignment.status}/${deletion.status}`,
        );
        const collection = await db
          .collection('collections')
          .findOne({ _id: collectionId });
        assert.equal(
          await Tag.countDocuments({
            _id: { $in: collection.tag_ids },
            studio_id: studioId,
          }),
          collection.tag_ids.length,
        );
        await assignment.arrayBuffer();
        await deletion.arrayBuffer();
      }
    } finally {
      await Promise.all(
        children.map(async (child) => {
          if (child.exitCode !== null) return;
          const stopped = once(child, 'exit');
          child.kill('SIGTERM');
          await stopped;
        }),
      );
    }
  },
);
