const PersonalState = require('../models/schematicPersonalState');
const Receipt = require('../models/schematicRetrievalReceipt');

// Call only after lockLibrary, in the same transaction as the lifecycle write.
async function cleanup(filter, session) {
  if (!session?.inTransaction()) throw new Error('Personal cleanup requires a lifecycle transaction.');
  await PersonalState.deleteMany(filter, { session });
  await Receipt.deleteMany(filter, { session });
}

function deletePersonalForAssets(studioId, ids, session) {
  return cleanup({ studio_id: studioId, schematic_id: { $in: ids } }, session);
}

function deletePersonalForActor(studioId, actorKind, actorId, session) {
  return cleanup({ studio_id: studioId, actor_kind: actorKind, actor_id: actorId }, session);
}

module.exports = { deletePersonalForAssets, deletePersonalForActor };
