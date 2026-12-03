# Studio tag plan adversarial review

Review target: [Studio tag implementation plan](studio-tags.md). Two adversarial design passes and an implementation review were performed by the same agent; this is not an independent agent review. Checks covered active middleware, transaction-sensitive controllers, frontend form helpers, and the configured database. Implementation, actual-data rehearsal, and the confirmed maintenance-window migration are complete.

The user confirmed that tags referenced by schematics or collections must not be removable.

## Review outcome

The tag phase is implemented and verified. All identified design findings are incorporated into the plan, overhaul suggestions, and code. Tag work precedes library UX; renaming and the additive migration are included. Owner-only management reuses the existing role, and in-use deletion is rejected.

Final consistency checks specify deterministic spelling, preserve OR behavior for mixed known/unknown legacy filters, and require future smart-collection rule references to block deletion when that feature ships. No unresolved tag-phase finding remains. Verification below passed for the configured database; other deployment targets still need their own cutover.

## Implementation review and results

- Replaced early name-based middleware validation and every active assignment form/route. Unavailable selections trigger vocabulary refresh without clearing drafts.
- Kept FAWE/image work outside retry callbacks and retained fixed schematic versions across retries. Tests cover confirmed aborts and uncertain commit acknowledgments. Session cleanup failure is logged without converting a confirmed save into a failure.
- Committed collection creation and owner linking together. Unknown collection outcomes retain image references in diagnostics for inspection.
- Disabled Tag model automatic creation/indexing so importing the standalone audit cannot provision schema. Finalize verifies exact, nonpartial indexes before publishing readiness.
- Browser testing exercised empty 204 deletion responses; the shared fetch helper now handles them without attempting JSON decoding. Stale rename errors retain the draft and provide explicit loading of the current name.
- Backend suites passed 67 checks, including separate API worker processes racing assignment against deletion. Frontend build, 40 frontend tests, scoped lint, and desktop/mobile browser flows passed. Global lint has the same existing 27 errors and 2 warnings.
- Two actual-data snapshot rehearsals passed. After user confirmation that all writers were stopped, live backfill/verify/finalize linked 41 assets to 70 tags with zero errors. Full BSON comparison verified all 50 original records, including binaries and metadata. Read API checks passed for all three owners/studios and reverified unchanged originals.

## Second pass findings incorporated into the plan

| Priority | Failure scenario and code evidence | Required correction |
| --- | --- | --- |
| P1 | ID-only forms never reach the new controller: `middleware/schematicUpload.js`, `routers/schematics_router.js`, and collection update validation still require the old `tags` field. Collection validation also HTML-escapes its tag payload. | Change validation before controller integration. Parse JSON ID arrays without HTML escaping; cover modern routes and the mounted legacy upload alias, including upload-slot release on invalid input. |
| P1 | A retryable transaction callback finishes, then commit fails or the result is uncertain. Current schematic handlers use `writeAttempted`/`committed` flags designed for single writes. Carrying those flags into the callback can produce false success, premature linking, or deletion of a committed image. | Determine success only after confirmed transaction completion. Keep request-start schematic versions across retries; abort on conflict. Put membership linking and cleanup after commit, and retain images for unknown outcomes. |
| P1 | `createCollection.js` saves the collection and owner link separately. Owner-link failure leaves an inaccessible collection; its tag references then prevent legitimate tag deletion indefinitely. | Commit tag touches, collection creation, and owner `$addToSet` together. Enforce existing `add_collection` permission; stop modifying the legacy owner vocabulary. |
| P2 | `validateCollectionForm.ts` and backend collection update validation reject zero tags. The user cannot detach the final collection assignment to make the tag deletable. | Allow explicit `tag_ids: []` for collection create/edit consistently, while retaining the existing schematic tag requirement. |
| P2 | An unused tag is deleted after upload validation but during FAWE/S3 work. The final DB write fails without a structured selection error, losing an actionable recovery path. | Revalidate inside the final transaction; return `TAG_SELECTION_UNAVAILABLE` and only unavailable submitted IDs. Preserve the upload draft; distinguish confirmed rejection from uncertain commit. |
| P2 | `EditSchematic.tsx` reconstructs optimistic tag labels from local form state. A rename committed during saving can be overwritten visually by stale labels. | Use authoritative response labels/IDs or refetch; preserve successful-save status if only the refresh fails. |

## Read only checks completed

On 2026-12-02, the configured database reported replica-set topology and logical sessions, and successfully committed a read-only snapshot transaction. No infrastructure change is indicated for this database. This confirms read-only transaction capability, not the unimplemented write/retry/rollback behavior.

