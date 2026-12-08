# Personal schematic state: storage and rollout

Implementation steps 1–6 (through 2026-12-08) add storage/readiness, guarded
mutations and deletion cleanup, scoped personal queries, page enrichment and
frontend personal routes/sidebar/stars with shared session-scoped metadata and
best-effort acknowledgment after successful clipboard writes. Recording uses
captured credentials, independent five-second attempts and one bounded retry;
route changes do not cancel completed-copy recording, but session changes do.
Focus/write/deletion refresh coordination is implemented locally. List queries
accept an optional `ids` filter (1–100 unique ObjectIds), intersected with studio
and existing filters, to reconcile visible ranked rows without replacing their
order. Keep the production gate off until rollout checks are verified.
Local mocked client tests do not certify production receipt/CORS
visibility or guaranteed recording when the browser closes.

## Gate and compatibility

`PERSONAL_SCHEMATIC_STATE_ENABLED` defaults to `false`. Only `true`, `false`, an
empty value or an absent variable are accepted; other values fail startup. With
the gate off, startup does not inspect or create personal collections/indexes.
Existing hash/tag readiness checks still apply. With it on, exact personal index
readiness and transaction-capable MongoDB topology must pass before listening.
Neither startup nor model initialization creates these collections or indexes.

The authenticated `GET /schematics/personal-capabilities` returns `503` with
`PERSONAL_SCHEMATIC_STATE_UNAVAILABLE` while disabled/unready. The implemented
backend now advertises support only after readiness passes with the gate on:

```json
{ "personal_state_version": 1, "retrieval_receipts_version": 1 }
```

Capability responses use `Cache-Control: private, no-store`. Omitted `view` and
`view=library` retain existing Library behavior. Enabled/ready APIs accept
`view=favorites` and `view=frequently-used`; disabled/unready requests return
unavailable rather than Library. Unknown, empty or non-string views return 400.

Personal endpoints, page enrichment and FAWE receipt issuance require the gate
and verified storage. Gate-off Library/collection reads omit personal fields
and retain legacy access/paging behavior. Asset/member deletion cleanup always
participates in its transaction, even with the gate off or before personal
collections exist. Cleanup does not create collections.

## Scoped reads

`GET /schematics?view=favorites` sorts by `favorited_at` descending then
schematic ID ascending. `view=frequently-used` includes every positive-count
asset and sorts by count descending, latest recorded retrieval descending and
ID ascending. No arbitrary top-N cap is applied. The existing page size is
bounded to 100. Each request sees live ranks; separate pages are not a ranking
snapshot token.

Personal queries start at the named actor/studio ranking index and join live
studio assets by ID, applying search, tag and readable collection filters before
the count/page facet. Stale/foreign references cannot create holes or inflate
the count. Count and items share a snapshot transaction, including context,
collection/tag predicates and returned labels. Reads acquire no write guard and
do not increment the internal tree revision. Beyond-last-page requests refetch
the clamped page once in that same snapshot. Image signing happens afterward
for returned rows only.

Collection filters preserve union semantics, restricted to the current owner's
readable collection IDs. Well-formed unavailable/foreign filters contribute no
assets; an unavailable-only filter returns an empty result. Malformed IDs
return 400. Managed tag-ID/name and literal name/tag searches retain existing
semantics and intersect the selected view.

`POST /schematics/personal-state` accepts exactly
`{ "schematicIds": ["<id>"] }`: 1–100 unique valid IDs. It returns
`{ personalStates: [...], unavailableIds: [...] }`. Accessible metadata follows
requested order and uses the mutation DTO below; unavailable IDs are scoped
without disclosing their existence elsewhere. Missing state returns
false/zero/null/revision zero. The endpoint reads no asset content or ranking
page and signs no images, so clients can refresh metadata without reranking.

Library and collection lists keep their asset sort/paging/count behavior and
enrich only the returned page with one fully actor/studio-scoped metadata query
of at most 100 IDs. Empty retained personal rows preserve their revision. Safe
asset allowlists exclude file/FAWE/receipt/credential data and unrelated DB
fields in all lists; collection children no longer include stored FAWE strings.
Page tags are resolved to current labels and page image URLs are signed. Lists
use `Cache-Control: private, no-store` and `Vary: Authorization` so personal
responses cannot be reused across accounts.

## Guarded writes and receipts

