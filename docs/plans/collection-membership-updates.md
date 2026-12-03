# Collection membership update implementation plan

Prevent the collection manager from removing members that are off-page or hidden by search. Keep the current design. Revised after adversarial review and implemented locally. See [usage and verification](../collection-membership.md). No production data changes were made.

## Decisions

- Save only explicit additions and removals. Never send a replacement membership list.
- Show correct membership for each picker row, including rows outside the collection’s current page.
- Preserve edits across picker pages and search results. Cancel discards the draft.
- Different-ID changes from different users merge. For the same ID, the last committed operation wins.
- No DB migration, collection schema redesign, transactions, or automatic duplicate cleanup. Existing membership arrays remain.

## Backend

1. Extend `GET /schematics` with optional `membershipCollectionId`, used only by the collection picker. Resolve the studio and collection owner, verify collection ownership and the acting user’s `collection.edit_collection` permission, and return `isInCollection` on each paginated row. Read the target collection’s ID array server-side with an ID-only projection; return only membership flags for the current page. Ordinary browsing keeps its existing response.

2. Change `POST /add-schematics-to-collection/:id` to require `addedSchematicIds` and `removedSchematicIds` arrays. Reject the old `schematicIds` payload with a clear reload message; never reinterpret it as a delta. Validate collection ID, ownership, acting-user edit permission, and every supplied ID. Normalize/deduplicate IDs, reject overlap, and cap the request at 500 supplied IDs combined. Validate additions exist in this studio before writing. Removals may target already absent/deleted members.

3. Apply both changes in one atomic MongoDB update pipeline: remove requested IDs with `$setDifference`, then add requested IDs with `$setUnion` and update `last_updated`. Convert request IDs explicitly to BSON ObjectIds; do not rely on pipeline casting. Use the DB’s current array, not a previously loaded copy. Do not issue separate remove/add writes or combine conflicting `$pull` and `$addToSet` operators on the same field.

4. Empty deltas return 200 without changing membership or timestamps. Invalid requests change nothing. Missing collection returns 404; an invalid/deleted/foreign addition rejects the whole save with IDs of unavailable additions so the UI can discard just those pending additions. Return only a compact success message and collection ID, not the complete membership array. Repeating a delta is idempotent when no intervening operation changes those IDs.

## Frontend

1. Remove `currentSchematicIds` from `CollectionDetails` and `ManageSchematicsModal`. Extend `fetchSchematicsForSelection` to send the target collection ID and type its membership flags. Rename `replaceCollectionSchematics` to `updateCollectionMembership` and send only the two delta arrays.

2. Keep a baseline membership flag for each row when first encountered in the modal session, plus pending added/removed ID sets. Render checkbox state from the baseline and pending changes. Undoing a toggle removes that pending change. Page changes, search, and parent rerenders must not reset the draft or overwrite baselines for previously seen IDs.

3. Reset draft state only on a fresh open or collection switch. Abort or invalidate old fetches on search/page changes, close, or collection switch so late responses cannot overwrite a new session. Disable row edits and navigation while saving; disable Save with no changes or while rows load. Keep the draft after save failure. At the 500-change cap, block only changes that increase the pending count; always allow undo and cancel. Remove unavailable additions reported by the server from the draft and visible rows, preserving every other pending change.

4. Replace “selected (replacement set)” with “N to add, M to remove” and label the button “Save Changes”. Successful save clears the draft and closes the manager. Refresh collection contents and clamp an emptied page to the last valid page. If refresh fails after a successful save, report “Saved; reload to refresh” rather than suggesting the write failed.

## Files

Frontend: `ManageSchematicsModal.tsx`, `CollectionDetails.tsx`, and `collections_store.ts`. Backend: `getAllSchematics.js` and `routes/api/collection/addSchematicsToCollection.js`, and `removeSchematicFromCollection.js`. Reuse one ownership/permission helper for picker, delta save, and the existing single-remove route. Add focused frontend state/browser checks and isolated MongoDB route tests. Preserve unrelated edits.

## Verification

- Original regression: a collection with 250 members keeps all 250 after opening/canceling or making no changes on any page; adding one yields 251, removing one yields 249, including filtered views.
- Add one and remove one through different pages/searches: exactly those IDs change, and untouched members remain.
- Undo toggles, revisit pages, rerender the parent, close/reopen, switch collections, and deliver stale fetch responses. Pending state stays correct. At 500 changes, undo still works. An unavailable pending addition is discarded without losing valid edits.
- Verify both row clicks and checkbox clicks toggle once. Save errors retain the draft; successful save plus failed refresh reports the correct outcome.
- With real isolated MongoDB: simultaneous disjoint deltas both survive; same-ID operations follow commit order; duplicate adds and absent removals are harmless; IDs remain BSON ObjectIds.
- Reject old payloads, overlaps, malformed IDs, oversized deltas, unauthorized users/collections, and foreign/deleted additions without partial changes.
- Cover empty deltas, a collection deleted before update, and a save that empties the current page. Run frontend build/lint and the existing hash suite.

## Rollout and limits

Deploy backend first, then frontend. Old browser tabs receive a reload error instead of performing destructive replacement. No production data changes are needed for rollout. For rollback, keep the safe backend and disable the manager if necessary; do not restore the old replacement behavior.

This fixes paginated editing, not collection-list payload size or global deletion concurrency. A schematic deleted after addition validation can still race with this save; retain existing global delete cleanup; closing that race is deferred. The picker is a snapshot, not a live collaborative editor.

## References

[MongoDB single-document atomicity](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/) and [update pipelines](https://www.mongodb.com/docs/manual/tutorial/update-documents-with-aggregation-pipeline/).
