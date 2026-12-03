# Phase 2 adversarial implementation review

Date: 2026-12-03. Self-review of the actual frontend/backend changes, followed by focused fixes and verification. Scope is library structure; existing unrelated work was preserved.

| Risk/finding | Resolution and evidence |
| --- | --- |
| Opposing parent moves can pass independent snapshot reads and form a cycle. | Create/move/delete write the same owner revision before reading the graph. Real concurrent opposing-move tests allow exactly one winner; graph remains acyclic. |
| Child creation/moving can race parent deletion. | All three structural writes share the transaction protocol. Parent deletion rejects children; real create/delete and move/delete races leave no dangling parent. |
| Valid foreign IDs could expose or modify another studio's hierarchy. | Both source and destination are checked against current owner references inside the transaction. Permission, foreign target/parent, anonymous, and member tests pass. Tree projection excludes membership arrays/files/private fields. |
| Pagination could silently omit sidebar nodes. | Dedicated metadata-only endpoint returns the whole scoped tree; API fixture verifies 108 nodes, beyond the existing 100-item list cap. |
| Combining pages could remove existing collection name/tag search. | Folder rail retains it through the existing paginated summary API, with cancellation, retry, and contextual paths. Browser verifies matching collection names and tags, then returning to the full tree. |
| Stale moves could overwrite a newer location. | Explicit hierarchy version is required. Competing stale-version saves have one winner; browser verifies conflict, reload-current-location, and deliberate retry. |
| Subtree moves can exceed depth even when the moved node alone fits. | Placement validates the complete resulting graph, including descendants; unit tests cover depth 64 and overflow. |
| Old route effects could replace post-delete parent navigation with root or persist a deleted ID. | Browser history can update before the concurrent React route commit. Preference/fallback effect now checks the actual browser pathname; focused deletion reproduction and full browser suite verify stable parent destination and preference. |
| Cached detail from the previous route could appear or be cleared by late cleanup. | Detail render requires matching route ID, and cleanup is scoped to its requested collection. Store regression proves old cleanup cannot cancel the next read. |
| Overlapping refreshes could leave a new route waiting for an obsolete request. | Workspace uses the validated scoped tree cache; stale reads cannot replace it. Browser explicitly overlaps route and external refresh reads and confirms usable destination. |
| Failed tree refresh could erase metadata drafts or remembered location. | Known tree/body remain mounted; persistence waits for successful, current reads. Browser verifies unsaved draft and preference retention through failure/retry. |
| Logout/login ABA or late asset reads could populate another account's UI. | Account epochs/request versions invalidate tree, schematic, collection, picker, and mutation responses. Unit/store tests verify cache clearing, ABA, stale reads, and late mutation isolation. |
| Drawer overlay covered its deletion confirmation. | Shared confirmation accepts optional z-index; Collection Details sets it above the editor drawer. Browser tests parent rejection, leaf deletion, and default schematic confirmation. |
| Phone row actions extended beyond the row despite no document overflow. | Embedded phone rows wrap their existing actions. Browser checks row scroll width as well as document overflow, fixed controls, short windows, and mobile drawer navigation. |
| Stale `.jsx` HTML entry alias caused duplicate development roots. | HTML now references the actual `main.tsx` entry. Clean preview and browser navigation checks pass without duplicate breadcrumb/workspace markup. |
| Mixed old/new API writers could bypass child protection after nesting is enabled. | Runbook requires updating all API writers before frontend enablement. No data migration is needed; local API was restarted only after checks and read-only preflight. |

Disposition: findings above resolved for Phase 2. No outstanding implementation blocker found. This is not a claim that unrelated global lint debt, theme/font inconsistencies, or future phases were fixed.

Verification: 77 backend checks, 50 frontend tests, production build, scoped lint/baseline comparison, mocked desktop/mobile browser suite, configured DB read-only graph/transaction preflight, and authenticated GET smoke checks for all 3 studios. Existing four hook lint errors in the reused pages are unchanged; new modules are clean. See the [runbook](../collection-hierarchy.md) for exact test commands and deployment boundaries.
