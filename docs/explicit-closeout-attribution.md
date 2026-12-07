# Closeout delivery attribution

[pm-ado issue 33](https://github.com/unbraind/pm-ado/issues/33) compares the earlier gap-reporting PR 16 with delivery PR 19. PR 16 lists the statement-enforcement item in a `PM:` follow-up list and says enforcement remains open. PR 19 declares its primary work with a standalone `PM item:` line. The retained minimal public fixtures preserve these relevant body shapes.

| PR body or evidence | Matcher result |
| --- | --- |
| Closing keyword before a canonical tracker link | Declares delivery |
| Whole-line closing keyword plus exact item ID | Declares delivery |
| Whole-line `PM item:` plus canonical link or exact ID | Declares delivery |
| Whole-line `pm-github:` plus exact ID | Declares delivery |
| Undeclared canonical body link, including a gap report, follow-up list, or `tracked in` reference, for an otherwise eligible item | `not_delivery`: Mentioned, not delivered |
| Tracker PR URL metadata with no body reference or declaration | No row |
| Closing declaration for a longer ID with the same prefix | Does not deliver the shorter ID |
| Several merged PRs claiming delivery | One explicit `delivery-pr:<canonical PR URL>` item tag wins; otherwise require exactly one claim strictly after the last acceptance-criteria edit; unresolved cases become `needs_review` with all candidates |
| No eligible declaration | No closeout |

Declaration keywords are close, fix, resolve and deliver, including their existing tense forms. Whitespace between declaration and ID is horizontal; a newline cannot join them. Canonical links retain repository, encoding, traversal and exact-ID checks. `PM:` contextual lists do not act as `PM item:` declarations.

The complete selected PR set is evaluated before SDK writes. A `delivery-pr:` tag is an explicit item-owned delivery link and can supply attribution without a body declaration. Multiple tags or a tag outside the selected set cannot silently fall back. Generic `pr_url` metadata remains contextual. Without an explicit delivery link, immutable SDK history determines the last acceptance-criteria change (or item creation when no later edit exists). Exactly one linked merged PR must claim the exact item in its description or commit messages and merge strictly after that cutoff. Unrelated later edits do not move it. Unavailable history holds delivery.

Passing checks do not resolve attribution. Competing claims, equal merge times and multiple post-criteria claims require review even if one has failing checks. A uniquely attributed PR must still satisfy the existing merge and check policy. The selected PR supplies completed_at, resolution, actual_result, close_reason and the close event consistently.

The closeout engine returns one `attribution` entry per selected PR in JSON
and full or compact TOON. Join it to candidate rows by PR number.
`pull_request` is `read` or `unavailable`. `commits` is `read`,
`not_attempted` (for an unreadable or unmerged PR), `refused` (HTTP failure),
`unavailable` (other request failure), or `incomplete` (unverifiable pages
or commit data). The report keeps the first observation of each PR. A later
selection can use new evidence without replacing an earlier observation, and
PRs first selected by a retry add their own entries.

When attribution is unresolved, all candidates for that item appear in
`needs_review` plan rows and the item stays open. The closeout PR presents those
rows inline when they fit. An oversized plan is
available through the PR’s link to the complete privacy-gated report at the
proposed commit. The workflow preserves existing files and tries a filename
with the report's SHA-256 digest when the standard path would stage different
bytes or Git ignores the untracked path. Checkout conversions such as CRLF
preserve reuse when the index and the bytes Git would stage match the report.
The workflow scans the staged tracker before the caller generator runs. It
scans generated changes before the caller policy runs. When one PR wins attribution, superseded candidates remain
`duplicate_selection` skips. The publication keeps their reported gaps and
head-check results. The legacy receipt omits the original commit read for these
candidates, so `commit_evidence.selection` is `unreported`. The workflow rechecks
the PR metadata and complete commit list within a shared time budget and records
`readable`, `unavailable`, or `not_checked` as `commit_evidence.recheck`.
A readable recheck describes current access to the commit list. A policy refusal
uses `refuse` rows and also keeps the item open for review. The separate JSON
review report records the reasons and evidence for holds and refusals. The PR
links to the report. The tracker diff shows the changes proposed by the run.
Both linked reports use ordinary JSON up to 16 MiB. For larger reports, the
link opens a Markdown index with ordered UTF-8 parts. Remove the final marker
and newline from each raw part, then concatenate the remaining bytes in that
order. Verify the recovered JSON against the SHA-256 shown in the index.
The workflow scans the complete report before splitting it and verifies
every part and the index in Git before publication.

`test/closeout-selection.test.ts` uses real SDK trackers, deterministic SDK clocks for creation and criteria edits, synthetic PR/commit metadata, `GIT_CEILING_DIRECTORIES`, and a PATH containing no git. It covers one PR, an earlier claim before changed criteria plus later implementation, ambiguity, explicit overrides, missing history, and commit claims. The historical receipts below describe earlier matcher revisions; their latest-merge behavior is superseded by this policy.

## Regression evidence

`node --test test/closeout-attribution.test.ts` uses real SDK trackers initialized by the pinned CLI in temporary directories. The primary scenarios set `GIT_CEILING_DIRECTORIES` to the directory above the tracker and execute closeout with a PATH containing no git executable. They verify:

1. Real-shaped gap PR 16 plus structured delivery PR 19 selects PR 19. Distinct head SHAs, merge SHAs and check names prove that durable fields and the appended close event agree on the selected PR.
2. Mention-only PRs leave the item in progress and append no close event, even when tracker PR URL metadata points at one.
3. A closing keyword for a different ID sharing the item's prefix leaves the mentioned item open.
4. Multiple declarations select the latest passing merge, including a lower-numbered PR merged later and a later PR with failing checks. Equal-time selection is deterministic.
5. Same-line IDs, punctuation, tabs, multiline negatives, case rules, many-item planning and mention-only reporting remain covered. A standalone structured markdown link declares delivery; appended follow-up prose does not. A separate whole-line closing declaration can upgrade an earlier bare link.

Function-only behavioral reversion restores `runCloseout` from `dc86e83`, the actual defective predecessor of the prior attribution fix, while retaining current helpers and tests. Each of the first three regressions fails an assertion with exit 1: the gap PR wins, mention-only closes, and the shared-prefix mention closes. Restoring the current implementation passes. No test-load failure is counted.

A separate function-only reversion to origin/main's attribution implementation makes the latest-merge regression fail: competing delivery claims close zero items. A narrow prefix-broadening mutation in the current function also makes the shared-prefix regression fail directly. Reverting only the structured-link helper to its first implementation also fails the follow-up-prose negative. These controls distinguish the historical mention bug, the remaining selection bug and the exact-ID boundary.

## Validation

Before the review additions, the complete focused closeout suite passed 99/99, zero failures, cancellations or skips. A focused c8 run measured exact 100/100/100/100 for closeout.ts without exclusions. The pm-linked attribution suite passed 9/9 and its compact control passed 1/1; existing project policy disables result storage, so comments preserve these results.

Both `npm run release:check` and `bun run release:check` completed with exit 0 at code/test head `d8683ff37db274b8fcf569baf97f1c230514a12d`, sequentially with isolated git identity. Each passed 960/960 tests with zero failures, cancellations or skips and exact 100/100/100/100 across all 16 authored modules. Both measured lines/statements 11037/11037, functions 299/299 and branches 3511/3511. All other release-check stages passed, including privacy, zero duplication, production audit, pack dry run, canonical changelog and publish-attestation verification. Source inventory, exclusions, dependency pins, thresholds and helper/test budgets remain unchanged. These receipts precede the review regressions below.

## Review reporting contract

Thread `PRRT_kwDOTbN4pM6ub0vv` identified the metadata-only reporting error in this table and README. References come from canonical body links or standalone declarations. Tracker PR URL metadata alone never creates a candidate. Round 4 corrects candidacy: fully inspected undeclared references are context, independently of merge/check gaps. The documentation now states both conditions.

The additional non-git SDK regression verifies metadata-only input produces an empty plan, leaves the item in progress and appends no close event. Two documentation contract checks cover both corrected locations. Restoring either document alone from `9c08fc2` makes its check fail with `ERR_ASSERTION` (exit 1). Restoring only `runCloseout` from main at review start (`4e18c93`) makes the new SDK regression fail with `ERR_ASSERTION` (one closure instead of zero, exit 1). All reversions were restored. The full PR diff was reviewed for the same reporting-contract error; no additional runtime correction was needed.

`pm test pm-github-uqjf --run --progress --timeout 600` passed attribution 12/12 and the compact control 1/1 with zero failures, cancellations or skips. The unchanged attribution suite passed in 276 seconds after the default 120-second linked timeout expired under host load. Both restored documentation contract checks also passed separately, 2/2.

Both full release gates passed at review code/test head `2fa4571247b5f86b984c588f32b494538a2f89ee`, sequentially with isolated git identity: `npm run release:check` and `bun run release:check` each exited 0 with 963/963 tests, zero failures, cancellations or skips. Each measured exact 100/100/100/100 across all 16 authored modules: lines/statements 11037/11037, functions 299/299 and branches 3510/3510. All remaining release stages passed with unchanged pins, inventory, exclusions and thresholds. Subsequent changes contain only documentation and append-only pm receipts; runtime source and tests remain identical to this gate head.

The item remains in progress for orchestrator verification; its claim is released at handoff. No pm-ado record or history is edited. No merge or package release is performed.

## Acceptance-aware selection regression proof

Only `runCloseout` was replaced with its `f4c29e8` implementation while retaining current helpers and tests. `node --test --test-name-pattern='ambiguous linked merged PRs|explicit delivery link selects|a claim before or equal' test/closeout-selection.test.ts` failed all three assertions (exit 1): ambiguity closed, the explicit override was ignored, and a claim at/before changed criteria closed. Restoring the function passed 3/3 (exit 0). These tests import TypeScript source directly. The restored attribution/selection suites passed 25/25; focused c8 measured exact 100/100/100/100 for `closeout.ts` without exclusions. The review-only workflow regression also passed and proved no automatic landing request.

Unreadable commit messages on a linked mention can hide a competing post-criteria claim. Such uncertainty also holds attribution; an explicit delivery link can resolve it, and a PR merged before the criteria cutoff cannot become a qualifying claim. Removing only the unknown-claim selection guard makes `unreadable later commit claims never permit fallback to an earlier description claim` fail an assertion (exit 1, one closure instead of zero). Restoring it passes that regression and the pre-criteria control, 2/2.


## Incomplete candidates and persistent auto-merge requests

Candidate collection is independent of merge/check eligibility. A merged PR claiming delivery with missing or invalid merge facts, head checks, protection metadata, or commit pages remains in the ambiguity set. A fully inspected mention/link-only PR does not enter that set. Unknown merged flags and timestamps also remain plausible; `--since` fetches uncertain listing entries instead of discarding them. Only a validated timestamp can place a claim before the criteria cutoff. Commit pagination must match the PR detail response's declared commit count; missing counts or truncated pages remain unreadable evidence, including a cut that could hide a declaration after a body mention. Unreadable commit sets also retain possible commit-only links when descriptions contain no references. A failed PR read cannot prove linkage is absent, so it conservatively holds eligible active items with the unreadable PR number. Foreign, terminal, explicitly excluded, epic and active-parent items remain ineligible. An explicit valid item-owned delivery link can still resolve competing candidates, but cannot waive its chosen PR's evidence requirements.

Review rows retain the decision reason, every candidate number and `missing_evidence` entries with the PR number, evidence code and safe reason. Missing merge evidence names the affected fields. The compact PR summary and review artifact retain these gaps. Complete evidence of a failing check holds an otherwise uniquely attributed PR; passing another PR never resolves competing claims.

The workflow explicitly calls `gh pr merge --disable-auto` for owned closeout PRs before any guard, installation, evidence query or caller-check dispatch. Only an existing `autoMergeRequest` is revoked; an unarmed PR needs no disabling mutation. An `always()` cleanup repeats revocation on a hold, no publication, disabled CI, failure or cancellation, including failure after auto-merge was armed during the dispatch step. It uses the caller repository identity and fixed closeout branch, filters out fork heads, and fails before publication if initial revocation is denied. Successful App runs may arm only after caller checks are dispatched and the review hold is clear. The armed flag records only an observed successful arm: a failed or unavailable arm leaves the flag unset, so the always() cleanup revokes any request armed earlier in the same run instead of letting it survive. Held PR bodies state that automatic merge is disabled because attribution needs review.

The early-exit audit covers invalid default refs and inputs, dependency/setup failures, evidence refusals, privacy/health failures, invalid publication credentials, no-op publication, push/PR-write denial, disabled or missing caller workflows, dispatch denial, and dispatch-step failures. Initial revocation protects all pre-publication paths; final cleanup covers failures and cancellation after arming. No existing request is carried across a held update.

The table-driven `incomplete candidate holds attribution` regressions cross merge status, merge SHA, merge timestamp, head SHA, checks, required metadata, PR/commit fetches and pagination failures with another valid claim or none, using real non-git SDK trackers and unchanged-history assertions. `earlier armed auto-merge is disabled before a later hold updates the reused PR` runs the actual workflow bash twice against a stateful GitHub boundary; it verifies revocation before PR editing, final disabled state and the public explanation. `previous auto-merge is revoked on workflow exit` exercises guard, setup, evidence, privacy, no-op, empty-CI, dispatch, maintenance and disable-denial paths.

Fix-only revert evidence is recorded on `pm-github-closeout-attribution`: replacing only `runCloseout` with the pre-round implementation failed the initial 20-case matrix (20 failures, exit 1), including an assertion that one item closed instead of zero. Replacing only both explicit disable operations with no-ops failed the two-run workflow regression with `ERR_ASSERTION` (`true !== false`, exit 1). Both implementations were restored. These controls execute the retained tests and do not count test-load errors as regression proof.


A resolved explicit delivery link cannot leave a `needs_review` row for its closed item. Unreadable PR rows begin as refusals, and only unresolved attribution promotes them to review together with candidate details. Additional real-tracker controls cover six unreadable commit-set conditions with reference-free descriptions, crossed with another valid claim or none; these hold possible commit-only delivery instead of treating missing messages as proof of no link.

Confirmed unmerged PRs discovered while checking uncertain `--since` timestamps use the routine `not_merged` decision. They cannot supply delivery or trigger the workflow's incomplete-merge refusal. `confirmed unmerged references cannot block publication of a unique merged delivery` executes the real workflow with both PR kinds and verifies publication, closure and the compact skip count.

## Item revision binding (review round 2)

Before fetching PR evidence, closeout snapshots each item's document and history. It passes the selected document hash as `expectHash` to the SDK close. The active-host client dispatches the close inside the extension scope that owns the guard. [SDK revision contract](https://github.com/unbraind/pm-cli/issues/1576)

Under the SDK item lock, the guard checks current ownership, the document hash and the history file's inode, size and change time. A peer can restore the original document while advancing history. The guard detects that edit on both the development SDK and the declared floor, which predates native expected revisions. Each automatic dependent unblock must also match its own snapshot.

A revision conflict triggers one fresh delivery selection for the affected item. A unique delivery closes with its current criteria and PR provenance. A peer closure yields `already_terminal`. A second direct conflict produces `needs_review` with `item_revision_conflict` evidence in JSON and TOON. A refused write adds no close or unblock history event.

The read-to-write audit covers delivery tags, generic PR links, body/commit declarations, acceptance-criteria chronology, terminal status, annotations and linked resources. Closeout does not independently mutate tags, links, criteria or comments. The main write path is SDK `close`, which writes completion time, resolution, expected/actual results and close reason together with its immutable history event. SDK close can also auto-unblock dependents: those writes compare each dependent's own snapshot under its item lock. A refused dependent write gets one fresh delivery selection or an explicit hold; a new prerequisite cannot be erased by stale unblocking. Normal SDK close validation, ownership and workflow policies remain active. The guard is request-scoped and cannot leak into an independent caller or tracker.

`test/closeout-revision.test.ts` schedules six peer edits (retag, acceptance criteria, second delivery claim, peer closure, comment, linked documentation) at 17 boundaries: the document snapshot, every PR/protection/rules/checks/statuses/commits fetch for two PRs, history read, completed selection, immediately before close, and inside the close lock. All use real SDK operations in a non-git tracker. The locked edits must be refused; successful close history must chain to the final selected revision and retain matching delivery tag, criteria and PR provenance. Additional controls cover a second change, independent concurrent writes, item-scoped retry, a deleted snapshot and four dependent-update scenarios (unchanged, concurrent prerequisite edit, conflict during re-selection and an independently handled closure). A fixed-clock case restores the original document twice while advancing its history. A dependent created after selection remains blocked with its history intact. A real SDK `history_append` barrier also pauses a peer after its item write but before its history append. `verifyHistoryEntries(history, selectedDocument)` refuses mixed document/history revisions, so old criteria chronology cannot authorize new criteria.

A guard-only behavioral revert retains the observers and removes only the locked hash comparison. The retag and dependent-update regressions both fail: PR 1 provenance survives a retag to PR 2, and stale automatic unblocking erases a peer prerequisite. Restoring the comparison passes both tests. The PM comments retain the exact commands and counts.


## One item decision through publication (review round 3)

Candidate evidence and item decisions have different roles. `CheckGate` retains the original merge/check facts. One `ItemDecision` projects the final item outcome onto every candidate row, including incomplete competitors:

| Final item decision | Candidate role | Report action / code | Publication |
| --- | --- | --- | --- |
| Chosen, with complete passing evidence | Chosen PR | `close` / `head_checks_passed` | Closed item and its chosen provenance |
| Chosen, with complete passing evidence | Every other candidate, regardless of evidence gaps | `skip` / `duplicate_selection` (superseded informational) | Routine skip count and informational candidate evidence |
| Blocking hold | Every candidate | `needs_review` / `needs_review`, all candidate numbers and applicable evidence gaps | Open item and review artifact |
| Close-policy refusal (`workflow_policy_refused`) | Every candidate | `refuse` / `close_refused`, the sanitized SDK reason and missing-field evidence | Open item; the refusal is published in the review artifact and PR summary while the remaining plan still closes |

A failed chosen check cannot designate a winner or hide its peers. A close refusal or second revision conflict also projects a hold across the whole item group. Standalone proven mentions remain `not_delivery`; they do not claim delivery. Confirmed unmerged and otherwise ineligible references keep their existing routine decisions. Re-selection replaces the old item decision before publication.

`item decision end to end: <selection> / <competitor> / <peer>` in `test/closeout-workflow-decisions.ts` has **36 cells**: three selection sources (explicit delivery tag, single post-criteria claim, ambiguous), six competitor states (none, valid, missing merge SHA, failed evidence fetch, failed checks, pagination cut), and two peer schedules (none, retag mid-run). The single-claim case changes acceptance criteria between the two merges. Ambiguity with no competitor uses a delivery selector outside the selected set; otherwise both PRs claim delivery after the criteria cutoff. The peer uses the real SDK to retag to PR 1 during PR 2's evidence fetch, after the item snapshot. A stale attempt that could close must re-select; an already unresolved attempt can remain held.

Each cell runs the real closeout CLI and actual workflow bash through its publication gate, privacy scan, local Git push, and PR-body boundary. It verifies the published tracker bytes and history, one close event or none, closure count, all chosen provenance fields, and the public summary. Exactly one result is allowed: closed item with published chosen-PR provenance, or open item with a published hold listing every candidate. A closure cannot coexist with a refusal or review hold; a held item cannot acquire a close event or request automatic landing. The existing non-git SDK selection/revision tests continue to cover operation without a Git repository.

The fix-only revert restores `closeout.ts` from `4874023`, preserving the previous revision guards and all new tests/workflow code, then rebuilds the package. `node --test --test-name-pattern='item decision end to end: explicit delivery tag / (missing merge SHA|failed evidence fetch) / none' test/closeout-workflow.test.ts` fails both assertions at the workflow gate (0/2 passed, exit 1). Restoring the fix byte-for-byte and rebuilding passes the same two tests through the PM runner with isolated HOME and Git configuration (2/2, exit 0). The exact revert receipt is a comment on `pm-github-closeout-attribution`. The PM-linked focused c8 command passes 286/286 tests and exact 100/100/100/100 for `closeout.ts`, with zero failures, cancellations or skips.

CI runs `40101464708` and `40103921945` each passed 1337/1337 tests in every npm/Bun job on Node 22/26, then all four coverage aggregations exhausted the existing 8192 MiB heap. Those failed gates are retained on `pm-github-vhi6`. The final matrix performs package and scope setup once for each of four immutable disposable input baselines. Before every cell it restores the input and workflow-owned setup environment, clears prior PR receipts, and executes the actual branch-preparation, closeout and publication steps. This preserves the real refusal/privacy gates, leased Git push and body/provenance assertions without repeating package installation, changelog, strict-health or dispatch controls for every table cell. The existing full workflow tests retain those controls. All-source inventory, thresholds and exclusions are unchanged. The independent-reset fix-only proof still fails both tests at their expected publication gates before restoration.

Run `40106191758` passed the complete npm release gate on Node 22 with the prepared baselines, but both Node 26 jobs again passed 1337/1337 tests and exhausted the 8 GiB aggregation heap. The c8 merge process then received a 12288 MiB (12 GiB) heap ceiling before its entry point. The repository is public and its `ubuntu-latest` jobs use [standard public Linux runners with 16 GB RAM](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#standard-github-hosted-runners-for-public-repositories). This resource adjustment retained every test, source, exclusion policy and exact 100% threshold; `pm-github-vhi6` continued to track bounded aggregation. The existing heap-routing regression verifies the flag reaches c8 itself, and the real coverage-fixture tests retain missing-source, incomplete-receipt and threshold-refusal controls. The subsequent [bounded coverage merge](bounded-coverage-merge.md) replaces that temporary setting with c8's incremental merge and a measured 3072 MiB ceiling.


## Delivery candidacy (review round 4)

`deliveryRole` defines candidacy in one place. A delivery candidate claims this item through an explicit `delivery-pr:` tag, a closing declaration referencing it, or a commit claim naming it (including the existing structured trailer grammar). Fully inspected mention-only and link-only PRs are context, reported as `skip` / `not_delivery` in both CLI and publication summaries. Their evidence gaps never hold the item, and neither a later item hold nor an SDK refusal promotes context into a candidate. Unreadable PR or commit evidence remains unresolved because a claim may be hidden. Incomplete evidence on an actual candidate still holds, preserving round 1's safety rule for candidates.

The end-to-end decision table now has **186 cells**: all 36 original selection/evidence/peer rows, plus all 25 ordered primary/competitor claim-kind pairs crossed with the same six competitor evidence states (150 additional rows). Each PR has a claim kind from {closing keyword, delivery tag, commit claim, mention-only, link-only}. The original rows retain their inputs, including the mention-only primary with an unmatched selector in the two ambiguous/no-competitor rows. Those two rows now expect context rather than an invented candidate hold; the other 34 retain their outcomes. Explicit selection tags remain an independent selector. The claim-kind rows use creation as the acceptance cutoff and no peer edit to isolate candidacy. The original rows retain changed-criteria and mid-run retag schedules. Expected totals are 71 closed-and-published deliveries, 87 published holds and 28 context-only runs without publication.

Each row declares its exact expected chosen PR, held candidate numbers and context numbers from its inputs, then asserts closure count, every row's action/code/candidate set, immutable history, all chosen provenance fields, the workflow publication result and public summary. Context-only rows expect no publication. In the retained unmatched-selector/peer-retag row, the independent peer edit stays local; the remote tracker retains its input bytes and no review artifact or close event is published. Missing PR fetches remain unresolved even when fixture intent was context; fully readable merge/check gaps cannot change context into a candidate. A context competitor is listed in a published closure or hold without a refusal code or candidate number.

The non-git `fully inspected context cannot hold a unique delivery` regressions additionally cross missing merge SHA, missing/failed checks, unavailable required metadata, check fetch failure and pagination cuts. `fully inspected mentions are context even without any delivery candidate` verifies an unchanged tracker and no invented ambiguity. Earlier mention-only attribution tests now assert context rows explicitly rather than the incorrect candidate set.

Fix-only revert proof replaces only `closeout.ts` with its pre-round `4dd53552f825b3b42959ae96b9e61b27fe96e900` contents, retaining every new test and workflow change. `node --test --test-name-pattern='fully inspected context|fully inspected mentions' test/closeout-selection.test.ts` then fails 8/8 assertions (exit 1). Restoring the file byte-for-byte passes 8/8 through the PM runner (exit 0). The retained tests import TypeScript source directly, so no rebuild is needed for this proof. The PM comment records the complete receipt.

The PM-linked focused c8 command across `test/closeout.test.ts`, `test/closeout-attribution.test.ts`, `test/closeout-selection.test.ts` and `test/closeout-revision.test.ts` passes **294/294 tests**, exact **100/100/100/100 for closeout.ts**, with zero failures, cancellations or skips.
