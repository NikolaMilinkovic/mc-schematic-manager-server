# Phase 2: Library structure

Date: 2026-12-03. Scope: overhaul Phase 2, across both repositories.

## Current status — Complete, 2026-12-03

User resumed after the style audit. Backend and frontend implementation, [adversarial implementation review](library-structure-adversarial-review.md), and verification are complete. The local API is updated and authenticated read checks passed for all 3 studios. No hierarchy migration or live asset/collection data writes were needed; remote hosting was not deployed. See the [runbook](../collection-hierarchy.md) and frontend [style reference](../../../mc-schematic-manager-rework/docs/STYLE_REFERENCE.md).

Verification: 77 backend checks, 50 frontend tests, production build, scoped lint with unchanged existing debt, and mocked desktop/mobile browser flows. The read-only configured DB preflight found 10 valid root collections across 3 studios and confirmed transactions.

## Historical paused checkpoint — 2026-12-03

User initially paused implementation to establish the website style reference first, then explicitly resumed later the same day. The snapshot below records that earlier stopping point; the current completion status above supersedes its remaining-work notes. Continue to read the frontend [style reference](../../../mc-schematic-manager-rework/docs/STYLE_REFERENCE.md) before further UI work.

Partial backend implementation is present, uncommitted and **unverified**:

- `models/collection.js`: optional `parent_id` and `hierarchy_version` fields.
- `models/user.js`: `collection_tree_revision` field for transaction serialization.
- `utils/collectionHierarchy.js`: graph/placement/input validation, scoped snapshot, shared owner revision lock, depth limit.
- `routers/collections_router.js` and `app.js`: tree-read and versioned parent-move endpoints, registered after authentication.
- `routes/api/collection/createCollection.js`: optional parent selection and transactional graph validation.
- `routes/api/collection/removeCollection.js`: transactional child protection and owner-reference removal.

No Phase 2 frontend implementation or tests have been written. No Phase 2 DB migration, data writes, deployment, or API restart was performed. Existing Phase 1 and unrelated changes remain in both working trees. A temporary source baseline from before Phase 2 is at `/tmp/phase2-baseline` (local convenience only; not a durable backup).

Resume by reviewing these partial changes against the plan and style reference, adding focused graph/API tests on an isolated replica set, and resolving any review findings before building the workspace. Then implement frontend tree state, routes, sidebar, breadcrumbs, child creation/moves, and scoped location restoration. Run the verification below before marking Phase 2 complete. The adversarial checklist below is a design review; the partial code has not had its implementation review yet.

## Data and API

- Add optional `Collection.parent_id` and `hierarchy_version`. Missing/null parent means library root; missing version means zero. Retain owner `collections` references as the authority for studio ownership. No file, tag, membership, or ID migration.
- Collections have one parent; schematics retain many-to-many membership. A collection view shows direct children and directly assigned schematics, not a recursive union.
- Authenticated studio members can read the complete lightweight collection tree. Reuse `add_collection`, `edit_collection`, and `remove_collection` permissions for creation, moving, and deletion.
- Add `GET /collections/tree` (all owned nodes, parent/version/name only, studio scope) and `PATCH /collections/:id/parent` (explicit parent or null, expected hierarchy version).
- Accept optional `parent_id` during existing collection creation. Metadata updates cannot alter parent/version. Missing parent on older clients creates at root.
- Serialize create/move/delete by updating a revision on the studio owner inside the existing transaction helper. Read current ownership and graph inside that transaction. Validate parents, cycles, and maximum 64 collection levels. Expected version rejects stale moves. Transactions roll back every failed validation/write.
- Reject deleting a collection with child collections (409), including concurrent creation/moving. Leaf deletion preserves schematic records and other memberships. Keep shared confirmation and show rejection inline.
- Legacy data reads as roots without backfill. Deploy backend before frontend; stop old API writers before enabling nesting, since old delete handlers do not enforce child protection. No production data mutation or service restart during implementation/testing.

## Workspace and navigation

- Canonical routes: `/library` and `/library/collections/:id`. `/` restores a validated last collection. Old `/collections` and `/collections/:id` links redirect with replacement.
- One Library navbar destination. Persistent collapsible folder navigation on desktop; accessible folder drawer on small screens. Links support native browser history.
- Preserve existing collection name/tag lookup through a fixed search field and paginated summary results in the folder rail; keep full hierarchy navigation when search is cleared.
- Reuse existing schematic browser, filters, rows/cards, uploads, preview, editing, collection metadata editor, membership picker, and shared deletion confirmation. Keep existing dark tokens; do not redesign asset cards.
- Library root shows root collections plus the full schematic library. Collection views show direct subcollections plus existing schematic content. Add child creation and explicit move-to-parent/root controls; no drag/drop in this phase.
- Breadcrumbs follow validated parents. Ancestors of the selected folder stay visible. Duplicate folder names remain allowed.
- Store last collection per authenticated actor and returned studio ID. Validate after tree load before restoring. Deleted/inaccessible IDs fall back to root with feedback. Fetch failures offer retry and do not erase preferences. Account changes discard tree responses and remount workspace state.

## Verification

- Pure graph tests: legacy roots, missing/foreign parents, self/descendant cycles, depth, input validation.
- Isolated replica-set API tests: ownership/permission checks, full tree beyond pagination, root/nested creation, move CAS, rollback, leaf/parent deletion, concurrent opposing moves and create/delete races, preserved schematic memberships.
- Frontend helper/store tests: hierarchy traversal, remembered scope and unavailable selection, stale requests/account changes. Existing tag/membership/summary/preview regressions and production build.
- Mocked browser tests: old links, breadcrumbs/sidebar, direct URLs, back/forward, reload/restore, deleted IDs, failed reads, create/move/delete feedback, mobile navigation/overflow, existing asset actions.

## Adversarial review before integration

- **Snapshot write skew:** reading ancestors alone permits concurrent opposing moves. Required fix: every structural mutation writes the same owner revision first inside the transaction, then rereads ownership/graph.
- **Orphans on delete:** query-then-delete without a shared transaction races child creation. Required fix: shared serialization for create/move/delete; reject parents, never cascade.
- **Foreign IDs:** parent existence alone is insufficient. Required fix: both target and parent must exist in the current owner's authoritative references; do not expose foreign node names.
- **Old writers:** schema defaults cannot protect old delete code. Deployment must replace all API writers before nesting is used. Existing root data needs no migration.
- **Stale intent:** moving from an outdated tree can overwrite a newer move. Require hierarchy version; keep dialog/draft and refresh on conflict.
- **Truncated sidebar:** paginated summaries cannot build a tree. Dedicated metadata-only endpoint must return every owned collection, without files/membership arrays.
- **History/restore loops:** restoring on every root navigation defeats breadcrumbs/back. Restore only on `/`; `/library` is explicit root. Only successful, validated tree reads may update remembered location.
- **Cross-account leakage:** response ordering alone does not cover logout/login ABA. Track an account generation, clear tree on auth changes, and key workspace by actor generation.
- **Layout regression:** nested existing pages have viewport heights and sidebars. Embedded variants must use available height and move metadata/filter panels into existing drawers. Verify actual desktop/mobile scrolling.

Review disposition: safeguards above were implemented and verified; see the linked implementation review for actual findings and fixes.
