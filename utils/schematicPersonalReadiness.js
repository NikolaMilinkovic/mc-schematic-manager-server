const { assertPersonalIndexes } = require('./schematicPersonalIndexes');
const { assertTransactionSupport } = require('./studioTags');

// Advertise support only with verified storage and the deployment gate enabled.
const PERSONAL_API_IMPLEMENTED = true;

function personalStateEnabled(env = process.env) {
  const value = env.PERSONAL_SCHEMATIC_STATE_ENABLED;
  if (value === undefined || value === '' || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error('PERSONAL_SCHEMATIC_STATE_ENABLED must be true or false.');
}

async function initializePersonalState(db, env = process.env) {
  const enabled = personalStateEnabled(env);
  if (enabled) {
    await assertPersonalIndexes(db);
    await assertTransactionSupport(db);
  }
  return Object.freeze({
    enabled,
    storageReady: enabled,
    apiReady: enabled && PERSONAL_API_IMPLEMENTED,
  });
}

module.exports = { personalStateEnabled, initializePersonalState };
