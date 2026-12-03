const { MAX_DESCRIPTION_LENGTH } = require('../utils/schematicDescription');

async function backfillDescriptions(db, { apply = false } = {}) {
  const collection = db.collection('schematics');
  const records = await collection.find({}, { projection: { description: 1 } }).toArray();
  const invalid = records.filter(record => Object.hasOwn(record, 'description') &&
    (typeof record.description !== 'string' || record.description.length > MAX_DESCRIPTION_LENGTH)).length;
  const pending = records.filter(record => !Object.hasOwn(record, 'description')).length;
  if (apply && invalid) throw new Error('Existing invalid descriptions require review before backfill.');
  const result = apply
    ? await collection.updateMany({ description: { $exists: false } }, { $set: { description: '' } })
    : { modifiedCount: 0 };
  return { mode: apply ? 'apply' : 'dry-run', total: records.length, pending, invalid, modified: result.modifiedCount };
}

if (require.main === module) {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const args = process.argv.slice(2);
  if (args.some(arg => !['--apply', '--dry-run'].includes(arg)) || (args.includes('--apply') && args.includes('--dry-run'))) {
    console.error('Usage: node scripts/schematic-descriptions.js [--dry-run | --apply]');
    process.exitCode = 1;
  } else {
    mongoose.connect(process.env.DATABASE_URL, { autoIndex: false, autoCreate: false })
      .then(() => backfillDescriptions(mongoose.connection.db, { apply: args.includes('--apply') }))
      .then(result => console.log(JSON.stringify(result)))
      .catch(error => { console.error('Description backfill failed:', error.message); process.exitCode = 1; })
      .finally(() => mongoose.disconnect());
  }
}

module.exports = { backfillDescriptions };
