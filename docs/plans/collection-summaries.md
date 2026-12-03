# Collection summary implementation plan

Stop collection lists from sending every schematic ID. Return small summaries with an explicit overall count, keep paginated details separate, and preserve the current design. Implemented after adversarial review. See `docs/collection-summaries.md` for API behavior, validation commands, and rollout.

## Decisions

- Add `schematicCount` to collection summaries and detail metadata. Compute it on read; do not store a counter that every writer must maintain.
- Count stored membership references, matching the old array-length meaning. Missing/null membership arrays normalize to `[]` for both counts and detail queries. Historical duplicate or dangling references are not repaired by this change.
- Keep `totalCount` for pagination: matching collections on the list endpoint, matching schematic documents on the detail endpoint. Search must never replace the overall `schematicCount`.
- No DB migration, new index, new count badges on cards/rows, or membership API redesign. The full-replacement HTTP 413 problem is already fixed by issue #2.

## Backend

1. Change `routes/api/collection/getCollections.js` to aggregate summaries inside MongoDB. Match the authorized owner’s collection IDs and existing search filter, sort by `_id`, apply skip/limit, then project only `_id`, `name`, `tags`, `image`, `blur_hash`, and computed `schematicCount`. Use `$size` with `$ifNull` for the count. Do not fetch full membership arrays into Node just to strip them before responding. Ensure ownership IDs are BSON ObjectIds because aggregation does not cast string IDs automatically.

2. Keep the existing `{ collections, totalCount, page, pageSize }` envelope and 100-item cap. `totalCount` still counts matching collections. Preserve owner and studio-user read access; do not reuse the edit-only membership guard for listing. Each response item has no `schematics` field or other unlisted DB fields.

3. Require an authenticated owner or studio user whose owner holds the requested collection before reading details; read-only studio users must still work. Reject malformed IDs and foreign collections. Add `collection.schematicCount` to `getCollection.js`, computed from its full stored ID array before replacing `collection.schematics` with the requested page. Sort detail pages by `_id`. Keep detail `schematics` capped at 100 and keep filtered `totalCount` unchanged. Example: 250 members, search matches 3 → overall count 250, filtered total 3, returned page length 3.

4. Return the same summary shape from successful collection creation, with count zero and no membership array. Use a small shared projection/serialization helper if useful. Keep collection update and membership-write response contracts otherwise unchanged; authoritative detail/list refreshes supply updated summaries.

## Frontend

1. Make the store’s `Collection` type a summary with required `schematicCount` and no membership array. `CollectionDetail` extends that metadata with paginated `schematics`. Make dates optional where existing endpoints omit them. Update response types and callers; do not introduce fallback counts from page length or filtered `totalCount`.

2. Update existing list entries only when details load; never insert an absent detail into a filtered or paginated list. Keep active details separate. Rewrite `toCollectionSummary` to copy only summary fields and the explicit count. List loading must also normalize to that whitelist so paginated documents or unexpected fields cannot leak into the summary cache. Reject missing/invalid counts as a load error rather than silently showing zero. A newly created collection legitimately has count zero.

3. Use overall `activeCollection.schematicCount` for the existing collection-total badge. Continue using `activeCollectionTotalCount` for filtered pagination and page clamping. Cards and rows currently do not display counts; preserve their layout and update their types only as needed.

4. Invalidate list and detail reads started before a successful write so late responses cannot restore stale counts. After successful add/remove/upload/edit operations, refresh affected details and summaries from the server. Retain current list and detail searches during refresh. Preserve issue #2’s draft and failure behavior. Remove counter guesses from the single-item removal path: refresh authoritative totals rather than decrementing a count twice or using the remaining page length. If refresh fails, retain the last-known summary and show a reload warning; never manufacture count zero or report an already successful write as failed.

## Verification

- Real isolated MongoDB: list responses contain only allowed summary fields; ownership and search still work for owners and studio users. Empty, missing, and null membership arrays count as zero.
- Payload regression: compare pages of 100 equal-sized summaries with 1 versus 10,000 references per collection. Response size may grow with count digits, not thousands of serialized IDs. Verify the aggregation projection, not merely JSON cleanup after a full-document fetch.
- Detail regression: a 250-member collection stays at count 250 on page 1, page 3, a 3-match search, and a zero-match search. Filtered totals and page clamping remain correct.
- Store/browser checks: opening or filtering details, returning to the list, editing metadata, and switching card/row views never place page arrays into cached summaries. Creation gives count zero. Missing count fields fail clearly during mixed-version testing.
- Read/cache regressions: foreign detail access is rejected; read-only studio users retain access; null/missing members return empty detail pages; opening B never inserts it into filtered list A; pre-write list/detail replies cannot overwrite post-write counts.

- Add/remove tests: successful refresh updates counts; repeated removal callbacks do not decrement twice; failed refresh retains the last-known summary with a warning. Membership deltas still preserve off-page members.
- Run focused frontend tests, build/lint, and the existing membership/hash regression suites. Use only isolated test DBs; do not modify production data during verification.

## Rollout and limits

Deploy backend first, then frontend; restart the backend and reload the browser. No data migration is required. An old frontend can continue displaying the current card/row design; the new frontend requires the count field. If necessary, roll back the frontend while retaining the summary backend rather than reintroducing large list responses.

This bounds the membership portion of network responses and frontend summary storage. MongoDB still reads stored arrays to calculate counts, and names/tags/images still contribute payload bytes. It does not solve ownership-array/auth growth, search indexing, cursor pagination, or the existing global-deletion race. Counts are request-time snapshots, not live synchronized counters.

## Files and references

Backend: `getCollections.js`, `getCollection.js`, `createCollection.js`, `utils/collectionSummary.js`, and isolated API tests. Frontend: `collections_store.ts`, `CollectionDetails.tsx`, collection card/row types if needed, and summary/cache tests. Card and row markup remains unchanged. Preserve unrelated workspace changes.

[MongoDB array counts](https://www.mongodb.com/docs/manual/reference/operator/aggregation/size/) and [projection rules](https://www.mongodb.com/docs/manual/reference/operator/aggregation/project/).
