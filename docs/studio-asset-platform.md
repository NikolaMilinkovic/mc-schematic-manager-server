# Studio asset platform: foundation and storage preparation

Updated: 2026-12-11. Status: P0 foundation and P1 Project catalog, direct schematic
assignment/scoped queries and storage tooling implemented locally. Catalog and
schematic-project activation default off in code, but both flags are now enabled
in the local .env at the user’s request after offline index preparation. P2 frontend Project navigation, screens,
assignment, captured uploads and permission editor are implemented locally and
verified with mocked API/browser tests; live acceptance and activation remain open.
Configured DB project collection/indexes were prepared for this local activation.
No S3 writes/configuration changes, legacy ownership conversion or deployment
was performed by the agent. The user updated AWS permissions and CORS.

See the frontend repository's [scope](../../mc-schematic-manager-rework/docs/plans/studio-asset-platform.md),
[execution plan](../../mc-schematic-manager-rework/docs/plans/studio-asset-platform-implementation.md)
and [adversarial review](../../mc-schematic-manager-rework/docs/plans/studio-asset-platform-adversarial-review.md).

## Implemented foundation

- `GET /platform/capabilities`, behind existing session authentication, returns
  contract version 1, enabled type `schematic`, limits and independently gated
  project/catalog support. Model entities, file services and asset copy stay false.
  Response is `Cache-Control: no-store`.
  Invalid limits produce 503 for this endpoint; existing schematic routes retain
  their configuration/behavior. `features.project_catalog` separately advertises
  the implemented metadata API only when its explicit storage/activation gate is
  ready. `features.projects` additionally requires the schematic scope/index gate;
  neither flag enables model/entity or new file services.
- `utils/platformContracts.js` validates typed asset references and project filters.
  Query contract for lists: omitted/`all` includes every scope, `none`
  matches null or missing legacy `project_id`, otherwise require a project ObjectId.
- New permission contract: `permissions.project.{read,create,edit,delete}` and
  `permissions.model_entity.{read,create,edit,delete,download,copy}`. Authenticated
  owner User records are allowed; StudioUser records require an explicit boolean
  grant. Legacy schematic flags confer no new permissions. Project grants now
  persist on StudioUser and have an owner-only guarded API and frontend editor;
  model permissions remain later work.
- `npm run audit:platform-storage` performs eight bucket metadata GETs only.
  It prints summaries without bucket names, policy documents, credentials or raw
  AWS messages. Unknown/denied reads are not treated as private/safe configuration.
  The report never declares file-service readiness by itself.

## New-type limits

All values are positive integer environment variables. Empty, fractional, unsafe
or malformed values fail validation. These defaults do not change schematic limits.

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `ASSET_MAX_FILE_BYTES` | 52428800 | 50 MiB per file. |
| `ASSET_MAX_FILES_PER_ASSET` | 100 | Attachments per logical asset. |
| `ASSET_MAX_TOTAL_BYTES` | 524288000 | 500 MiB of attachments per asset. |
| `ASSET_MAX_PENDING_UPLOADS_PER_ACTOR` | 10 | Reserved unfinished uploads per actor. |
| `ASSET_UPLOAD_CONCURRENCY_PER_STUDIO` | 2 | Studio limit; future shared DB leases enforce across processes. |
| `ASSET_UPLOAD_CONCURRENCY_PER_PROCESS` | 4 | Local worker limit. |
| `ASSET_MAX_ZIP_BYTES` | 524288000 | 500 MiB of uncompressed source bytes per export. |
| `ASSET_MAX_COPY_ASSETS` | 100 | Logical assets in a copy closure. |
| `ASSET_MAX_COPY_BYTES` | 1073741824 | 1 GiB per copy operation. |
| `ASSET_SIGNED_URL_SECONDS` | 300 | New file URL validity; maximum 3600 seconds. |
| `ASSET_CLEANUP_GRACE_SECONDS` | 900 | Transfer grace after issued URL validity. |

File bytes cannot exceed total asset bytes. Studio concurrency cannot exceed
process concurrency. These are currently validated/advertised contracts; upload,
quota and lease enforcement will be implemented before file capability activation.
Include preview bytes and pending reservations in explicit storage budgets; do
not count thumbnails as logical assets or usage events.

## S3 inspection and remaining transfer-verification gate

Run `npm run audit:platform-storage` from this repository with the existing AWS
configuration. Exit 0 means metadata inspection completed; exit 2 means at least
one check is unknown. Neither exit code authorizes enabling file services.

The first inspection returned `AccessDenied` for all eight requests. After the
user updated permissions and CORS, the latest audit on 2026-12-11 completed
successfully (exit 0):

