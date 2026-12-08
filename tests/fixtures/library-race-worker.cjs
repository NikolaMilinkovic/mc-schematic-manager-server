const mongoose = require('mongoose');
const { once } = require('node:events');
const uri = process.env.BULK_TEST_DB;
if (
  !/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/schematic_bulk_test(?:[?]|$)/.test(
    uri || '',
  )
)
  throw new Error('Use isolated schematic_bulk_test only.');
const s3Id = require.resolve('../../utils/S3');
require.cache[s3Id] = {
  id: s3Id,
  filename: s3Id,
  loaded: true,
  exports: { deleteFromS3: async () => {} },
};
const User = require('../../models/user');
const Schematic = require('../../models/schematic');
const guard = require('../../utils/libraryGuard');
let first = true;
const originalLock = guard.lockLibrary;
guard.lockLibrary = async (...args) => {
  const owner = await originalLock(...args);
  if (process.env.RACE_PHASE === 'guarded' && first) {
    first = false;
    await Schematic.exists({ _id: process.env.RACE_ASSET }).session(args[1]);
    process.send({ type: 'paused' });
    await once(process, 'message');
  }
  return owner;
};
const {
  updateMembership,
  deleteSchematics,
} = require('../../utils/schematicBulk');
const { linkCollections } = require('../../utils/schematicWrites');
(async () => {
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  const owner = await User.findById(process.env.RACE_OWNER);
  const req = { user: owner, headers: { authorization: owner.session_id } };
  if (process.env.RACE_PHASE === 'before') {
    process.send({ type: 'paused' });
    await once(process, 'message');
  }
  process.send({ type: 'started' });
  try {
    const asset = new mongoose.Types.ObjectId(process.env.RACE_ASSET);
    const collection = process.env.RACE_COLLECTION;
    if (process.env.RACE_ACTION === 'delete')
      await deleteSchematics(req, [asset]);
    else if (process.env.RACE_ACTION === 'link') {
      const {
        resolveStudioContext,
      } = require('../../controllers/schematics/methods/shared');
      const warnings = await linkCollections(
        asset,
        [collection],
        [],
        await resolveStudioContext(req),
      );
      process.send({ type: 'result', warnings });
      return;
    } else await updateMembership(req, collection, [asset], []);
    process.send({ type: 'result', status: 200 });
  } catch (error) {
    process.send({
      type: 'result',
      status: error.status || 500,
      message: error.message,
    });
  } finally {
    await mongoose.disconnect();
    process.disconnect();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
