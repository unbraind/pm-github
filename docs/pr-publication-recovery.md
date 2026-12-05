# Recovering gated PR publication

Gated sync and closeout share the PR publication helper from the commit that
defines the reusable workflow. Each privileged step downloads and verifies the
helper against its pinned SHA-256 digest immediately before sourcing it. No
downloaded shell file is shared with earlier caller code. The helper also
handles stale-PR closure on no-op runs and revocation of previous closeout
auto-merge requests. The existing privacy gates and the branch push lease still apply.

If the helper cannot be downloaded or verified, the workflow uses its own
inline cleanup. It reads only the calling repository's automation PRs, checks
ownership, and disarms existing auto-merge requests. A no-op publication may
also close the single stale PR at the tracked head on the default base. The
fallback cannot publish, push, or dispatch CI. The step still fails after
cleanup and reports a typed annotation if it cannot verify the cleanup.

Each PR operation makes up to four attempts within 90 seconds, with a
15-second ceiling per GitHub CLI call. HTTP 408, HTTP 5xx, recognized
transport or transient GraphQL errors, and timeouts back off for 1, 2, then
4 seconds. Rate limits can lengthen the wait, but a permission refusal is
terminal even if rate-limit headers are present. GitHub CLI command wrappers such as create failures and API-call failures
are removed before the shared classifier chooses a recovery path. An
unrecognized error is reported without blindly resending. The closeout finalizer can recover a
transient early revocation or helper load failure. A per-PR refusal does not
prevent revoking other requests and is not retried during cleanup. An
outstanding provider wait stops cleanup for all PRs. If a valid numeric
`Retry-After` cannot fit, no follow-up GitHub request is sent.

Open-PR inventories are filtered by the automation repo owner and head
branch, paginated, and checked locally for the repository and branches. A
short-lived difference between the PR head and the pushed revision uses the
same bounded lookup budget. A lost write response triggers a fresh lookup
before another write, and the last ambiguous attempt can still be reconciled once any required wait
has elapsed.
If a duplicate-create refusal follows a lost response, the workflow confirms
the owned PR's intended title and body without another create. Caller CI
receives a PR number only when the last lookup confirms ownership and the
pushed revision.

If the job reports exhausted retries, it names the failed operation and the
attempt count. After a successful push it also names the retained revision.
Inspect the automation branch and its PR, then rerun the workflow after GitHub
recovers. For a definitive refusal, correct the reported problem before
rerunning. Recovery does not delete or rewind the pushed branch.

When changing the helper, run `sha256sum .github/scripts/pr-publication.sh` and
update the pinned digest in each step that loads it. The structural test checks
the digest and immutable URL in all four steps.
