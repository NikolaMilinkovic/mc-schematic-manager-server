#!/usr/bin/env node
const mongoose = require('mongoose');
const { createHash } = require('node:crypto');
const { mkdtemp, open, rm } = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const { spawn } = require('node:child_process');
const {
  TAG_MIGRATION,
  TAG_INDEX,
  TAG_REFERENCE_INDEX,
  tagName,
  assertTagsReady,
  assertTagIndexes,
  assertTransactionSupport,
} = require('../utils/studioTags');

const oid = (value) => {
  if (!mongoose.isObjectIdOrHexString(value))
    throw new Error('Invalid ownership ID.');
  return new mongoose.Types.ObjectId(String(value));
};

async function studioForOwner(db, ownerId) {
  const studios = await db
    .collection('studios')
    .find({ owner_user_id: oid(ownerId) }, { projection: { _id: 1 } })
    .limit(2)
    .toArray();
  if (studios.length !== 1)
    throw new Error('Owner must have exactly one studio.');
  return studios[0]._id;
}

// Raw projections and one source document at a time keep binary data out of
// migration memory. Ownership is resolved, never inferred from tag spelling.
async function* sources(db, reportIssue) {
  for await (const owner of db
    .collection('users')
    .find({}, { projection: { _id: 1, collections: 1, collection_tags: 1 } })
    .sort({ _id: 1 })
    .batchSize(1)) {
    try {
      const studioId = await studioForOwner(db, owner._id);
      for (const id of owner.collections || []) {
        if (
          !(await db
            .collection('collections')
            .findOne({ _id: oid(id) }, { projection: { _id: 1 } }))
        )
          throw new Error('Owner references a missing collection.');
      }
      yield {
        kind: 'owner',
        doc: owner,
        studioId,
        labels: owner.collection_tags ?? [],
      };
    } catch (error) {
      await reportIssue('owner', owner._id, error.message);
    }
  }
  for await (const doc of db
    .collection('schematics')
    .find({}, { projection: { file: 0 } })
    .sort({ _id: 1 })
    .batchSize(1)) {
    try {
      const studio = await db
        .collection('studios')
        .findOne(
          { _id: oid(doc.studio_id) },
          { projection: { owner_user_id: 1 } },
        );
      if (
        !studio ||
        !(await db
          .collection('users')
          .findOne({ _id: studio.owner_user_id }, { projection: { _id: 1 } }))
      )
        throw new Error('Schematic studio/owner is missing.');
      if (
        String(await studioForOwner(db, studio.owner_user_id)) !==
        String(doc.studio_id)
      )
        throw new Error('Ambiguous schematic ownership.');
      yield {
        kind: 'schematic',
        doc,
        studioId: doc.studio_id,
        labels: doc.tags ?? [],
      };
    } catch (error) {
      await reportIssue('schematic', doc._id, error.message);
    }
  }
  for await (const doc of db
    .collection('collections')
    .find({}, { projection: { file: 0 } })
    .sort({ _id: 1 })
    .batchSize(1)) {
    try {
      const owners = await db
        .collection('users')
        .find(
          { collections: { $in: [doc._id, String(doc._id)] } },
          { projection: { _id: 1 } },
        )
        .limit(2)
        .toArray();
      if (owners.length !== 1)
        throw new Error('Collection must have exactly one owner.');
      yield {
        kind: 'collection',
        doc,
        studioId: await studioForOwner(db, owners[0]._id),
        labels: doc.tags ?? [],
      };
    } catch (error) {
      await reportIssue('collection', doc._id, error.message);
    }
  }
}

function labels(values) {
  if (!Array.isArray(values) || values.length > 100)
    throw new Error('Invalid or oversized legacy tag array.');
  return values
    .filter((value) => {
      if (typeof value !== 'string')
        throw new Error('Legacy tag is not a string.');
      return Boolean(value.trim());
    })
    .map(tagName);
}

