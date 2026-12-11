const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Project = require('../models/project');
const { projectInput, projectSearch } = require('../utils/projectContracts');
const { assertProjectIndexes } = require('../utils/projectIndexes');
const { checkProjectStorage, prepareProjectStorage, parseArgs } = require('../scripts/project-storage');

test('project inputs normalize text, support empty descriptions and preserve patch omissions', () => {
  assert.deepEqual(projectInput({ name: ' Bone Kingdom ' }), { name: 'Bone Kingdom', description: '' });
  assert.deepEqual(projectInput({ name: 'A', description: ' line 1\nline 2 ' }), { name: 'A', description: 'line 1\nline 2' });
  assert.deepEqual(projectInput({ description: '', expected_revision: 2 }, { update: true }), {
    fields: { description: '' }, expected_revision: 2,
  });
  assert.deepEqual(projectInput({ name: 'B', expected_revision: 0 }, { update: true }), {
    fields: { name: 'B' }, expected_revision: 0,
  });
});

test('project inputs reject scope injection, malformed text and unguarded writes', () => {
  for (const input of [null, [], {}, Object.create({ name: 'inherited' }), { name: ' ' }, { name: 2 }, { name: 'x\n' },
    { name: 'x'.repeat(121) }, { name: 'x', studio_id: 'foreign' },
    { name: 'x', revision: 0 }, { name: 'x', description: null },
    { name: 'x', description: 'x'.repeat(4001) }, { name: 'x', description: 'x\u0000' }]) {
    assert.throws(() => projectInput(input), { code: 'INVALID_PROJECT_INPUT' });
  }
  for (const expected_revision of [undefined, null, -1, 0.5, '0', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => projectInput({ name: 'x', expected_revision }, { update: true }));
  }
  assert.throws(() => projectInput({ expected_revision: 0 }, { update: true }));
});

test('pin updates require strict booleans and revisions; search accepts bounded literal text', () => {
  assert.deepEqual(projectInput({ is_pinned: true, expected_revision: 2 }, { update: true }), {
    fields: { is_pinned: true }, expected_revision: 2,
  });
  for (const value of ['true', 1, null, {}, []]) assert.throws(() => projectInput({ is_pinned: value, expected_revision: 0 }, { update: true }));
  assert.throws(() => projectInput({ name: 'A', is_pinned: true }));
  assert.equal(projectSearch(undefined), '');
  assert.equal(projectSearch(' [Dragon].* '), '[Dragon].*');
  for (const value of [[], {}, 2, 'x'.repeat(121), 'x\n']) assert.throws(() => projectSearch(value));
});

test('Project schema requires studio, disallows unknown fields and cannot auto-prepare live storage', async () => {
  const project = new Project({ studio_id: new mongoose.Types.ObjectId(), ...projectInput({ name: 'A' }),
    creator_kind: 'User', creator_id: new mongoose.Types.ObjectId(), create_key: 'test-create-key-0001', create_fingerprint: 'a'.repeat(64) });
  await project.validate();
  assert.equal(project.revision, 0);
  assert.equal(project.description, '');
  assert.equal(project.is_pinned, false);
  assert.equal(Project.schema.options.autoIndex, false);
  assert.equal(Project.schema.options.autoCreate, false);
  assert.equal(Project.schema.path('studio_id').options.immutable, true);
  const values = project.toObject();
  await assert.rejects(() => new Project({ ...values, studio_id: undefined }).validate(), error => Boolean(error.errors.studio_id));
  await assert.rejects(() => new Project({ ...values, revision: 0.5 }).validate(), error => Boolean(error.errors.revision));
  await assert.rejects(() => new Project({ ...values, revision: null }).validate(), error => Boolean(error.errors.revision));
  assert.throws(() => new Project({ name: 'A', parent_id: project._id }));
});

