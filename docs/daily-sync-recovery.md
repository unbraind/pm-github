# Daily gated sync recovery

For a host compatibility stop, check the installed pm CLI and tested host
range in the job summary. The preflight stops a host below the tested range, an
unreadable or prerelease local CLI, or a release-declared known-incompatible
host; its remedy names the `pm-github-version` hold that selected the release,
or the workflow pin for hold-free callers, while a prerelease local CLI is told
to install a stable release within the tested range instead. A newer-than-tested host does not
stop the run: it logs one warning and continues, and a later apply failure and
this alert lead with that hint, both versions and the remedy, before the
preserved underlying error. Upgrade the pm CLI and both workflow pins together,
using one pm-github release that supports the installed host. Repair an
unreadable caller CLI installation before retrying. See the
[paired upgrade instructions](../README.md#upgrade-the-pm-cli-and-both-workflow-pins-together).

The 2026-10-29 audit read the latest `pm-github-sync.yml` run and each job's logs through the GitHub API. Eleven repositories failed repeat-import verification: pm-beads, pm-brief, pm-gantt-chart, pm-hypothesis, pm-linear, pm-presets, pm-review, pm-slack, pm-slack-standup, pm-starter and pm-ts-starter. Sampled caller logs installed pm-github 2026.10.19. pm-csv failed preview because issue #197 has multiple existing owners; that conflict must remain fail-closed until the owner repairs provenance.

The importer compares both stored and desired fields using the shared SDK-aware type, status, assignment, tag, body and timestamp normalization. It omits each unchanged item from fresh atomic batches and from plain updates. Pending transactions retain their complete plan for recovery. Native comment synchronization still runs when item content is unchanged. Gated dry runs now scan the same rendered plan before returning, including in a plain non-git tracker.

The pm-rl item for GitHub issue #202 reproduced a duplicate native comment with
both published versions 2026.11.25 and 2026.11.26. The compact SDK read hid a
long comment's trailing GitHub ID, which caused an extra `comment_add` history
row and advanced `updated_at`. The merged fix in [#288](https://github.com/unbraind/pm-github/pull/288)
reads the full stored comment. The workflow also passes the gated preview's
`source_snapshot` to both apply and repeat. If the provider evidence changes
or an explicitly selected issue disappears, the run reports source drift and
stops before publication. Start a new run
from a fresh preview. A stable source still has to pass the item and history
diff checks and the privacy scan.

If gated preview reports a missing or invalid `source_snapshot`, check the
selected extension version in the error. Published `2026.11.26` lacks this
contract. Move the caller to a published workflow release with snapshot support
and remove the old `pm-github-version` hold, or set the hold to a compatible
published extension. The workflow stops at preview before import writes or
publication when the selected extension cannot supply a valid snapshot.
An `ambiguous_citation` preview is an ownership refusal. Set `github_url` on
the intended tracker item and start a fresh preview.

SDK 2026.10.25 and 2026.10.28 reset `closed_at` and `updated_at` on an identical forced closed-state update, through both `update` and `commitItemMutations`, as confirmed by standalone synthetic non-git reproductions. The upstream timestamp fix shipped in SDK 2026.10.31 (GH-1628). The reproduction is recorded in [pm-cli issue #1628](https://github.com/unbraind/pm-cli/issues/1628). The package avoids invoking those mutations for normalized no-ops.

The SDK 2026.11.4 recheck exposed a plain-writer mismatch at seed 17: the second identical import changed `updated_at`. GH-1614 makes typed assignment values literal, while legacy CLI `--assignee none` clears the field. Plain create/update now supply assignment fields through `--stdin-json`, preserving literal assignee and milestone names. Native close also clears assignee, so plain finalization restores an explicit source assignee. Link-only owners retain their native assignment. The complete generated repeat-import file and a new open/closed create/update regression pass; reverting the production fix makes the regression fail. Exact byte-snapshot and zero-update assertions remain intact. Atomic rollback after finalization remains separately blocked by pm-cli#1656.

## Source-content triage

No matched values are retained here. No source issue or comment was edited. These are confirmed policy refusals; some are deliberately synthetic examples rather than personal information. The orchestrator owns their source-content remediation.

| Repository | Issue | Field | Rule | Classification |
| --- | --- | --- | --- | --- |
| pm-changelog | #1 | body | absolute-host-path | Absolute paths in command examples |
| pm-changelog | #226 | body | absolute-host-path | Absolute path in an error report |
| pm-ops | #44 | body | absolute-host-path | Absolute paths in reproduction commands |
| pm-swarm | #30 | body | absolute-host-path | Explicit absolute-path scanner examples |
| pm-vcs | #154 | body | absolute-host-path | Absolute paths in an error report |
| pm-context | #154 | body | email-address | Synthetic contact address in a fixture |
| pm-rust | #86 | body | windows-host-path | Windows path in a CI error report |

False positives: pm-web #218 body contains a JavaScript regex; main already distinguished its immediately invoked form. This change also admits stored bare-root regex expressions while continuing to refuse quoted strings and slash-separated host paths. pm-jev #62 body and comment #6473012443 contain an SSH URL's `git` service identity. The email rule now admits that URL form only when a path follows the service host; personal contact identities and bare contact addresses remain refusals. API routes, repository-relative paths, ordinary URL paths and noreply identities are in the must-allow corpus.

## Setup bookkeeping and alerts

Main already isolates workflow-owned attributes and the extension registry before scope checks, and restores the caller's bytes around strict health checks. The installation step now also restores those artifacts if installation fails. Caller edits outside the bounded setup window still refuse publication. Settings and workspace history retain the existing setup handling; successful audit events are not rewritten by this change.

The status job identifies its tracking issue by the `github-actions[bot]` author and the hidden marker `<!-- pm-github-sync-status -->`. It also recognizes legacy bot alerts by exact title. On failure it prefers a marked alert, reopening it if needed, or creates a marked issue if no owned alert exists. Refreshing a legacy alert adds the marker. Recovery closes open owned alerts. Same-title issues from other authors stay untouched and the job summary records how many it skipped. Failed issue-list reads never establish absence, so they cannot create duplicates. The visible body contains a fixed failing-step name, the current-attempt run URL and enumerated rule names. A separate serialized job reads run metadata and executes no caller code.

The caller must grant `issues: write` for alert creation, updates and closure. Existing callers granting `issues: read` can still sync, but receive a warning when an alert write is refused. A Dependabot pin change alone cannot raise that grant. The [GitHub reusable-workflow permission contract](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations#supported-keywords-for-jobs-that-call-a-reusable-workflow) prohibits permission elevation. The caller template and README show the required grant; editing fleet callers is outside this change's authorization.

Regression commands:

```sh
node --test --test-concurrency=2 test/daily-sync-idempotency.test.ts test/daily-sync-privacy.test.ts test/daily-sync-alert.test.ts
node --test --test-concurrency=2 --test-name-pattern='setup artifacts never|failed extension installation|strict health restores|preexisting setup' test/import-gate.test.ts
npm run release:check
bun run release:check
```

Behavioral reversions run only in disposable copies. The original checkout and its append-only tracker history remain intact.

## Real-data validation

Read-only GitHub API snapshots on 2026-10-29 supplied complete issue/comment/timeline sets and tracker archives for each repository below. Gated dry runs used non-git scratch tracker copies. Both versions made zero durable source writes. Private scratch applies then measured the second import's item/history diff; no branch or source tracker was changed.

| Repository | Issues | Initial create / update plan | 2026.10.19 second diff | Candidate second diff |
| --- | ---: | ---: | ---: | ---: |
| pm-gantt-chart | 10 | 3 / 7 | 18 durable files | 0 |
| pm-web | 9 | 6 / 3 | 12 durable files | 0 |
| pm-rl | 1 | 1 / 0 | 0 | 0 |

The candidate's gated previews passed for all three. The released dry run did not perform the new in-memory plan privacy scan; pm-web's historical actual gated refusal is established by the failed job logs, rather than its dry-run result. The pm-rl import comparison establishes data-path stability; the workflow tests separately prove tracked install-bookkeeping restoration and exact publication scope.

## Audited runs

| Repository | Latest run | Failed step |
| --- | --- | --- |
| pm-beads | [run](https://github.com/unbraind/pm-beads/actions/runs/40842674747) | Verify repeat import is a no-op |
| pm-brief | [run](https://github.com/unbraind/pm-brief/actions/runs/40855163943) | Verify repeat import is a no-op |
| pm-gantt-chart | [run](https://github.com/unbraind/pm-gantt-chart/actions/runs/40833766059) | Verify repeat import is a no-op |
| pm-hypothesis | [run](https://github.com/unbraind/pm-hypothesis/actions/runs/40854614297) | Verify repeat import is a no-op |
| pm-linear | [run](https://github.com/unbraind/pm-linear/actions/runs/40853721208) | Verify repeat import is a no-op |
| pm-presets | [run](https://github.com/unbraind/pm-presets/actions/runs/40860888244) | Verify repeat import is a no-op |
| pm-review | [run](https://github.com/unbraind/pm-review/actions/runs/40833732293) | Verify repeat import is a no-op |
| pm-slack | [run](https://github.com/unbraind/pm-slack/actions/runs/40833190647) | Verify repeat import is a no-op |
| pm-slack-standup | [run](https://github.com/unbraind/pm-slack-standup/actions/runs/40842912682) | Verify repeat import is a no-op |
| pm-starter | [run](https://github.com/unbraind/pm-starter/actions/runs/40842789601) | Verify repeat import is a no-op |
| pm-ts-starter | [run](https://github.com/unbraind/pm-ts-starter/actions/runs/40860964301) | Verify repeat import is a no-op |
| pm-csv | [run](https://github.com/unbraind/pm-csv/actions/runs/40843571121) | Preview GitHub to pm plan |
| pm-changelog | [run](https://github.com/unbraind/pm-changelog/actions/runs/40861447409) | Gated GitHub to pm import |
| pm-ops | [run](https://github.com/unbraind/pm-ops/actions/runs/40833936295) | Gated GitHub to pm import |
| pm-swarm | [run](https://github.com/unbraind/pm-swarm/actions/runs/40854616283) | Gated GitHub to pm import |
| pm-vcs | [run](https://github.com/unbraind/pm-vcs/actions/runs/40833106082) | Gated GitHub to pm import |
| pm-web | [run](https://github.com/unbraind/pm-web/actions/runs/40832784926) | Gated GitHub to pm import |
| pm-context | [run](https://github.com/unbraind/pm-context/actions/runs/40833903750) | Gated GitHub to pm import |
| pm-jev | [run](https://github.com/unbraind/pm-jev/actions/runs/40855060531) | Gated GitHub to pm import |
| pm-rust | [run](https://github.com/unbraind/pm-rust/actions/runs/40833731516) | Gated GitHub to pm import |
| pm-rl | [run](https://github.com/unbraind/pm-rl/actions/runs/40833288273) | Gate tracker and regenerated changelog |

When the tracker diff is empty, the job summary still lists the safe title and lifecycle conflict receipts from preview. Review runs with tracker changes include those receipts in the PR body.

A complete import plan can become visible before its publisher finishes flushing the directory. Before starting or resuming an SDK journal, the importer flushes the plan directory and its parents through the tracker root on platforms that support directory fsync. This applies when refresh replays an import too. If the publisher flush fails, it reports the error and retains the visible plan. A peer can finish the flush and safely replay it. A successful publication flush includes removal of the staging name. Live comment-sync leases return their release handle once published, even if a directory flush fails.

A failed directory flush, ownership lease acquisition, or other transient pre-write guard leaves the published original plan in place even when its SDK journal does not exist yet. Retry the original operation after the failure clears. The transaction adapter uses its existing plan-preservation refusal, with a diagnostic identifying the pre-write boundary. A definitive ownership refusal still follows its normal cleanup policy.
