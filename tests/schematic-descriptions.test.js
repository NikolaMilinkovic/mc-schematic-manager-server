const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { schematicDescription, MAX_DESCRIPTION_LENGTH } = require('../utils/schematicDescription');
const { backfillDescriptions } = require('../scripts/schematic-descriptions');
const Schematic = require('../models/schematic');
const uri = process.env.DESCRIPTION_TEST_DB;
const integration = uri ? test : test.skip;
let db, legacyId;

test('optional description is bounded plain text; empty text clears it', () => {
  assert.equal(schematicDescription('  A mossy stone bridge.\n '), 'A mossy stone bridge.');
  assert.equal(schematicDescription(''), '');
  assert.equal(schematicDescription('x'.repeat(MAX_DESCRIPTION_LENGTH)).length, MAX_DESCRIPTION_LENGTH);
  for (const value of [null, undefined, [], {}, 1, 'x'.repeat(MAX_DESCRIPTION_LENGTH + 1)]) {
    assert.throws(() => schematicDescription(value), { status: 400, code: 'INVALID_SCHEMATIC_DESCRIPTION' });
  }
  assert.equal(new Schematic({}).description, '');
});

before(async () => {
  if (!uri) return;
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/schematic_description_test(?:[?]|$)/);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  db = mongoose.connection.db;
});
beforeEach(async () => {
  if (!uri) return;
  await db.dropDatabase();
  legacyId = new mongoose.Types.ObjectId();
  await db.collection('schematics').insertMany([
    { _id: legacyId, name: 'Legacy', file: Buffer.from('preserve binary'), content_hash: 'a'.repeat(64), tag_ids: [new mongoose.Types.ObjectId()], created_at: new Date('2024-01-01'), last_updated: new Date('2024-02-01'), __v: 3 },
    { _id: new mongoose.Types.ObjectId(), name: 'Described', description: 'Keep existing text.', file: Buffer.from('other binary'), __v: 9 },
  ]);
  await db.collection('collections').insertOne({ name: 'Preserved membership', schematics: [legacyId] });
});
after(async () => { if (db) { await db.dropDatabase(); await mongoose.disconnect(); } });

integration('dry run is read-only; backfill is additive, idempotent and preserves other data', async () => {
  const before = await db.collection('schematics').find().sort({ _id: 1 }).toArray();
  const memberships = await db.collection('collections').find().toArray();
  assert.deepEqual(await backfillDescriptions(db), { mode: 'dry-run', total: 2, pending: 1, invalid: 0, modified: 0 });
  assert.deepEqual(await db.collection('schematics').find().sort({ _id: 1 }).toArray(), before);
  assert.equal((await backfillDescriptions(db, { apply: true })).modified, 1);
  const after = await db.collection('schematics').find().sort({ _id: 1 }).toArray();
  for (let i = 0; i < before.length; i++) {
    assert.equal(after[i].description, before[i].description ?? '');
    const { description: beforeDescription, ...beforeRest } = before[i];
    const { description: afterDescription, ...afterRest } = after[i];
    assert.deepEqual(afterRest, beforeRest);
  }
  assert.deepEqual(await db.collection('collections').find().toArray(), memberships);
  assert.equal((await backfillDescriptions(db, { apply: true })).modified, 0);
});

integration('concurrent description entry is not overwritten by backfill', async () => {
  await Promise.all([
    backfillDescriptions(db, { apply: true }),
    db.collection('schematics').updateOne({ _id: legacyId }, { $set: { description: 'Entered during backfill.' } }),
  ]);
  assert.equal((await db.collection('schematics').findOne({ _id: legacyId })).description, 'Entered during backfill.');
});

integration('invalid existing descriptions block application instead of replacing data', async () => {
  await db.collection('schematics').insertOne({ name: 'Invalid', description: null });
  assert.equal((await backfillDescriptions(db)).invalid, 1);
  await assert.rejects(backfillDescriptions(db, { apply: true }), /require review/);
  assert.equal(Object.hasOwn(await db.collection('schematics').findOne({ _id: legacyId }), 'description'), false);
});
