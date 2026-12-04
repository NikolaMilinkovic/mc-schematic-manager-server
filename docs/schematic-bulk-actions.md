# Schematic bulk actions

The coordinated backend adds authenticated `POST /schematics/bulk-delete`, `/schematics/bulk-move`, and `/schematics/bulk-download`. Existing membership delta and single-delete routes remain compatible. The frontend card view consumes these endpoints; row controls retain their existing UI.

## Mutation contracts

- Delete: `{ schematicIds: string[] }`, requiring `schematic.remove_schematic`. The complete batch, owner references, and owned collection references commit in one transaction. The single-item delete route uses the same service and retains HTTP 201 on success.
- Move: `{ schematicIds: string[], sourceCollectionId: string, destinationCollectionId: string }`, requiring `collection.edit_collection`. Every selected schematic must still exist in this studio and belong to the source. Source = destination is invalid. Destination additions and source removals commit together; all other memberships remain.
- Add/remove: existing `POST /add-schematics-to-collection/:id` with `addedSchematicIds` and `removedSchematicIds`, requiring collection edit permission. Missing/foreign additions reject the whole delta. Already-absent removals are safe no-ops; they reveal no foreign asset information. Empty deltas remain accepted for compatibility.
- Reject more than 500 raw submitted IDs before deduplication (combined additions/removals for a delta). A 500-item move is one ID list, not a 1,000-entry delta. New bulk routes reject empty lists. ObjectId strings are canonicalized and deduplicated.

Mutation JSON includes `outcome` (`committed`, `rejected`, `unknown`), `succeededIds`, `failed` (`{ id, code }[]`), `unknownIds`, `warnings`, and `message`. Committed batches include every submitted canonical ID as succeeded; rejected batches apply no changes. Unavailable IDs are marked `UNAVAILABLE`, while otherwise valid IDs in that rejected batch are `BATCH_REJECTED`. Foreign and missing assets are indistinguishable. Invalid request shapes can return validation errors without a full ID partition.

An uncertain transaction commit returns HTTP 503 with `BULK_OUTCOME_UNKNOWN` and all requested IDs in `unknownIds`. Network failures can likewise conceal a committed mutation. Do not automatically retry: reload/reconcile and require a fresh user decision. No durable operation ledger or exactly-once execution is provided.

Delete image cleanup runs after confirmed commit, outside transaction callbacks. Cleanup failures return successful deletion with `IMAGE_CLEANUP_FAILED` warnings and server logs. An uncertain commit does not trigger image deletion. There is no durable cleanup queue; inspect logs to repair failures.

## Writer coordination

`utils/libraryGuard.js` increments the existing owner `collection_tree_revision` as the first DB operation of each participating transaction. This serializes writers across API processes. Membership validation and delta writes use the same session and current owner references. Hierarchy create/move/delete retains the same guard.

Coordinated schematic writers include the membership picker, single collection removal, move, single/bulk deletion, upload's asset/owner-link transaction, edit's asset transaction, and post-save collection linking. Post-save linking revalidates asset/collection availability under the guard, retaining existing saved-asset-with-warning behavior. The upload-to-collection alias uses the same upload implementation. Unmounted legacy route modules are not enabled or rewritten.

## Archive delivery

`POST /schematics/bulk-download` accepts `{ schematicIds: string[] }` and requires `schematic.download_schematic`. Preview access through the existing file endpoint is unchanged.

| Config | Default / maximum |
| --- | --- |
| `SCHEMATIC_ARCHIVE_MAX_ITEMS` | 50 |
| `SCHEMATIC_ARCHIVE_MAX_BYTES` | 67,108,864 bytes (64 MiB originals) |
| `SCHEMATIC_ARCHIVE_MAX_ZIP_BYTES` | 68,157,440 bytes (65 MiB archive) |

Positive integer overrides can lower limits. Raising the browser's 65 MiB ceiling requires a coordinated client/server change and renewed memory checks. Limit responses include current values in JSON. ID cap failures return 400, byte caps 413, and archive admission/preparation timeout failures 503.

One archive preparation/transfer is admitted per API process. Preparation and transfer each have a 120-second deadline. The server projects a manifest of IDs, filenames, hashes, and binary lengths without loading every binary, then reads one original at a time and verifies its hash/length. Files changed before capture reject the request. Captured bytes remain valid if a later edit/delete occurs; the result follows the frozen content manifest, not a database-wide snapshot.

The complete uncompressed ZIP is finalized in a private directory under the OS temporary directory before headers are sent. Entry names are flat, sanitized, and deduplicated. Actual input/output byte budgets are enforced. The server sends exact Content-Length and exposes download headers through CORS; the browser bounds received chunks and verifies the final length before triggering one blob download. “Download started” does not claim the browser saved a file.

Completion, cancellation, timeout, and errors remove temporary files and release the archive slot. Startup removes abandoned directories belonging to dead local processes. No persistent download tickets, public token URLs, or job system is introduced.

## Verification and deployment

Use an isolated transaction-capable local MongoDB replica set. Tests drop only the specifically guarded test database; do not supply a production URI.

```sh
BULK_TEST_DB='mongodb://127.0.0.1:27139/schematic_bulk_test?replicaSet=testset' npm run test:bulk
```

The bulk suite covers authorization, atomic failures, cleanup warnings, 500-item moves, 50-file/64 MiB archive limits, original bytes, cancellation/admission, temporary cleanup, and independent-process membership/deletion races. Run existing membership, hash, summary, hierarchy, tag, and description suites against their separately guarded local test databases as well.

Drain old API processes and old in-flight writers, then deploy this backend to every instance before enabling frontend bulk writes. Keep coordinated writers on rollback while bulk deletion is enabled. No migration is required. Check the configured archive deadline/caps against the actual host's request, memory, and temporary-disk limits before deployment; local test results do not establish those hosting limits. No deployment or production mutation was performed.
