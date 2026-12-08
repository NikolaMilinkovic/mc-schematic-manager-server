const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const CollectionSchema = new Schema ({
  name: { type: String, required: true },
  parent_id: { type: Schema.Types.ObjectId, ref: 'Collection', default: null },
  hierarchy_version: { type: Number, default: 0, min: 0 },
  child_sort_mode: { type: String, enum: ['alphabetical', 'manual'], default: 'alphabetical' },
  sort_order: { type: Number, min: 0, validate: Number.isSafeInteger },
  is_pinned: { type: Boolean, default: false },
  tags: [String],
  tag_ids: [{ type: Schema.Types.ObjectId, ref: 'Tag' }],
  created_at: { type: Date, required: true, default: Date.now() },
  last_updated: { type: Date, default: Date.now() },
  schematics: [{ type: Schema.Types.ObjectId, ref: 'Schematic' }],
  image:{
    publicId:{
        type: String,
        required: true,
    },
    url: {
        type: String,
        required: true,
    }
  },
  blur_hash:{
    hash:{
        type: String,
    },
    width:{
        type: Number,
    },
    height:{
        type: Number,
    }
  }
})


CollectionSchema.index({ tag_ids: 1 }, { name: 'tag_references' });

module.exports = mongoose.model("Collection", CollectionSchema);
