# Schematic binary hash implementation plan

Replace upload-time library scans with a SHA-256 hash lookup. Keep the design and existing files. Implementation is complete locally. Production migration and deployment have not run. See [migration runbook](../schematic-hash-migration.md) for cutover and rollback.

## Decisions

- Hash exact file bytes on the server and store `content_hash` as 64 lowercase hex characters.
- Enforce uniqueness with a named MongoDB index on `{ studio_id: 1, content_hash: 1 }`. Identical files in different studios remain allowed.
- Keep existing HTTP 400 for duplicates; add `SCHEMATIC_DUPLICATE` so forms can distinguish duplicates from invalid input. Preserve form drafts.
- Use a planned API outage for migration. Stop every API instance and other schematic writer, drain requests, and run the migration separately. This also stops the GET endpoint that refreshes FAWE data.
- Keep existing duplicate records untouched. If duplicates or unclear ownership are found, abort migration and restore service; resolve those records separately.
- Prefer a logged unused image over deleting an image after an uncertain DB result. No cleanup queue or automatic reconciliation service.

## Implementation

1. Add a small SHA-256 helper using Node’s built-in crypto module. Upload computes one hash and queries only the matching studio/hash, projecting `_id`. Remove the full-library file scan. Check before FAWE or S3 work; the unique index handles simultaneous uploads.

2. Apply the same rules to binary replacements and the mounted legacy collection upload route. Metadata-only edits leave the hash alone. Allow replacement with the record’s own bytes; reject a match belonging to another record.

3. Use explicit version-checked updates for replacements and image changes. Set file, hash, and FAWE data together whenever replacing a binary, even if the submitted bytes match the originally loaded file. Increment the version; return `409 SCHEMATIC_EDIT_CONFLICT` for stale edits. Make FAWE refresh version-checked too, so it cannot attach an old file’s FAWE string after replacement. Initialize missing legacy versions during migration.

4. Upload a new image before changing the record. Delete the old image only after an acknowledged, successful image switch. Clean up a new image only after a definite rejection, such as duplicate-key or version conflict. On an unknown DB outcome, keep images and log the operation/document ID and keys for manual inspection. Do not report an uncertain write as a definite duplicate or success.

5. Validate collection ownership before external work. Change memberships only after the schematic write succeeds. Use idempotent `$addToSet`/`$pull` operations and one bounded retry. If linking still fails, return the successful save status with the schematic ID and a warning naming failed collections. The UI shows that the schematic was saved but collection links need fixing; it must not invite a full-file retry.

6. Configure a 10 MiB schematic-file limit and one upload/replacement operation at a time per API process, admitted before multipart buffering. Reject extra work with a retryable busy response; oversize files return 413. Make the limit configurable. Preserve existing multipart field limits and add no unlimited in-process queue. The per-process budget must be considered when running multiple API instances.

## Migration

1. Run a read-only preflight before scheduling downtime: check ownership, missing files, existing document versions, and duplicate hashes using a bounded cursor and temporary reports. Report problems without altering records. Back up the DB and confirm restore instructions.

2. Stop all API instances and other writers. Use a standalone migration that does not import `app.js` or start services. Iterate by `_id`, with cursor batch size 1 and one file at a time. Update only hashes and missing version fields; preserve IDs, files, images, dates, and memberships.

3. Verify all hashes against their file bytes with another bounded pass, and repeat ownership/duplicate checks. Then explicitly create `studio_content_hash_unique`. Disable automatic index creation for the schematic model; do not use `syncIndexes()` or remove other indexes.

4. Start the new API only after a readiness check confirms the expected unique index and completed migration. Run smoke checks, then reopen access. If migration fails, keep additive metadata, remove only the new index if it was created and rollback requires it, and restart the previous API. Any later attempt recomputes and verifies hashes rather than trusting stale metadata.

## Tests and completion

- Test same/different bytes, cross-studio duplicates, replacement with own bytes, and both upload routes.
- Use isolated real MongoDB to test simultaneous duplicates and version conflicts. Verify stale replacement and FAWE refresh cannot produce mismatched binary/hash/FAWE data.
- Test definite versus uncertain save failures, image preservation, membership warnings, busy/oversize responses, and retained form drafts.
- Test migration failure/restart, missing ownership/files, historical duplicates, and missing versions.
- Check the duplicate lookup uses the index and fetches no existing binary data. Measure bounded migration memory on representative files and a 10k-record synthetic library. Extend to 50k only if results expose a scaling concern.
- No production migration, duplicate deletion, or deployment as part of merely writing or approving this plan.

## Files

Server: `models/schematic.js`; a hash helper; upload/update/FAWE controllers; the mounted legacy upload route; shared multipart admission/limits; an explicit migration script; readiness checks; focused tests. Frontend: both upload forms and schematic editing responses. Preserve unrelated workspace edits.

## Accepted limits

Duplicate means byte-identical, not an equivalent Minecraft build. Simultaneous requests across API processes can still repeat FAWE work before the unique index rejects one save. Migration requires downtime. Rare uncertain failures can leave unused S3 images for manual cleanup. These tradeoffs are acceptable for a personal studio.