| Endpoint | Request | Result |
| --- | --- | --- |
| `PUT /schematics/:id/favorite` | Exactly `{ "favorite": true }` or `{ "favorite": false }` | Confirmed desired state; repeating it changes no personal date/revision |
| `POST /schematics/:id/retrievals` | Exactly `{ "receipt": "<token>" }` | One increment for first valid consumption; valid duplicates return current metadata |

Responses contain only `schematic_id`, `is_favorite`, `favorited_at`,
`retrieval_count`, `last_retrieved_at` and `personal_revision`. Client actor,
studio, count, revision or timestamp fields are rejected. Malformed IDs/body
values return `400`; unavailable/foreign assets return `404`. Favoriting needs
studio asset read access, without schematic edit permission. Receipt issuance
and acknowledgments require current `schematic.get_schematic`, including owners
and duplicate acknowledgments. A readable account without that permission may
still favorite an asset.

Actor kind comes from the authenticated Mongoose model, preserving the original
`User` or `StudioUser`. Each operation captures that actor and credential,
acquires `lockLibrary` first inside the existing bounded snapshot transaction,
then re-reads actor/session, parent ownership, Studio and affected asset. Nothing
in a request body chooses this scope. Missing/deleted/moved actors or assets
cannot recreate personal rows after deletion wins the guard. Actual favorite
or count changes increment the personal revision; no-op unstar creates no row.
Favorite/count writes preserve each other's fields and never update asset
timestamps, edit versions, memberships or layout revision. The existing
internal guard revision does increment.

Actor revalidation retains the same Mongoose permission defaults as the
authentication middleware, including legacy records with absent permission
fields; explicit revoked permissions still reject the operation.

Every successful nonempty FAWE response attempts a fresh receipt after command
generation/refresh. It preserves its text body and adds
`Cache-Control: private, no-store`, merged `Vary: Authorization`, and optional
`X-Schematic-Retrieval-Receipt`. CORS exposes that exact header. Missing/failed
issuance returns the usable command without the header; it never invents a
client receipt. Failed/empty retrievals issue none. Foreground FAWE permission
checks also apply with the feature gate off.

Token and credential SHA-256 digests, purpose, actor/studio/asset and expiry are
validated inside the lifecycle transaction. Issuance uses DB server time.
Consumption conditionally sets `consumed_at` with `$$NOW`, increments count and
revision in the same transaction and monotonically updates `last_retrieved_at`.
Duplicates change neither count nor personal timestamps/revision. Expired
receipts return `410` even when consumed or retained pending TTL cleanup;
missing/binding-mismatched receipts return `404`. Unsafe counter/revision
overflow rejects with `409 PERSONAL_COUNTER_OVERFLOW`, rolling back receipt
consumption. Raw tokens and credentials are never stored in these collections.

Unknown commit outcomes return `503 PERSONAL_OUTCOME_UNKNOWN`; a favorite
client must reconcile with authoritative state before another write. Repeating
an acknowledgment with the same still-valid receipt is safe after a lost
response. Transaction deadline exhaustion maps to `PERSONAL_TRANSACTION_BUSY`.
The client must still implement the separate bounded recording lifetime and
feedback contract; server acknowledgment cannot prove browser clipboard success.

Mounted single/bulk asset deletion revalidates actor/session and remove
permission after the guard, then deletes every actor's matching studio/asset
personal rows and receipts atomically with assets/references. Mounted
`POST /remove-studio-user` retains the owner-only `{ customId }` contract and
200 response. It verifies target parent ownership and owner membership, then
deletes the member, pulls owner membership and cleans that actor's studio-scoped
personal rows/receipts in one guarded transaction. Failed cleanup rolls all of
these changes back. Future lifecycle writers and direct DB maintenance must
follow the same guard/cleanup protocol.

## Collections and exact indexes

Both models disable `autoCreate` and `autoIndex`, use no Mongoose version key or
automatic timestamps, and reject unknown fields. Personal counters/revisions
must be nonnegative safe integers. Identity contains `studio_id`, `actor_kind`
(`User` or `StudioUser`), `actor_id`, and `schematic_id`. Services
derive these from authentication, preserving the authenticated actor while
resolving a member's owner/studio; request fields cannot choose identity.

`schematicpersonalstates` stores favorite state/date, retrieval count/date and
revision. Missing state means false/zero/null/revision zero. Keep existing rows
after unstar/zero count so revisions never reset. No asset backfill is needed.