A projected read-only scan found 3 owners, 3 studios, 31 schematics, 10 collections, and 0 Tag documents. The existing normalized vocabulary requires 70 studio-scoped Tag records, with per-studio counts of 52, 3, and 15. Ten tags occur on collections but not schematics. Six case-equivalent groups were found: `Misc`/`misc`, `Tree`/`tree`, `Decoration`/`decoration`, `Snow`/`snow`, `Dragon`/`dragon`, and `Head`/`head`.

No missing/ambiguous ownership, orphan collections, dangling collection references, invalid/blank labels, control characters, oversized names/arrays, or partial asset `tag_ids` fields were found. The scan read no schematic binaries and changed no records. It is an initial audit, not a guarantee that the dataset remains unchanged until cutover; the formal migration tool still needs to produce and verify the complete mapping.

## First pass findings incorporated into the plan

| Priority | Failure scenario | Required correction |
| --- | --- | --- |
| P1 | A migration rerun derives assignments from old strings after an owner renames a tag or a builder changes assignments. It restores stale vocabulary or overwrites valid ID references. | Refuse backfill after finalization. Resume only an unfinalized migration; invalidate readiness before writes. Post-cutover verification checks ID invariants, not historical string equivalence. |
| P1 | Migration visits only `User.collections`; an orphan collection document and its tags are never checked. | Audit all collection documents and both sides of ownership. Zero/multiple owners, missing studios, and conflicting partial state block finalization. |
| P1 | Deletion checks only currently owned assets. A corrupt reference elsewhere survives deletion as a dangling ID. | Check references to the globally unique tag ID across both asset models; do not expose foreign record details in the error. |
| P1 | Old clients send the old `tags` query parameter. A new API ignores it and returns the entire library instead of the filtered result. | Provide an explicit read-only name-to-ID filter adapter. Unknown-only filters match nothing; mixed known/unknown names retain OR semantics. Mixed old/new parameter contracts are rejected. Old name-based writes receive a reload conflict. |
| P2 | A collection summary or detail response spreads stored legacy fields over resolved current tag names, making renames appear inconsistent. | Apply one batched projection consistently to all active response shapes and include `tag_ids` in explicit summary projections. Add endpoint-level regression coverage. |
| P2 | Mongoose timestamp middleware turns each assignment counter update into a tag edit, or assignment writes increment the owner's edit version. Unrelated uploads trigger stale rename conflicts. | Counter writes leave user-facing tag timestamps and `__v` unchanged. Only actual name edits increment the edit version. |
| P2 | Tag names/search contain regex metacharacters and unexpectedly match unrelated assets. | Escape literal search terms and cover punctuation in filter/search tests. IDs replace delimiter-dependent assignment payloads. |

## Critical constraints retained

- A transaction containing only a tag read and an asset write is insufficient for deletion safety. Assignment and deletion must both perform an actual write against the same tag document within their transaction. A no-op update is not the shared-write guard.
- External FAWE/image operations stay outside retryable transaction callbacks. Unknown commit results must preserve images and existing uncertainty reporting.
- IDs are studio-scoped at every assignment, query, and resolution boundary. The owner role controls vocabulary mutation; member selection does not grant vocabulary creation.
- Migration includes schematic tags, collection-only tags, and unused legacy owner tags. Case/trim equivalence is reported; semantic merging and destructive cleanup are excluded.
- Frozen string arrays preserve the pre-cutover state, but are not a complete rollback after new traffic. Reverting to a string-only backend then requires verified reverse conversion or keeping an ID-aware API.
- New studios seed once; existing empty vocabularies remain empty. Tag fetch failures, missing selections, and account switches must not erase upload drafts or expose previous-account data.

## Verification completed for this cutover

1. **Database write behavior:** transaction, retry, commit-outcome, role/scope, and independent-process race tests passed on an isolated replica set. The configured DB passed readiness and read smoke checks.
2. **Migration mapping:** formal audit confirmed 70 studio-owned tags and six case groups. Fresh private snapshot backup, isolated rehearsal, live verification, and original-record comparisons passed.
3. **Implementation:** code review, regression checks, frontend build, and browser verification completed. Existing global lint debt is recorded separately and was not expanded.

No known tag-phase finding remains unresolved. The wider overhaul remains outside this implementation. Follow the [runbook](../studio-tags.md) for future deployments or recovery; never resume an older string-writing backend against the migrated data.
