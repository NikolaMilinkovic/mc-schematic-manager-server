# Schematic description foundation

Implemented 2026-12-03. This adds storage for future AI descriptions and collection organization; it does not generate descriptions or organize collections.

`Schematic.description` is optional plain text, defaults to `''`, is trimmed, and accepts at most 5,000 characters. Upload and edit handlers accept multipart `description`. Omission on upload means empty; omission on edit preserves existing text; an explicit empty string clears it. Non-string/oversized values return `400 INVALID_SCHEMATIC_DESCRIPTION` before external upload work. Existing studio permissions, tag validation, content hashes, transaction handling, and edit-version checks still apply. Collection uploads reuse the same handler. Existing read endpoints include the field through their normal schematic projections.

No new description form or AI integration is included. Future generation should use the same write path and allow manual correction. Future subcollection organization can use name, managed tags, and description within a selected collection while preserving schematic IDs, files, and unrelated memberships.

## Existing records

Schema defaults alone do not persist a field on existing MongoDB records. Run the explicit backfill after updating all API writers:

```sh
npm run migrate:descriptions -- --dry-run
# Take a private backup and review invalid/pending counts first.
npm run migrate:descriptions -- --apply
npm run migrate:descriptions -- --dry-run
```

The script defaults to dry-run and disables automatic index/collection creation. Apply rejects invalid existing descriptions and only sets `description: ''` where the field is absent. It preserves existing text and all other fields, including timestamps, `__v`, files, IDs, tags, and memberships. It is idempotent; the write predicate also preserves a description entered after the audit. Each document update is atomic; no multi-document transaction is required for this independent additive backfill.

Configured DB: the initial backfill populated 31 schematics. A private BSON backup and fingerprints verified all non-description fields unchanged and all collection records unchanged. Backups remain outside the repositories; do not put their contents or DB credentials in documentation. Other deployments need their own backup, audit, and backfill. Never remove/recreate schematics to add metadata.

## Verification

Four isolated DB tests cover validation/defaults, dry-run and additive/idempotent behavior, concurrent text entry, and invalid-data refusal. Two additional hash/API integration tests cover description upload/edit preservation/clearing and rejection before external replacement work.

```sh
DESCRIPTION_TEST_DB='mongodb://127.0.0.1:27029/schematic_description_test?replicaSet=phase2Test' npm run test:descriptions
HASH_TEST_DB='mongodb://127.0.0.1:27029/schematic_hash_test?replicaSet=phase2Test' npm run test:hash
```

Use guarded isolated databases only; these fixtures delete test data. External services are mocked.