| Index name | Ordered key | Options |
| --- | --- | --- |
| `_id_` | `_id: 1` | Built-in unique |
| `personal_actor_schematic_unique` | `studio_id: 1, actor_kind: 1, actor_id: 1, schematic_id: 1` | Unique |
| `personal_actor_favorites` | `studio_id: 1, actor_kind: 1, actor_id: 1, is_favorite: 1, favorited_at: -1, schematic_id: 1` | Nonunique |
| `personal_actor_usage` | `studio_id: 1, actor_kind: 1, actor_id: 1, retrieval_count: -1, last_retrieved_at: -1, schematic_id: 1` | Nonunique |
| `personal_asset_cleanup` | `studio_id: 1, schematic_id: 1` | Nonunique |

`schematicretrievalreceipts` stores a SHA-256 hex digest as `_id`, the identity
above, purpose `fawe-copy`, a SHA-256 `credential_digest`, issuance/expiry/purge
dates and nullable `consumed_at`. Never store or log the raw receipt token or
credential. The schema accepts only lowercase 64-character hex digests.

| Index name | Ordered key | Options |
| --- | --- | --- |
| `_id_` | `_id: 1` | Built-in unique |
| `retrieval_receipt_purge_ttl` | `purge_at: 1` | `expireAfterSeconds: 0` |
| `retrieval_receipt_actor_cleanup` | `studio_id: 1, actor_kind: 1, actor_id: 1` | Nonunique |
| `retrieval_receipt_asset_cleanup` | `studio_id: 1, schematic_id: 1` | Nonunique |

Readiness checks exact names, key order/directions, uniqueness and TTL options.
Sparse, partial, hidden and non-simple-collation indexes are rejected. Extra
unrelated indexes are left alone. Missing/wrong indexes block readiness; the
checker never repairs or drops them.

Receipt lifetime is 10 minutes from issuance; purge is expiry + 5 minutes.
Expiry is checked independently of the TTL monitor. Missing/deleted receipts
are never recreated by an ack. Tokens use 32 cryptographically random bytes
encoded as base64url; only their SHA-256 digest is stored. No signing key or
process-local secret is required. These service semantics require the guarded
services above, not just schema/index validation.

## Preparation and read-only check

Commands run from the backend repo and read `DATABASE_URL` from the environment
or `.env`. They print no records, tokens, credentials or connection strings.
Preparation only creates the two collections and seven named indexes. It does
not change existing assets, memberships, actors, personal records or migration
markers. Repeating it with correct indexes is safe. An incompatible existing
index produces an error; inspect it rather than dropping indexes blindly.

Before preparation, back up the target DB, retain previous releases, and stop
and drain every API instance and other DB writer. `--offline` acknowledges
this; it does not stop them for you. Do not run against the live configured DB
as part of ordinary feature development.

```bash
npm run prepare:personal -- prepare --offline
npm run prepare:personal -- check
```

`check` reads actual indexes and topology only. It does not create collections,
indexes or readiness markers. Both commands require a transaction-capable
replica set or sharded cluster. A failed prepare may leave some additive
collections/indexes; fix the reported issue and rerun. No completion marker or
data migration is required: every readiness check inspects the actual indexes.

## Coordinated rollout after the remaining implementation

1. Retain the owner-guarded personal/receipt and mounted deletion protocol above
   in every backend writer. Rehearse it on a representative deployment fixture;
   local race checks do not replace confirming the compatible production fleet.
2. Finish current-account UI state and clipboard/recording lifetime isolation.
   Keep the implemented snapshot queries, bounded enrichment and versioned
   capability contract. Complete browser and deployment acceptance checks.
3. Deploy every backend writer while the environment gate remains off. Drain
   older processes: a mixed fleet containing legacy deletion writers breaks
   cleanup guarantees. Prepare/check indexes during the coordinated maintenance
   window. Keep both collections/indexes on subsequent releases.
4. Verify the implemented FAWE `Cache-Control: private, no-store`, merged
   `Vary: Authorization`, and CORS exposure of exactly
   `X-Schematic-Retrieval-Receipt`. Test through the real browser origin/proxy;
   schema readiness cannot prove header visibility or receipt freshness.
5. Enable `PERSONAL_SCHEMATIC_STATE_ENABLED=true`, restart the compatible fleet,
   verify versioned capabilities, then enable the matching frontend. Missing
   capability support hides personal controls and shows an unavailable state
   for direct personal routes. Missing receipts never block copying. Old clients
   still copy but do not acknowledge usage.

