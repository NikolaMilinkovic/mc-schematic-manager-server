# Collection hierarchy and library workspace

Implemented: 2026-12-03. Phase 2 of the overhaul. See the [plan](plans/library-structure.md), [implementation review](plans/library-structure-adversarial-review.md), and frontend [style reference](../../mc-schematic-manager-rework/docs/STYLE_REFERENCE.md).

## Data rules

- A collection has one optional `parent_id`. Missing/null means library root. Missing `hierarchy_version` means zero; a successful move increments it.
- Owner `User.collections` remains authoritative for studio ownership. A parent and its child must both belong to that owner. Read access does not require collection edit permission.
- Schematics keep their existing many-to-many collection membership. A collection view shows direct child collections and directly assigned schematics; it is not a recursive union of descendants.
- Self-parenting, ancestor cycles, foreign/missing parents, and more than 64 collection levels are rejected. Moving a collection carries its subtree because child parent IDs stay unchanged.
- A collection with child collections cannot be deleted. Move or remove those children first. Deleting a leaf removes its collection record, owner reference, and cover image; schematic records and their other memberships remain.
- Create/move/delete all increment `User.collection_tree_revision` inside a transaction before reading current ownership and the graph. This serializes structural changes across API instances and prevents snapshot write skew. The existing transaction helper requires replica-set/sharded MongoDB.
- Every sibling group defaults to alphabetical sorting. Optional collection `child_sort_mode` and owner `root_collection_sort_mode` select alphabetical/manual behavior; `sort_order` stores manual positions. Explicit before/after placement changes only the destination group to manual. New/automatically moved collections sort alphabetically or append to manual groups; renames preserve manual positions.
- `User.collection_layout_revision` changes atomically with create/delete/reparent/reorder/reset and metadata renames. Those writers acquire the existing owner guard first. Membership-only changes do not bump the layout revision. Missing ordering fields remain compatible with legacy records; no backfill is required.

## API

All routes use existing authentication. Permissions are `collection.add_collection`, `collection.edit_collection`, and `collection.remove_collection` for their respective writes. Members with those permissions may perform the same scoped operations.

`GET /collections/tree` returns every owned collection without pagination, files, or schematic membership arrays:

```json
{
  "studio_id": "0123456789abcdef01234567",
  "ordering_version": 1,
  "layout_version": 0,
  "root_sort_mode": "alphabetical",
  "collections": [
    {
      "_id": "1123456789abcdef01234567",
      "name": "Forest",
      "parent_id": null,
      "hierarchy_version": 0,
      "child_sort_mode": "alphabetical"
    }
  ]
}
```

`PATCH /collections/:id/parent` requires explicit destination and the version from the tree:

```json
{ "parent_id": null, "version": 0 }
```

Use a collection ID instead of null to nest it. A stale move returns `409 COLLECTION_MOVE_CONFLICT`; reload current location and review the destination before retrying. Cycles return `409 COLLECTION_CYCLE`; excessive depth returns `409 COLLECTION_DEPTH_LIMIT`. Invalid input returns 400; missing/unowned move targets or parents return 404; missing permissions return 403.

Existing `POST /add-new-collection` accepts optional multipart `parent_id`; empty string or omission creates at root. Existing name, image, and `tag_ids` fields keep their requirements. Parent placement is revalidated inside the save transaction, after any external image upload. Failed definite-abort saves clean unused uploaded images through the existing cleanup flow.

Existing `POST /remove-collection/:id` returns `409 COLLECTION_HAS_CHILDREN` for a parent. Existing metadata update routes cannot change `parent_id` or `hierarchy_version`.

On an uncertain write outcome, reload before retrying. A confirmed move/create remains successful if its follow-up tree read fails; the UI reports the refresh problem separately.

### Ordering endpoints

`PATCH /collections/:id/placement` requires `collection.edit_collection`, explicit `parent_id` (null for root), `layout_version` from the tree, and `placement`. Placement is `{ "type": "before", "collection_id": "<sibling ID>" }`, `{ "type": "end" }`, or `{ "type": "auto" }`. Before/end request manual positioning; auto follows the destination mode. Ownership, anchor group, cycles, and complete subtree depth are validated within the guarded transaction. A stale layout returns `409 COLLECTION_LAYOUT_CONFLICT` without applying changes. Same-parent auto requests are no-ops, preserving compatibility with the parent endpoint.

`PATCH /collections/order` accepts explicit `parent_id`, `mode: "alphabetical"`, and `layout_version`. It resets only that complete child group, clears its ranks, and preserves other groups' modes. Metadata update endpoints cannot assign ordering or hierarchy fields directly.

`PATCH /collections/:id/pin` accepts boolean `is_pinned` and `layout_version`, with the same edit permission, studio scope, transaction guard, and layout conflict checks as ordering. Pins are shared collection layout preferences, persist across sessions, and default to false on legacy collections. Tree nodes expose `is_pinned`.

