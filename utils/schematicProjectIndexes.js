const SCHEMATIC_PROJECT_INDEX = {
  key: { studio_id: 1, project_id: 1, created_at: -1, _id: -1 },
  name: 'schematic_studio_project_created',
};

async function assertSchematicProjectIndex(db) {
  const indexes = await db.collection('schematics').listIndexes().toArray();
  const index = indexes.find(row => row.name === SCHEMATIC_PROJECT_INDEX.name);
  if (!index || JSON.stringify(index.key) !== JSON.stringify(SCHEMATIC_PROJECT_INDEX.key) ||
      index.unique || index.sparse || index.hidden || index.partialFilterExpression ||
      index.expireAfterSeconds !== undefined || (index.collation && index.collation.locale !== 'simple')) {
    throw new Error('Schematic project index is missing or incompatible. See docs/studio-asset-platform.md.');
  }
}

module.exports = { SCHEMATIC_PROJECT_INDEX, assertSchematicProjectIndex };
