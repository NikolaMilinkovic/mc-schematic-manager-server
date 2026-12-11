const PROJECT_COLLECTION = 'projects';
const PROJECT_INDEXES = [
  { key: { studio_id: 1, deleted_at: 1, created_at: -1, _id: -1 }, name: 'project_studio_created' },
  { key: { studio_id: 1, creator_kind: 1, creator_id: 1, create_key: 1 }, name: 'project_create_request_unique', unique: true },
];

async function assertProjectIndexes(db) {
  let indexes;
  try {
    indexes = await db.collection(PROJECT_COLLECTION).listIndexes().toArray();
  } catch (error) {
    if (error.code !== 26) throw error;
    throw new Error('Project collection is missing. See docs/studio-asset-platform.md.');
  }
  for (const expected of [{ name: '_id_', key: { _id: 1 } }, ...PROJECT_INDEXES]) {
    const actual = indexes.find(index => index.name === expected.name);
    if (!actual || JSON.stringify(actual.key) !== JSON.stringify(expected.key) ||
        (expected.name === '_id_' ? actual.unique === false : Boolean(actual.unique) !== Boolean(expected.unique)) ||
        actual.expireAfterSeconds !== undefined || actual.sparse ||
        actual.partialFilterExpression || actual.hidden ||
        (actual.collation && actual.collation.locale !== 'simple')) {
      throw new Error(`Missing or incompatible project index ${expected.name}. See docs/studio-asset-platform.md.`);
    }
  }
}

module.exports = { PROJECT_COLLECTION, PROJECT_INDEXES, assertProjectIndexes };
