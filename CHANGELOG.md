# Changelog

## Unreleased

### Removed

- Remove the import path for pm versions that are refused ([pm-github-one-finalization](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-one-finalization.toon))

### Security

- Use a patched glob in the coverage tool ([pm-github-glob-15](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-glob-15.toon))

## 2027.1.2 - 2027-01-02

### Fixed

- Require pm 2026.11.23, because with older versions a command started through the SDK can wait forever (BREAKING: PM CLI 2026.11.23 minimum) ([pm-github-minimum-pm](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-minimum-pm.toon))

### Other

- Leave the histories out of the copy for reads of items ([pm-github-read-without-histories](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-read-without-histories.toon))

### Dependencies

- Bump jscpd ([#483](https://github.com/unbraind/pm-github/pull/483))

## 2027.1.1 - 2027-01-01

### Fixed

- Tests use 1 January 2027 as a date in the future ([pm-github-year-rollover-tests](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-year-rollover-tests.toon))
- Honor the project author in GitHub identity repair ([pm-github-xb1q](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-xb1q.toon))

### Other

- Make the pm-github README runnable offline ([pm-github-o5hm](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-o5hm.toon))

### Dependencies

- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#482](https://github.com/unbraind/pm-github/pull/482))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#484](https://github.com/unbraind/pm-github/pull/484))
- Bump minimatch from 11.0.10 to 11.0.31 ([#478](https://github.com/unbraind/pm-github/pull/478))

## 2026.12.31 - 2026-12-31

### Other

- Run the Bun gate of CI Deep at quick depth ([pm-github-quick-bun-gate](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-quick-bun-gate.toon))

### Closed

- Closed: Dependabot auto-merge has failed at startup on every PR since 2026-12-03: GitHub now restricts pull_request_target by default ([pm-github-github-ee4d59c27b67-431](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-431.toon))
- Closed: Daily gated issue sync is failing ([pm-github-github-ee4d59c27b67-455](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-455.toon))

## 2026.12.30 - 2026-12-30

### Fixed

- Guard stale completed SDK import journals after local tracker files are reset ([pm-github-4a03](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-4a03.toon))
- Importing a closed GitHub issue into a close-policy tracker fails the atomic transaction with an unsafe compensation error ([pm-github-omff](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-omff.toon))
- Dependabot pull requests of pm-github are never merged automatically ([pm-github-merge-on-pull-request](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-merge-on-pull-request.toon))
- Work with pm 2026.12.29 ([pm-github-pm-2026-12-29](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-pm-2026-12-29.toon))

### Closed

- Closed: Document and validate paired upgrades of the bounded sync/closeout workflow pins ([pm-github-github-ee4d59c27b67-269](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-269.toon))

## 2026.12.29 - 2026-12-29

### Fixed

- CI Deep reaches its time limit and an old Bun breaks a time test ([pm-github-deep-native-lane](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-deep-native-lane.toon))
- A long path in an issue holds up the sync ([pm-github-linear-diff-path](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-linear-diff-path.toon))
- A push leaves a card in a column that says the same ([pm-github-board-same-status](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-board-same-status.toon))

### Other

- Say how both workflow pins move together ([pm-github-paired-pins-doc](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-paired-pins-doc.toon))
- Say that sync also takes the repository as its first argument ([pm-github-needed-options](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-needed-options.toon))

## 2026.12.28 - 2026-12-28

### Fixed

- An export closes the issues of finished items ([pm-github-export-closes-finished](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-export-closes-finished.toon))

### Other

- Describe the declarations that the docstring check did not see ([pm-github-docstrings-after-interfaces](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-docstrings-after-interfaces.toon))

### Closed

- Closed: Daily gated issue sync is failing ([pm-github-github-ee4d59c27b67-455](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-455.toon))

## 2026.12.27 - 2026-12-27

### Fixed

- Blocker scan resolves \#N against a reference tag and can report a blocker as cleared ([pm-github-blocker-scan-repo-hint](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-blocker-scan-repo-hint.toon))

## 2026.12.26 - 2026-12-26

### Fixed

- Atomic imports fail with pm CLI 2026.12.24 and newer (BREAKING: PM CLI 2026.10.30 minimum) ([pm-github-journal-reader](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-journal-reader.toon))
- Atomic sync resets the type someone gave an imported item ([pm-github-sync-keeps-curated-type](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-sync-keeps-curated-type.toon))

### Other

- Nightly check fails on a stale line in the pending changelog ([pm-github-stale-unreleased-line](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-stale-unreleased-line.toon))

### Dependencies

- Bump actions/create-github-app-token from 3.4.0 to 3.5.0 ([#446](https://github.com/unbraind/pm-github/pull/446))
- Bump the codeql-action group with 2 updates ([#445](https://github.com/unbraind/pm-github/pull/445))

## 2026.12.25 - 2026-12-25

### Fixed

- Import gate test depends on the directory order that Bun returns ([pm-github-bun-directory-order](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-bun-directory-order.toon))
- Refuse host paths written with a doubled leading slash ([pm-github-8l0i](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-8l0i.toon))

### Other

- Keep the long-line scan checks stable on busy hosts ([pm-github-scan-budget](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-scan-budget.toon))

## 2026.12.24 - 2026-12-24

### Fixed

- Refuse a changelog generator call whose entry is held in a variable ([pm-github-vcdc](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-vcdc.toon))

## 2026.12.23 - 2026-12-23

### Fixed

- Preserve atomic import recovery guards across pm-cli transaction changes ([pm-github-q6dc](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-q6dc.toon))

### Other

- Reuse the provider-identity field scan instead of the copy that jscpd 5.4.4 counts ([pm-github-f2w7](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-f2w7.toon))

### Dependencies

- Bump actions/setup-node from 7.0.0 to 7.2.0 ([#266](https://github.com/unbraind/pm-github/pull/266))
- Bump the dependencies group across 1 directory with 5 updates ([#433](https://github.com/unbraind/pm-github/pull/433))

## 2026.12.22 - 2026-12-22

### Other

- Move the release caller to the newest pm-ops daily-release pin ([pm-github-release-caller-contract](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-release-caller-contract.toon))

## 2026.12.19 - 2026-12-19

### Fixed

- Import must not assign a release whose published changelog omits the item ([pm-github-dwla](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-dwla.toon))

## 2026.12.18 - 2026-12-18

No changes.

## 2026.12.17 - 2026-12-17

### Fixed

- Privacy gate success fixtures depend on the linked worktree's shared Git objects ([pm-github-github-ee4d59c27b67-418](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-418.toon))
- Bun environment snapshot fixture cannot read its own \_\_proto\_\_ key ([pm-github-github-ee4d59c27b67-417](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-417.toon))
- Bun blockers missing-token fixture depends on host gh authentication ([pm-github-github-ee4d59c27b67-415](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-415.toon))
- CI Deep native Bun has independent filesystem injection and context mock failures ([pm-github-github-ee4d59c27b67-409](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-409.toon))
- Nested node:test lint guard flags RegExp.test inside mock.fn callbacks ([pm-github-github-ee4d59c27b67-412](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-412.toon))
- CI Deep test harness assumes Node built-ins under native Bun ([pm-github-github-ee4d59c27b67-411](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-411.toon))

## 2026.12.16 - 2026-12-16

### Fixed

- CI Deep fails in Bun's native test runner: test/closeout.test.ts nests t.test(), which Bun's node:test does not implement ([pm-github-github-ee4d59c27b67-408](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-408.toon))

## 2026.12.15 - 2026-12-15

### Fixed

- Render date verifier probes on initialized empty trackers ([pm-github-5urp](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-5urp.toon))

## 2026.12.14 - 2026-12-14

### Fixed

- Run the release gates through the pinned pm-ops release-gate action ([pm-github-github-db3225403a4b-465](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-db3225403a4b-465.toon))

## 2026.12.13 - 2026-12-13

No changes.

## 2026.12.12 - 2026-12-12

### Fixed

- Atomic label refresh of a closed GitHub mirror uses the native update policy operation ([pm-github-github-ee4d59c27b67-392](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-392.toon))

### Dependencies

- Bump unbraind/pm-ops/.github/workflows/daily-release.yml from 2026.12.06 to 2026.12.07 ([#390](https://github.com/unbraind/pm-github/pull/390))

## 2026.12.11 - 2026-12-11

### Dependencies

- Bump the pm-toolchain group across 1 directory with 3 updates ([#389](https://github.com/unbraind/pm-github/pull/389))

## 2026.12.10 - 2026-12-10

No changes.

## 2026.12.7 - 2026-12-07

### Fixed

- Accept pinned release changelog heading dates ([pm-github-pinned-heading-date-384](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-pinned-heading-date-384.toon))
- Require squash-compatible merge queues in bot workflows ([pm-github-4nt5](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-4nt5.toon))
- Revalidate the live Projects card at tracker tag writes ([pm-github-kh1u](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-kh1u.toon))
- Reconcile and confirm guarded Projects pushes ([pm-github-projects-push-followups](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-projects-push-followups.toon))
- Harden REST export binding durability and import precedence ([pm-github-rest-binding-followups](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-rest-binding-followups.toon))
- Preserve closeout attribution for PRs first selected on retry ([pm-github-bq86](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-bq86.toon))
- Preserve first-pass closeout attribution evidence ([pm-github-closeout-attribution-receipt](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-closeout-attribution-receipt.toon))
- Retry transient annotation preflight reads on legacy mirrors ([pm-github-annotation-preflight-retry](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-annotation-preflight-retry.toon))
- Honor the exhausted GitHub quota reset during PR publication ([pm-github-publication-quota-reset](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-publication-quota-reset.toon))
- Keep ambiguous Projects attachments unconfirmed ([pm-github-project-attachment-retry](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-project-attachment-retry.toon))
- Finish bounded recovery for gated PR publication ([pm-github-publication-retry-followups](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-publication-retry-followups.toon))
- Align gated import duplicate checks and link unambiguous delivery references ([pm-github-import-duplicate-preflight](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-import-duplicate-preflight.toon))
- Validate Projects v2 board-import previews against tracker workflow policy ([pm-github-github-ee4d59c27b67-324](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-324.toon))
- Bound gated issue sync PR bodies and preserve review evidence ([pm-github-github-ee4d59c27b67-319](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-319.toon))
- Validate remaining reference-identity review edge cases after PR 233 ([pm-github-reference-identity-followup](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-reference-identity-followup.toon))

### Dependencies

- Bump actions/create-github-app-token from 3.3.0 to 3.4.0 ([#293](https://github.com/unbraind/pm-github/pull/293))
- Bump the dependencies group with 2 updates ([#373](https://github.com/unbraind/pm-github/pull/373))
- Bump the codeql-action group across 1 directory with 2 updates ([#292](https://github.com/unbraind/pm-github/pull/292))

## 2026.12.6 - 2026-12-06

### Fixed

- Fix guarded Projects Status writes and receipts ([pm-github-projects-346](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-projects-346.toon))
- Recheck the tracked PR revision before fallback closure ([pm-github-fallback-close-head](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-fallback-close-head.toon))
- Verify generated scope code before workflow steps load it ([pm-github-verify-workflow-scope](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-verify-workflow-scope.toon))
- Recover gated sync and closeout PR publication after transient GitHub GraphQL failures ([pm-github-pr-publication-retry](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-pr-publication-retry.toon))
- Harden the sharded Node 26 gate ([pm-github-node26-shard-gate](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-node26-shard-gate.toon))
- Recheck live GitHub comment markers after import planning ([pm-github-annotation-marker-recheck](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-annotation-marker-recheck.toon))
- Require published changelog preservation for tracker-only workflows ([pm-github-580r](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-580r.toon))
- Projects pull-only sync overwrites native Status edits made after planning ([pm-github-github-ee4d59c27b67-320](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-320.toon))
- Upgrade the PM SDK and preserve importer policy and revision-bound closeout ([pm-github-github-ee4d59c27b67-317](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-317.toon))

### Other

- Adopt the released reusable Daily Release caller ([pm-github-release-caller-rollout](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-release-caller-rollout.toon))

### Dependencies

- Bump the codeql-action group across 1 directory with 2 updates

## 2026.12.4 - 2026-12-04

### Dependencies

- Bump the dependencies group across 1 directory with 3 updates ([#312](https://github.com/unbraind/pm-github/pull/312))

## 2026.11.30 - 2026-12-02

No changes.

## 2026.11.29 - 2026-11-29

No changes.

## 2026.11.28 - 2026-11-28

No changes.

## 2026.11.27 - 2026-11-27

### Fixed

- Preflight gated sync and closeout host compatibility ([pm-github-sync-host-compatibility](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-sync-host-compatibility.toon))

## 2026.11.26 - 2026-11-26

No changes.

## 2026.11.25 - 2026-11-25

### Fixed

- Publish declared generated artifacts with gated tracker changes ([pm-github-generated-sync-artifacts](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-generated-sync-artifacts.toon))

## 2026.11.24 - 2026-11-24

No changes.

## 2026.11.23 - 2026-11-23

### Other

- Adopt pm-cli 2026.11.22 host-aligned SDK behaviour ([pm-github-sdk-1122](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-sdk-1122.toon))

## 2026.11.19 - 2026-11-20

### Fixed

- Honor caller changelog policy in gated sync and closeout ([pm-github-xcr3](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-xcr3.toon))

## 2026.11.18 - 2026-11-18

### Fixed

- Admit GitHub issue mirrors in strict trackers with deferred fields ([pm-github-wzvn](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-wzvn.toon))

## 2026.11.17 - 2026-11-17

### Other

- Apply Fleet CI v2 quick PR and deep validation tiers ([pm-github-ci-v2](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-ci-v2.toon))

## 2026.11.16 - 2026-11-16

No changes.

## 2026.11.15 - 2026-11-15

### Fixed

- Default reusable workflows to their own release (migration: drop pm-github-version); warn on explicit holds ([pm-github-workflow-own-release](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-workflow-own-release.toon))
- The gated sync holds a runner for up to two hours while it waits for caller CI it competes with for the same pool ([pm-github-fxhd](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-fxhd.toon))

### Other

- Close delivered pm items and reserve in progress for active work (2026-10-24) ([pm-github-rv9m](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-rv9m.toon))

## 2026.11.14 - 2026-11-14

### Fixed

- Keep GitHub reference tags separate from import identity (BREAKING: PM CLI 2026.10.23 minimum) ([pm-github-reference-identity](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-reference-identity.toon))
- Exclude PR owners in every supported explicit URL field during refresh ([pm-github-pr-url-alias-followup](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-pr-url-alias-followup.toon))

## 2026.11.12 - 2026-11-12

### Dependencies

- Bump jscpd ([#232](https://github.com/unbraind/pm-github/pull/232))

## 2026.11.11 - 2026-11-11

### Fixed

- Explain scheduled install mismatches and preserve redacted command failure diagnostics ([pm-github-o9r7](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-o9r7.toon))
- Packed projection fixture cleanup can mask its own test outcome ([pm-github-mes8](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-mes8.toon))
- Minimum-SDK consumer fixture installs development-tool peers it cannot satisfy ([pm-github-gevp](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-gevp.toon))

### Security

- Reusable Dependabot merge workflow with complete commit provenance ([pm-github-dependabot-merge](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-dependabot-merge.toon))

### Other

- Bound lifecycle compensation quarantine to verified SDK pins ([pm-github-toolchain-1110](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-toolchain-1110.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#227](https://github.com/unbraind/pm-github/pull/227))
- Bump the codeql-action group across 1 directory with 2 updates ([#222](https://github.com/unbraind/pm-github/pull/222))
- Bump entities from 8.1.0 to 9.0.0 ([#209](https://github.com/unbraind/pm-github/pull/209))
- Bump the pm-toolchain group across 1 directory with 3 updates ([#194](https://github.com/unbraind/pm-github/pull/194))

## 2026.11.4 - 2026-11-04

### Fixed

- Make repeated gated imports byte-identical for closed items ([pm-github-repeat-noop](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-repeat-noop.toon))
- Reusable workflows fail after pm package install when callers pin zero-padded release tags like v2026.11.02 ([pm-github-4gak](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-4gak.toon))
- Allow public technical forms in the tracker privacy gate ([pm-github-01n8](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-01n8.toon))
- Resolve an unrelated unreachable commit identity reported by whole-store privacy checks ([pm-github-privacy-store-followup](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-privacy-store-followup.toon))

### Other

- Bound coverage aggregation memory and compare default-heap CI behavior ([pm-github-vhi6](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-vhi6.toon))
- Approve or amend the noreply identity on the normalize-release-tag-version branch commit ([pm-github-8mkc](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-8mkc.toon))

### Dependencies

- Bump eslint ([#217](https://github.com/unbraind/pm-github/pull/217))

## 2026.11.2 - 2026-11-02

### Dependencies

- Bump @types/node ([#208](https://github.com/unbraind/pm-github/pull/208))

## 2026.11.1 - 2026-11-01

### Fixed

- Scheduled closeout reads required checks from the branch summary instead of failing every fleet caller ([pm-github-6g0m](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-6g0m.toon))

### Dependencies

- Bump the codeql-action group across 1 directory with 2 updates ([#200](https://github.com/unbraind/pm-github/pull/200))

## 2026.10.30 - 2026-10-30

### Fixed

- Make scheduled closeout and sync refusals actionable ([pm-github-3it2](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-3it2.toon))

## 2026.10.29 - 2026-10-29

### Added

- Capture selected GitHub discussion passages as reviewed native Decisions ([pm-github-selected-discussion-decisions](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-selected-discussion-decisions.toon))

## 2026.10.28 - 2026-10-28

### Added

- Preview exact GitHub label migration impacts (BREAKING: PM CLI 2026.10.17 minimum) ([pm-github-2e38](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-2e38.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#191](https://github.com/unbraind/pm-github/pull/191))
- Bump the pm-toolchain group across 1 directory with 3 updates ([#186](https://github.com/unbraind/pm-github/pull/186))

## 2026.10.27 - 2026-10-27

No changes.

## 2026.10.26 - 2026-10-26

### Added

- Validate selected GitHub issue forms before export ([pm-github-ix5j](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-ix5j.toon))

### Changed

- Use the pm SDK for GitHub import lifecycle persistence ([pm-github-d26g](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-d26g.toon))

### Other

- Point the npm homepage at the package catalog and link the author ([pm-github-o846](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-o846.toon))

### Dependencies

- Bump jscpd ([#185](https://github.com/unbraind/pm-github/pull/185))

## 2026.10.25 - 2026-10-25

### Fixed

- Hold ambiguous merged-PR delivery until attribution is verified ([pm-github-closeout-attribution](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-closeout-attribution.toon))

## 2026.10.24 - 2026-10-24

### Fixed

- Publish tracker sync after restoring workflow-owned setup artifacts ([pm-github-sync-setup-artifacts](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-sync-setup-artifacts.toon))

## 2026.10.23 - 2026-10-23

### Added

- Require opt-in before adopting cited GitHub issue items ([pm-github-cited-issue-adoption](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-cited-issue-adoption.toon))
- Explore provider identity collisions and approve scoped provenance repairs ([pm-github-identity-collisions](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-identity-collisions.toon))
- Reconcile authenticated GitHub webhooks through a durable deduplicating inbox ([pm-github-webhook-inbox](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-webhook-inbox.toon))
- Let reusable workflows carry their own release version ([pm-github-znig](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-znig.toon))
- Preserve imported GitHub lifetimes, closure evidence and release attribution while linking cross-provider items ([pm-github-c093](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-c093.toon))
- Refresh only already-linked GitHub items without importing new ones ([pm-github-ullj](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-ullj.toon))

### Fixed

- Derive release merge wait from CI duration and refresh a safe main advance once ([pm-github-release-merge-wait](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-release-merge-wait.toon))
- A publish spelled through a package runner was invisible to the attestation gate, so an unattested one read as clean ([pm-github-5igz](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-5igz.toon))
- PM CLI filtered native Bun tests falsely report an empty run ([pm-github-2ao1](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-2ao1.toon))
- Stabilize the watchdog startup probe under concurrent coverage ([pm-github-sah1](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-sah1.toon))
- Explain privacy matches and distinguish bare-root regex literals during gated sync ([pm-github-xhtp](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-xhtp.toon))
- The changelog gate stamps an untagged version with the current date, so its verdict flips every midnight with no commit ([pm-github-m8vj](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-m8vj.toon))
- Closeout workflow tests race the detached telemetry flush when removing their temporary global root ([pm-github-aplb](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-aplb.toon))
- Keep reusable workflow operands out of executable positions in attestation scans ([pm-github-7c95](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-7c95.toon))
- Keep automated sync and closeout PRs current and dispatch caller checks ([pm-github-8r7c](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-8r7c.toon))
- Reject malformed effective-rule discriminators before closeout ([pm-github-b141](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-b141.toon))
- Preserve legacy GitHub ownership across copied provider examples ([pm-github-b143](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-b143.toon))
- Release timeout must report current workflow approval state ([pm-github-b145](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-b145.toon))
- The daily release regenerates the changelog with a different status filter than release:check, so an open changelog-unreleased item delivered since the last tag fails the release ([pm-github-l1ot](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-l1ot.toon))
- Require explicit delivery attribution before merged-PR closeout ([pm-github-uqjf](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-uqjf.toon))
- Closeout changelog generation attributes new deliveries to an old package release ([pm-github-lfcf](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-lfcf.toon))
- The release job authenticated with a stored npm token that expired, so publishing stopped while every other gate stayed green ([pm-github-m8u2](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-m8u2.toon))
- A release run bumped and committed a new version every night while publishing was impossible, because the only externally-failable step runs last ([pm-github-yq1d](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-yq1d.toon))

### Other

- Enable GitHub CodeQL code scanning ([pm-github-sx18](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-sx18.toon))
- Certify pm-github with PM CLI SDK 2026.9.26 ([pm-github-6vcq](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-6vcq.toon))
- Certify pm-github on PM CLI/SDK 2026.10.4 and consolidate pending dependency updates ([pm-github-julo](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-julo.toon))
- Audit copied fleet release workflows for canonical generation and one daily publication ([pm-github-sagl](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-sagl.toon))
- Adopt the released gated sync caller in fleet repositories ([pm-github-aiok](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-aiok.toon))

### Closed

- Closed: Gate historical identities and host-path privacy across every Git object ([pm-github-zqad](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-zqad.toon))
- Closed: The daily release cannot build a changelog once the tracker outgrows the default output budget ([pm-github-ypi5](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-ypi5.toon))

### Dependencies

- Bump the pm-toolchain group across 1 directory with 3 updates ([#161](https://github.com/unbraind/pm-github/pull/161))
- Bump the codeql-action group with 2 updates ([#170](https://github.com/unbraind/pm-github/pull/170))
- Bump eslint ([#156](https://github.com/unbraind/pm-github/pull/156))
- Bump the pm-toolchain group with 3 updates ([#155](https://github.com/unbraind/pm-github/pull/155))

## 2026.10.19 - 2026-10-19

### Fixed

- Refuse closeout when required-check metadata is unverified ([pm-github-f1ev](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-f1ev.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#153](https://github.com/unbraind/pm-github/pull/153))
- Bump the pm-toolchain group with 2 updates ([#135](https://github.com/unbraind/pm-github/pull/135))

## 2026.10.16 - 2026-10-16

### Added

- Add a reusable gated closeout PR workflow ([pm-github-0x3y](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-0x3y.toon))
- Let reusable sync choose its npm project directory ([pm-github-z5z1](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-z5z1.toon))

### Fixed

- Refuse reusable sync runs outside the caller default branch ([pm-github-q4uz](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-q4uz.toon))

### Dependencies

- Bump the codeql-action group with 2 updates ([#136](https://github.com/unbraind/pm-github/pull/136))

## 2026.10.15 - 2026-10-15

### Added

- Close pm items delivered by merged pull requests with verifiable GitHub evidence ([pm-github-t4i2](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-t4i2.toon))
- Regenerate caller changelogs and dispatch required CI for gated sync PRs ([pm-github-wrmt](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-wrmt.toon))

### Fixed

- closeout cannot close items in trackers that require structured close fields ([pm-github-2o9k](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-2o9k.toon))

### Dependencies

- Bump @toon-format/toon ([#123](https://github.com/unbraind/pm-github/pull/123))

## 2026.10.14 - 2026-10-14

### Added

- Select GitHub issue imports and cap list volume ([pm-github-6srd](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-6srd.toon))
- Revalidate blocked items against the live state of their GitHub blockers ([pm-github-fmrf](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-fmrf.toon))

## 2026.10.13 - 2026-10-13

### Dependencies

- Bump the pm-toolchain group across 1 directory with 3 updates ([#117](https://github.com/unbraind/pm-github/pull/117))
- Bump the dependencies group with 3 updates ([#118](https://github.com/unbraind/pm-github/pull/118))

## 2026.10.9 - 2026-10-09

### Dependencies

- Bump pm-ops ([#113](https://github.com/unbraind/pm-github/pull/113))

## 2026.10.8 - 2026-10-08

### Added

- Fail-closed privacy gate for automated GitHub issue imports and one reusable sync workflow ([pm-github-f1at](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-f1at.toon))

### Fixed

- Bound native Bun CLI repeats of a completed public atomic import ([pm-github-hptv](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-hptv.toon))

### Other

- Reach exact all-source coverage and include every operational script ([pm-github-9cjx](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-9cjx.toon))
- Auto-merge green Dependabot updates and group the pm toolchain into one daily PR ([pm-github-u9df](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-u9df.toon))

### Closed

- Closed: Root CI runs skip the read-only-directory comment-sync fixtures visibly instead of failing them ([pm-github-rap0](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-rap0.toon))

### Dependencies

- Bump @babel/eslint-parser ([#111](https://github.com/unbraind/pm-github/pull/111))
- Bump @unbrained/pm-cli ([#110](https://github.com/unbraind/pm-github/pull/110))

## 2026.10.4 - 2026-10-04

No changes.

## 2026.9.26 - 2026-09-26

### Other

- Certify pm CLI 2026.9.23 and adopt the guarded pm-ops merge-driver launcher ([pm-github-d2az](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-d2az.toon))

### Dependencies

- Bump the codeql-action group across 1 directory with 2 updates ([#96](https://github.com/unbraind/pm-github/pull/96))

## 2026.9.22 - 2026-09-22

### Fixed

- A publish that npm accepts late is reported as failed and the GitHub Release is skipped on bun mirror lag ([pm-github-7okj](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-7okj.toon))

### Other

- Certify pm CLI 2026.9.21 and install merge drivers through the canonical pm-ops launcher ([pm-github-7azo](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-7azo.toon))

## 2026.9.19 - 2026-09-19

### Dependencies

- Bump the codeql-action group across 1 directory with 2 updates ([#90](https://github.com/unbraind/pm-github/pull/90))

## 2026.9.18 - 2026-09-18

### Other

- Certify pm CLI 2026.9.17 ([pm-github-ksq2](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-ksq2.toon))

## 2026.9.13 - 2026-09-13

### Other

- Certify pm CLI 2026.9.12 and the pm-ops 2026.9.11 auditor ([pm-github-u95z](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-u95z.toon))

### Dependencies

- Bump @types/node from 26.4.0 to 26.5.1 ([#84](https://github.com/unbraind/pm-github/pull/84))
- Bump pm-changelog from 2026.9.6 to 2026.9.8 ([#85](https://github.com/unbraind/pm-github/pull/85))

## 2026.9.11 - 2026-09-11

### Other

- Certify pm CLI 2026.9.10 and pick up the canonical auditor fixes the lockfile was holding back ([pm-github-drwr](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-drwr.toon))

## 2026.9.9 - 2026-09-09

### Fixed

- github import --dry-run runs the action verb into the title and emits a dangling comma when an issue has no labels ([pm-github-github-ee4d59c27b67-35](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-github-ee4d59c27b67-35.toon))

## 2026.9.8 - 2026-09-08

### Security

- Consume the canonical attestation gate instead of carrying a copy of it ([pm-github-u5qc](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-u5qc.toon))

### Other

- Harden the attestation consumer suite to match the rest of the converged fleet ([pm-github-xqgi](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-xqgi.toon))

## 2026.9.6 - 2026-09-06

### Fixed

- Match the release-date control heading as a grammar and escape the probe version ([pm-github-bi6l](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-bi6l.toon))

### Other

- Pin the pm toolchain and assert the changelog-date flag by difference ([pm-github-c5i4](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-c5i4.toon))

### Dependencies

- Bump pm-ops from 2026.8.17 to 2026.8.31 ([#73](https://github.com/unbraind/pm-github/pull/73))

## 2026.9.4 - 2026-09-04

### Security

- The Link-header parser backtracks polynomially, so one hostile pagination header stalls every repository sync in the fleet ([pm-github-494f](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-494f.toon))

## 2026.9.1 - 2026-09-01

### Fixed

- Group codeql-action bumps into one pull request to end the split-PR deadlock ([pm-github-11qm](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-11qm.toon))

### Dependencies

- Bump @types/node from 26.3.0 to 26.4.0 ([#66](https://github.com/unbraind/pm-github/pull/66))
- Bump the codeql-action group with 2 updates ([#67](https://github.com/unbraind/pm-github/pull/67))

## 2026.8.31 - 2026-08-31

### Closed

- Closed: Pin pm-changelog 2026.8.30 before the next release ([pm-github-g9g0](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-g9g0.toon))
- Closed: Regenerate the changelog after the release tag was created ([pm-github-5wzr](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-5wzr.toon))

## 2026.8.29 - 2026-08-29

### Fixed

- A failed provenance publish silently falls back to an unattested one ([pm-github-i5b8](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-i5b8.toon))
- Fix release publish ordering ahead of protected main push ([pm-github-v2kt](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-v2kt.toon))
- BREAKING: pm-github now requires pm CLI 2026.8.20 or newer; older hosts may fail installation or runtime validation ([pm-github-iswq](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-iswq.toon))

### Closed

- Closed: Validate pm CLI development dependency bump ([pm-github-j8zh](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-j8zh.toon))
- Closed: The publish-attestation gate misses a publish routed through an unquoted shell variable ([pm-github-tko1](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-tko1.toon))

### Dependencies

- Bump @unbrained/pm-cli from 2026.8.20 to 2026.8.25 ([#58](https://github.com/unbraind/pm-github/pull/58))
- Bump @types/node from 26.2.0 to 26.3.0 ([#59](https://github.com/unbraind/pm-github/pull/59))

## 2026.8.18 - 2026-08-18

### Fixed

- Refuse incomplete pm item corpora before GitHub imports, exports, and syncs ([pm-github-ep0u](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-ep0u.toon))

## 2026.8.17 - 2026-08-17

### Fixed

- The manifest declared a pm CLI floor of 2026.7.28 while peerDependencies required 2026.8.3, so the CLI enforced a weaker minimum than npm ([pm-github-7d1h](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-7d1h.toon))

## 2026.8.16 - 2026-08-16

### Fixed

- A github command can silently lose its preflight credential gate when the override scope drifts from the mutating command set ([pm-github-4ga9](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-4ga9.toon))

### Dependencies

- Bump pm-ops from 2026.8.8 to 2026.8.10 ([#37](https://github.com/unbraind/pm-github/pull/37))
- Bump pm-changelog from 2026.8.6 to 2026.8.12 ([#39](https://github.com/unbraind/pm-github/pull/39))
- Bump @types/node from 26.1.2 to 26.2.0 ([#38](https://github.com/unbraind/pm-github/pull/38))

## 2026.8.15 - 2026-08-15

### Fixed

- Scope preflight override to pm-github's owned commands ([pm-github-yhhz](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-yhhz.toon))

## 2026.8.10 - 2026-08-10

### Fixed

- Propagate the docstring gate entry guard fix ([pm-github-wb4q](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-wb4q.toon))
- The mandatory docstring gate could skip its own scan and still exit zero ([pm-github-wxob](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-wxob.toon))

### Other

- Adopt the canonical pm-ops docstring gate ([pm-github-pbxd](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-pbxd.toon))

### Closed

- Closed: Converge changelog generation and verification on replace mode ([pm-github-8f60](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-8f60.toon))

## 2026.8.7 - 2026-08-07

### Other

- Gate CI on strict tracked pm project health ([pm-github-eh1h](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-eh1h.toon))

## 2026.8.4 - 2026-08-04

### Other

- Resolve pm-changelog to the release that derives release dates in UTC ([pm-github-9m6j](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-9m6j.toon))

### Closed

- Closed: Fix terminal transitions for pm-cli 2026.8.3 close_reason enforcement ([pm-github-rwq9](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-rwq9.toon))

## 2026.8.1 - 2026-08-01

### Dependencies

- Bump @types/node from 26.1.1 to 26.1.2 ([#26](https://github.com/unbraind/pm-github/pull/26))
- Bump pm-changelog from 2026.7.25 to 2026.7.28 ([#25](https://github.com/unbraind/pm-github/pull/25))

## 2026.7.30 - 2026-07-30

### Other

- Raise pm-github sync coverage from 76% toward the 100% mandate ([pm-github-n3z3](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-n3z3.toon))

## 2026.7.29 - 2026-07-29

### Added

- Enforce a real coverage gate by running tests against TypeScript sources ([pm-github-uv1a](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-uv1a.toon))

### Other

- Adopt pm-cli 2026.7.29 ([pm-github-801z](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-801z.toon))

## 2026.7.28 - 2026-07-28

### Other

- Adopt pm-cli 2026.7.28 ([pm-github-b646](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-b646.toon))
- Adopt pm-cli 2026.7.27 in pm-github ([pm-github-iai5](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-iai5.toon))
- Eliminate all 37 any usages from pm-github source with real GitHub Projects V2 GraphQL types and typed handler contexts ([pm-github-1wka](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-1wka.toon))

## 2026.7.27 - 2026-07-27

### Removed

- Adopt pm-cli 2026.7.26 typed authoring contracts and remove the any-cast defineExtension shim ([pm-github-zjxx](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-zjxx.toon))

## 2026.7.26 - 2026-07-26

### Other

- Enable governance duplicate-detection advisory mode and adopt pm-cli 2026.7.25 ([pm-github-suxt](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-suxt.toon))

### Closed

- Closed: Documented install command fails: pm install github.com/unbraind/pm-github cannot resolve an entry file ([pm-github-q6ql](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-q6ql.toon))

## 2026.7.25 - 2026-07-25

### Other

- Adopt --respect-item-release in changelog scripts and bump pm-changelog to 2026.7.24 ([pm-github-w7m7](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-w7m7.toon))

### Closed

- Closed: Import dies with an unexplained pm list-all failed on any tracker over 1 MiB, and non-atomic --dry-run previews every issue as a create ([pm-github-tn92](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-tn92.toon))
- Closed: CHANGELOG omits the shipped --link-deps feature and mislabels 2026.7.23 work as Unreleased ([pm-github-px45](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-px45.toon))

### Dependencies

- Bump pm-changelog from 2026.7.18 to 2026.7.23 ([#10](https://github.com/unbraind/pm-github/pull/10))
- Bump @unbrained/pm-cli from 2026.7.22 to 2026.7.24 ([#11](https://github.com/unbraind/pm-github/pull/11))

## 2026.7.23 - 2026-07-23

### Added

- Import --link-deps: map GitHub issue-body dependency references (Blocked by/Depends on/Blocks \#N) into pm dependency edges + emit ordering-cycle advisory via collectNewOrderingCycleWarnings ([pm-github-hdai](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-hdai.toon))

### Closed

- Closed: Recommend pm merge reconcile (2026.7.22) over raw history-repair in Multi-agent merge safety docs ([pm-github-wpit](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-wpit.toon))

## 2026.7.22 - 2026-07-22

No changes.

## 2026.7.21 - 2026-07-21

### Other

- Make GitHub issue imports atomic and crash-resumable ([pm-github-1jez](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-1jez.toon))

## 2026.7.18-1 - 2026-07-18

### Other

- Serialize marker-dedupe read-and-append across concurrent imports ([pm-github-503u](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-503u.toon))
- Harden release bun-verify so registry-mirror lag cannot block the GitHub release ([pm-github-i6af](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-i6af.toon))

## 2026.7.18 - 2026-07-18

### Dependencies

- Bump @unbrained/pm-cli from 2026.7.12 to 2026.7.17 ([#3](https://github.com/unbraind/pm-github/pull/3))
- Bump pm-changelog from 2026.7.12 to 2026.7.15 ([#2](https://github.com/unbraind/pm-github/pull/2))
- Bump actions/setup-node from 6 to 7 ([#1](https://github.com/unbraind/pm-github/pull/1))

## 2026.7.17 - 2026-07-17

### Added

- Opt-in native comment sync (GitHub comments → pm comments collection) ([pm-github-p9gp](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-p9gp.toon))

## 2026.7.13-1 - 2026-07-13

### Fixed

- Route GitHub export dry-run preview to stderr so stdout stays valid JSON ([pm-github-urs1](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-urs1.toon))

### Other

- Spawn pm.cmd via shell on win32 in export test workspace helper ([pm-github-1nlw](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-1nlw.toon))

## 2026.7.13 - 2026-07-13

### Added

- Productionize GitHub Projects v2 bidirectional sync ([pm-github-jkr6](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-jkr6.toon))
- GitHub Projects v2 bidirectional sync (import/sync/list/fields) ([pm-github-y27r](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-y27r.toon))
- Full pm ecosystem production pass for pm-github ([pm-github-9eei](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-9eei.toon))

### Security

- Resolve final Projects v2 review findings ([pm-github-0g3p](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-0g3p.toon))

### Other

- Full-cycle hardening wave: pm-github ([pm-github-mdcw](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-mdcw.toon))

### Closed

- Closed: Export --apply aborts the whole batch on the first failed item ([pm-github-q3lk](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-q3lk.toon))
- Closed: export --apply exits 0 even when every item fails to write ([pm-github-77wj](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-77wj.toon))

### Dependencies

- Bump pm-changelog from 2026.7.10 to 2026.7.12 ([#30](https://github.com/unbraind/pm-github/pull/30))

## 2026.7.11 - 2026-07-11

### Other

- Adopt current pm SDK and TypeScript 7 toolchain ([pm-github-sq5l](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-sq5l.toon))

## 2026.7.10 - 2026-07-10

No changes.

## 2026.7.7 - 2026-07-07

No changes.

## 2026.7.6 - 2026-07-06

### Fixed

- Fix release CI ordering (publish-before-tag) ([pm-github-cexq](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-cexq.toon))

### Other

- Align Node engine with pm CLI runtime ([pm-github-zinh](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-zinh.toon))
- Regenerate CHANGELOG after pm close item ([pm-github-um6d](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-um6d.toon))

## 2026.6.14 - 2026-06-14

No changes.

## 2026.6.13-1 - 2026-06-13

No changes.

## 2026.6.13 - 2026-06-13

### Other

- Daily Release publish step runs prepublishOnly post-tag: align npm publish with --ignore-scripts ([pm-github-za4r](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-za4r.toon))

## 2026.6.10 - 2026-06-10

No changes.

## 2026.6.9 - 2026-06-09

No changes.

## 2026.6.8 - 2026-06-08

No changes.

## 2026.6.7 - 2026-06-07

### Added

- Preserve GitHub not-planned closures as canceled pm items ([pm-github-54tv](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-54tv.toon))

### Other

- Harden release readiness checks ([pm-github-1r09](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-1r09.toon))
- Align package dependencies to pm CLI/SDK 2026.6.6 ([pm-github-ctqq](https://github.com/unbraind/pm-github/blob/main/.agents/pm/chores/pm-github-ctqq.toon))

## 2026.6.4 - 2026-06-04

### Added

- Import GitHub author + timestamps, rate-limit visibility, --skip-drafts ([pm-github-v0c3](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-v0c3.toon))

## 2026.6.3 - 2026-06-03

### Added

- Domain-max SDK enhancement: idempotent import, sync, preflight, renderer ([pm-github-mdlp](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-mdlp.toon))

### Changed

- Idempotent import: match by github_number, update not duplicate; populate schema fields ([pm-github-fhiv](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-fhiv.toon))

### Fixed

- FIX: add 'preflight' to manifest capabilities (activation-breaking bug) ([pm-github-qndb](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-qndb.toon))

### Other

- Search provider maps remote matches to LOCAL items only ([pm-github-o7jl](https://github.com/unbraind/pm-github/blob/main/.agents/pm/decisions/pm-github-o7jl.toon))
- Export defaults to dry-run; real writes need --apply AND --repo ([pm-github-epdt](https://github.com/unbraind/pm-github/blob/main/.agents/pm/decisions/pm-github-epdt.toon))
- Provenance scheme: gh:owner/repo\#N tag (lowercased), reused as-is ([pm-github-ggt3](https://github.com/unbraind/pm-github/blob/main/.agents/pm/decisions/pm-github-ggt3.toon))
- Unit tests + functional verification + README + decisions ([pm-github-f3xf](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-f3xf.toon))
- Export: dry-run default + upsert existing issues by provenance ([pm-github-fv0x](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-fv0x.toon))
- github search provider (search capability) ([pm-github-5sbx](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-5sbx.toon))
- github validate diagnostics command ([pm-github-rroh](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-rroh.toon))
- Tests + functional verification against real public repo (idempotent re-import) ([pm-github-2u0d](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-2u0d.toon))
- Rate-limit/backoff handling (Retry-After / X-RateLimit-Reset) + useful afterCommand hook ([pm-github-rx1q](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-rx1q.toon))
- renderers capability: register 'github' output format (pm items as GitHub-issue markdown) ([pm-github-vvov](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-vvov.toon))
- pm github sync: push pm status -\> GitHub close/reopen, guarded by token+--repo+--dry-run ([pm-github-yted](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-yted.toon))
- Import issue comments via --with-comments (append to item body) ([pm-github-kvl1](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-kvl1.toon))
- Production-readiness audit 2026-05-28 ([pm-github-0y40](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-0y40.toon))

## 2026.6.2 - 2026-06-02

### Added

- Adopt full SDK capability surface: native importer/exporter, schema fields, afterCommand hook, richer import flags ([pm-github-gh83](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-gh83.toon))

## 2026.6.1 - 2026-06-01

### Fixed

- Thrown errors lacked exitCode → runtime re-invoked handler (double fetch) ([pm-github-fgay](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-fgay.toon))

## 2026.5.31 - 2026-05-31

No changes.

## 2026.5.30 - 2026-05-30

No changes.

## 2026.5.29 - 2026-05-29

### Added

- Production-harden gh-issues import ([pm-github-lixc](https://github.com/unbraind/pm-github/blob/main/.agents/pm/features/pm-github-lixc.toon))

### Fixed

- Failed imports exited 0 (broke automation) ([pm-github-msh0](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-msh0.toon))
- Issue list truncated at one page (no pagination) ([pm-github-v4la](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-v4la.toon))
- Importer was unauthenticated (60 req/hr, no private repos) ([pm-github-gtnp](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-gtnp.toon))
- --dry-run silently wrote items instead of previewing ([pm-github-2u31](https://github.com/unbraind/pm-github/blob/main/.agents/pm/issues/pm-github-2u31.toon))

## 2026.5.28 - 2026-05-28

### Added

- Add publish retry + provenance fallback to release workflow ([pm-github-4ouy](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-4ouy.toon))

## 2026.5.27 - 2026-05-27

### Added

- Add bun-install verification to release workflow ([pm-github-np9v](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-np9v.toon))

## 2026.5.26 - 2026-05-26

### Fixed

- ci: fix release workflow step ordering ([pm-github-pnr1](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-pnr1.toon))

### Other

- Release readiness hardening for pm-github ([pm-github-kc0d](https://github.com/unbraind/pm-github/blob/main/.agents/pm/tasks/pm-github-kc0d.toon))
