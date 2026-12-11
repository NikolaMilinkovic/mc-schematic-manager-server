#!/usr/bin/env node
const { MongoClient } = require('mongodb');
const { PROJECT_COLLECTION, PROJECT_INDEXES, assertProjectIndexes } = require('../utils/projectIndexes');
const { assertTransactionSupport } = require('../utils/studioTags');
const { checkProjectStorage } = require('../utils/projectReadiness');

async function prepareProjectStorage(db, { offline = false } = {}) {
  if (!offline) throw new Error('Project preparation requires --offline after stopping and draining all API writers.');
  await assertTransactionSupport(db);
  try {
    await db.createCollection(PROJECT_COLLECTION, { collation: { locale: 'simple' } });
  } catch (error) {
    if (error.code !== 48) throw error;
  }
  for (const { key, ...options } of PROJECT_INDEXES) {
    await db.collection(PROJECT_COLLECTION).createIndex(key, options);
  }
  await assertProjectIndexes(db);
}

function parseArgs(args) {
  if (args.length === 1 && args[0] === 'check') return { mode: 'check', offline: false };
  if (args.length === 2 && args[0] === 'prepare' && args[1] === '--offline') return { mode: 'prepare', offline: true };
  throw new Error('Usage: node scripts/project-storage.js check | prepare --offline');
}

async function main(args) {
  const options = parseArgs(args);
  require('dotenv').config();
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  const client = new MongoClient(process.env.DATABASE_URL);
  try {
    await client.connect();
    if (options.mode === 'prepare') await prepareProjectStorage(client.db(), options);
    else await checkProjectStorage(client.db());
    console.log('Project indexes are ready. Project APIs and scoped writers have separate activation gates.');
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    // Connection errors can contain hosts/URIs; keep those out of shared output.
    console.error(['MongoServerSelectionError', 'MongoNetworkError', 'MongoParseError'].includes(error.name)
      ? 'Could not connect to the configured database.' : error.message);
    process.exitCode = 1;
  });
}

module.exports = { checkProjectStorage, prepareProjectStorage, parseArgs };