Multiple pinned collections stay ahead of unpinned siblings at each level. Alphabetical or manual sorting applies within each group; alphabetical reset preserves pins. Manual placement cannot put unpinned collections before pins or pinned collections after unpinned siblings. Pin/unpin preserves parent, manual rank, and schematic membership.

Update every API process and writer before enabling ordering. The frontend requires `ordering_version: 1` and retains known ordered data if an older API response omits the capability. This marker distinguishes API support from legacy records; it does not replace coordinated rollout. These optional fields require no migration or deployment-time application data rewrite.

## Frontend behavior

- `/library`: explicit root; root collections and the full existing schematic browser.
- `/library/collections/:id`: breadcrumbs, direct children, and existing collection schematic actions/editor.
- `/`: validates and restores last location. `/collections` and `/collections/:id` redirect to canonical URLs with replacement.
- One Library navbar destination; persistent 280px folder rail collapsing to 64px; folder drawer at 980px and below. Collection editor and creation use existing drawer/form styles.
- Collection name/tag search remains available in the folder rail through the existing paginated summary API. Search fields stay fixed; results show their ancestor path. Old query responses are aborted/ignored, failures retain the query and offer retry, and results beyond 100 remain reachable through pagination.
- Native links support browser back/forward. Parent navigation follows the actual parent; deletion returns to that parent.
- Pin/unpin, sibling reordering, alphabetical reset, and moving to another parent update the tree immediately. Failed writes restore the previous layout and show an error toast; successful saves are silent. Network failures and layout conflicts require a tree reload before another layout write. Tree reads wait for pending writes, and account changes invalidate pending optimistic state.
- Remembered location is scoped by authenticated actor and returned studio ID. Explicit root stores null. Missing/deleted/inaccessible saved IDs fall back to root with feedback. Failed tree reads preserve preferences and known data; refresh failures preserve editor drafts.
- Account changes invalidate tree and asset reads/caches, including logout/login ABA. Older route cleanup cannot clear a newer collection's data. A stale route effect cannot override a newer browser URL.
- Existing dark tokens, card/button/input/panel mixins, previews, uploads, membership picker, and confirmations are reused. Phone row actions wrap without clipping. Later sidebar extensions add context actions, direct schematic transfer, collection ordering, and Expand all / Collapse all; see the frontend [sidebar plan and verification](../../mc-schematic-manager-rework/docs/plans/library-sidebar-actions-and-ordering.md).

## Deployment and configured database

No hierarchy backfill is required. Existing collections with no parent remain roots, and existing IDs, files, tags, and memberships need no rewriting. No new hierarchy index or migration marker is required.

Update **all API writers before enabling nesting in the frontend**. Old delete handlers do not protect parents, so mixed old/new writers are unsafe once parent links exist. Preserve existing hash/tag readiness requirements; do not rerun the tag migration.

The configured DB passed a read-only ownership/graph audit and snapshot transaction probe: 3 studios, 10 collections, all 10 roots. The updated local API and frontend dev server were restarted, and authenticated GET tree/detail checks passed for all 3 studios. An isolated browser also verified the real local library and a collection detail, permitting only GET/OPTIONS requests and confirming a single workspace root. No live collection/asset records were migrated or changed by the implementation/tests. Remote hosting was not deployed.

## Verification

Backend: 77 checks passed (10 hierarchy, 17 tags, 22 hash, 12 membership, 16 summary), using guarded isolated replica-set databases and mocked external services. Frontend: 50 tests passed, production build passed, and new/touched modules passed scoped lint except four unchanged pre-existing hook errors in the reused Browse/Collection Details pages.

Run hierarchy checks only against the guarded local test database:

```sh
HIERARCHY_TEST_DB='mongodb://127.0.0.1:27029/collection_hierarchy_test?replicaSet=phase2Test' npm run test:hierarchy
```

Use any isolated local replica-set name configured for tests; the database name must remain `collection_hierarchy_test`. Never point destructive fixtures at the configured application database. Other backend regression commands are documented in [studio-tags.md](studio-tags.md).

Frontend unit/store regressions: `npm run test:library`, `npm run test:summaries`, `npm run test:tags`, `npm run test:membership`, and `npm run test:preview`.

For the reproducible browser suite, install the existing backend dependencies/Puppeteer browser, run a local frontend preview, then:

```sh
# Frontend terminal 1
npm run dev -- --host 127.0.0.1 --port 5178 --strictPort

# Frontend terminal 2
npm run test:library:browser
```

`LIBRARY_PREVIEW_URL` can select another local preview port. Browser API traffic is mocked; no real API writes occur. Screenshots/fixtures are saved in a temporary `library-browser-*` directory printed by the suite. The browser suite covers redirects, sidebar/folder collapse, breadcrumbs/history, reload/restore, nested creation, move conflicts, deletion guards, draft retention, overlapping reads, missing IDs, mobile scrolling/overflow, read-only members, and existing schematic confirmation.
