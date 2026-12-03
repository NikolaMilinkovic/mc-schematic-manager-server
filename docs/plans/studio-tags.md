# Studio tag implementation plan

Replace free-text schematic and collection tags with a managed, studio-owned vocabulary. Owners create, rename, and delete tags on a dedicated page; existing asset assignments survive the transition. Implement the data model, migration, API, and existing data-entry integration before the wider library overhaul.

Status: implemented in both repositories and migrated on the configured database on 2026-12-02. After the user confirmed all writers were stopped, 70 Tag records were created and all 31 schematics and 10 collections linked. A fresh private backup and isolated rehearsal preceded cutover; all 50 original records were verified unchanged afterward. Authenticated read API smoke checks passed for all three studios. See the [runbook](../studio-tags.md) and [adversarial review](studio-tags-adversarial-review.md).

## Scope and implementation decisions

- Use one flat tag vocabulary per studio for schematics and collections. Collections currently have free-text tags too; leaving them unchanged would retain an implicit tag-creation path.
- Owners manage the vocabulary. Authenticated studio members can list/select tags through workflows they already have permission to use. Reuse the existing owner role; add no tag permission system.
- Rename changes a tag's display name, never its ID or assignments. Do not add merging, aliases, colors, descriptions, tag groups, or bulk retagging.
- Confirmed by the user: delete only unused tags. Return a clear conflict if any schematic or collection references the tag. Do not silently detach assignments or cascade-delete assets.
- Migrate existing schematic tags, collection tags, and the owner's legacy `collection_tags` vocabulary. Preserve all original string fields during this rollout.
- New studios receive the overhaul's starter vocabulary. Existing studios keep their migrated vocabulary; do not silently add defaults to every existing studio or recreate tags that owners deliberately delete.
- Keep the existing requirement of at least one tag on schematic upload/edit. Collection tags can be empty, matching collection creation's existing behavior and allowing an unused collection tag to be removed.
- AI integration, frequently used tag suggestions, and smart collections remain later work. Their future contracts must use these stable IDs.
- When smart-collection rules ship, their tag references must also block deletion. Do not add placeholder rule storage to the current tag phase.

These decisions define the delivered tag phase. The request added renaming and a one-time data migration to the original overhaul scope. Owners manage tags using the existing owner role; no separate tag permission system was introduced.

## Read only database preflight

Inspection of the configured `DATABASE_URL` on 2026-12-02 found 3 owner records, 3 studios, 31 schematics, 10 collections, and no existing Tag documents or asset `tag_ids` fields. Per-studio normalized vocabulary sizes were 52, 3, and 15, giving 70 studio-owned Tag records to create. Ten of those tags appeared on collections but not schematics; a schematic-only migration would miss them. No unused owner-only tags were found.

The scan found no missing/ambiguous ownership, orphan collections, dangling owner collection references, invalid/blank labels, control characters, names exceeding 80 characters, or arrays exceeding 100 tags. Six case-equivalent groups exist: `Misc`/`misc`, `Tree`/`tree`, `Decoration`/`decoration`, `Snow`/`snow`, `Dragon`/`dragon`, and `Head`/`head`. Use the existing capitalized spelling for each of these six groups in the proposed mapping; preserve original arrays. This matches the existing case-insensitive tag identity/filter behavior without merging distinct words.

The database reported replica-set topology and logical sessions. A read-only snapshot transaction completed successfully, confirming transaction support for this configured database. No database records were modified; binary files, credentials, and hostnames were not included in reports. This is an initial preflight, not the formal migration rehearsal: rerun the audited mapping and invariants against the actual deployment target immediately before cutover, because records/configuration can change.

## Original integration surface

Before this phase there was no `Tag` model. `models/schematic.js` and `models/collection.js` stored tag strings, and collection updates overwrote the owner's `collection_tags` list. `GET /schematics/tags` derived names only from used schematic tags. The implementation retains those stored strings as snapshots and makes `tag_ids` authoritative; vocabulary reads now include unused Tag records.

Server writes flow through schematic upload/update controllers, the mounted legacy collection upload route that delegates to the upload controller, and collection create/update routes. Listing and searching schematics, collection summaries, collection detail member searches, and schematic detail reads all expose or query tag strings. Several older files under `routes/api/` are not mounted; distinguish those from active routes rather than refactoring every similarly named file.

