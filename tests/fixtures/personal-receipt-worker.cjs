const mongoose = require('mongoose');
const { once } = require('node:events');
const User = require('../../models/user');
const { recordRetrieval } = require('../../utils/schematicPersonalState');
const uri = process.env.PERSONAL_WRITES_TEST_DB;
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/schematic_personal_writes_test(?:\?[^#]*)?$/.test(uri || '')) {
  throw new Error('Use isolated local schematic_personal_writes_test only.');
}

(async () => {
  try {
    await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
    const message = once(process, 'message');
    process.send({ type: 'ready' });
    const [{ token, schematicId, credential }] = await message;
    const actor = await User.findOne({ session_id: credential });
    const req = {
      user: actor, headers: { authorization: credential },
      app: { locals: { personalSchematics: { enabled: true, storageReady: true } } },
    };
    const state = await recordRetrieval(req, schematicId, token);
    process.send({ type: 'result', state });
  } finally {
    await mongoose.disconnect();
    process.disconnect();
  }
})().catch(() => { process.exitCode = 1; });
