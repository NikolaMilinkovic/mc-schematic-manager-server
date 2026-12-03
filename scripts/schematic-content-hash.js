#!/usr/bin/env node
const mongoose = require('mongoose');
const { mkdtemp, open, rm } = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const { spawn } = require('node:child_process');
const { contentHash, fileBytes, HASH_INDEX, HASH_MIGRATION, assertHashReady } = require('../utils/schematicHash');

async function sortedDuplicates(input, output, directory, report) {
  const destination = await open(output, 'w');
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('sort', ['-S', '16M', '-T', directory, input], {
        env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', destination.fd, 'pipe'],
      });
      child.stderr.resume();
      child.once('error', reject);
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('Hash report sort failed.')));
    });
  } finally { await destination.close(); }
  let previous;
  let duplicates = 0;
  const lines = createInterface({ input: createReadStream(output), crlfDelay: Infinity });
  for await (const line of lines) {
    const [studio, hash, id] = line.split('\t');
    if (previous?.studio === studio && previous.hash === hash) {
      duplicates++;
      // A pair per extra record keeps even very large duplicate groups bounded.
      await report.write(`${JSON.stringify({ issue: 'duplicate', studio, hash, ids: [previous.id, id] })}\n`);
    }
    previous = { studio, hash, id };
  }
  return duplicates;
}