Frontend consumers include standalone upload, `CreateSchematicModal`, `EditSchematic`, collection create/edit, `BrowseFilters`, schematic/collection stores, membership-picker labels, and collection cards/rows. Their name/CSV contracts were replaced with ID-based selection and JSON assignment arrays, while visible labels remain resolved names.

Both repositories contain unrelated uncommitted work. Preserve it throughout implementation.

## Data model

Add `models/tag.js` with:

| Field | Purpose |
| --- | --- |
| `_id` | Stable MongoDB ObjectId used by assignments. |
| `studio_id` | Required `Studio` reference and authorization boundary. |
| `name` | Trimmed display name. |
| `normalized_name` | `name.trim().toLowerCase()` for uniqueness; server-derived. |
| `created_at`, `updated_at` | Tag timestamps. |
| `__v` | Version used to reject stale rename/delete requests. |
| `reference_revision` | Internal counter changed by reference-writing transactions to serialize assignment against deletion. |

Use a named unique index on `{ studio_id: 1, normalized_name: 1 }`; identical names in different studios are valid. Disable automatic index creation for this model and create/verify the index explicitly. New/renamed names must be nonempty strings, at most 80 characters, without control characters. Preserve punctuation, accents, and internal spacing. Do not introduce slugification or semantic normalization. Audit existing names against these limits before migration; never truncate an existing label to fit.

Add `tag_ids: ObjectId[]` references to both schematics and collections, with named `{ tag_ids: 1 }` indexes supporting membership queries and deletion checks. Migration must preserve existing asset IDs, file bytes, content hashes, collection membership, and asset timestamps. Do not redesign collection ownership: derive it from the owning `User.collections` list and resolve that owner's `Studio`.

After cutover, `tag_ids` is authoritative. Old stored `tags`/`collection_tags` are migration snapshots, never an alternative live source. Responses retain `tags: string[]` as names resolved from current `Tag` records, and add `tag_ids: string[]` for editing/filtering. Resolve names in batches per page/studio, with no per-asset tag query and no shared mutable cross-studio cache. Apply this projection to every response, including collection summaries and schematic detail; never spread the stored legacy `tags` over the resolved field afterward. Missing/foreign references are integrity errors, not a reason to silently omit labels or use old strings.

## Backend API and validation

Mount `/tags` after existing authentication middleware. Resolve the studio server-side; never accept a client-supplied studio boundary.

| Endpoint | Behavior |
| --- | --- |
| `GET /tags` | Current studio's vocabulary, sorted by display name, including unused tags; return IDs, names, versions, and `canManage`. |
| `POST /tags` | Owner creates `{ name }`; return 201 and the created tag. |
| `PATCH /tags/:id` | Owner renames using `{ name, version }`; return the updated tag/version. |
| `DELETE /tags/:id` | Owner deletes an unused tag using `{ version }`; return 204 on confirmed success. |

Use 400 for malformed input, 401/403 for auth failures, 404 for unavailable tags, and distinct 409 codes for duplicate names, stale versions, and in-use tags. Duplicate-key handling must cover concurrent create/rename attempts. Do not reveal another studio's tag details. Return only the same tag version for an unchanged-name no-op.

Create a reusable tag-ID parser/validator and a batched response resolver. Assignment input is a JSON array of IDs; multipart forms encode it in a `tag_ids` field. Reject malformed JSON, non-array values, invalid IDs, unknown/deleted tags, foreign-studio IDs, and oversized lists before FAWE/image work. Deduplicate IDs; use an explicit 100-tag-per-asset limit for new requests, with migration audit reporting existing larger arrays rather than silently trimming them.

Update every active schematic/collection create and edit path to use this validator. No upload or edit route may create tags implicitly. Reject old name-based writes and mixed old/new tag payloads with `409 TAG_PAYLOAD_OUTDATED` and a reload message, rather than interpreting stale names after a rename. Keep `GET /schematics/tags` as a temporary read-only compatibility projection of the vocabulary in its old response shape.

Replace the old `body('tags').notEmpty()` checks in `middleware/schematicUpload.js`, the schematic PATCH router, and collection update validation before the controllers run. Never apply `.escape()` to JSON tag-ID arrays. Validate collection `tag_ids: []` consistently in backend and frontend; update `validateCollectionForm.ts` and `buildCollectionUpdateFormData.ts` as well as the visible selectors. Verify the mounted legacy upload alias accepts the new contract and releases its upload slot on validation failure.

If a selected tag becomes unavailable, return `409 TAG_SELECTION_UNAVAILABLE` with only the unavailable submitted IDs. This applies both to early validation and to final validation after external processing. The UI retains the draft and asks the user to resolve those selections; never silently remove them or expose foreign tag metadata.

