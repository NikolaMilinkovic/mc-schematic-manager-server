#!/usr/bin/env node
const { MongoClient } = require('mongodb');
const { PERSONAL_COLLECTIONS, assertPersonalIndexes } = require('../utils/schematicPersonalIndexes');
const { assertTransactionSupport } = require('../utils/studioTags');

async function preparePersonalState(db, { offline = false } = {}) {
  if (!offline) throw new Error('prepare requires --offline after stopping and draining all API writers.');
  await assertTransactionSupport(db);
  for (const { name, indexes } of PERSONAL_COLLECTIONS) {
    try {
      await db.createCollection(name, { collation: { locale: 'simple' } });
    } catch (error) {
      if (error.code !== 48) throw error;
    }
    for (const { key, ...options } of indexes) {
      await db.collection(name).createIndex(key, options);
    }
  }
  await assertPersonalIndexes(db);
}

function parseArgs(args) {
  const [mode, ...flags] = args;
  if (!['check', 'prepare'].includes(mode) ||
      flags.some((flag) => flag !== '--offline') || flags.length > 1 ||
      (mode === 'check' && flags.length) || (mode === 'prepare' && !flags.length)) {
    throw new Error('Usage: node scripts/schematic-personal-state.js check | prepare --offline');
  }
  return { mode, offline: flags.includes('--offline') };
}

async function main(args) {
  const options = parseArgs(args);
  require('dotenv').config();
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  const client = new MongoClient(process.env.DATABASE_URL);
  try {
    await client.connect();
    const db = client.db();
    if (options.mode === 'prepare') await preparePersonalState(db, options);
    else {
      await assertPersonalIndexes(db);
      await assertTransactionSupport(db);
    }
    console.log('Personal schematic storage is ready; API support is a separate release gate.');
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { preparePersonalState, parseArgs };
