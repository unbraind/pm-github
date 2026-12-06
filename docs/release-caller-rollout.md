# Pinned Daily Release rollout

This package delegates release execution to pm-ops v2026.12.05 at
`022e2c20d502a2029cb27479b52726901c1ddee1`. The package uses the matching
released pm-ops validator and explicitly permits empty changelog sections in
generation, checking and release notes. Dependabot covers the SHA through its
root github-actions ecosystem.

Daily preparation and hourly reconciliation keep their existing schedules.
Manual retirement remains opt-in through `retire-unpublished`. Automated
publication continuation supplies the optional string `publication-commit` on
the release tag. The caller uses the documented main-or-`v`-tag ref check so
the release approval expression is true in both phases. The reusable workflow
checks the exact continuation receipt and owns retirement and publication.

Cross-repository npm OIDC was proven by the merged pm-jira pilot in
[run 43639146392](https://github.com/unbraind/pm-jira/actions/runs/43639146392),
as recorded on [pm-ops #272](https://github.com/unbraind/pm-ops/issues/272#issuecomment-6884325024).
The npm trusted publisher names this package repository and its own release.yml.
The first release run must still pass Verify npm will accept this workflow's OIDC identity.
Only the orchestrator merges, dispatches and verifies publication.

The caller contracts replace assertions about removed private release implementation.
Implementation behavior belongs to the pinned pm-ops release harness. Package-owned
approval, script and permission contracts remain checked locally.

Round 2 preserves package changelog and publication checks independently of the
shared release implementation. Obsolete copied-workflow verifiers, planners and
mutation helpers are retired where present; active package hooks remain tested.
Coverage thresholds are unchanged. Package-specific restored tests and exact gate
receipts are recorded in the rollout tracker item.
