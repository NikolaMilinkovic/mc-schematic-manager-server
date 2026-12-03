# Studio tags

Tags are a flat, studio-owned vocabulary. Owners manage them at `/settings/tags`; members select existing tags in permitted upload and edit workflows. Schematics require at least one tag; collections can have none.

Renaming preserves a tag's ID and assignments. Deleting a referenced tag returns `409 TAG_IN_USE`; deletion and assignment contend on the same Tag document inside short transactions. FAWE and image service calls run outside retryable transactions. Unknown commit outcomes retain images and instruct the user to refresh before retrying.

## API and data contract

- `GET /tags` returns `{ tags: [{ _id, name, version }], canManage }`, including unused tags in the current studio.
- `POST /tags` accepts `{ name }`; `PATCH /tags/:id` accepts `{ name, version }`; `DELETE /tags/:id` accepts `{ version }` and returns 204 when confirmed deleted. Mutation is owner-only.
- New/renamed names have 1–80 characters without controls; studio/name uniqueness uses the trimmed lowercase name. Tags with identical names in different studios are distinct records.
- Asset writes accept `tag_ids` as an array, encoded with `JSON.stringify` in multipart forms. At most 100 supplied IDs; every ID must belong to the current studio. Old/mixed name payloads return `409 TAG_PAYLOAD_OUTDATED`.
- Unavailable selected IDs return `409 TAG_SELECTION_UNAVAILABLE` with `invalidTagIds`. Forms refresh vocabulary and retain their drafts so users can correct selections.
- Read responses contain authoritative `tag_ids` plus resolved current `tags` names. Stored legacy string fields are migration snapshots, never a live fallback.
- `/schematics?tag_ids=id,id` matches any selected ID. The temporary old `tags=name,name` query resolves names through the vocabulary: mixed known/unknown names keep OR semantics; unknown-only filters match nothing. Free-text searches use current tag names.
- New studios seed the 28 starter tags in the same transaction as account/studio initialization. Existing studios receive only migrated vocabulary; intentionally deleted tags are not reseeded.

## Migration prerequisites

The API checks the tag migration marker, exact named indexes, and transaction-capable topology before listening. Deploy backend and frontend together during a short maintenance window; starting the new API against unmigrated data intentionally fails readiness.

Before applying changes:

1. Produce and inspect an `audit` report for the intended database.
2. Take a verified backup and rehearse on an isolated copy. Backup must include `app_migrations` and all affected records, not only labels.
3. Stop every API instance and other writer using that database, and drain in-flight work. GET requests that refresh FAWE metadata are writers too. `--offline` acknowledges this operational condition; it cannot stop remote instances for you.
4. Keep previous backend/frontend releases and the backup available until smoke checks pass.

The configured database passed a read-only transaction probe and audit on 2026-12-02. That does not replace checking a differently configured deployment target or ensuring writers are stopped at cutover.

For this configured database, cutover subsequently completed after user confirmation that all writers were stopped: 70 tags created, all 41 assets linked, all 50 original records verified unchanged, and authenticated read smoke checks passed for all three studios. The private pre-cutover backup is `/tmp/studio-tags-backup-FjiwKf`; its manifest and BSON files must remain private. Preserve that backup for recovery rather than treating `/tmp` as long-term storage.

## Commands

Run from the backend repository. The script reads `DATABASE_URL` using existing dotenv configuration. Use a different, private report path for each invocation; reports are created exclusively with mode 0600 and existing files are never overwritten.

```bash
npm run migrate:tags -- audit --report /private/path/tags-audit.jsonl
```

Audit changes no records or indexes. It reports ownership problems, invalid labels, partial-reference conflicts, and the complete per-studio canonical spelling map. Inspect any reported problem before proceeding. Case/whitespace-equivalent names share an identity; synonyms and distinct words are never merged. Canonical spelling is the smallest existing trimmed spelling under JavaScript code-unit ordering.

After backup, rehearsal, and stopping all writers:

