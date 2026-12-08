const mongoose = require('mongoose');
const {
  RETRIEVAL_RECEIPT_COLLECTION,
  RETRIEVAL_RECEIPT_INDEXES,
} = require('../utils/schematicPersonalIndexes');

const schema = new mongoose.Schema({
  _id: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  studio_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Studio', required: true },
  actor_kind: { type: String, enum: ['User', 'StudioUser'], required: true },
  actor_id: { type: mongoose.Schema.Types.ObjectId, refPath: 'actor_kind', required: true },
  schematic_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Schematic', required: true },
  purpose: { type: String, enum: ['fawe-copy'], required: true },
  credential_digest: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  issued_at: { type: Date, required: true },
  expires_at: { type: Date, required: true },
  purge_at: { type: Date, required: true },
  consumed_at: { type: Date, default: null },
}, {
  collection: RETRIEVAL_RECEIPT_COLLECTION,
  autoIndex: false,
  autoCreate: false,
  versionKey: false,
  strict: 'throw',
});

for (const { key, ...options } of RETRIEVAL_RECEIPT_INDEXES) schema.index(key, options);

module.exports = mongoose.model('SchematicRetrievalReceipt', schema);