async function scan(db, { mode, reportPath, onProgress = () => {} }) {
  const directory = await mkdtemp(join(tmpdir(), 'schematic-hashes-'));
  const rowsPath = join(directory, 'hashes.tsv');
  const rows = await open(rowsPath, 'w');
  // Do not overwrite an earlier report accidentally.
  let report;
  try { report = await open(reportPath, 'wx', 0o600); } catch (error) {
    await rows.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  const summary = { mode, scanned: 0, updated: 0, missingVersions: 0, errors: 0, duplicates: 0, bytes: 0, peakRss: process.memoryUsage().rss };
  const ownershipCache = new Map();
  const schematics = db.collection('schematics');
  const cursor = schematics.find({}, { projection: { studio_id: 1, file: 1, content_hash: 1, __v: 1 } }).sort({ _id: 1 }).batchSize(1);
  try {
    for await (const document of cursor) {
      summary.scanned++;
      try {
        if (!(document.studio_id instanceof mongoose.mongo.ObjectId)) throw new Error('Missing or invalid studio_id; resolve ownership before migration.');
        const studioId = String(document.studio_id);
        if (!ownershipCache.has(studioId)) {
          const studio = await db.collection('studios').findOne({ _id: document.studio_id }, { projection: { owner_user_id: 1 } });
          const owner = studio?.owner_user_id && await db.collection('users').findOne({ _id: studio.owner_user_id }, { projection: { _id: 1 } });
          if (ownershipCache.size >= 16) ownershipCache.delete(ownershipCache.keys().next().value);
          ownershipCache.set(studioId, Boolean(studio && owner));
        }
        if (!ownershipCache.get(studioId)) throw new Error('Studio or studio owner not found.');
        const bytes = fileBytes(document.file);
        if (!bytes.length) throw new Error('Empty schematic file.');
        const hash = contentHash(bytes);
        summary.bytes += bytes.length;
        if (document.__v == null) summary.missingVersions++;
        else if (!Number.isSafeInteger(document.__v) || document.__v < 0) throw new Error('Invalid document version.');
        await rows.write(`${studioId}\t${hash}\t${document._id}\n`);
        if (mode === 'verify' && (document.content_hash !== hash || document.__v == null)) {
          throw new Error('Stored hash or document version is not ready.');
        }
        if (mode === 'backfill') {
          const values = { content_hash: hash };
          if (document.__v == null) values.__v = 0;
          const result = await schematics.updateOne({ _id: document._id }, { $set: values });
          if (!result.acknowledged || result.matchedCount !== 1) throw new Error('Backfill write was not acknowledged or record disappeared.');
          summary.updated++;
        }
      } catch (error) {
        summary.errors++;
        await report.write(`${JSON.stringify({ issue: 'record', id: String(document._id), message: error.message })}\n`);
      }
      summary.peakRss = Math.max(summary.peakRss, process.memoryUsage().rss);
      if (summary.scanned % 1000 === 0) onProgress({ ...summary });
    }
    await rows.close();
    summary.duplicates = await sortedDuplicates(rowsPath, join(directory, 'sorted.tsv'), directory, report);
    return summary;
  } finally {
    await cursor.close();
    await rows.close().catch(() => {});
    await report.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function runMigration(db, { mode, offline = false, reportPath, onProgress }) {
  if (!['audit', 'backfill', 'verify', 'finalize', 'rollback'].includes(mode)) throw new Error('Mode must be audit, backfill, verify, finalize, or rollback.');
  if (['backfill', 'finalize', 'rollback'].includes(mode) && !offline) throw new Error('Stop every API/writer, then pass --offline to acknowledge the maintenance window.');
  if (mode === 'rollback') {
    await db.collection('app_migrations').updateOne({ _id: HASH_MIGRATION }, { $set: { complete: false } }, { upsert: true });
    const indexes = await db.collection('schematics').listIndexes().toArray();
    const index = indexes.find((item) => item.name === HASH_INDEX);
    if (index) {
      if (JSON.stringify(index.key) !== JSON.stringify({ studio_id: 1, content_hash: 1 })) {
        throw new Error('Refusing to drop an unexpected index definition.');
      }
      await db.collection('schematics').dropIndex(HASH_INDEX);
    }
    return { mode, complete: false, indexDropped: Boolean(index) };
  }
  if (!reportPath) throw new Error('A new --report path is required.');
  if (['backfill', 'finalize'].includes(mode)) {
    // Invalidate readiness before any writes, including a failed/rerun backfill.
    await db.collection('app_migrations').updateOne({ _id: HASH_MIGRATION }, { $set: { complete: false } }, { upsert: true });
  }
  const summary = await scan(db, { mode: mode === 'finalize' ? 'verify' : mode, reportPath, onProgress });
  if (summary.errors || summary.duplicates) throw Object.assign(new Error(`Migration blocked: ${summary.errors} record errors, ${summary.duplicates} duplicate records. See ${reportPath}`), { summary });
  if (mode === 'finalize') {
    const collection = db.collection('schematics');
    await collection.createIndex({ studio_id: 1, content_hash: 1 }, { unique: true, name: HASH_INDEX });
    await db.collection('app_migrations').updateOne({ _id: HASH_MIGRATION }, {
      $set: { complete: true, completed_at: new Date(), documents: summary.scanned },
    }, { upsert: true });
    await assertHashReady(db);
  }
  return summary;
}

async function main() {
  require('dotenv').config();
  const args = process.argv.slice(2);
  const mode = args[0];
  if (mode === '--help' || !mode) {
    console.log('Usage: npm run migrate:hash -- audit|backfill|verify|finalize --report NEW_PATH [--offline]\nRollback: npm run migrate:hash -- rollback --offline\nBackfill, finalize, and rollback require all API instances and writers to be stopped.');
    return;
  }
  const reportIndex = args.indexOf('--report');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  try {
    await mongoose.connect(process.env.DATABASE_URL, { autoIndex: false, autoCreate: false });
    const result = await runMigration(mongoose.connection.db, {
      mode, offline: args.includes('--offline'), reportPath: reportIndex >= 0 ? args[reportIndex + 1] : undefined,
      onProgress: (progress) => console.log(JSON.stringify(progress)),
    });
    console.log(JSON.stringify(result));
  } finally { await mongoose.disconnect(); }
}

if (require.main === module) main().catch((error) => {
  // Avoid printing a connection URI or credentials from driver errors.
  console.error(error.summary ? { message: error.message, summary: error.summary } : `Migration failed (${error.name}). Check mode, DB access, and report path.`);
  process.exitCode = 1;
});

module.exports = { runMigration };