Rollback disables the frontend and environment gate and drains incompatible
writers. Retain the new DB collections and indexes; do not run destructive
rollback or `syncIndexes()`. Gate-off periods do not backfill missed usage.
Re-enable only after readiness and writer compatibility are verified again.

## Verification

```bash
npm run test:personal
PERSONAL_TEST_DB='mongodb://127.0.0.1:27139/schematic_personal_state_test?replicaSet=testset' \
PERSONAL_WRITES_TEST_DB='mongodb://127.0.0.1:27139/schematic_personal_writes_test?replicaSet=testset' \
PERSONAL_QUERIES_TEST_DB='mongodb://127.0.0.1:27139/schematic_personal_queries_test?replicaSet=testset' \
npm run test:personal
```

Without the three test URI variables, non-DB checks run and DB cases skip. Each
suite requires its exact local database name (`schematic_personal_state_test`
or `schematic_personal_writes_test` or `schematic_personal_queries_test`) and
drops only that DB between cases and at the end. Use an isolated local replica set; never the configured application
DB. Integration checks cover actual indexes, idempotent setup, identity/session
isolation, duplicate/expired receipts, rollback/unknown commits, asset/member
deletion races in both orders and small-fixture contention. A replacement API
process also consumes/deduplicates persisted receipts. Query checks cover
privacy, safe fields, bounded enrichment/metadata, snapshot count/page behavior,
filters, live ranks, clamping and representative index plans. TTL monitor
scheduling, MongoDB replica restart and production cross-origin header
visibility remain broader rollout checks.

Local rehearsal on 2026-12-07 used MongoDB 7.0.16, Node 22.17.0 and an isolated
replica set: all 13 focused checks and 32 existing tag/router/metadata checks
passed, with no skipped cases. The actual `prepare --offline` and `check` CLI
commands also passed against the local fixture. New modules and the schematic
router passed recommended JS lint; `app.js` retains three pre-existing
`no-unused-vars` errors. No configured application DB or live indexes changed.

Step 2 rehearsal on the same MongoDB/Node versions passed all 90 checks: 48
personal storage/write checks, 18 bulk regressions and 24 hash/FAWE regressions;
none skipped. The deletion races exercised both guard orders for every personal
operation against asset/member deletion. Unknown committed acknowledgment,
cleanup rollback, legacy permission defaults and replacement API-process
deduplication also passed. Thirteen concurrent personal/structural writes
completed in 408 ms on the final small local fixture run; this is a
correctness/contention observation, not production capacity.
New service/route/test/worker code passed recommended JS lint. Pre-existing
lint debt remains in `app.js` (3 unused-variable errors), bulk tests (1 regex
error) and hash tests (3 unused-variable errors), confirmed against their
pre-change versions. Syntax/whitespace checks passed. No live DB/index changes
or frontend build/browser acceptance checks were performed for this backend step.

Step 3 rehearsal passed all 106 checks: 61 personal checks (13 new query cases)
and 45 existing membership/summary/tag checks, with no skips. Snapshot/privacy
checks include actor models sharing an ObjectId, foreign collections referencing
same-studio assets, safe list projections, metadata-only refresh, no read guard,
live rank changes and clamped pagination. On 3,000 assets and 9,000 personal
rows, explain used the named ranking indexes without a blocking sort and
`_id_` for asset lookups. Favorites examined 1,500 source keys/docs and 1,502
lookup docs; Frequently Used examined 2,666 source keys/docs and 2,668 lookup
docs. Local explain times were 254/426 ms; these are fixture observations, not
production latency or capacity guarantees.

The frontend shared schematic type now includes optional personal fields for
older/disabled API compatibility. `tsc -b` and affected type-file lint passed;
query/service/route code and query tests lint clean. The unchanged tag-helper
control-regex lint error remains, confirmed against HEAD. No live DB/index
changes or frontend UI/browser acceptance checks were performed for step 3.

## Local activation — 2026-12-08

User-authorized activation completed for the local API and configured DB. Stopped the local API, prepared the two collections/seven named indexes additively with `prepare --offline`, passed the read-only readiness check, set backend `.env` to `PERSONAL_SCHEMATIC_STATE_ENABLED=true`, and restarted port 3000. Startup readiness passed. Live HTTP checks confirmed unauthenticated 401, the allowed localhost frontend origin, exposed receipt header and recording OPTIONS 204. No asset/member data or historic usage was migrated. Other deployments and authenticated clipboard acceptance were not exercised. The default in `.env.example` remains off for deployments that have not completed preparation.