Preserve existing unrelated edit permissions and collection-ownership checks. Enforce authorization server-side on the new CRUD routes and changed tag-assignment paths; UI visibility is not authorization. Do not invent a new schematic-upload permission absent from the existing model.

## Assignment and deletion concurrency

Use short database transactions for committing tag references and deleting tags. The configured database passed a read-only transaction probe; confirm any separately configured deployment/test database too. Standalone MongoDB cannot provide this transaction design's guarantees. Do not silently replace transactions with a process-local lock or change deployment infrastructure.

For any schematic/collection write that sets `tag_ids`, validate early for useful errors, then validate again inside the final transaction. In deterministic ID order, update each selected tag's `reference_revision` using a studio-scoped query and the same session; require every selected tag to match. Commit those tag updates and the asset reference write together.

Deletion acquires the same tag document with a real write, checks its requested version, checks both schematic and collection references by the globally unique tag ID in the transaction, and deletes only if unused. Check for references even in malformed/foreign ownership data; report only an in-use/integrity conflict, never another studio's record details. Assignment and deletion therefore contend on the same tag document. A snapshot read followed by an unrelated asset write is insufficient to prevent an orphan reference.

Counter updates must not change the tag's user-edit version or `updated_at`; attaching an existing tag is not a vocabulary edit. Actual display-name changes increment `__v`, including case-only renames; submitting the exact current trimmed name is a no-op. Bound transaction retry time and distinguish final conflict/failure from uncertain commit results.

Keep FAWE, S3, Cloudinary, image compression, and password hashing outside transaction callbacks. Transaction callbacks may retry; do not repeat external effects inside them. Run session operations sequentially and pass the session explicitly. Keep existing schematic version/conflict behavior, successful-save membership warnings, upload concurrency limits, and image cleanup rules. Unknown transaction commit outcomes must retain newly uploaded images and report uncertainty, not perform destructive cleanup.

Collection creation must commit the tag-reference writes, new collection, and owner's `$addToSet` collection link in one transaction. The current separate collection save and owner save can leave an orphan that holds tag references but is inaccessible from the app. Require an existing owner and `add_collection` permission before external work. Stop writing `User.collection_tags` from collection create/update; it becomes a frozen migration snapshot.

For schematic edits, retain the originally observed asset version through transaction retries rather than reloading and silently rebasing a stale edit. Abort the entire transaction on a version conflict. Treat an asset as committed only after the awaited transaction helper reports a confirmed commit, never when its callback returns or sets a local flag. Run membership links and old-image cleanup only afterward. A confirmed abort may clean up the new image; an uncertain commit must preserve it. Apply the same commit-outcome distinction to collection image handling.

## Migration and cutover

Implement a standalone `scripts/studio-tags.js` with `audit`, `backfill`, `verify`, and `finalize` modes, following the existing hash-migration tooling conventions. Do not import `app.js`, start external services, or run data migration on application startup.

1. **Read-only audit.** Scan all schematics, all collection documents, owner collection references, existing Tag records, and owner `collection_tags`. Resolve schematic ownership through `studio_id` and collection ownership through the owners' reference lists; a collection with zero owners must not disappear from the audit. Report per-studio vocabulary, case/whitespace variants, existing assignment totals, invalid labels, invalid/missing studios, ambiguous/shared collection ownership, dangling owner references, and conflicting partial `tag_ids`. Avoid reading binary `file` fields. Real counts and collision mappings come from this audit, not assumptions in this plan.
2. **Mapping.** Group labels using the existing trim/lowercase equivalence. Choose the lexicographically smallest existing trimmed spelling using JavaScript's default code-unit ordering, and report the complete mapping before applying it; this selects the capitalized spellings for the six currently observed groups. Do not merge plurals, synonyms, punctuation variants, accents, or distinct spellings. Blank labels produce no tag and remain preserved in the original array; malformed values and validation-limit violations block finalization until resolved explicitly.
3. **Maintenance window.** Back up the affected data, stop every API instance and other writer, drain requests, then require an explicit `--offline` acknowledgement for backfill/finalize. This includes GET handlers that can write FAWE refresh metadata.
4. **Backfill.** Refuse backfill after this migration has been finalized; original strings become historical snapshots once live ID writes/renames start. For an unfinalized migration, invalidate readiness before any write, explicitly establish the vocabulary's unique index, then upsert each studio/name mapping without changing previously assigned tag IDs on reruns. Populate `tag_ids` on every schematic and owned collection, including empty arrays where no valid labels exist. Keep original string fields intact. Use bounded cursors/batches and resumable idempotent writes; do not load full schematic documents or the whole database into memory. Block unresolved ownership instead of guessing a studio or copying tags across studios.
5. **Verify.** Before cutover, independently recompute expected assignments from legacy labels. Every meaningful label must resolve to exactly one expected same-studio tag ID; no unknown or foreign IDs, missing arrays, duplicate references, or lost assignments. Verify named indexes and unchanged asset counts/IDs, stored content hashes, memberships, and timestamps; isolated fixture tests additionally compare binary bytes. Detect partial or conflicting prior migrations rather than overwriting later assignments. After finalization, verification checks live ID/reference invariants instead of comparing current names/assignments against historical strings. Finalize is idempotent and never restarts backfill.
6. **Finalize.** Set a versioned tag-migration readiness marker only after verification passes. New API startup checks marker/index readiness alongside the existing hash readiness check, and refuses normal serving if the cutover is incomplete. Provision collections/indexes before runtime transactions.
7. **Deploy together.** Start the new API and frontend, verify vocabulary management, existing asset labels/search, upload/edit, and collection flows, then reopen traffic. Old tabs must receive an explicit reload response when saving old payloads.