- All public-access blocks enabled; no public ACL grants; BucketOwnerEnforced.
- AES256 encryption; versioning not enabled.
- No bucket policy or lifecycle configuration.
- CORS allows GET/HEAD and exposes Content-Disposition for both app Vercel
  origins and localhost ports 5173/5174, checked against actual rule contents.

This verifies bucket configuration, not a browser transfer or a disposable object
upload/copy/delete. No bucket configuration or object was changed by these checks.

An operator can perform the audit with a suitable read-only inspection identity;
the runtime app role does not need broader bucket administration rights merely
to run the app. Required metadata actions for this script:

- `s3:GetBucketPublicAccessBlock`
- `s3:GetBucketPolicyStatus`
- `s3:GetBucketAcl`
- `s3:GetEncryptionConfiguration`
- `s3:GetBucketVersioning`
- `s3:GetLifecycleConfiguration`
- `s3:GetBucketCORS`
- `s3:GetBucketOwnershipControls`

After inspection, review effective policy/account/IAM restrictions and lifecycle
filter applicability. Use disposable test keys in an agreed test prefix to prove
new-prefix privacy, signed GET, checksum/conditional writes and cleanup. Check
the actual frontend origin's GET CORS and exposed headers before in-app fetch
or image preview. S3 upload CORS is not needed for backend-mediated uploads.
Do not alter legacy public objects, keys, access rules or Cloudinary integrations.

Transfer/storage verification gates file-service activation, not offline contract
tests or isolated project work. All eight metadata checks now resolve; actual
private/signed file access, checksum and cleanup acceptance remain outstanding.

## Database readiness and release sequence

Initial P1 tooling now includes `models/project.js`, strict create/update payload
contracts, and `scripts/project-storage.js`. Projects have studio ownership,
name/description, timestamps and explicit revision. Auto-create/indexing is off.
Project names support 1–120 characters; descriptions support up to 4000. Clients
cannot set ownership, IDs or revisions through create/update payloads. Updates
require a nonnegative integer `expected_revision` and at least one editable field.

- `npm run prepare:projects -- check`: read-only index and transaction checks.
- `npm run prepare:projects -- prepare --offline`: after stopping/draining writers,
  explicitly create/check only project storage. Do not run during ordinary startup.

Required indexes:

- `project_studio_created`: studio, deletion timestamp, descending creation time
  and descending ID, for stable active-project pagination.
- `project_create_request_unique`: unique studio/creator-kind/creator-ID/create-key,
  so a repeated creation request cannot create another project.

Readiness rejects missing or differently ordered keys, unexpected uniqueness,
sparse, hidden, partial, TTL or non-simple-collation variants. Preparation never
drops/rebuilds incompatible indexes or infers consent from incomplete flags. If
an earlier development index exists, this check fails rather than replacing it;
resolve that only through an explicit reviewed preparation step.
Initial tests used a separate disposable DB. User-authorized local activation
subsequently prepared these indexes in the configured application DB.

### Project catalog API

`PROJECT_CATALOG_ENABLED` defaults to false. Explicit true requires both exact
indexes and transaction support at startup, then enables only the catalog routes
and `features.project_catalog`. `features.projects` additionally requires
`PROJECT_SCHEMATICS_ENABLED=true` and its exact schematic index. Never use the catalog flag as a
claim that the full Projects workspace is ready.

All routes use existing session authentication and private/no-store responses:

| Route | Contract |
| --- | --- |
| `GET /projects` | Studio-scoped list; page defaults to 1 (maximum 1000), limit defaults to 50 (maximum 100), pinned first, then newest with ID tiebreak. Optional `search` is a literal case-insensitive name/description substring (maximum 120 characters); count and pagination use the same scoped snapshot. |
| `POST /projects` | Name/optional description and mandatory `Idempotency-Key` header (16–128 letters, digits, underscores or hyphens). Same normalized input/key returns the same ID; changed input/key conflicts. |
| `GET /projects/:id` | Current metadata/revision; foreign/deleted IDs return 404. |
| `PATCH /projects/:id` | Name/description or strict boolean `is_pinned` patch with `expected_revision`; omitted fields stay unchanged. Stale revisions return 409. |
| `DELETE /projects/:id` | `expected_revision` required. Reject projects referenced by schematics, models, new-type collections or nondeleted files. Legacy studio-wide schematic collections do not imply ownership. |
| `PUT /projects/member-permissions/:id` | Owner only, same-studio member; body has all four boolean `permissions` and `expected_revision`. Response supplies the next permission revision. |

