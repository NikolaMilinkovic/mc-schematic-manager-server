const mongoose = require('mongoose');
const Schema = mongoose.Schema;
const { MAX_DESCRIPTION_LENGTH } = require('../utils/schematicDescription');

const SchematicSchema = new Schema ({
  name: { type: String, required: true },
  description: { type: String, default: '', trim: true, maxlength: MAX_DESCRIPTION_LENGTH },
  studio_id: {
    type: Schema.Types.ObjectId,
    ref: 'Studio',
    required: true,
  },
  tags: { type: [String], default: [] },
  tag_ids: [{ type: Schema.Types.ObjectId, ref: 'Tag' }],
  project_id: { type: Schema.Types.ObjectId, ref: 'Project', default: null },
  created_at: { type: Date, required: true, default: Date.now() },
  original_file_name: { type: String },
  file: { type: Buffer, required: true },
  content_hash: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  fawe_string: { type: String, default: '' },
  last_updated: { type: Date, default: Date.now() },
  image:{
    key:{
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
}, { autoIndex: false })

SchematicSchema.index({ name: 1 });
SchematicSchema.index({ studio_id: 1 });
const { key: projectKey, ...projectOptions } = require('../utils/schematicProjectIndexes').SCHEMATIC_PROJECT_INDEX;
SchematicSchema.index(projectKey, projectOptions);
SchematicSchema.index({ tags: 1 });
SchematicSchema.index({ tag_ids: 1 }, { name: 'tag_references' });
SchematicSchema.index({ file: 1 });
SchematicSchema.index({ studio_id: 1, content_hash: 1 }, { unique: true, name: 'studio_content_hash_unique' });

module.exports = mongoose.model("Schematic", SchematicSchema);
