const mongoose = require('mongoose');
const { PROJECT_COLLECTION, PROJECT_INDEXES } = require('../utils/projectIndexes');
const {
  MAX_PROJECT_NAME, MAX_PROJECT_DESCRIPTION, projectName, projectDescription,
} = require('../utils/projectContracts');

function validText(validate) {
  return value => {
    try { validate(value); return true; } catch { return false; }
  };
}

const schema = new mongoose.Schema({
  studio_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Studio', required: true, immutable: true },
  name: { type: String, required: true, trim: true, maxlength: MAX_PROJECT_NAME, validate: validText(projectName) },
  description: { type: String, default: '', trim: true, maxlength: MAX_PROJECT_DESCRIPTION, validate: validText(projectDescription) },
  is_pinned: { type: Boolean, default: false },
  revision: { type: Number, required: true, default: 0, min: 0, validate: Number.isSafeInteger },
  creator_kind: { type: String, enum: ['User', 'StudioUser'], required: true, immutable: true, select: false },
  creator_id: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true, select: false },
  create_key: { type: String, required: true, immutable: true, match: /^[a-z\d_-]{16,128}$/i, select: false },
  create_fingerprint: { type: String, required: true, immutable: true, match: /^[a-f\d]{64}$/, select: false },
  // Retain the create request identity after deletion; retries cannot resurrect it.
  deleted_at: { type: Date, default: null },
}, {
  collection: PROJECT_COLLECTION,
  autoIndex: false,
  autoCreate: false,
  strict: 'throw',
  versionKey: false,
  timestamps: { createdAt: 'created_at', updatedAt: 'last_updated' },
});

for (const { key, ...options } of PROJECT_INDEXES) schema.index(key, options);

module.exports = mongoose.model('Project', schema);
