# Recovering gated PR publication

Gated sync and closeout share the PR publication helper from the commit that
defines the reusable workflow. Each privileged step downloads and verifies the
helper against its pinned SHA-256 digest immediately before sourcing it. No
downloaded shell file is shared with earlier caller code. This also covers stale-PR lookup and closure on
no-op runs, and the closeout lookups and writes that disarm earlier auto-merge
requests. The existing privacy gates and the branch push lease still apply.

Each PR operation makes up to four attempts within 90 seconds, with a
15-second ceiling per GitHub CLI call. Transient server failures and timeouts
back off for 1, 2, then 4 seconds. Rate-limit responses can lengthen the wait.
If GitHub's retry delay cannot fit, the attempt stops without sending another
request. HTTP 4xx responses other than rate limits do not retry. The closeout
finalizer can recover a transient early revocation failure or helper download
failure, but does not repeat a definitive refusal or bypass a rate-limit wait.

A lost write response triggers a fresh lookup before another write. Publication
checks the same repository, head branch, base branch and pushed revision. It
does not create again if the intended PR already exists, or edit another PR
when the original target changes. Caller CI receives the PR number only after
the final lookup confirms ownership and the pushed revision.

If the job reports exhausted retries, it names the failed operation and the
attempt count. After a successful push it also names the retained revision.
Inspect the automation branch and its PR, then rerun the workflow after GitHub
recovers. For a definitive refusal, correct the reported problem before
rerunning. Recovery does not delete or rewind the pushed branch.

When changing the helper, run `sha256sum .github/scripts/pr-publication.sh` and
update the pinned digest in each step that loads it. The structural test checks
the digest and immutable URL in all four steps.
