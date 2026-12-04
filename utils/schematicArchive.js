const { createReadStream, createWriteStream } = require('node:fs');
const { mkdir, mkdtemp, readdir, rm, stat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, posix } = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { ZipFile } = require('yazl');
const { Schematic } = require('../controllers/schematics/methods/shared');
const { contentHash, fileBytes } = require('./schematicHash');
const { membershipError } = require('./collectionMembership');

const MiB = 1024 * 1024;
function lowerLimit(name, maximum) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(value, maximum)
    : maximum;
}
const archiveLimits = {
  items: lowerLimit('SCHEMATIC_ARCHIVE_MAX_ITEMS', 50),
  originalBytes: lowerLimit('SCHEMATIC_ARCHIVE_MAX_BYTES', 64 * MiB),
  archiveBytes: lowerLimit('SCHEMATIC_ARCHIVE_MAX_ZIP_BYTES', 65 * MiB),
};
const archiveRoot = join(tmpdir(), 'mc-schematic-archives');

async function cleanupStaleArchives() {
  await mkdir(archiveRoot, { recursive: true, mode: 0o700 });
  for (const name of await readdir(archiveRoot)) {
    const match = /^(\d+)-/.exec(name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
      continue;
    } catch (error) {
      if (error.code !== 'ESRCH') continue;
    }
    await rm(join(archiveRoot, name), { recursive: true, force: true });
  }
}
const ready = cleanupStaleArchives();
ready.catch(() => {}); // Requests report initialization failures without an unhandled rejection.

function archiveNames(rows) {
  const used = new Set();
  return rows.map((row) => {
    const fallback = `${String(row.name || 'schematic').replaceAll(' ', '-')}.schem`;
    const raw = String(row.original_file_name || fallback).replaceAll(
      '\\',
      '/',
    );
    let base = posix
      .basename(raw)
      .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
      .replace(/[. ]+$/g, '');
    if (!base || base === '.' || base === '..') base = 'schematic.schem';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base))
      base = `_${base}`;
    const extension = posix.extname(base).slice(0, 20);
    const stem =
      base.slice(0, base.length - posix.extname(base).length).slice(0, 100) ||
      'schematic';
    let name = `${stem}${extension}`,
      suffix = 2;
    while (used.has(name.toLowerCase()))
      name = `${stem} (${suffix++})${extension}`;
    used.add(name.toLowerCase());
    return name;
  });
}

async function prepareArchive(ids, studioId, signal, limits = archiveLimits) {
  await ready;
  signal.throwIfAborted();
  const manifestRows = await Schematic.collection
    .aggregate(
      [
        { $match: { _id: { $in: ids }, studio_id: studioId } },
        {
          $project: {
            name: 1,
            original_file_name: 1,
            content_hash: 1,
            size: {
              $cond: [
                { $eq: [{ $type: '$file' }, 'binData'] },
                { $binarySize: '$file' },
                null,
              ],
            },
          },
        },
      ],
      { maxTimeMS: 120000 },
    )
    .toArray();
  signal.throwIfAborted();
  const byId = new Map(manifestRows.map((row) => [String(row._id), row]));
  const unavailableIds = ids.map(String).filter((id) => !byId.has(id));
  if (unavailableIds.length)
    throw membershipError(409, 'Some selected schematics are unavailable.', {
      unavailableIds,
    });
  const manifest = ids.map((id) => byId.get(String(id)));
  if (
    manifest.some(
      (row) =>
        !Number.isSafeInteger(row.size) ||
        row.size < 0 ||
        !/^[a-f\d]{64}$/.test(row.content_hash),
    )
  ) {
    throw membershipError(409, 'A selected schematic has invalid file data.');
  }
  if (manifest.reduce((sum, row) => sum + row.size, 0) > limits.originalBytes) {
    throw membershipError(
      413,
      'Selected files exceed the archive byte limit. Select fewer schematics.',
    );
  }
  const names = archiveNames(manifest);
  const directory = await mkdtemp(join(archiveRoot, `${process.pid}-`));
  const path = join(directory, 'schematics.zip');
  const zip = new ZipFile();
  zip.on('error', (error) => zip.outputStream.destroy(error));
  let originalBytes = 0,
    outputBytes = 0;
  try {
    const count = new Transform({
      transform(chunk, encoding, callback) {
        outputBytes += chunk.length;
        callback(
          outputBytes > limits.archiveBytes
            ? membershipError(413, 'The ZIP exceeds the archive byte limit.')
            : null,
          chunk,
        );
      },
    });
    const writing = pipeline(
      zip.outputStream,
      count,
      createWriteStream(path, { mode: 0o600 }),
      { signal },
    );
    for (let index = 0; index < manifest.length; index++) {
      const row = manifest[index];
      zip.addReadStreamLazy(
        names[index],
        { size: row.size, compress: false },
        (callback) => {
          (async () => {
            signal.throwIfAborted();
            const asset = await Schematic.collection.findOne(
              {
                _id: row._id,
                studio_id: studioId,
                content_hash: row.content_hash,
              },
              { projection: { file: 1 }, maxTimeMS: 120000 },
            );
            signal.throwIfAborted();
            if (!asset)
              throw membershipError(
                409,
                'A selected file changed or disappeared. Review and download again.',
              );
            const bytes = fileBytes(asset.file);
            originalBytes += bytes.length;
            if (
              bytes.length !== row.size ||
              contentHash(bytes) !== row.content_hash
            )
              throw membershipError(
                409,
                'A selected file changed. Review and download again.',
              );
            if (originalBytes > limits.originalBytes)
              throw membershipError(
                413,
                'Selected files exceed the archive byte limit.',
              );
            callback(null, Readable.from([bytes]));
          })().catch(callback);
        },
      );
    }
    zip.end();
    await writing;
    const size = (await stat(path)).size;
    return {
      path,
      size,
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    zip.outputStream.destroy();
    await rm(directory, { recursive: true, force: true });
    throw signal.aborted ? signal.reason : error;
  }
}

async function sendArchive(res, archive, signal) {
  res.set({
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="schematics.zip"',
    'Content-Length': String(archive.size),
    'Cache-Control': 'no-store, no-transform',
    'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
  });
  await pipeline(createReadStream(archive.path), res, { signal });
}

module.exports = { archiveLimits, archiveNames, prepareArchive, sendArchive };
