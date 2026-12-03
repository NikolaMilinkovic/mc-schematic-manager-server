# Collection membership updates

Collection management now sends only additions/removals. Members on other pages or hidden by search remain untouched. No DB migration is needed.

Restart the backend with the new code, then reload the frontend. Deploy backend first: older tabs attempting a full replacement receive a reload error. Keep this safe backend if rolling back the frontend; never re-enable the replacement route.

## API

- `GET /schematics?membershipCollectionId=COLLECTION_ID&page=1`: existing paginated schematic list, with `isInCollection` on each row. It requires collection ownership and the acting user's collection edit permission. The full member list stays on the server.
- `POST /add-schematics-to-collection/:id`: JSON with both `addedSchematicIds` and `removedSchematicIds` arrays. At most 500 supplied IDs combined. The operation is atomic within the collection document; unrelated concurrent changes survive. Opposite operations on the same ID follow DB commit order.
- `schematicIds` replacement payloads, malformed IDs, overlaps, and oversized deltas return 400. Unowned collections or missing edit permission return 403; missing collections return 404.
- Missing/foreign additions return 409 with `COLLECTION_ADDITIONS_UNAVAILABLE` and `invalidAddedSchematicIds`. Nothing is written; the UI discards just those invalid pending additions, keeps valid edits, and lets the user save again.
- Empty deltas succeed without changing membership or timestamps. Removals of already absent/deleted members are harmless.
- The existing `/remove-schematic-from-collection/:id` route uses the same ownership/permission guard and still accepts its multipart body.

## Manual checks

1. Open a collection with more than 100 members. Visit picker pages and search; existing members remain checked.
2. Remove one member, add another on a different page, and return to the first page. Both edits remain pending.
3. Save. Only those two IDs change. Reopen to check the saved result.
4. Undo a toggle or cancel. No unintended changes are sent.
5. If a pending addition was deleted elsewhere, save removes it from the draft and preserves the remaining edits for retry.
6. At 500 pending changes, undo remains available. A failed save keeps the draft; a failed refresh after successful save clearly says the save succeeded. The store refreshes summaries and any still-active affected detail, even if the picker unmounts during a save; unrelated detail loads stay active.

## Automated checks

Frontend pure draft tests:

```bash
npm run test:membership
```

Backend tests against an isolated local MongoDB (the named test DB is erased between cases):

```bash
MEMBERSHIP_TEST_DB=mongodb://127.0.0.1:27127/collection_membership_test npm run test:membership
HASH_TEST_DB=mongodb://127.0.0.1:27127/schematic_hash_test npm run test:hash
```

Never use the application DB for tests. Without the respective test URI, DB cases are skipped. Real MongoDB tests cover the 250→251/249 regression, concurrency, membership flags, invalid additions, legacy route permissions, and deleted collections. Frontend browser verification uses synthetic data and mocked API responses.

Global file deletion racing after addition validation remains a known existing limit. This change does not redesign collection storage or add live collaboration.
