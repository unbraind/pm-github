# PM SDK 2026.12.5 upgrade evidence

The base is `88b2987`. The development SDK moves from 2026.11.22 to 2026.12.5. The changelog generator moves to 2026.12.4. The release auditor stays at 2026.11.22. The published peer and manifest minimum is 2026.10.23.

## Failure inventory

The December 4 Node 22 run reported 92 failed assertions and two cancellations. The three Node 26 coverage shards reported a subset of the same failures. The Node 26 aggregate failed its prerequisite check. The original November run identified the 16 importer cases. [December CI jobs](https://github.com/unbraind/pm-github/actions/runs/47295709322) · [Original Node 22 job](https://github.com/unbraind/pm-github/actions/runs/46381550426/job/141721601767)

| Failed file in the Node 22 job | Failures | Assertion or boundary |
| --- | ---: | --- |
| `coverage-remainder.test.ts` | 5 | Source cancellation, provider link, missing planned comments, plain lifecycle and create/close policy refusals |
| `reference-import-identity.test.ts` | 2 | Recheck a changed citation under the writer lock and retain custom and builtin relationship kinds |
| `repeat-import-noop.test.ts` | 1 | Second citation refusal compensates all earlier writes |
| `round-seven.test.ts` | 7 | Annotation refusal for each atomic/gate combination and exactly-once counts for changed, unchanged and mixed entries |
| `round-seventeen.test.ts` | 1 | Peer relink yields the typed owner conflict |
| `closeout-revision.test.ts` | 64 | Retag, criteria and second claim at all 17 boundaries, plus the peer-close, comment and link lock controls. Three more cases cover a second change, withdrawn delivery and item-scoped retry. Seven dependent cases cover changed prerequisites, retry, foreign ownership before and during the run, revision followed by foreign ownership, corrected ownership and persistent foreign ownership. |
| `closeout-workflow.test.ts` | 6 | The decision matrix in `closeout-workflow-decisions.ts` retags mid-run with no competitor, a valid competitor, missing merge SHA, failed evidence fetch, failed checks or a pagination cut |
| `closeout.test.ts` | 1 | Keep actionable guard refusal and redact sensitive details |
| `ownership-consistency.test.ts` | 1 | Refuse a newly competing owner in the locked closeout |
| `changelog-placement.test.ts` | 4 | Sync and closeout regenerate a legacy caller's changelog before and after a release tag |

The two cancelled cases in `closeout-revision.test.ts` exercised interleaved acceptance history and raw evidence-page validation. The history test waited for a service hook that the nested extension-disabled update no longer called.

## SDK boundaries

- **Tracker addressing.** The importer's complete list read supplied the tracker directory as both `pmRoot` and `cwd`. An active SDK extension scope now refuses a different working directory with `invalid_argument_value` and reason `nested_cwd_unavailable`. The SDK-only comparison reproduced the premature refusal on cancellation, relationship registration and annotation counts with both companion pins at their base versions. Import, refresh preview and blocker reads now share the complete-list adapter in `workspace.ts`, which addresses the target with `pmRoot`. Blocker comments use the same path-only addressing. The policy, compensation, ownership and count assertions still exercise their original outcomes. [SDK scope migration](https://github.com/unbraind/pm-cli/blob/main/.agents/pm/issues/pm-zi34i1.toon)
- **Revision-bound closeout.** The SDK-only comparison also reproduced a stale retag decision. Closeout now uses the active-host client in the scope that owns the write guard, passing the selected document hash as `expectHash`. The locked guard checks ownership and document and history revisions for the direct close and automatic dependent updates. It supports the declared floor and catches a change restored to the same document. The second direct conflict yields typed evidence after one fresh selection. The history-barrier fixture dispatches the peer write through its own active host. [SDK expected revisions](https://github.com/unbraind/pm-cli/issues/1576) · [Closeout migration](https://github.com/unbraind/pm-github/pull/318)
- **Changelog policy.** Legacy placement fixtures exercise the real 2026.11.20 generator independently of the development pin. The published-release cases also run 2026.11.27 and 2026.12.4 and check the exact historical contents. [Caller policy change](https://github.com/unbraind/pm-github/pull/340)

The complete Node 22 candidate run also exercised Projects Status sync/import, an atomic reservation race, the canonical changelog drift check and release attestation. Seventeen peer-write fixtures passed a different working directory into an active SDK host. Their shared tracker setup now uses the working directory for initialization and selects the tracker by root for nested writes. The drift fixture edits a generated pending entry so its assertion measures content the writer owns. pm-changelog 2026.12.4 makes pending drift advisory under its default file check. The canonical wrapper maps its existing check flag to the generator’s strict `--check-pending` so edits to pending tracker entries still fail the check. [Published generator policy](https://www.npmjs.com/package/pm-changelog/v/2026.12.4) [Candidate CI](https://github.com/unbraind/pm-github/actions/runs/47519641914)

With pm-ops 2026.12.4, the release auditor refused the existing main-only release contract. Its new caller policy requires an optional publication-commit input and a tag-compatible publication gate. The SDK and patched dependency tree work with pm-ops 2026.11.22, whose attestation gate verified the pinned release delegation. The publisher migration is tracked separately. [Release caller item](../.agents/pm/tasks/pm-github-release-caller-rollout.toon)

## Runtime type review

The fixture creates a real `Investigation` under `investigations/` using a schema registered only in the active host. It checks the certified corpus, the blocker record, and the staged import preview's typed reference receipt. The observational SDK scope retains the host registry and clears the hooks while leaving the working directory alone. Import ownership rechecks, closeout, refresh, blocker, dependency, export, sync, Projects and search corpus reads use that same certified adapter.

On SDK 2026.12.5, reverting only the adapter to the direct extension-disabled list call makes all three observations false while certification still succeeds. The fixed fixture sees all three and invokes zero read hooks on 2026.12.5, 2026.11.22 and 2026.10.23. The packed consumer also checks the runtime-only type on the declared floor.

## Installed dependencies and audit

The trees come from clean installs. The first line of each tree uses `.` for the checkout directory. The targeted glob override applies to the development coverage tool's `test-exclude` dependency. Its declared glob 13 range has no release fixing all three audit advisories. The existing minimatch override moves to the patched 11.x series. The first upgraded graph retained a cross-spawn finding. The final lockfile resolves cross-spawn 7.1.2.

### Before

`npm ls tar glob minimatch --all` exited 0.

```text
pm-github@2026.12.4 .
├─┬ @unbrained/pm-cli@2026.11.22
│ └── tar@7.5.23
├─┬ c8@12.0.0
│ └─┬ test-exclude@8.0.0
│   ├─┬ glob@13.0.6
│   │ └── minimatch@11.0.4 deduped
│   └── minimatch@11.0.4 deduped
└─┬ eslint@10.16.0
  ├─┬ @eslint/config-array@0.23.7
  │ └── minimatch@11.0.4 deduped
  └── minimatch@11.0.4

```

`npm audit --include=dev` exited 1.

```text
# npm audit report

cross-spawn  7.0.0 - 7.1.0
Severity: critical
cross-spawn: Command injection on Windows when spawning batch files - https://github.com/advisories/GHSA-ghv9-86vm-4v8m
cross-spawn: Argument injection on Windows via backslashes before a double quote - https://github.com/advisories/GHSA-m6qr-m48x-3xhh
cross-spawn: Command injection on Windows when the command is not a plain program name or path - https://github.com/advisories/GHSA-w3gc-668g-rf8f
fix available via `npm audit fix`
node_modules/cross-spawn

glob  <=14.0.5
Severity: moderate
Glob: AbortSignal cancellation bypass allows post-timeout filesystem traversal - https://github.com/advisories/GHSA-3g3m-2fjr-6pw4
Glob : `ignore` patterns lack the braceExpandMax limit applied to `pattern` - https://github.com/advisories/GHSA-qxr8-q827-836c
Glob: Absolute `ignore` pattern silently bypassed when `root`/`cwd` path contains braces - https://github.com/advisories/GHSA-c6wh-w8c3-cv3g
fix available via `npm audit fix`
node_modules/glob

minimatch  7.4.0 - 11.0.7
Severity: high
minimatch: Quadratic compile time for long wildcard patterns (regression in 11.0.0 `mergeRows`) - https://github.com/advisories/GHSA-cf2h-pxjq-68xw
minimatch: minimatch.escape() output matches more or less than the literal input - https://github.com/advisories/GHSA-c859-jr93-m5j4
minimatch: Global pattern cache retains large expansions, enabling memory exhaustion - https://github.com/advisories/GHSA-hqmv-qgp3-jx75
fix available via `npm audit fix`
node_modules/minimatch

tar  <=8.0.1
Severity: high
node-tar UnpackSync never completes sync-stream extraction after any failing entry (PEND/UNPEND imbalance) - https://github.com/advisories/GHSA-25mm-r35j-6hgm
node-tar: Symlink containment bypass via nested symlink + '..' (lexical linkpath check) - https://github.com/advisories/GHSA-mhqm-9wj8-w7r4
node-tar: Symlink linkpath containment bypass via entry paths ending in '/.' - https://github.com/advisories/GHSA-jmj2-9c5q-vw73
node-tar: SymbolicLink extraction escapes the extraction directory on non-Windows hosts via a backslash separator differential - https://github.com/advisories/GHSA-hqgx-p3r3-2cfg
node-tar: Symlink linkpath escape check is lexical: '..' after an in-archive symlink creates symlinks outside the extraction directory - https://github.com/advisories/GHSA-gvrf-jx37-rjv5
node-tar: Nested symlink target can escape node-tar extraction root - https://github.com/advisories/GHSA-6wwr-g865-f46r
node-tar: Symlink target escapes the extraction directory through an in-archive symlink chain - https://github.com/advisories/GHSA-4pf9-5fpx-xmr6
node-tar: Symlink containment bypass via chained symlinks lets tar.x() create links that resolve outside the extraction directory (regression since 7.5.5) - https://github.com/advisories/GHSA-3wwj-8j6r-q339
node-tar async extraction deadlocks permanently when an entry's linkpath is a hierarchical relative of its own path - https://github.com/advisories/GHSA-98v3-7xjr-fg83
node-tar: Incomplete NUL-byte truncation in ustar, GNU, and PAX names causes name differentials and async crashes - https://github.com/advisories/GHSA-wpwg-r92p-fjjh
node-tar parses PAX extended headers by newline-splitting instead of length-delimiting, causing record dropping and forged-field injection - https://github.com/advisories/GHSA-rgjp-p5j7-w36x
node-tar: Archive framing differential from PAX size still being applied to GNU/PAX meta entries via ReadEntry and related size/precedence inconsistencies - https://github.com/advisories/GHSA-qv2w-fc3h-pm27
node-tar: ReadEntry pending PAX size reapplication permits metadata-body file smuggling  - https://github.com/advisories/GHSA-p96f-8xj2-g85p
node-tar: Newline injection in PAX extended-header records enables entry-attribute forgery (path overwrite → npm postinstall RCE on Windows) - https://github.com/advisories/GHSA-mpg7-vg3p-wc3m
node-tar: Global PAX extended header injects attacker-controlled linkpath into tar.Parser entries, bypassing strict-mode validation - https://github.com/advisories/GHSA-ffhw-4r4q-5cwv
node-tar: A small archive exhausts memory or CPU through path-reservation bookkeeping - https://github.com/advisories/GHSA-7c32-79xj-j3jp
node-tar crashes the process with an uncaught exception on a 4-byte zstd magic header when the Node runtime lacks native zstd - https://github.com/advisories/GHSA-72fp-85cc-g945
node-tar: Non-finite PAX size (Infinity) bypasses validation, causing extraction entry loss and an uncaught exception when re-packing - https://github.com/advisories/GHSA-ph3c-p786-j4rp
node-tar PathReservations.getDirs() quadratic memory amplification via unbounded symlink linkpath depth — uncatchable OOM process kill - https://github.com/advisories/GHSA-xm6h-2993-3ch9
node-tar: Decompression within the ratio limit is buffered in memory without backpressure, and zero-size entries queue without bound - https://github.com/advisories/GHSA-9hmx-4f52-v64x
node-tar: Denial of service via unbounded memory allocation bypassing maxDecompressionRatio - https://github.com/advisories/GHSA-9239-v992-p74f
fix available via `npm audit fix --force`
Will install @unbrained/pm-cli@2026.12.5, which is outside the stated dependency range
node_modules/@unbrained/pm-cli/node_modules/tar
  @unbrained/pm-cli  2026.8.4 - 2026.12.1
  Depends on vulnerable versions of tar
  node_modules/@unbrained/pm-cli

5 vulnerabilities (1 moderate, 3 high, 1 critical)

To address issues that do not require attention, run:
  npm audit fix

To address all issues, run:
  npm audit fix --force
```

### After the SDK and cross-spawn updates

`npm ls tar glob minimatch --all` exited 0.

```text
pm-github@2026.12.4 .
├─┬ @unbrained/pm-cli@2026.12.5
│ └── tar@8.0.4
├─┬ c8@12.0.0
│ └─┬ test-exclude@8.0.0
│   ├─┬ glob@14.0.6 overridden
│   │ └── minimatch@11.0.10 deduped
│   └── minimatch@11.0.10 deduped
└─┬ eslint@10.16.0
  ├─┬ @eslint/config-array@0.23.7
  │ └── minimatch@11.0.10 deduped
  └── minimatch@11.0.10

```

`npm audit --include=dev` exited 0 after the cross-spawn lockfile update.

```text
found 0 vulnerabilities
```
