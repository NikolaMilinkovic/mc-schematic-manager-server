const { assertProjectIndexes } = require('./projectIndexes');
const { assertTransactionSupport } = require('./studioTags');

async function checkProjectStorage(db) {
  await assertTransactionSupport(db);
  await assertProjectIndexes(db);
}

async function initializeProjectCatalog(db, env = process.env) {
  const raw = env.PROJECT_CATALOG_ENABLED;
  if (raw !== undefined && raw !== 'false' && raw !== 'true') {
    throw new Error('PROJECT_CATALOG_ENABLED must be true or false.');
  }
  const enabled = raw === 'true';
  const scope = env.PROJECT_SCHEMATICS_ENABLED;
  if (scope !== undefined && scope !== 'false' && scope !== 'true') {
    throw new Error('PROJECT_SCHEMATICS_ENABLED must be true or false.');
  }
  if (scope === 'true' && !enabled) throw new Error('Schematic projects require PROJECT_CATALOG_ENABLED=true.');
  if (enabled) await checkProjectStorage(db);
  if (scope === 'true') await require('./schematicProjectIndexes').assertSchematicProjectIndex(db);
  return Object.freeze({ enabled, storageReady: enabled, apiReady: enabled, schematicScopeReady: scope === 'true' });
}

function projectCatalogAvailable(state) {
  return state?.enabled === true && state.storageReady === true && state.apiReady === true;
}

function schematicProjectsAvailable(state) {
  return projectCatalogAvailable(state) && state.schematicScopeReady === true;
}

module.exports = { checkProjectStorage, initializeProjectCatalog, projectCatalogAvailable, schematicProjectsAvailable };