Before traffic reopens, rollback can restart the old code because original arrays remain untouched. After ID-based writes or renames begin, restarting old code would lose the meaning of newer assignments: keep an ID-aware API or perform a separately verified reverse conversion during maintenance. Do not advertise the preserved snapshots as a complete post-cutover rollback.

No live migration runs merely because this plan exists. Review the audit's actual mapping and blockers before applying production changes.

## CRUD page and data entry integration

Add `/settings/tags`, reachable from desktop and mobile user menus. Use existing Mantine components and application styling. Owners get a searchable list, create form, inline/dialog rename, and confirmed delete. Loading, empty, duplicate, stale-edit, in-use, and save-failure states must preserve the user's input. Members receive read-only vocabulary access; hide owner actions and enforce the same restriction on direct API requests.

Add a studio-scoped Zustand tag store with vocabulary loading, request invalidation, and CRUD refresh. Reset on logout/account change, reject late responses from a previous account, and avoid persisting vocabulary globally in localStorage. Refresh on opening a picker/page so another user's edits become visible. A failed vocabulary request must not clear selected IDs or a partially completed upload.

Replace free-text tag entry with searchable ID-valued `MultiSelect` controls in standalone upload, modal upload, schematic edit, collection create, and collection edit. Add no automatic creation on Enter. Labels come from the tag store; selection remains stable through renames. Show a path to tag management for owners when vocabulary is empty; members receive a useful explanation. If a selected tag disappears, keep the rest of the form and identify the invalid selection instead of silently dropping it.

Update `BrowseFilters` and schematic-store query serialization to filter by `tag_ids`. Preserve current OR semantics within selected tags and existing combination with search/collection filters. Temporarily accept the old `tags` name-filter query by resolving names against the vocabulary. If none of the requested names resolve, return no matches; if some resolve, match any of those known tags. Never drop a nonempty tag predicate and return an unfiltered library. Reject mixed old/new filter parameters and malformed ID queries. Resolve free-text tag-name search to same-studio tag IDs, then query asset references; queries after a rename must use the current names. Escape literal search text before building regexes. Update collection list search, collection detail member search, and membership-picker reads too. Keep counts/pagination correct and scope member schematics to the current studio.

Keep existing string-label renderers where the API compatibility projection suffices. Ensure `EditSchematic`'s optimistic payload and both store types carry IDs plus resolved labels; do not put IDs into visible tag chips. Existing editing builds its optimistic labels from form state; after cutover use authoritative save-response labels/IDs or refetch the asset, so a concurrent rename is not overwritten in memory by stale names. Report a successful save followed by failed refresh as saved-but-refresh-failed. On rename/delete, invalidate relevant tag data and refresh open asset views/search results in the current client. Other sessions receive changes on their next fetch or picker/page open; realtime broadcasts are outside this phase.

Seed starter tags on successful new-studio registration through the same normalization/index rules. Account, studio, and starter-tag persistence must succeed together or roll back together; do not leave an apparently registered studio with failed initialization. Keep this change limited to tag initialization.

## Implementation sequence