async function sortRows(input, output, directory) {
  const destination = await open(output, 'w');
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('sort', ['-S', '16M', '-T', directory, input], {
        env: { ...process.env, LC_ALL: 'C' },
        stdio: ['ignore', destination.fd, 'pipe'],
      });
      child.stderr.resume();
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error('Tag report sort failed.')),
      );
    });
  } finally {
    await destination.close();
  }
}

async function* mappings(path) {
  const lines = createInterface({
    input: createReadStream(path),
    crlfDelay: Infinity,
  });
  let group;
  try {
    for await (const line of lines) {
      const [studio, encoded, spelling] = line.split('\t');
      const normalized = JSON.parse(Buffer.from(encoded, 'base64').toString());
      const name = JSON.parse(spelling);
      const key = `${studio}\t${encoded}`;
      if (group?.key !== key) {
        if (group) yield group;
        group = { key, studio, normalized, name, variants: new Set() };
      }
      if (name < group.name) group.name = name;
      // Keep reports bounded even for deliberately pathological case variants.
      if (group.variants.size < 100) group.variants.add(name);
    }
    if (group) yield group;
  } finally {
    lines.close();
  }
}

async function assignmentPass(
  db,
  { write = false, live = false, partialOnly = false, issue },
) {
  let batch = [];
  let assigned = 0;
  async function flush() {
    if (!batch.length) return;
    const terms = batch.map((source) => ({
      studio_id: source.studioId,
      normalized_name: { $in: source.names },
    }));
    const tags = await db
      .collection('tags')
      .find(
        { $or: terms },
        { projection: { _id: 1, studio_id: 1, normalized_name: 1 } },
      )
      .toArray();
    const mapping = new Map(
      tags.map((tag) => [`${tag.studio_id}:${tag.normalized_name}`, tag._id]),
    );
    for (const source of batch) {
      try {
        const expected = source.names.map((name) =>
          mapping.get(`${source.studioId}:${name}`),
        );
        if (expected.some((id) => !id))
          throw new Error('Missing vocabulary tag for legacy assignment.');
        const expectedKeys = expected.map(String).sort();
        if (source.ids !== undefined) {
          if (
            !Array.isArray(source.ids) ||
            source.ids.some(
              (id) =>
                !mongoose.isObjectIdOrHexString(id) || typeof id === 'string',
            )
          )
            throw new Error('Tag references must be BSON ObjectIds.');
          const actual = source.ids.map(String).sort();
          if (
            new Set(actual).size !== actual.length ||
            JSON.stringify(actual) !== JSON.stringify(expectedKeys)
          )
            throw new Error(
              'Conflicting or incomplete partial tag assignment.',
            );
        } else if (!write)
          throw new Error('Asset tag_ids has not been backfilled.');
        if (write && source.ids === undefined) {
          const result = await db
            .collection(
              source.kind === 'schematic' ? 'schematics' : 'collections',
            )
            .updateOne(
              { _id: source.id, tag_ids: { $exists: false } },
              { $set: { tag_ids: expected } },
            );
          if (!result.acknowledged || result.matchedCount !== 1)
            throw new Error('Asset changed during backfill.');
        }
        assigned++;
      } catch (error) {
        await issue(source.kind, source.id, error.message);
      }
    }
    batch = [];
  }
  for await (const source of sources(db, issue)) {
    if (source.kind === 'owner') continue;
    if (partialOnly && source.doc.tag_ids === undefined) continue;
    try {
      if (live) {
        if (!Array.isArray(source.doc.tag_ids))
          throw new Error('Asset tag_ids is missing.');
        const ids = source.doc.tag_ids;
        if (
          ids.some(
            (id) =>
              !mongoose.isObjectIdOrHexString(id) || typeof id === 'string',
          ) ||
          new Set(ids.map(String)).size !== ids.length
        )
          throw new Error('Invalid or duplicate tag references.');
        const tags = await db
          .collection('tags')
          .countDocuments({ _id: { $in: ids }, studio_id: source.studioId });
        if (tags !== ids.length)
          throw new Error('Missing or foreign tag reference.');
        assigned++;
      } else {
        const names = [
          ...new Set(labels(source.labels).map((tag) => tag.normalized_name)),
        ];
        batch.push({
          kind: source.kind,
          id: source.doc._id,
          studioId: source.studioId,
          names,
          ids: source.doc.tag_ids,
        });
        if (batch.length >= 100) await flush();
      }
    } catch (error) {
      await issue(source.kind, source.doc._id, error.message);
    }
  }
  await flush();
  return assigned;
}

