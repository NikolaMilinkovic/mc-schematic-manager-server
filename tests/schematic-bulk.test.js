const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { join } = require('node:path');
const { readdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const express = require('express');
const mongoose = require('mongoose');
const { contentHash } = require('../utils/schematicHash');
let failCleanup = false;
const s3Id = require.resolve('../utils/S3');
require.cache[s3Id] = {
  id: s3Id,
  filename: s3Id,
  loaded: true,
  exports: {
    deleteFromS3: async () => {
      if (failCleanup) throw new Error('test cleanup failure');
    },
  },
};
const {
  schematicIds,
  updateMembership,
  deleteSchematics,
  bulkFailure,
} = require('../utils/schematicBulk');
const { archiveNames, prepareArchive } = require('../utils/schematicArchive');
const Schematic = require('../models/schematic');
const Collection = require('../models/collection');
const User = require('../models/user');
const uri = process.env.BULK_TEST_DB;
const integration = uri ? test : test.skip;
let db, owner, source, destination, other, studio, assets, server, endpoint;
const id = () => new mongoose.Types.ObjectId();
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  req.user = req.headers['x-denied'] ? { ...owner, permissions: {} } : User.hydrate(owner);
  req.headers.authorization = owner.session_id;
  next();
});
app.use('/schematics', require('../routers/schematic_bulk_router'));
app.delete(
  '/schematics/:id',
  require('../controllers/schematics/methods/removeSchematic'),
);
const sorted = (xs) => xs.map(String).sort();
const req = () => ({ user: User.hydrate(owner), headers: { authorization: owner.session_id } });
async function call(route, body, denied = false, method = 'POST') {
  return fetch(endpoint + route, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(denied ? { 'X-Denied': 'true' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
before(async () => {
  if (!uri) return;
  assert.match(
    uri,
    /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/schematic_bulk_test(?:[?]|$)/,
  );
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  db = mongoose.connection.db;
  assert.ok((await db.admin().command({ hello: 1 })).setName);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  if (!uri) return;
  await db.dropDatabase();
  failCleanup = false;
  source = id();
  destination = id();
  other = id();
  studio = id();
  assets = [id(), id(), id()];
  owner = {
    _id: id(),
    session_id: 'bulk-owner-session',
    role: 'owner',
    collections: [source, destination, other],
    schematics: assets,
    permissions: {
      collection: { edit_collection: true },
      schematic: { remove_schematic: true, download_schematic: true },
    },
  };
  await db.collection('users').insertOne(owner);
  await db
    .collection('studios')
    .insertOne({ _id: studio, owner_user_id: owner._id });
  await db
    .collection('collections')
    .insertMany(
      [source, destination, other].map((_id, index) => ({
        _id,
        name: `Collection ${index}`,
        schematics: index === 1 ? [assets[0]] : assets,
      })),
    );
  await db.collection('schematics').insertMany(
    assets.map((_id, index) => {
      const file = Buffer.from(`original-${index}`);
      return {
        _id,
        studio_id: studio,
        name: 'Asset',
        original_file_name: '../same.schem',
        file,
        content_hash: contentHash(file),
        image: { key: `image-${index}` },
      };
    }),
  );
});
after(async () => {
  if (db) {
    await new Promise((resolve) => server.close(resolve));
    await db.dropDatabase();
    await mongoose.disconnect();
  }
});

test('raw ID cap precedes deduplication and canonical IDs are unique', () => {
  const value = 'a'.repeat(24);
  assert.throws(() => schematicIds(Array(501).fill(value)));
  assert.throws(() => schematicIds([]));
  assert.throws(() => schematicIds(['bad']));
  assert.equal(schematicIds([value, value.toUpperCase()]).length, 1);
});
test('archive names are flat, unique, bounded and safe across common filesystems', () => {
  const names = archiveNames([
    { original_file_name: '../../a.schem' },
    { original_file_name: 'C:\\a.schem' },
    { original_file_name: 'CON.schem' },
    { original_file_name: '../..' },
    { name: 'x'.repeat(500) },
  ]);
  assert.deepEqual(names.slice(0, 3), ['a.schem', 'a (2).schem', '_CON.schem']);
  assert.ok(
    names.every((name) => !/[\\/\x00-\x1f]/.test(name) && name.length < 130),
  );
});
test('unknown commit has no succeeded IDs and never becomes a rejected retry', () => {
  let response;
  const res = {
    status(status) {
      this.statusCode = status;
      return this;
    },
    json(body) {
      response = body;
    },
  };
  bulkFailure(res, { commitUncertain: true }, ['a']);
  assert.equal(res.statusCode, 503);
  assert.equal(response.outcome, 'unknown');
  assert.deepEqual(response.succeededIds, []);
  assert.deepEqual(response.unknownIds, ['a']);
});
integration(
  'single and bulk deletion enforce permission, then remove asset and all owned references',
  async () => {
    assert.equal(
      (await call('/schematics/bulk-delete', { schematicIds: assets }, true))
        .status,
      403,
    );
    assert.equal(
      (await call(`/schematics/${assets[0]}`, null, true, 'DELETE')).status,
      403,
    );
    assert.equal(await Schematic.countDocuments(), 3);
    const response = await call('/schematics/bulk-delete', {
      schematicIds: assets.slice(0, 2),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).outcome, 'committed');
    assert.equal(await Schematic.countDocuments(), 1);
    assert.deepEqual(
      sorted((await User.findById(owner._id).lean()).schematics),
      sorted(assets.slice(2)),
    );
    for (const row of await Collection.find().lean())
      assert.ok(
        row.schematics.every((value) => String(value) === String(assets[2])),
      );
  },
);
integration(
  'one unavailable target aborts the complete delete batch with correct ID outcomes',
  async () => {
    const missing = id();
    const response = await call('/schematics/bulk-delete', {
      schematicIds: [assets[0], missing],
    });
    const result = await response.json();
    assert.equal(response.status, 409);
    assert.deepEqual(result.succeededIds, []);
    assert.deepEqual(result.failed, [
      { id: String(assets[0]), code: 'BATCH_REJECTED' },
      { id: String(missing), code: 'UNAVAILABLE' },
    ]);
    assert.equal(await Schematic.countDocuments(), 3);
  },
);
integration(
  'DB failure rolls back assets and references; cleanup failure is committed warning',
  async () => {
    const original = Schematic.deleteMany;
    Schematic.deleteMany = async () => {
      throw new Error('test DB failure');
    };
    try {
      await assert.rejects(deleteSchematics(req(), assets));
    } finally {
      Schematic.deleteMany = original;
    }
    assert.deepEqual(
      sorted((await User.findById(owner._id).lean()).schematics),
      sorted(assets),
    );
    assert.equal(await Schematic.countDocuments(), 3);
    assert.deepEqual(
      sorted((await Collection.findById(source).lean()).schematics),
      sorted(assets),
    );
    failCleanup = true;
    const result = await (
      await call('/schematics/bulk-delete', { schematicIds: [assets[0]] })
    ).json();
    assert.equal(result.outcome, 'committed');
    assert.equal(result.warnings.length, 1);
  },
);
integration(
  'move preserves other memberships and existing destination membership; stale source rejects all',
  async () => {
    const body = {
      schematicIds: assets.slice(0, 2),
      sourceCollectionId: source,
      destinationCollectionId: destination,
    };
    const response = await call('/schematics/bulk-move', body);
    assert.equal(response.status, 200);
    assert.deepEqual(
      sorted((await Collection.findById(source).lean()).schematics),
      sorted(assets.slice(2)),
    );
    assert.deepEqual(
      sorted((await Collection.findById(destination).lean()).schematics),
      sorted(assets.slice(0, 2)),
    );
    assert.deepEqual(
      sorted((await Collection.findById(other).lean()).schematics),
      sorted(assets),
    );
    const stale = await call('/schematics/bulk-move', {
      ...body,
      schematicIds: [assets[0], assets[2]],
    });
    assert.equal(stale.status, 409);
    assert.deepEqual(
      sorted((await Collection.findById(source).lean()).schematics),
      sorted(assets.slice(2)),
    );
  },
);
integration(
  'membership all-or-nothing and already-absent removal remain compatible',
  async () => {
    await assert.rejects(
      updateMembership(req(), String(destination), [assets[1], id()], []),
      (error) => error.code === 'COLLECTION_ADDITIONS_UNAVAILABLE',
    );
    assert.deepEqual(
      sorted((await Collection.findById(destination).lean()).schematics),
      sorted([assets[0]]),
    );
    await updateMembership(req(), String(source), [], [id()]);
    assert.deepEqual(
      sorted((await Collection.findById(source).lean()).schematics),
      sorted(assets),
    );
  },
);
integration(
  'ZIP contains exact original bytes and safe unique names; limits reject before headers',
  async () => {
    const denied = await call(
      '/schematics/bulk-download',
      { schematicIds: assets },
      true,
    );
    assert.equal(denied.status, 403);
    const response = await call('/schematics/bulk-download', {
      schematicIds: assets,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/zip');
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, Number(response.headers.get('content-length')));
    const yauzl = require('yauzl');
    const entries = await new Promise((resolve, reject) =>
      yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
        if (error) return reject(error);
        const found = [];
        zip.on('error', reject);
        zip.on('end', () => resolve(found));
        zip.on('entry', (entry) =>
          zip.openReadStream(entry, (error, stream) => {
            if (error) return reject(error);
            const chunks = [];
            stream.on('data', (chunk) => chunks.push(chunk));
            stream.on('error', reject);
            stream.on('end', () => {
              found.push([entry.fileName, Buffer.concat(chunks).toString()]);
              zip.readEntry();
            });
          }),
        );
        zip.readEntry();
      }),
    );
    assert.deepEqual(entries, [
      ['same.schem', 'original-0'],
      ['same (2).schem', 'original-1'],
      ['same (3).schem', 'original-2'],
    ]);
    await assert.rejects(
      prepareArchive(assets, studio, new AbortController().signal, {
        originalBytes: 1,
        archiveBytes: 1000,
      }),
      (error) => error.status === 413,
    );
    assert.equal(
      (
        await call('/schematics/bulk-download', {
          schematicIds: Array(51).fill(assets[0]),
        })
      ).status,
      400,
    );
  },
);
integration(
  'file replacement after manifest capture rejects archive and cleans its temporary directory',
  async () => {
    const original = Schematic.collection.findOne;
    Schematic.collection.findOne = async () => null;
    try {
      await assert.rejects(
        prepareArchive(assets, studio, new AbortController().signal),
        (error) => error.status === 409,
      );
    } finally {
      Schematic.collection.findOne = original;
    }
    assert.ok(
      !(await readdir(join(tmpdir(), 'mc-schematic-archives'))).some((name) =>
        name.startsWith(`${process.pid}-`),
      ),
    );
  },
);
integration(
  '500-schematic move uses one ID list and preserves unrelated members',
  async () => {
    const ids = Array.from({ length: 500 }, id);
    await db
      .collection('schematics')
      .insertMany(ids.map((_id) => ({ _id, studio_id: studio })));
    await db
      .collection('collections')
      .updateOne({ _id: source }, { $push: { schematics: { $each: ids } } });
    const response = await call('/schematics/bulk-move', {
      schematicIds: ids,
      sourceCollectionId: source,
      destinationCollectionId: destination,
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).succeededIds.length, 500);
    assert.deepEqual(
      sorted((await Collection.findById(source).lean()).schematics),
      sorted(assets),
    );
    assert.equal(
      (await Collection.findById(destination).lean()).schematics.length,
      501,
    );
  },
);
integration(
  'ZIP accepts 50 entries and enforces final archive output cap with cleanup',
  async () => {
    const rows = Array.from({ length: 50 }, (_, index) => {
      const file = Buffer.from(`entry-${index}`);
      return {
        _id: id(),
        studio_id: studio,
        file,
        content_hash: contentHash(file),
        original_file_name: 'same.schem',
      };
    });
    await db.collection('schematics').insertMany(rows);
    const response = await call('/schematics/bulk-download', {
      schematicIds: rows.map((row) => row._id),
    });
    assert.equal(response.status, 200);
    assert.ok((await response.arrayBuffer()).byteLength > 50);
    await assert.rejects(
      prepareArchive(assets, studio, new AbortController().signal, {
        originalBytes: 1024,
        archiveBytes: 100,
      }),
      (error) => error.status === 413,
    );
    assert.ok(
      !(await readdir(join(tmpdir(), 'mc-schematic-archives'))).some((name) =>
        name.startsWith(`${process.pid}-`),
      ),
    );
  },
);
integration(
  '64 MiB originals fit; one more byte rejects; record peak archive memory',
  async (context) => {
    const rows = Array.from({ length: 8 }, (_, index) => {
      const file = Buffer.alloc(8 * 1024 * 1024, index);
      return {
        _id: id(),
        studio_id: studio,
        file,
        content_hash: contentHash(file),
        original_file_name: `large-${index}.schem`,
      };
    });
    await db.collection('schematics').insertMany(rows);
    const ids = rows.map((row) => row._id);
    rows.length = 0;
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const sampling = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 10);
    let archive;
    try {
      archive = await prepareArchive(ids, studio, new AbortController().signal);
      assert.ok(
        archive.size > 64 * 1024 * 1024 && archive.size < 65 * 1024 * 1024,
      );
    } finally {
      clearInterval(sampling);
      if (archive) await archive.cleanup();
    }
    context.diagnostic(
      `64 MiB archive RSS increase: ${Math.round((peak - baseline) / 1024 / 1024)} MiB`,
    );
    const extra = {
      _id: id(),
      studio_id: studio,
      file: Buffer.from('x'),
      content_hash: contentHash(Buffer.from('x')),
    };
    await db.collection('schematics').insertOne(extra);
    await assert.rejects(
      prepareArchive([...ids, extra._id], studio, new AbortController().signal),
      (error) => error.status === 413,
    );
  },
);
integration(
  'client cancellation releases archive slot and temporary files',
  async () => {
    const original = Schematic.collection.findOne;
    let release, started;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const capture = new Promise((resolve) => {
      started = resolve;
    });
    let first = true;
    Schematic.collection.findOne = async function (...args) {
      if (first) {
        first = false;
        started();
        await gate;
      }
      return original.apply(this, args);
    };
    const controller = new AbortController();
    try {
      const pending = fetch(endpoint + '/schematics/bulk-download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ schematicIds: assets }),
        signal: controller.signal,
      });
      await capture;
      const busy = await call('/schematics/bulk-download', {
        schematicIds: assets,
      });
      assert.equal(busy.status, 503);
      controller.abort();
      await assert.rejects(pending);
      release();
      let completed = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        const next = await call('/schematics/bulk-download', {
          schematicIds: assets,
        });
        if (next.status === 200) {
          await next.arrayBuffer();
          completed = true;
          break;
        }
      }
      assert.ok(completed, 'Archive slot was not released after cancellation.');
    } finally {
      release();
      Schematic.collection.findOne = original;
    }
  },
);
function worker(action, phase) {
  const child = fork(join(__dirname, 'fixtures/library-race-worker.cjs'), [], {
    env: {
      ...process.env,
      RACE_ACTION: action,
      RACE_PHASE: phase,
      RACE_OWNER: String(owner._id),
      RACE_ASSET: String(assets[0]),
      RACE_COLLECTION: String(destination),
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const messages = [];
  const waiters = [];
  child.on('message', (message) => {
    messages.push(message);
    for (const check of [...waiters]) check();
  });
  const wait = (type) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Worker timeout: ${type}`)),
        20000,
      );
      const check = () => {
        const message = messages.find((m) => m.type === type);
        if (message) {
          clearTimeout(timer);
          waiters.splice(waiters.indexOf(check), 1);
          resolve(message);
        }
      };
      waiters.push(check);
      check();
    });
  return { child, wait, messages };
}
for (const action of ['add', 'link']) {
  integration(
    `two processes: ${action} starting before deletion revalidates after acquiring guard`,
    async () => {
      const w = worker(action, 'before');
      try {
        await w.wait('paused');
        await deleteSchematics(req(), [assets[0]]);
        w.child.send('resume');
        const result = await w.wait('result');
        assert.ok(
          action === 'link' ? result.warnings.length : result.status === 409,
        );
        assert.ok(
          !(await Collection.findById(destination).lean()).schematics.some(
            (value) => String(value) === String(assets[0]),
          ),
        );
      } finally {
        w.child.kill();
      }
    },
  );
  integration(
    `two processes: ${action} holding guard forces delete to serialize`,
    async () => {
      const addition = worker(action, 'guarded');
      let deletion;
      try {
        await addition.wait('paused');
        deletion = worker('delete', '');
        await deletion.wait('started');
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.ok(
          !deletion.messages.some((message) => message.type === 'result'),
        );
        addition.child.send('resume');
        await addition.wait('result');
        assert.equal((await deletion.wait('result')).status, 200);
        assert.equal(await Schematic.exists({ _id: assets[0] }), null);
        for (const row of await Collection.find().lean())
          assert.ok(
            !row.schematics.some(
              (value) => String(value) === String(assets[0]),
            ),
          );
      } finally {
        addition.child.kill();
        deletion?.child.kill();
      }
    },
  );
}
