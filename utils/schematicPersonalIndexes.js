const PERSONAL_STATE_COLLECTION = 'schematicpersonalstates';
const RETRIEVAL_RECEIPT_COLLECTION = 'schematicretrievalreceipts';

const actor = { studio_id: 1, actor_kind: 1, actor_id: 1 };
const PERSONAL_STATE_INDEXES = [
  {
    key: { ...actor, schematic_id: 1 },
    name: 'personal_actor_schematic_unique',
    unique: true,
  },
  {
    key: { ...actor, is_favorite: 1, favorited_at: -1, schematic_id: 1 },
    name: 'personal_actor_favorites',
  },
  {
    key: { ...actor, retrieval_count: -1, last_retrieved_at: -1, schematic_id: 1 },
    name: 'personal_actor_usage',
  },
  {
    key: { studio_id: 1, schematic_id: 1 },
    name: 'personal_asset_cleanup',
  },
];
const RETRIEVAL_RECEIPT_INDEXES = [
  { key: { purge_at: 1 }, name: 'retrieval_receipt_purge_ttl', expireAfterSeconds: 0 },
  { key: { ...actor }, name: 'retrieval_receipt_actor_cleanup' },
  { key: { studio_id: 1, schematic_id: 1 }, name: 'retrieval_receipt_asset_cleanup' },
];

const PERSONAL_COLLECTIONS = [
  { name: PERSONAL_STATE_COLLECTION, indexes: PERSONAL_STATE_INDEXES },
  { name: RETRIEVAL_RECEIPT_COLLECTION, indexes: RETRIEVAL_RECEIPT_INDEXES },
];

function indexMatches(actual, expected) {
  return Boolean(actual) &&
    JSON.stringify(actual.key) === JSON.stringify(expected.key) &&
    // MongoDB's built-in _id index is unique without reporting unique: true.
    (expected.name === '_id_'
      ? actual.unique !== false
      : Boolean(actual.unique) === Boolean(expected.unique)) &&
    actual.expireAfterSeconds === expected.expireAfterSeconds &&
    !actual.sparse && !actual.partialFilterExpression && !actual.hidden &&
    (!actual.collation || actual.collation.locale === 'simple');
}

async function assertPersonalIndexes(db) {
  for (const { name, indexes } of PERSONAL_COLLECTIONS) {
    let actual;
    try {
      actual = await db.collection(name).listIndexes().toArray();
    } catch (error) {
      if (error.code !== 26) throw error;
      throw new Error(`Missing personal schematic collection ${name}. See docs/schematic-personal-state.md.`);
    }
    for (const expected of [{ name: '_id_', key: { _id: 1 } }, ...indexes]) {
      if (!indexMatches(actual.find((index) => index.name === expected.name), expected)) {
        throw new Error(`Missing or incompatible index ${name}.${expected.name}. See docs/schematic-personal-state.md.`);
      }
    }
  }
}

module.exports = {
  PERSONAL_STATE_COLLECTION,
  RETRIEVAL_RECEIPT_COLLECTION,
  PERSONAL_STATE_INDEXES,
  RETRIEVAL_RECEIPT_INDEXES,
  PERSONAL_COLLECTIONS,
  assertPersonalIndexes,
};
