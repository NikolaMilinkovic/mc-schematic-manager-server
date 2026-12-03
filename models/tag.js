const mongoose = require('mongoose');

const TagSchema = new mongoose.Schema(
  {
    studio_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Studio',
      required: true,
    },
    name: { type: String, required: true },
    normalized_name: { type: String, required: true },
    reference_revision: { type: Number, default: 0 },
  },
  {
    autoIndex: false,
    autoCreate: false,
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  },
);

TagSchema.index(
  { studio_id: 1, normalized_name: 1 },
  { unique: true, name: 'studio_tag_name_unique' },
);

module.exports = mongoose.model('Tag', TagSchema);
