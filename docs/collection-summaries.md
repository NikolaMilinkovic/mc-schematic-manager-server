# Collection summaries

Collection lists return metadata and `schematicCount`, without membership arrays. Collection details return the same metadata plus one page of schematic documents. The existing design is unchanged.

- `GET /get-collections`: `{ collections, totalCount, page, pageSize }`. Each summary contains only `_id`, `name`, `tags`, `image`, optional `blur_hash`, and `schematicCount`. MongoDB projects summaries before sending results to Node. Lists sort by `_id` and return at most 100 collections.
- `GET /get-collection/:id`: `{ collection, totalCount, page, pageSize }`. `collection.schematicCount` counts all stored references; `totalCount` counts matching schematic documents after search. Detail pages sort by `_id` and contain at most 100 documents. Authenticated owners and their studio users can read owned collections, including users without collection editing permission. Foreign IDs return 403; malformed IDs return 400.
- Collection creation returns a summary with count zero.

Counts are computed on read, not stored. Missing/null membership arrays behave as empty arrays. Duplicate and dangling references count toward the overall total but may not correspond to returned schematic documents. No data cleanup or migration is required.

The frontend stores collection summaries separately from the active detail page. Detail loads update matching cached entries only; they cannot insert a collection into an unrelated filtered or paginated list. Missing or invalid counts are load errors. Writes invalidate earlier list requests and reads of the affected detail only, then refresh counts while retaining current searches. Completing a save after navigation never cancels or reopens a different collection. Membership saves refresh in the store even if the picker has unmounted. Failed refreshes preserve known counts and show an error; successful writes remain successful. Repeated removal callbacks refresh counts instead of decrementing them. A failed new page or search clears the previous query’s rows while retaining known metadata and overall count. Errors and Retry remain visible beside the results on compact layouts. A failed list refresh produces a warning even if the detail refresh succeeds.

## Collection write access

`POST /update-collection/:id` and `POST /remove-collection/:id` validate studio ownership and the acting user's `edit_collection` or `remove_collection` permission before any write or image operation. Read-only studio users retain detail/list access. Metadata updates wait for DB writes before returning success and preserve membership. Image replacement retains the old image until the replacement is saved; image cleanup errors do not turn a committed write into failure.

## Verification

Backend, with an isolated local MongoDB instance:

```sh
SUMMARY_TEST_DB=mongodb://127.0.0.1:27127/collection_summary_test npm run test:summaries
MEMBERSHIP_TEST_DB=mongodb://127.0.0.1:27127/collection_membership_test npm run test:membership
HASH_TEST_DB=mongodb://127.0.0.1:27127/schematic_hash_test npm run test:hash
```

Frontend:

```sh
npm run test:summaries
npm run test:membership
npm run build
```

The summary payload fixture contains 100 collections with minimal metadata. Increasing each collection from 1 to 10,000 references increases its JSON response from 8,958 to 9,358 bytes: 400 bytes from count digits, without serialized membership IDs. This measures response size, not live DB latency.

Validated: 16 backend summary/write tests, 16 frontend store tests, 12 backend membership tests, 4 frontend membership tests, and 22 hash tests pass (70 total). The frontend build and store lint pass. Mocked browser checks pass for overall counts, filtered pagination, post-write search retention, failed-refresh retention, collection card/row views, and compact-layout errors/retries. `CollectionDetails.tsx` still has its two pre-existing `react-hooks/set-state-in-effect` lint errors.

## Rollout

Restart the backend, then reload the frontend. Deploy the backend before the frontend, since the new frontend requires `schematicCount`. Production data remains unchanged. MongoDB still reads membership arrays to calculate counts; this change does not address search/index tuning, deep pagination, or auth ownership-array growth.