function fakeDb({ indexes, missing = false, transactions = true, exists = false } = {}) {
  const calls = [];
  let current = indexes === undefined ? [{ name: '_id_', key: { _id: 1 } }] : structuredClone(indexes);
  const collection = {
    listIndexes() {
      return { async toArray() {
        calls.push('listIndexes');
        if (missing) throw Object.assign(new Error('missing'), { code: 26 });
        return structuredClone(current);
      } };
    },
    async createIndex(key, options) {
      calls.push('createIndex');
      const prior = current.find(index => index.name === options.name);
      if (!prior) current.push({ key, ...options });
    },
  };
  return {
    calls,
    admin() { return { async command() { calls.push('hello'); return transactions ? { setName: 'test', logicalSessionTimeoutMinutes: 30 } : {}; } }; },
    collection(name) { assert.equal(name, 'projects'); return collection; },
    async createCollection(name, options) {
      calls.push('createCollection');
      assert.equal(name, 'projects');
      assert.equal(options.collation.locale, 'simple');
      if (exists) throw Object.assign(new Error('exists'), { code: 48 });
    },
  };
}
const readyIndexes = [
  { name: '_id_', key: { _id: 1 } },
  { name: 'project_studio_created', key: { studio_id: 1, deleted_at: 1, created_at: -1, _id: -1 } },
  { name: 'project_create_request_unique', key: { studio_id: 1, creator_kind: 1, creator_id: 1, create_key: 1 }, unique: true },
];

test('readiness check is read-only and rejects missing storage or nontransactional MongoDB', async () => {
  const db = fakeDb({ indexes: readyIndexes });
  await checkProjectStorage(db);
  assert.deepEqual(db.calls, ['hello', 'listIndexes']);
  await assert.rejects(() => checkProjectStorage(fakeDb({ missing: true })), /collection is missing/);
  await assert.rejects(() => checkProjectStorage(fakeDb({ transactions: false })), /transaction-capable/);
});

test('readiness rejects unsafe index drift instead of silently enabling project writes', async () => {
  for (const extra of [{ unique: true }, { sparse: true }, { hidden: true },
    { expireAfterSeconds: 60 }, { partialFilterExpression: { studio_id: { $exists: true } } },
    { collation: { locale: 'en' } }, { key: { created_at: -1, studio_id: 1, _id: -1 } }]) {
    const indexes = structuredClone(readyIndexes);
    Object.assign(indexes[1], extra);
    await assert.rejects(() => assertProjectIndexes(fakeDb({ indexes })), /incompatible/);
  }
  await assert.rejects(() => assertProjectIndexes(fakeDb()), /incompatible/);
});

test('preparation requires offline mode before any database call and is repeatable', async () => {
  const db = fakeDb();
  await assert.rejects(() => prepareProjectStorage(db), /offline/);
  assert.deepEqual(db.calls, []);
  await prepareProjectStorage(db, { offline: true });
  await prepareProjectStorage(db, { offline: true });
  await checkProjectStorage(db);
  await prepareProjectStorage(fakeDb({ indexes: readyIndexes, exists: true }), { offline: true });
  const unsupported = fakeDb({ transactions: false });
  await assert.rejects(() => prepareProjectStorage(unsupported, { offline: true }));
  assert.deepEqual(unsupported.calls, ['hello']);
});

test('preparation cannot repair incompatible indexes silently or infer consent from loose CLI flags', async () => {
  const indexes = structuredClone(readyIndexes);
  indexes[1].unique = true;
  await assert.rejects(() => prepareProjectStorage(fakeDb({ indexes }), { offline: true }), /incompatible/);
  assert.deepEqual(parseArgs(['check']), { mode: 'check', offline: false });
  assert.deepEqual(parseArgs(['prepare', '--offline']), { mode: 'prepare', offline: true });
  for (const args of [[], ['prepare'], ['check', '--offline'], ['prepare', '--offline', '--offline'], ['drop']]) {
    assert.throws(() => parseArgs(args), /Usage:/);
  }
});