Each transaction rechecks current session, actor role/grants and studio ownership.
Writes acquire the shared owner library guard before these checks. Future scope
assignment/file writers must use the same guard and require `deleted_at: null`.
Counter overflow is rejected; unknown commit results return a sanitized 503 with
reconciliation instructions. Retry creation with the same key, not a new key.

Deletion hides the empty project but retains a tombstone and creation fingerprint.
Matching delete retries can confirm completion; creation retries after deletion
return 410 instead of resurrecting it. Creator/request fields never appear in the
public DTO. Do not TTL/delete tombstones without a separate retry-retention design.

Managed users default to no project grants. Owners use the dedicated permission
endpoint; existing legacy managed-user saves preserve those grants/revisions.
The frontend owner editor saves project access separately through this endpoint;
legacy Save All continues preserving the group. Direct assignment is described below.

### Direct schematic assignment and queries

`PROJECT_SCHEMATICS_ENABLED` also defaults false. Explicit true requires an enabled
catalog and `schematic_studio_project_created` on
`{ studio_id: 1, project_id: 1, created_at: -1, _id: -1 }`. Prepare/check separately:

- `npm run prepare:schematic-projects -- check`: read-only prerequisites/index checks.
- `npm run prepare:schematic-projects -- prepare --offline`: after stopping/draining
  all API writers, add the nonunique index. No document backfill or collection
  ownership conversion; missing legacy `project_id` continues to mean No project.

Update every serving API writer before setting either activation flag. An older
binary can ignore a project query/upload field even though its legacy schematic
operations preserve an existing project field. A capability response from one
updated worker does not prove the entire deployment is coordinated.

| Operation | Contract |
| --- | --- |
| `GET /schematics?project=all\|none\|<id>` | Flat list; project filter intersects search, tags, IDs and any legacy collection filter before count/page. Omitted project retains the existing global Library path. |
| Favorites / Frequently Used | Same project query with existing `view`; count/ranking/page use one transaction snapshot. Personal state remains keyed to the same asset ID. |
| `PUT /schematics/:id/project` | `{ project_id: <id> or null, expectedVersion }`; explicit assignment/move/unassignment. |
| `PUT /schematics/projects` | `{ project_id, schematics: [{ id, expectedVersion }] }`; 1–500 unique IDs, atomic validation/write. Any stale/unavailable row aborts the batch. |
| Multipart upload | Optional `project_id`: target ID or literal `null` for No project. Omitted field keeps legacy No project creation. Both mounted upload endpoints share this behavior. |

Explicit new project queries/assignment/upload destinations reject with 503 when
the scope gate is off. An ID target requires a current active same-studio Project.
Scoped lists require schematic view permission; project-ID lists additionally
require project read. Assignment requires schematic edit and project edit;
project-targeted upload requires both edit grants. Creating a No project asset
does not require editing any project. Session/parent/studio/grants are rechecked;
inactive studios cannot use the new scoped paths.

Assignment takes the same owner guard as project deletion and increments the
schematic `__v` only when ownership changes. It preserves the ID, binary, FAWE
timestamp/command, legacy memberships and personal state. Response contains
`outcome: committed` plus schematic ID/project ID/version summaries. Lost commit
acknowledgment returns `SCHEMATIC_PROJECT_SAVE_UNCERTAIN`; read authoritative asset
state before another mutation. A retry with a stale version conflicts. Cross-project
copy is still unsupported and never falls back to linked records.

Uploads capture the destination before external processing, validate it before
FAWE/S3 work, and recheck it under the guard at final commit. Deleting the project
or revoking grants during processing aborts the save and cleans its new thumbnail
when the DB outcome is definitely aborted. Commit uncertainty retains the existing
inspection/reconciliation behavior. Metadata/file PATCH cannot change ownership;
`project_id` there is rejected and callers must use the explicit assignment API.

#### Mounted read/write inventory

| Path | Scope behavior |
| --- | --- |
| Library and personal list queries | Shared filter and explicit project authorization; project IDs are ObjectIds even in aggregation. Scoped count/page/tag reads share a snapshot. |
| Detail/image/file/FAWE retrieval | Canonical studio-owned asset identity remains usable after moves. Project selection is organization, not a project ACL. Metadata normalizes missing project/version to null/0. |
| Upload and `/upload-schematic-to-collection` | One shared controller; explicit captured project checked twice. Collection membership never chooses a project. |
| Legacy and review PATCH | Whitelisted metadata/file updates preserve ownership; project input rejected. Assignment increments version so stale review cannot silently overwrite a move. |
| Single/bulk deletion and ZIP | Explicit studio-owned IDs; existing owner/auth guards and bytes/download behavior retained. Deletion clears assets, memberships and personal references; it never moves ownership. |
| Legacy membership and collection moves | Continue studio-wide organization with existing guards; do not assign projects. Project asset lists intersect these filters rather than inheriting their members. |
| Legacy collection details | Keep existing URLs and studio-wide membership; shared summaries include current project/version. New sidebar does not expose these as project subfolders. |
| Tags and profile counts | Studio vocabulary/global counts remain studio-wide, independent of project organization. |

