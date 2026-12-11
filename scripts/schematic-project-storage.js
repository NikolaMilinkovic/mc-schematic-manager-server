#!/usr/bin/env node
const { MongoClient } = require('mongodb');
const { parseArgs } = require('./project-storage');
const { assertTransactionSupport } = require('../utils/studioTags');
const { SCHEMATIC_PROJECT_INDEX, assertSchematicProjectIndex } = require('../utils/schematicProjectIndexes');
const { assertProjectIndexes } = require('../utils/projectIndexes');

async function checkSchematicProjects(db) {
  await assertTransactionSupport(db);
  await assertProjectIndexes(db);
  await assertSchematicProjectIndex(db);
}

async function prepareSchematicProjects(db, { offline = false } = {}) {
  if (!offline) throw new Error('Schematic project preparation requires --offline after stopping and draining all API writers.');
  await assertTransactionSupport(db);
  await assertProjectIndexes(db);
  // Existing schematics remain untouched. This command only adds a nonunique index.
  const { key, ...options } = SCHEMATIC_PROJECT_INDEX;
  await db.collection('schematics').createIndex(key, options);
  await assertSchematicProjectIndex(db);
}

async function main(args) {
  const options = parseArgs(args);
  require('dotenv').config();
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  const client = new MongoClient(process.env.DATABASE_URL);
  try {
    await client.connect();
    if (options.mode === 'prepare') await prepareSchematicProjects(client.db(), options);
    else await checkSchematicProjects(client.db());
    console.log('Schematic project indexes are ready; coordinated API activation is a separate step.');
  } finally { await client.close(); }
}

if (require.main === module) main(process.argv.slice(2)).catch(() => {
  console.error('Schematic project preparation failed. Check arguments, offline mode, connection and required indexes.');
  process.exitCode = 1;
});

module.exports = { checkSchematicProjects, prepareSchematicProjects };
