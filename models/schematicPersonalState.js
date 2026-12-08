const mongoose = require('mongoose');
const {
  PERSONAL_STATE_COLLECTION,
  PERSONAL_STATE_INDEXES,
} = require('../utils/schematicPersonalIndexes');

const schema = new mongoose.Schema({
  studio_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Studio', required: true },
  actor_kind: { type: String, enum: ['User', 'StudioUser'], required: true },
  actor_id: { type: mongoose.Schema.Types.ObjectId, refPath: 'actor_kind', required: true },
  schematic_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Schematic', required: true },
  is_favorite: { type: Boolean, required: true, default: false },
  favorited_at: { type: Date, default: null },
  retrieval_count: {
    type: Number, required: true, default: 0, min: 0,
    validate: Number.isSafeInteger,
  },
  last_retrieved_at: { type: Date, default: null },
  revision: {
    type: Number, required: true, default: 0, min: 0,
    validate: Number.isSafeInteger,
  },
}, {
  collection: PERSONAL_STATE_COLLECTION,
  autoIndex: false,
  autoCreate: false,
  versionKey: false,
  strict: 'throw',
});

for (const { key, ...options } of PERSONAL_STATE_INDEXES) schema.index(key, options);

module.exports = mongoose.model('SchematicPersonalState', schema);