Historical schematic route files not mounted by `app.js` are not active APIs; do
not remount them without routing through the current scoped controllers. New
related-asset/file modules must extend assignment/deletion guards before their
activation; the current schematic format has no shared AssetFile/AssetRelation
records to migrate or relink.

Follow this same explicit/read-only preparation pattern for later file/type
schemas. Never reinterpret existing collections as projects.

Project activation must wait for relevant schematic asset writers/reads to
enforce direct project scope, including bulk actions, upload/review and legacy
routes. Schematics pages in Library, Favorites, Frequently Used and projects are
flat lists. Keep legacy schematic collections studio-wide and their data/URLs
compatible; do not add project collection hierarchies or infer asset ownership
from membership. Collection-scoped features apply to Models & Entities.
New schemas alone do not make old binaries scope-safe. Coordinate writers and
use separate readiness/capability gates per feature. A storage failure must not
disable unrelated legacy schematic functionality.

## Local verification

`npm run test:platform` covers references/query injection, legacy null scope,
limits, permission isolation, disabled capabilities, the authenticated capability
route and read-only/redacted storage audit behavior. Loopback networking is
required for the HTTP test. No DB or S3 writes are part of this suite.

Verified 2026-12-11: all 9 foundation tests and 17 existing mocked metadata tests
passed; syntax, changed-file whitespace and local documentation links passed.
New feature integration/DB/browser tests await their implementation packages.
Initial P1 schema/contract/readiness tooling is covered by 7 project foundation
tests, using real Mongoose validation and mocked DB commands; no live DB is used.

Catalog follow-up: `npm run test:projects` passed 22 checks (7 foundation checks,
2 service/readiness unit checks and 13 integration checks with real authentication,
HTTP and MongoDB transactions). Tests require `PROJECT_TEST_DB` pointing only to
local `studio_project_test` in replica set `studioPlatformProjectsTest`; they drop
that guarded test database. Without it, integration checks are explicitly skipped.
Use an isolated server, never the application connection string. A checksummed
official MongoDB binary was run temporarily under /tmp for this verification.
The updated 9 platform foundation checks passed as well.
Existing `npm run test:personal` passed all 62 checks with its three dedicated
local test databases, including transaction/deletion races, permission defaults
and cross-process receipt recovery. Total for this step: 93 passed, no skipped
checks. Syntax, CRLF-aware changed-file whitespace and local doc links passed.
No frontend source changed; frontend build/browser suites were not run.

Schematic scope follow-up: combined regression run passed 173 checks across
project/platform, schematic hash/upload, review, bulk, legacy membership and
personal-state suites on dedicated local test databases. After final hardening,
all 16 scope checks passed again, including 15 real HTTP/transaction cases and
the 500-item assignment. Across those two runs, 174 distinct checks passed;
none failed or were skipped. External FAWE/S3 calls were mocked. Syntax, local
links and changed-file whitespace passed. No frontend source changed, so frontend
build/browser checks were not run. The disposable MongoDB server was shut down
after testing; no configured application DB, S3 objects or deployment changed.


UI follow-up: Projects/project headings only expand/collapse. Project context menus
provide creation/edit/deletion; old landing URLs redirect to a schematic leaf or
Library. No Overview pages or global project filter remain. The temporary frontend
reference-view toggle changes presentation only; backend scope/permission contracts
and persisted assets remain unchanged. Models & Entities and file-service capabilities
remain false. Live owner-session verification was rejected by automatic approval
review and did not execute; frontend UI verification uses synthetic mocked sessions.


Project pin/search follow-up: is_pinned defaults false and missing legacy fields
read/sort as unpinned, without backfilling documents or changing required indexes.
Pin writes use existing edit grants, studio/session rechecks, revision conflicts
and the shared transaction guard. Search escapes regex metacharacters and rejects
non-string, repeated, overlong or control-character input. Project catalog queries
sort pins before pagination; project search does not filter upload destinations.
26 Project foundation/API checks passed against the isolated local replica set,
with no skips. The local API was restarted to load these changes; no live records
were pinned or converted by verification.