```bash
npm run migrate:tags -- backfill --offline --report /private/path/tags-backfill.jsonl
npm run migrate:tags -- verify --report /private/path/tags-verify.jsonl
npm run migrate:tags -- finalize --offline --report /private/path/tags-finalize.jsonl
```

Backfill creates the named vocabulary/reference indexes, upserts stable Tag IDs, and fills missing asset `tag_ids`. It preserves original strings, IDs, file bytes, hashes, images, versions, timestamps, and memberships. It never replaces a conflicting partial assignment. Failed/interrupted backfill leaves readiness incomplete; rerun with a new report after resolving the failure. If legacy source records changed after migration started, the script refuses to resume without inspection.

Finalize requires verified references, valid indexes, and transaction support before publishing readiness. Once finalized, backfill is refused permanently to protect newer ID-based edits. Later `verify` checks current ID integrity instead of restoring historical labels. Migration never runs on application startup.

## Smoke checks before reopening traffic

1. Start the new API and frontend; readiness must pass.
2. Open existing schematic and collection pages. Check labels, literal name/tag searches, tag filters, pagination, and collection membership.
3. Owner creates an unused tag, selects it on an asset, renames it, and sees current labels without changing assignments. Attempting to delete it while assigned must fail.
4. Clear a collection's final assignment and confirm an otherwise unused tag becomes deletable. A schematic still requires at least one tag.
5. Member can list/select tags but cannot mutate vocabulary through either UI or direct API calls. Foreign-studio IDs are rejected.
6. Check standalone/modal uploads, schematic editing, and collection create/edit. An old browser tab must receive a reload error instead of saving name-based tags.

If only a refresh fails after a confirmed save, the UI reports a successful save with a refresh warning. It does not invite a duplicate file upload.

## Rollback

Before reopening traffic, a clean rollback is to stop the new API, restore the verified pre-cutover backup, then start the previous releases. No new user writes should exist in this window. This restores migration state along with the original data so a later migration attempt starts from a coherent snapshot.

After ID-based user writes/renames begin, keep an ID-aware backend while fixing the deployment. Do not start the old string-writing API, clear the completed marker, rerun backfill, or restore an older backup over new work. A return to string-based storage would require a separately verified reverse conversion from current IDs to names during maintenance. Frozen legacy strings alone are not a post-cutover rollback.

## Verification

Backend tests use real, isolated MongoDB replica-set databases and stub only external services. Their URI guards reject nonlocal or incorrectly named databases before destructive setup. Configure a local replica set first; the examples below match the implementation test instance.

```bash
TAGS_TEST_DB='mongodb://127.0.0.1:27029/studio_tags_test?replicaSet=studioTagsTest' npm run test:tags
HASH_TEST_DB='mongodb://127.0.0.1:27029/schematic_hash_test?replicaSet=studioTagsTest' npm run test:hash
MEMBERSHIP_TEST_DB='mongodb://127.0.0.1:27029/collection_membership_test?replicaSet=studioTagsTest' npm run test:membership
SUMMARY_TEST_DB='mongodb://127.0.0.1:27029/collection_summary_test?replicaSet=studioTagsTest' npm run test:summaries
```

The tag suite covers studio/role restrictions, concurrent name uniqueness, rename/search behavior, used-tag deletion, assignment/delete races, independent API processes, retry/uncertain commit handling through the hash regression suite, atomic collection linking, seed rollback, additive migration/restart, source conflicts, and readiness/index failures. Without the test URI, DB-dependent cases are explicitly skipped.

Frontend checks: `npm run build`, `npm run lint`, `npm run test:tags`, plus existing preview/membership/summary tests. Tag-store tests exercise actual store code with only HTTP and neighboring stores mocked, including stale fetches, account switches, A–B–A races, and successful saves followed by refresh failure.

See the [implementation plan](plans/studio-tags.md) and [adversarial review](plans/studio-tags-adversarial-review.md) for scope and design decisions. Smart collections, AI suggestions, and tag-frequency suggestions remain later phases; smart-rule references must also block deletion when that feature ships.
