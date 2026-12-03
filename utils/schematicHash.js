const { createHash } = require('node:crypto');

const HASH_INDEX = 'studio_content_hash_unique';
const HASH_MIGRATION = 'schematic-content-hash-v1';

function fileBytes(file) {
  if (Buffer.isBuffer(file)) return file;
  if (file?._bsontype === 'Binary') {
    const bytes = file.value(true);
    if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new TypeError('Schematic file must contain binary data.');
}

function contentHash(file) {
  return createHash('sha256').update(fileBytes(file)).digest('hex');
}

function isHashDuplicate(error) {
  return error?.code === 11000 && error.keyPattern?.studio_id === 1 && error.keyPattern?.content_hash === 1;
}

async function assertHashReady(db) {
  const marker = await db.collection('app_migrations').findOne({ _id: HASH_MIGRATION, complete: true });
  const indexes = await db.collection('schematics').listIndexes().toArray();
  const index = indexes.find((item) => item.name === HASH_INDEX);
  if (!marker || !index?.unique || index.partialFilterExpression || index.sparse ||
      JSON.stringify(index.key) !== JSON.stringify({ studio_id: 1, content_hash: 1 })) {
    throw new Error('Schematic hash migration is not ready. Run the documented offline migration before starting this API.');
  }
}

module.exports = { contentHash, fileBytes, isHashDuplicate, assertHashReady, HASH_INDEX, HASH_MIGRATION };