async function runMigration(db, { mode, offline = false, reportPath }) {
  if (!['audit', 'backfill', 'verify', 'finalize'].includes(mode))
    throw new Error('Mode must be audit, backfill, verify, or finalize.');
  if (['backfill', 'finalize'].includes(mode) && !offline)
    throw new Error('Stop every API/writer, then pass --offline.');
  if (!reportPath) throw new Error('A new report path is required.');
  const state = await db
    .collection('app_migrations')
    .findOne({ _id: TAG_MIGRATION });
  if (mode === 'backfill' && state?.complete)
    throw new Error(
      'Tag migration is finalized; refusing to overwrite live assignments.',
    );
  const report = await open(reportPath, 'wx', 0o600);
  const directory = await mkdtemp(join(tmpdir(), 'studio-tags-'));
  const rowsPath = join(directory, 'tags.tsv');
  const rows = await open(rowsPath, 'w');
  const summary = {
    mode,
    owners: 0,
    schematics: 0,
    collections: 0,
    vocabulary: 0,
    caseGroups: 0,
    assigned: 0,
    errors: 0,
  };
  const digest = createHash('sha256');
  const issue = async (kind, id, message) => {
    summary.errors++;
    await report.write(
      `${JSON.stringify({ issue: kind, id: String(id), message })}\n`,
    );
  };
  try {
    for await (const source of sources(db, issue)) {
      summary[source.kind === 'owner' ? 'owners' : `${source.kind}s`]++;
      const { tag_ids, ...original } = source.doc;
      digest.update(JSON.stringify({ kind: source.kind, doc: original }));
      try {
        for (const tag of labels(source.labels)) {
          await rows.write(
            `${source.studioId}\t${Buffer.from(JSON.stringify(tag.normalized_name)).toString('base64')}\t${JSON.stringify(tag.name)}\n`,
          );
        }
      } catch (error) {
        await issue(source.kind, source.doc._id, error.message);
      }
    }
    summary.sourceDigest = digest.digest('hex');
    await rows.close();
    const sorted = join(directory, 'sorted.tsv');
    await sortRows(rowsPath, sorted, directory);
    for await (const mapping of mappings(sorted)) {
      summary.vocabulary++;
      if (mapping.variants.size > 1) summary.caseGroups++;
      await report.write(
        `${JSON.stringify({ mapping: { studio: mapping.studio, name: mapping.name, normalized_name: mapping.normalized, variants: [...mapping.variants].sort() } })}\n`,
      );
    }
    for await (const tag of db.collection('tags').find({}).batchSize(100)) {
      try {
        if (
          tagName(tag.name).normalized_name !== tag.normalized_name ||
          !Number.isSafeInteger(tag.__v) ||
          tag.__v < 0 ||
          !Number.isSafeInteger(tag.reference_revision) ||
          tag.reference_revision < 0
        )
          throw new Error('Invalid existing Tag record.');
        const studio = await db
          .collection('studios')
          .findOne({ _id: oid(tag.studio_id) }, { projection: { _id: 1 } });
        if (!studio) throw new Error('Tag studio is missing.');
      } catch (error) {
        await issue('tag', tag._id, error.message);
      }
    }
    if (mode === 'audit') {
      // Existing partial arrays must agree with already-created vocabulary.
      await assignmentPass(db, {
        live: Boolean(state?.complete),
        partialOnly: !state?.complete,
        issue,
      });
    }
    if (summary.errors) throw new Error('Tag audit failed. See report.');
    if (
      !state?.complete &&
      state?.sourceDigest &&
      state.sourceDigest !== summary.sourceDigest
    )
      throw new Error(
        'Legacy source data changed after migration started; inspect before resuming.',
      );
    if (mode === 'backfill') {
      await db
        .collection('app_migrations')
        .updateOne(
          { _id: TAG_MIGRATION },
          { $set: { complete: false, sourceDigest: summary.sourceDigest } },
          { upsert: true },
        );
      await db
        .collection('tags')
        .createIndex(
          { studio_id: 1, normalized_name: 1 },
          { unique: true, name: TAG_INDEX },
        );
      const now = new Date();
      for await (const mapping of mappings(sorted)) {
        const filter = {
          studio_id: oid(mapping.studio),
          normalized_name: mapping.normalized,
        };
        const existing = await db
          .collection('tags')
          .findOne(filter, { projection: { name: 1 } });
        if (existing && existing.name !== mapping.name)
          throw new Error(
            'Existing tag spelling conflicts with the audited mapping.',
          );
        await db
          .collection('tags')
          .updateOne(
            filter,
            {
              $setOnInsert: {
                ...filter,
                name: mapping.name,
                __v: 0,
                reference_revision: 0,
                created_at: now,
                updated_at: now,
              },
            },
            { upsert: true },
          );
      }
      for (const name of ['schematics', 'collections'])
        await db
          .collection(name)
          .createIndex({ tag_ids: 1 }, { name: TAG_REFERENCE_INDEX });
      summary.assigned = await assignmentPass(db, { write: true, issue });
    } else if (mode !== 'audit') {
      summary.assigned = await assignmentPass(db, {
        live: Boolean(state?.complete),
        issue,
      });
    }
    if (summary.errors)
      throw new Error('Tag assignment verification failed. See report.');
    if (mode === 'finalize') {
      await assertTagIndexes(db);
      await assertTransactionSupport(db);
      await db
        .collection('app_migrations')
        .updateOne(
          { _id: TAG_MIGRATION },
          {
            $set: {
              complete: true,
              sourceDigest: summary.sourceDigest,
              completed_at: state?.completed_at || new Date(),
            },
          },
          { upsert: true },
        );
      try {
        await assertTagsReady(db);
      } catch (error) {
        if (!state?.complete)
          await db
            .collection('app_migrations')
            .updateOne({ _id: TAG_MIGRATION }, { $set: { complete: false } });
        throw error;
      }
    }
    await report.write(`${JSON.stringify({ summary })}\n`);
    return summary;
  } catch (error) {
    await report.write(
      `${JSON.stringify({ failure: { message: error.name === 'Error' ? error.message : 'Database operation failed; inspect connectivity, permissions, and indexes.' } })}\n`,
    );
    throw error;
  } finally {
    await rows.close().catch(() => {});
    await report.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function main() {
  require('dotenv').config();
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help')) {
    console.log(
      'Usage: npm run migrate:tags -- audit|backfill|verify|finalize --report NEW_PATH [--offline]',
    );
    return;
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  const reportIndex = args.indexOf('--report');
  try {
    await mongoose.connect(process.env.DATABASE_URL, {
      autoIndex: false,
      autoCreate: false,
    });
    console.log(
      JSON.stringify(
        await runMigration(mongoose.connection.db, {
          mode: args[0],
          offline: args.includes('--offline'),
          reportPath: reportIndex < 0 ? undefined : args[reportIndex + 1],
        }),
      ),
    );
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module)
  main().catch((error) => {
    console.error(
      `Tag migration failed (${error.name}). Check the report and migration runbook.`,
    );
    process.exitCode = 1;
  });

module.exports = { runMigration };
