const mongoose = require('mongoose');
const express = require('express');
const uri = process.env.TAGS_TEST_DB;
if (
  !/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/studio_tags_test(?:[?]|$)/.test(
    uri || '',
  )
) {
  throw new Error('Race worker requires the isolated local tag test database.');
}

let server;
async function main() {
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  const User = require('../../models/user');
  const app = express();
  app.use(express.json());
  app.use(async (req, res, next) => {
    req.user = await User.findById(process.env.TAG_RACE_OWNER_ID).lean();
    next();
  });
  app.use('/tags', require('../../routers/tags_router'));
  app.use(
    '/update-collection',
    require('../../routes/api/collection/updateCollection'),
  );
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  process.send({ port: server.address().port });
}

process.on('SIGTERM', async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  process.exit(0);
});
main().catch((error) => {
  process.send({ error: error.name });
  process.exitCode = 1;
});