1. Start with the confirmed in-use deletion block, owner-only vocabulary management, and verified configured-DB transaction support. No unresolved product or data-model decision blocks coding.
2. Implement tag schema, validation/resolution helpers, indexes, migration tooling, and isolated database fixtures.
3. Implement scoped CRUD and transaction-safe assignment/deletion, then wire all active reads, writes, search paths, and starter seeding.
4. Implement the management page, shared ID-valued selector/store, and existing upload/edit/filter integrations.
5. Run focused tests and cross-repository regression checks; perform migration rehearsal and adversarial implementation review. Fix findings before integration is considered ready.
6. Produce the concrete audit/report, migration runbook, and rollback instructions; apply to the intended live database and deploy only through the reviewed cutover.

## Verification and acceptance

- **CRUD/auth:** owner versus member, unauthenticated requests, foreign IDs, malformed IDs/names, no-op rename, stale versions, same-name cross-studio tags, concurrent duplicate creates/renames, and deletion conflicts from both schematics and collections.
- **Real DB concurrency:** race assignment against deletion from separate API processes; one wins safely, with no dangling references. Include collection create/edit and the legacy mounted upload route. Cover transient retries and unknown commit outcomes without repeating external effects or deleting committed images.
- **Transaction integration:** fail after callback completion but before confirmed commit, retry after a concurrent schematic edit, delete an unassigned tag during FAWE/image work, and fail owner-linking during collection creation. Verify no false success, silently rebased edit, repeated external effect, inaccessible new collection, or premature image cleanup.
- **Migration:** representative schematic/collection-only/unused legacy tags, case variants, punctuation/non-ASCII, blank/invalid/oversized data, missing/ambiguous ownership, orphan collections, interrupted reruns, conflicting partial state, attempted backfill after live rename/reassignment, unchanged originals, and readiness/index failures. Rehearse on an isolated copy and compare pre/post invariants.
- **Search/read:** rename updates displays and both exact tag filters and free-text search; legacy unknown-only filters return no matches, while mixed known/unknown names preserve OR semantics; regex punctuation is literal; OR/count/pagination behavior survives; collection summaries and membership pickers remain compact and studio-scoped. Avoid binary reads and N+1 tag queries in migration and list resolution.
- **Forms/page:** every upload/edit/create path uses IDs; route middleware accepts the new payload and rejects legacy/mixed payloads; clearing the last collection tag works in frontend and backend; no implicit creation; create unused tag then select it immediately; cancellation/save failure keeps drafts; deletion while editing identifies the unavailable tag; concurrent rename cannot restore stale optimistic labels; account switches reject stale vocabulary responses; read-only members cannot mutate via direct requests.
- **Registration:** seed defaults once for new studios, roll back failed initialization, and never repopulate a deliberately emptied existing vocabulary.
- **Checks:** frontend build/lint and existing preview/membership/summary suites; backend existing hash/membership/summary suites plus new tag/migration tests. Database tests require an explicitly isolated transaction-capable test DB with destructive-test guards. Report skipped/unavailable checks accurately.

Completion means both repositories work together, all valid existing tags are represented and linked, all live tag entry is controlled, and migration is verified for the intended database. Local implementation readiness and live migration completion are separate statuses.

## Implementation verification

Implementation, reviewed migration, and authenticated read checks are complete for the configured database. Backend verification passed 67 checks across tag, hash, membership, and summary suites, including real transactions and independent API processes. Frontend build and 40 tests passed, along with browser checks for owner CRUD, used-tag rejection, stale-edit recovery, member read-only access, mobile layout, controlled selection, and draft retention through vocabulary failure/rename.

Scoped lint passed for the new tag page/store/selector and HTTP/save helpers. Global frontend lint retains the existing 27 errors and 2 warnings; comparison against the pre-change source found no additional rule violations. No unrelated lint refactor was included. Wider library UX, AI, smart collections, and tag-frequency suggestions remain later phases. Other deployments must run their own reviewed cutover before starting this backend.

## References

- [Existing overhaul scope](../../../mc-schematic-manager-rework/docs/project_overhaul_suggestions.md).
- [Existing hash migration plan](schematic-content-hash.md) and [migration runbook](../schematic-hash-migration.md).
- [MongoDB transaction availability, conflicts, and stale reads](https://www.mongodb.com/docs/manual/core/transactions-production-consideration/).
- [Mongoose 8 transactions, retries, and session rules](https://mongoosejs.com/docs/8.x/docs/transactions.html).
