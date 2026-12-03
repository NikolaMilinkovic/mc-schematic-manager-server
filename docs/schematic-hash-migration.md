# Schematic content hash migration

The new API requires completed hash migration and the unique index before it listens. Do not deploy it directly over the old API without this maintenance procedure. No command below deletes existing schematics or merges duplicates.

## Before maintenance

- Save the previous API image/release and back up MongoDB. Confirm how to restore the backup.
- Build the new release and run its read-only audit against the intended DB while the old API remains available. Audit reads every binary once, so choose a quiet period.
- Resolve reported ownership problems or existing duplicate files before scheduling downtime. Reports identify records; migration never guesses ownership or deletes a duplicate.
- Commands use `DATABASE_URL` from the environment or `.env`. Never put credentials directly in shell history. Each report path must be new; existing reports are not overwritten.

From the backend repo, using the new release:

```bash
npm run migrate:hash -- audit --report /tmp/hash-audit.jsonl
```

Audit is advisory while writes are active. The offline verification is authoritative. A successful audit can report missing versions: backfill initializes them. Invalid versions, missing/empty binary data, missing studio/owner records, and duplicate bytes within a studio block migration.

## Maintenance and cutover

1. Stop **all** API instances and other schematic writers. Drain running requests. Do not merely disable the upload button. Stop the old API before starting migration; even its FAWE GET endpoint can write.
2. Run backfill using the new release, keeping the API stopped:

```bash
npm run migrate:hash -- backfill --offline --report /tmp/hash-backfill.jsonl
npm run migrate:hash -- finalize --offline --report /tmp/hash-finalize.jsonl
```

`--offline` acknowledges that writers have been stopped; it does not stop them for you. Backfill hashes one file at a time and initializes only absent/null `__v` values. It preserves files, IDs, image data, dates, and memberships. Rerunning backfill recomputes every hash, so an interrupted run is safe to restart with a new report path.

Finalize performs a second byte-level verification, creates `studio_content_hash_unique`, records completion, and verifies the actual index. Both write commands invalidate readiness before starting, so failed migration cannot accidentally unlock the new API.

3. Only after both commands succeed, start the new API. Its startup check requires the completion marker and the expected full unique index. The marker avoids a binary scan on every startup.
4. Smoke-check browsing, upload a new file, reject its duplicate, and edit a file. Check uploads from inside collections as well.

For Docker Compose, first build the new image, stop the old service, and execute the same commands in a one-off container. Mount a report directory so error reports survive container removal:

```bash
mkdir -p hash-migration-reports
docker compose build app
docker compose stop app
docker compose run --rm --no-deps -v "$PWD/hash-migration-reports:/migration-reports" app npm run migrate:hash -- backfill --offline --report /migration-reports/backfill.jsonl
docker compose run --rm --no-deps -v "$PWD/hash-migration-reports:/migration-reports" app npm run migrate:hash -- finalize --offline --report /migration-reports/finalize.jsonl
docker compose up -d app
```

Run the earlier audit in the same one-off container before stopping the old service. Save the previous image under a separate tag before building; rollback must use that image, not the newly built one. Choose new report filenames when retrying.

## Failure and rollback

If any command fails, keep the new API stopped. Read the JSONL report and command summary. Existing binaries and references remain intact; hash/version additions are harmless to the old code.

To resume the previous release, invalidate readiness and remove **only** the new hash index while all APIs are still stopped:

```bash
npm run migrate:hash -- rollback --offline
```

Run this command using the new release (or its one-off container), then start the saved previous release. Do not use `syncIndexes()` or drop other indexes. Old code may subsequently change binaries without hashes; before any later cutover, run full backfill and finalize again. Never trust an old migration marker after rollback.

## Upload behavior

- Exact file bytes determine duplicates within a studio. Renaming a file does not bypass detection.
- New uploads and file edits default to a 10 MiB file limit. Set `SCHEMATIC_MAX_FILE_BYTES` to a positive integer to change it. Existing larger files are not removed by migration.
- One multipart upload/edit runs at a time per API process, including the FAWE upload helper and legacy collection upload route. Busy requests get 503 with `Retry-After: 2`; oversized files get 413. No in-process upload queue.
- Duplicate files return 400 with `SCHEMATIC_DUPLICATE`. Stale edits return 409 with `SCHEMATIC_EDIT_CONFLICT`. Forms keep unsaved input on failure.
- A successfully saved schematic with failed membership links returns 201/200 plus warnings and its ID. Fix those links through collection management; do not upload the file again.
- An uncertain DB acknowledgment returns `SCHEMATIC_SAVE_UNCERTAIN`. Inspect the schematic ID and library before retrying. Images are retained when outcome is unknown. Logs identify image keys that may need manual cleanup; there is no automated cleanup service.

## Verification

```bash
npm run test:hash
HASH_TEST_DB=mongodb://127.0.0.1:27127/schematic_hash_test npm run test:hash
```

Without `HASH_TEST_DB`, DB tests are skipped. With it, tests require the exact local `schematic_hash_test` database and delete that test DB between cases. External FAWE/S3 services are mocked; MongoDB unique indexes and concurrent updates are real. Never point tests at production. Run the frontend production build and focused lint checks separately.

Local rehearsal on 2026-12-02 used MongoDB 7.0.16, Node 22, and Mongoose 8.4.4: 10,000 synthetic 64 KiB files (625 MiB total) backfilled in 13.47 seconds, then verified/indexed in 5.53 seconds. Observed process peak RSS was about 164 MiB, including fixture setup. The duplicate query examined one index key and one document; 100 local lookup samples had approximately 1.05 ms p95 wall time, including hashing a 64 KiB input. These are local rehearsal results, not production latency or downtime guarantees.
