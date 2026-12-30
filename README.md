# pm-github

A true **round-trip** GitHub Issues integration for [pm-cli](https://github.com/unbraind/pm-cli): import, export, status-sync, search, and validate.

Import issues from any GitHub repo as pm items, export pm items back to GitHub (safely, dry-run by default), push status changes upstream, reach GitHub from `pm search`, and track GitHub provenance on each item. Works unauthenticated (60 req/hr); set `GITHUB_TOKEN`/`GH_TOKEN` or run `gh auth login` for 5000 req/hr and private repos.

---

## Issue import identity

A `gh:owner/repo#N` tag always means a mention. Any number of items may share it; it never establishes ownership or causes a conflict, even beside explicit provenance. Ownership comes from whole-value GitHub URL fields, leading legacy native declarations, repository plus issue number, GitHub `external_ref`, or a proven importer-created `<prefix>-github-<repo-hash>-<N>` ID. The ID's repository hash must match the importer's SHA-256 repository hash; existing importer author/metadata proves creation. Legacy items without `github_number` therefore still match in place. A reference may supply a repository candidate for checking that hash, but neither its repository nor number becomes a claim. Contradictory explicit/ID claims or competing owners refuse in-scope items with `github_import_owner_conflict`, naming the claims and remedy. Scope is selected IDs, board candidates or incoming import targets; unrelated owner conflicts warn with both item IDs. Declared issue numbers, URL numbers and verified importer suffixes must agree and be positive safe integers; invalid native declarations produce no claim and a warning. An explicit `github_url` can select a local owner in the absence of a verified mirror. Its value must be the whole issue/PR URL; prose before or after it never grants ownership. Generic `links`, `external_links`, `external_url` and `provenance` URLs remain references. Legacy descriptions beginning with `GitHub issue <url>` or `GH issue #N: <url>` retain ownership through their first URL, including trailing prose and punctuation; they need no `github_link_only` marker. Copied provider markers cannot displace an established direct GitHub owner.

Full content mirroring requires durable creation provenance (`author: pm-github` or `github_import: true`); an ID pattern never proves who created an item. New imports record their package creator at creation, while records without creation proof retain curated content. Other linked items keep their title, description, type/folder, body, creation time and existing tags; imports merge GitHub provenance, lifecycle, and native comments/annotations (existing completion time stays). Body-mode comments on a curated item are stored as native annotations so its body stays intact. Source closures before local creation stay in `github_closed_at`. Cross-provider links retain their provider lifecycle. Title/state conflicts appear in the sync PR body for review.

### Occupied import IDs

A deterministic ID is a destination, never permission to overwrite its occupant, even when it also carries a matching reference tag. Every existing target must still name the incoming issue through authoritative provenance or a proven importer-created ID with a verified repository hash. An occupied ID owned by another issue or a curated/unowned item refuses with `github_import_owner_conflict`, naming the requested and current owners. Restore intended provenance only when the item belongs to this issue; otherwise use a different configured ID prefix or tracker, preserving the existing item and history. The importer does not allocate suffixes, keeping IDs and re-imports stable. The same check protects previews, plain/atomic writes, refresh, recovery, metadata, annotations and dependency updates; closeout checks every eligible item and refuses GitHub owners outside its delivery repository. Native writes recheck agreement and uniqueness against current metadata inside the item lock, including gated replay. First links using supported provider backlinks or explicit citation adoption retain their existing authorization rules, and never override an established GitHub owner.

Dry runs read a real tracker and validate the same ownership destinations as apply; they never mutate item documents, history or transaction plans. All atomic imports, including ungated ones, require a passing privacy preflight before publishing a plan or starting the transaction. After an item transaction commits, recoverable annotation failures are reported as `commentWriteFailures`. A project guard refusal fails the command with its original code. Both retire the committed recovery plan so a later normal sync can repair missing annotations. Gated callers still refuse incomplete side data before publication. Each changed or unchanged entry synchronizes annotations once. Ambiguous dependency owners remain unresolved and are reported as `ambiguous_github_dependency_owner`, rather than selecting the first claimant.

Contradictory explicit identities remain readable for diagnosis, but ownership checks refuse their import or closure before writes, naming both targets and the correction. Case, trailing slashes, and equivalent issue/PR URL spellings normalize to one identity. Every supported explicit URL alias shares the parser's issue/PR kind, so refresh excludes PRs regardless of alias spelling. GitHub URLs use shared URL/path-segment parsing, including repositories named `issues` or `pull`, `www.`, trailing slashes, queries and fragments. Interrupted atomic imports require a saved passing privacy preflight and a fresh passing scan before replay; failed or missing verdicts refuse before writes. They replay their durably saved original entries, ordered mutations, targets, comments, and dependency inputs before fetching current GitHub data; a missing or invalid original plan refuses recovery. A subsequent normal sync can apply newer source data. Ownership preflight refusals remove a staged plan only when no SDK journal exists; journal-backed plans stay available for recovery. After the SDK commits, recovery checks current GitHub ownership before removing its saved plan. If a native restore leaves only the original citation, recovery reports `github_import_owner_conflict` and keeps the plan and journal for inspection. Every plan deletion flushes its directory through the shared durable-state platform policy.

Status sync and export updates use explicit upstream ownership too. Shared reference tags never select an existing remote target. The deprecated `--allow-reference-tags` flag is accepted for compatibility and has no effect; competing explicit owners refuse before remote writes, including owners outside `--ids`. Exporting a reference-only item proposes a new issue. Import, replay, refresh, closeout, dependency links, outbound sync/export and issue associations all use the same ownership-claims check; conflicting or competing claims refuse before a write. Dependency ambiguity reports `ambiguous_github_dependency_owner` and writes no edge. See the [complete call-site inventory](docs/identity-ownership-inventory.md).

## Installation

```bash
pm package install npm:pm-github --global
```

> The `npm:` prefix is required. A bare `pm package install pm-github` resolves only a local
> directory or a bundled alias, never the registry, and a
> `github.com/unbraind/pm-github` source cannot work either — pm copies a GitHub
> source as-is without building it, and this repository does not commit `dist/`.

## Close items delivered by merged pull requests

Agents can use `pm github closeout` to replace manual post-merge tracker cleanup.
It resolves `--repo` or `PM_GITHUB_REPO` through the existing
repository resolver, and uses the normal `GITHUB_TOKEN` / `GH_TOKEN` / `gh auth`
token resolution. Use repeatable `--pr` numbers **or** `--since` with an ISO date
or timestamp including a timezone. `--since` selects merge times inclusively,
drains the closed-PR listing, and verifies each selected PR individually.

```sh
# Agent: inspect the plan first. No tracker writes happen by default.
pm github closeout --repo owner/repo --pr 42 --pr 43 --skip pm-deferred --json
# Apply the reviewed selection; repeatable --skip always excludes those ids.
pm github closeout --repo owner/repo --pr 42 --pr 43 --skip pm-deferred --apply
# Incremental sweep, including merges exactly at the cutoff.
PM_GITHUB_REPO=owner/repo pm github closeout --since 2026-10-01T00:00:00Z --json
```

Only `https://github.com/owner/repo/blob/main/.agents/pm/<folder>/<id>.toon`
links in PR bodies are recognized. Percent-encoded names and nested SDK tracker
folders are supported; malformed encodings and traversal segments are ignored. Repository comparisons ignore case. Links to
other repositories, unknown ids, closed/canceled items and `--skip` ids produce
explicit skip rows. A whole-line `Closes <item-id>` or `pm-github: <item-id>`
declaration, a closing keyword before the canonical item link, or a structured
`PM item: <item-id-or-canonical-link>` line declares delivery. Spaces and tabs
are allowed; declarations cannot span lines. Matching uses the complete item ID,
so `Closes pm-x-extra` cannot deliver `pm-x`. Undeclared canonical links in the
PR body, including links in follow-up lists (`PM:`), can produce `not_delivery`
rows for otherwise eligible items with the reason "Mentioned, not delivered".
Tracker PR URL metadata with no body reference or declaration produces no row.

A merged PR is a delivery candidate only when it claims the item through an explicit
`delivery-pr:` tag, a closing declaration, or a commit claim naming the item.
A fully inspected mention-only or link-only PR is context: it remains listed as
`skip` / `not_delivery`, never enters the candidate set, and its merge/check gaps
cannot hold another delivery. Unreadable PR or commit evidence remains unresolved
because it may hide a claim; a known candidate's incomplete evidence still holds.

Closeout never breaks a delivery tie by PR number or merge order. Prefer one explicit
item tag linking the delivery PR, for example:

```sh
pm update pm-x --add-tags delivery-pr:https://github.com/example/project/pull/19
```

The tagged PR must be in the selected PR set and pass the merge and head-check gates.
Ordinary `pr_url` metadata remains contextual. Without an explicit tag, exactly one
linked merged PR must declare the item in its description or commit messages and
merge strictly after the last acceptance-criteria edit in the item's SDK history.
Creation is the cutoff when no later criteria edit exists; comments and unrelated
updates do not move it. Missing or unverifiable history cannot establish chronology.
Unreadable commits on an otherwise qualifying mention also hold selection: they may hide another claim. A failed check on the unique PR never permits fallback to an earlier delivery.

Unresolved attribution produces `needs_review` rows listing every linked candidate
PR number, leaving the item and its history unchanged. Multiple or unmatched explicit
tags also require review. The reusable workflow makes the rows and candidates
available inline or in the report linked from the closeout PR. An all-held run
proposes a privacy-gated review report and, for an oversized body, the
complete actionable plan. It leaves tracker items and their history intact.
All completion fields and the appended close event use the selected PR's merge
time, merge SHA, head SHA and check evidence.

**A mention is not delivery.** PR bodies routinely link follow-ups, epics and
related work for context, so a link alone never closes an item. An item is
closed only when:

- its delivery is selected by an explicit item tag or a unique claim after the last criteria edit; a canonical link may be preceded on the same
  line by a GitHub-style closing keyword: `Closes`, `Fixes`, `Resolves` or
  `Delivers` (and their tense forms), for example `- Closes [pm-x](…/pm-x.toon)`;
- it is not an `Epic`; epics close when their children are done;
- it has no non-terminal child items.

Each refused item gets a skip row naming the rule, so the plan shows why
deferred follow-ups stay open. `--skip` still excludes any id unconditionally. Items are read through a certified complete SDK
corpus, including terminal items.

A PR must be merged and have complete merge facts. Required head checks from
classic branch protection and active branch rulesets must conclude **success**;
missing, pending, neutral, skipped, failed or app-mismatched required checks
prevent closure. Required legacy commit-status contexts must succeed too, using their
latest status. Check-run, status and ruleset pages are fully read. Rulesets are
read through GitHub's [effective branch rules API](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch).
The check policy reflects the rules readable at invocation time.

Classic required checks come from the administration-only protection endpoint when the
token can read it. Otherwise they come from the [branch summary](https://docs.github.com/en/rest/branches/branches#get-a-branch)
(`protection.required_status_checks`), which repository read access returns. Scheduled
callers using `GITHUB_TOKEN` therefore need no declared names. A protected branch whose
summary omits its required checks stays unavailable.

When classic or ruleset requirements stay unreadable (HTTP 403/404), the row is ineligible
with `required_checks_unverified`. Observed green runs cannot prove that every
required context ran. Supply `--required-checks $'test (22)\ntest (26)'` (Bash) to declare a
newline-separated set of required context names when metadata is unavailable.
Every declared context must conclude **success** on the exact head (or have a
successful latest legacy status); missing, pending, neutral or skipped contexts
refuse closure. Readable requirements remain enforced, including app bindings.
This **declared** policy does not require unrelated optional runs to succeed.
When both metadata sources are readable, declarations do not replace their policy.

With fully readable metadata and no required contexts configured, the report
labels the **fallback** rule: at least one head check run must exist, every run
must complete with `success`, `neutral` or `skipped`, and latest legacy statuses
must succeed. Missing, malformed or incomplete evidence and other metadata errors
fail closed. The plan reports which rule was used.

TOON lists actionable `close`/`refuse` rows individually and summarizes routine skips
as counts by stable code, for example `skipped: {already_terminal: 30,
other_repository: 10, duplicate_selection: 5}`. Explicit exclusions use
`explicit_skip`. Only checks for actionable rows are shown. Use `--full` for every
plan row and selected PR check. Global `--json` always returns the full shape
`{command, repo, dry_run, plan, checks, attribution, closed, failed}`. Each full plan row is
`{item, pr, action: "close" | "skip" | "needs_review" | "refuse", code, reason}`. Codes distinguish
`head_evidence_unavailable`, `incomplete_merge`, `head_checks_failed`, and
`head_checks_passed` without parsing explanations. `checks` reports each PR's rule,
verdict, explanation and successful check names. Both JSON and TOON keep
`attribution` by PR number, including superseded candidates. It records the
first PR metadata and commit-read outcomes independently of the final item
decision, head checks and any later re-selection.

`head_checks_passed` remains the success code for all passing policies; `rule: "declared"` proves the caller-declared contexts,
while repository required-check metadata was unavailable. Dry-run rows describe intended
closes; `closed` counts writes only with `--apply`. `--dry-run` overrides
`--apply`. All API planning finishes before the first SDK close. Individual SDK
refusals become skip rows containing a diagnostic code (or a generic failure
class), without raw error prose, paths or lock-owner identities. Remaining
closes continue. A deterministic close-policy refusal (the SDK refusing with
`workflow_policy_refused`, for example a completeness policy that requires
fields on the item) becomes a `refuse` row with code `close_refused`, projected
onto every candidate of that item: the item stays open, the refusal does not
count into `failed`, and the run keeps closing the remaining plan and
publishing its branch; the reusable workflow's review artifact lists the
refusal so it stays visible. Other close failures still count into `failed`,
and `closed` counts successful
writes. After processing everything, any failed close produces a `CommandError`
with exit code 1 and the complete JSON report in its message. Eligibility skips
alone do not fail the command. Inspect the report before retrying.

The SDK close reason is a JSON string containing **only** verified facts:
`{pr, url, merge_commit_sha, head_sha, merged_at, checks}`. `checks` contains the
sorted unique names that actually succeeded at that head; neutral/skipped runs
are not described as passed. PR body, title and comments are never persisted.
For both default and strict close validation, the SDK always receives the three
structured close fields it supports, without overriding tracker policy:

- `resolution`: `Delivered by <PR URL> (merge <sha12>, head <sha12>)`.
- `expected_result`: the item's own acceptance criteria verbatim when present;
  otherwise `Delivered by the linked pull request, merged after its head check gate passed.`
- `actual_result`: `Merged at <time>; required checks satisfied; successful head checks:
  <names>` when branch protection or rulesets name required checks (the list holds every
  successful head check, optional ones included). Under the declared policy it reads
  `Merged at <time>; caller-declared checks concluded success; repository required-check
  metadata was unavailable; successful head checks: <names>`. Under the fallback rule
  (fully readable, empty policy) it reads
  `Merged at <time>; no readable required checks, so every
  completed head check run had to succeed, be neutral or be skipped; successful checks:
  <names>`, or `…; no check reported success` when only neutral or skipped runs exist.
  Only the verified merge time, the applied check policy and sorted successful check
  names are used; no platform, coverage or test-execution claims are made.

Item titles never supply any of these fields. Existing tracker acceptance
criteria remain the only prose source; PR body and comments supply no field text.
Completion time is the GitHub merge time. Repeating a completed selection skips
terminal items and performs zero additional tracker writes. The command edits
only the tracker; commit it with its history and regenerate the caller's
changelog in a closeout PR. The [automated closeout workflow](#automated-closeout-workflow)
performs that daily review-PR preparation for fleet repositories.

## Authenticated webhook reconciliation

`pm github webhook receive <owner/repo> --payload delivery.json --delivery <id>
--event issues --signature <sha256=...>` accepts explicitly supplied deliveries.
Set `PM_GITHUB_WEBHOOK_SECRET` through your secret manager. Exact payload bytes
are authenticated before any write; a durable inbox deduplicates delivery IDs.

`pm github webhook reconcile <owner/repo> --limit 20` reads current GitHub state
for already-linked issues and returns compact proposals with lifecycle deltas.
It never applies the event's lifecycle or changes items. Out-of-order events
therefore cannot reopen a closed item. Output defaults to TOON; add `--json`
for JSON. Signature and storage refusals include typed codes and remedies.

Use `pm github refresh <owner/repo> --dry-run` to review full changes and
`--atomic` to apply a fresh polling read. Polling remains the recovery route
for missed deliveries or unavailable webhooks. Back up the ignored durable
`github-webhooks` directory inside your tracker. See the
[CLI and typed SDK example](docs/webhook-inbox.md) for deployment, crash recovery,
retention and supported-event details.

## Issue-form completion contracts

`pm github form` reads one explicitly selected repository issue form through the
GitHub Contents API. It compiles requirements before export; it never writes to
GitHub or changes an item. Select a revision explicitly (prefer a commit SHA for
reproducibility). Requirements follow [GitHub's form schema](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-githubs-form-schema).

```sh
pm github form --repo unbraind/pm-cli \
  --form .github/ISSUE_TEMPLATE/feature-request.yml --form-ref main \
  --form-bindings docs/issue-form-bindings.json --compile --json

pm github form --repo unbraind/pm-cli \
  --form .github/ISSUE_TEMPLATE/feature-request.yml --form-ref main \
  --item pm-123 --form-bindings docs/issue-form-bindings.json \
  --form-answers docs/issue-form-answers.json --json

pm github export --repo unbraind/pm-cli --ids pm-123 \
  --form .github/ISSUE_TEMPLATE/feature-request.yml --form-ref main \
  --form-bindings docs/issue-form-bindings.json \
  --form-answers docs/issue-form-answers.json --dry-run --json
```

The [bindings example](docs/issue-form-bindings.json) maps form IDs to current
native item fields; the [answers example](docs/issue-form-answers.json) supplies
the dropdown selection. Explicit answers override bindings. Native text fields
(including custom fields) and string arrays are read through the SDK, without
coercion. Numbers, objects and nested arrays refuse as answers. Status bindings
are literal text; this feature does not infer lifecycle meaning. Required text
must contain non-whitespace content. Text supports `required` and `min_length`
(Unicode code points, after CRLF/CR normalization); dropdowns support `required`,
exact option membership, uniqueness and single/multiple selection. Defaults and
placeholders do not count as confirmed answers. Markdown elements are display
context and are omitted from the issue body. Fields without IDs use `field-N`,
where N is their one-based position in the form body.

IDs accept Unicode letters/numbers, `_` and `-` (1..100 characters). Names such as
`toString`, `constructor`, `__proto__`, `hasOwnProperty` and `valueOf` are ordinary
IDs, choices and binding names. Answer and binding maps preserve every own key;
inherited properties never supply answers or defaults. Invalid answer objects
refuse by value shape, without rejecting these names or changing prototypes.

Unknown keys, validators or element types refuse explicitly as `unsupported_form`.
This includes checkboxes, uploads, rendered/code textareas, dropdown defaults,
assignees, project routing and issue types. Duplicate IDs, labels or options
also refuse. The supported top-level keys are `name`, `description`, `title`,
`labels`, and `body`; `title` is a UI preset and the native pm title remains the
exported title. Form labels augment exported labels. Missing/invalid answers
produce `incomplete_answers`, exit 2, and **one** checklist of at most 20 repairs
plus an omitted count. A batch validates all selected items before any POST or
PATCH, so one incomplete item yields zero remote writes. Pass the same form
flags to `export --apply` only after reviewing the preview. Form exports use the same creation fence and delivery receipts as other REST exports.

Normal form output is compact host-rendered TOON (`--json` selects JSON): contract,
binding names, counts and repair evidence, without item contents or answer values.
`--compile` returns the contract even before answers are supplied. Limits are
128 KiB YAML/JSON files; 100 elements, map entries or choices; 200 characters per
label/choice; 32,768 characters per answer; `min_length` 0..32,768; 64 KiB UTF-8
rendered issue body. Arrays must be dense and numeric validators finite integers.
Input and output size refusals use `invalid_form_input`; inaccessible forms and
items use `form_unavailable` and `item_unavailable`. Remedies use the host SDK's
structured error context (`nextSteps` and `why`).

The typed SDK exports `IssueFormInput`, `IssueFormContract`, `IssueFormReport`,
`IssueFormRefusalCode`, `compileIssueForm(input)`,
`completeIssueForm(pmRoot, input)` and `readRepositoryIssueForm(selection, reader, apiBase)`:

```ts
import { completeIssueForm, type IssueFormInput } from "pm-github";

const input: IssueFormInput = {
  repo: "owner/repo", ref: "commit-sha", path: ".github/ISSUE_TEMPLATE/bug.yml",
  yaml: selectedRepositoryFormYaml,
  item: "pm-123", bindings: { problem: "description" },
  answers: { version: "stable" },
};
const { report, body } = await completeIssueForm(pmRoot, input);
// report.ok is completion evidence for this read; body is the validated export text.
```

There are no saved plans, leases, idempotency keys, or retries in the completion
adapter. Every call re-reads native state, and the semantic form digest is only
a source identifier. Imports and sync do not use this opt-in export adapter.

## Label migration impact plans

Preview an exact GitHub label rename or explicit consolidation across stored
provider tag occurrences, declared import filters and local export mappings:

```sh
pm github labels plan --input label-migration.json --limit 10 --json
pm github labels plan --input label-migration.json --approve <approval>
```

Start with the [JSON example](docs/label-migration.json) and
[SDK/CLI contract](docs/label-migrations.md). Provider node IDs stay distinct even
when their names normalize to the same native tag. Complete counts accompany a
bounded page of exact affected item/policy identities and explicit choices.
Checking an application plan revalidates current label IDs and SDK revisions;
both commands are read-only. Filters/mappings must be explicitly inventoried.
Provider policy names match without case (`bug`, `BUG`, `BuG`); node IDs stay
distinct. Exports and issue-form label composition use the same comparison,
keeping the first spelling of each effective provider label.
Provider label names use the importer's exported `githubLabelsToTags` conversion:
a label named `one,two` produces tags `one` and `two`. Stored native tag elements
use only SDK array-tag normalization: a literal `one,two` remains one tag and
matches neither `one` nor `two`. Tag rows retain the destination label
in `after` and expose its complete native expansion in `after_tags`, including
an empty array when the destination produces no tags. Approval checks use the
same conversion and refuse unresolved tag choices across every affected row.

## Selected discussion decision capture

Turn explicitly selected GitHub **issue-comment** passages into reviewable native
Decisions with author attribution, source revision and exact quoted spans. Start
with [the selection example](docs/discussion-capture-example.json), then review:

```sh
pm github discussion capture --input selection.json --json
pm github discussion capture --input selection.json --approve REVIEWED_DIGEST --json
```

Only spans carrying `marked: true` are eligible. Empty selections write nothing;
unmarked prose is never interpreted as a decision. Apply re-reads current source
and native history, refuses stale approvals, and preserves existing captures on
retry. Quotes remain inert JSON data. Independent invalid records have bounded
refusal/remedy rows. TOON and JSON expose the same compact report.

The typed SDK surface is `captureGithubDiscussion(pmRoot, input, hostSdk, options)`.
It uses the host-injected SDK client; no local git repository is needed. Read the
[contract and SDK example](docs/discussion-capture.md) for exact offsets, bounds,
retry semantics and the remaining optimistic read-to-create concurrency window.

## Without git

With an explicit repository, GitHub import, export, refresh, sync, project commands,
blocker checks, issue-form compilation/completion, closeout and webhook receive/reconcile work in a plain pm tracker
without a git executable.
`pm github identity` also works there, entirely offline and without credentials.
`pm github labels plan` works on read-only non-git trackers; `--catalog` supplies
an offline complete label snapshot, otherwise it reads current GitHub labels.
The provider commands still require their normal GitHub access and credentials. Privacy scanning
with `github gate --diff <file>` also works there. Reading a proposed tracker diff
with `github gate` requires a git repository; otherwise pass an explicit diff.
Gated applies (`github import --gate`, including the scheduled sync workflow)
also require a git repository so the proposed publication can be checked. They
refuse before writing when the tracker is outside one; plain imports still work.
Gated preview, gated plain apply, and gated atomic apply with a workflow policy exercise the planned item mutations in a disposable tracker. The copy uses the selected schema inputs and runs active mutation guards for the source tracker with the SDK dry-run flag. Guard SDK reads see the staged mutations. Without a workflow policy, atomic apply enforces guards within the live transaction and compensates refused item writes. Preview refuses failed annotations. During apply without a workflow policy, an annotation failure can be retried after the source items have been imported. A gated apply with incomplete annotations still fails before publication. Preview refusals report the total rule count and any omitted details. Live refusals identify an audit event when the SDK appended one. Preview also works in a non-git tracker and leaves the selected tracker untouched.

Import lifecycle finalization uses the pm SDK's item mutation boundary, retaining
GitHub source dates and both import write hooks. Tracker ownership, workflow,
history-stream and transactional extension guards now apply to these writes too;
a refusal leaves the item and history unchanged. The SDK supplies missing-item
diagnostics (not-found exit code 3), maintains its derived index, and uses its
native TOON storage format when updating legacy documents.
For an existing GitHub-owned mirror that remains closed, a label-only refresh
uses the SDK's `import` policy operation, including the source update timestamp
and generated import description. Atomic imports use native transaction
finalization on PM CLI 2026.11.22 and newer. Workflow policies can still require
closure evidence for native edits and can explicitly scope rules to `import`.
A source body or item type change still requires a native update.
See [SDK adoption evidence](docs/sdk-adoption-1025.md).

## Revalidate GitHub blockers

**Compatibility:** pm-github requires PM CLI 2026.10.30 or newer. Lossless table
decoding first appeared in 2026.10.9, while the transaction `match` guard used
by identity repair first appeared in 2026.10.17. Fenced ownership locks first
appeared in 2026.10.23, and the reader for transaction journals in 2026.10.30. The
declared minimum supports all four contracts. Older
hosts refuse installation or activation through matching
peer dependency minimum and the top-level manifest floor. Development uses
an independent exact, integrity-locked SDK pin. CI separately installs the exact
minimum from npm, type-checks all production and operational SDK imports, then
loads and exercises the packed artifact in a non-git tracker. See the
[published SDK evidence](docs/sdk-minimum.md).

`pm github blockers` reads a certified complete tracker and checks every blocked
item, plus non-terminal items with an external GitHub `blocked_by` dependency.
It scans dependency targets, `blocked_reason`, description, and stored comments
(including the latest) for `owner/repo#N`, issue/PR URLs, `#N`, and `GH-N`.
Bare references use the item's `gh:owner/repo#N` provenance repo, then `--repo`.
The extra short form `repo#N` resolves only against a matching repo hint.
References are deduplicated across items and queried in GraphQL batches of 25,
using the existing token resolution and rate-limit handling.

```sh
pm github blockers --repo unbraind/pm-cli
pm github blockers --repo unbraind/pm-cli --json
pm --pm-path fleet/pm-rl/.agents/pm github blockers --repo unbraind/pm-cli --json
pm github blockers --ids pm-123,pm-456 --repo unbraind/pm-cli
# Preview/write annotations only on a scratch tracker:
pm --pm-path scratch/.agents/pm github blockers --repo unbraind/pm-cli --comment --dry-run
pm --pm-path scratch/.agents/pm github blockers --repo unbraind/pm-cli --comment
```

Reports use the host renderer (TOON by default; global `--json`) and include item
id/status, each reference's state, close reason and closed/merged timestamp.
Verdicts are `cleared` (all references closed or merged), `partially_cleared`
(some cleared), `still_blocked` (open blockers, none cleared), and `unresolvable`
(no references or only unknown states). GitHub hides nonexistent and inaccessible
private references alike: both can appear as `not_found`. Explicit permission
errors remain `error` and cannot clear a blocker. A bare `#N` is resolved
against the issue that the item owns. Without one, it needs a `gh:owner/repo#N`
tag or a full reference in the same item that names this number, or a single
possible repository from `--repo` and the tags. Otherwise it stays `unresolved`
and cannot clear a blocker; write `owner/repo#N` to settle it. Prose URLs accept matching Markdown emphasis, code spans, autolinks, links, parentheses and trailing punctuation. Unsupported or malformed HTTP URLs remain visible as `form: unparsed_url`, `state: unparsed`, without an invented issue number. Their path/query fragments never become shorter references, and they prevent a fully cleared verdict or cleared annotation. Reference tags do not exclude a blocker as self; only resolved import ownership does. Structured identity fields still require complete URLs.

Exit **0** means nothing cleared, **4** means at least one item has a cleared or
partially cleared blocker, **1** means a query/comment failure (takes precedence
over 4), **2** means invalid options or missing authentication, and **3** means
an unknown `--ids` item. Structured reports remain available for query failures.
No run auto-unblocks. `--comment` adds one comment per fully cleared item,
listing newly cleared references as “Blocker X closed on D; revalidate.” Each
reference/state/timestamp carries an idempotency marker; repeats add nothing,
and a subsequent close with a different timestamp gets a fresh annotation.
`--dry-run` previews the annotation counts without appending comments.
The reusable scheduled sync runs this command report-only and emits an Actions
warning for code 4; it stops on other non-zero codes. Callers must pin a release
containing this command before adopting the updated workflow.

## Capabilities

| SDK capability | What it provides |
|---|---|
| `importers` | `pm github import <owner/repo>` — idempotent native import pipeline |
| `importers` (exporter) | `pm github export` — pm items → GitHub issues (dry-run by default; upsert) |
| `commands` | `pm github refresh <owner/repo>` (refresh linked items only), `pm gh-issues import` (legacy import alias), `pm github sync` (push status), `pm github gate` (fail-closed pre-push privacy gate), `pm github validate` (diagnostics), `pm github closeout` (verified merged-PR delivery), `pm github project list\|fields\|import\|sync` (Projects v2) |
| `schema` | declares `github_url`, `github_number`, `github_state`, `github_author`, `github_created_at`, `github_updated_at` item fields |
| `hooks` | `afterCommand` — opt-in sync reminder (`PM_GITHUB_SYNC`) for linked items |
| `preflight` | early warning when a mutating github command lacks a token |
| `search` | `github` search provider — `pm search` reaches GitHub for imported items |

### Whole-workspace read safety

Import idempotency, export, status sync, Projects v2 sync, and search fallback
all depend on seeing every pm item, including closed and canceled work. Before
any of those paths plans or performs a GitHub operation, pm-github requests a
strict, full, unbounded `pm list --all` response and verifies its completeness,
omission, pagination, output-budget, count, identity, and consumed-field
contracts. An incomplete or unverifiable response fails closed; it is never
treated as an empty or partial workspace.

The production subprocess uses the same canonical argument contract as:

```bash
pm --pm-path <tracker> \
  --output-include full \
  --output-limit unbounded \
  --output-budget unbounded \
  list --all --json --include-body --strict-read
```

The output controls precede the command so the host owns the complete-result
contract; `list --all` includes terminal items without invoking the deprecated
`list-all` alias.

The subprocess still has a 64 MiB byte safety cap. Set
`PM_JSON_MAX_BUFFER=<bytes>` to a larger positive safe integer for an unusually
large tracker. Raising that transport cap does not weaken the completeness
checks.

## Import

### Keeping a mirror current

Use `refresh` when your tracker deliberately mirrors only a few issues from a busy
repository. It selects explicit import identities, including `github_url`
links (also `github_repo` with `github_number`), fetches those numbers in GraphQL
batches of at most 100, and **never creates items**. Only `/issues/N` URLs are
refreshable links: the batch query reads issue nodes, so a `/pull/N` URL is not
selected. Ordinary references in text do not select a target. Selection rejects
conflicting identities or multiple owners, and the writer rechecks ownership
before applying the selected change.

```sh
pm github refresh owner/repo --dry-run --json
pm github refresh owner/repo --atomic
pm github refresh owner/repo --since 7d --limit 50 --dry-run
```

`--limit` bounds the selected issue numbers, in ascending order, before fetching.
`--since` filters by the fetched upstream update time, including closed issues;
filtered items are counted separately. Omit it for a complete refresh. A GitHub
token is required for GraphQL (`GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth login`).
Closure evidence uses the importer's timeline reader; label pages are fetched in
full. API retries and rate limits use the shared transport.

Refresh reuses import's title, labels and source lifecycle mapping, including
real closure/completion dates and reopening. Reopening or observing a different
source closure instant clears the prior closure’s resolution. Refresh preserves
the body, local item type, assignee and milestone. A `release` already present on the item is only replaced
when GitHub supplies calendar-tag attribution for a closure, and a tag with a pm-changelog CHANGELOG.md counts as
attribution only when the tag's own release section in that changelog references the item (its pm item id or its GitHub issue URL), read lazily at most once per tag per import batch; open issues and
closures without such a tag keep the existing release, so user- or tool-set
attribution survives, including a release that a workaround PR cleared by hand. Existing cross-provider link-only owners retain their
native lifecycle and content, as on import. TOON (default) or `--json` returns a
`plan` of `{id, number, changes: [{field, old, new}]}` plus `updated`, `unchanged`,
`missing`, `filtered`, `selected`, `resumed` and `created: 0`. On dry-run, `updated` means
would update; nothing is written. Missing rows carry a typed `reason` and remain
unchanged: `not_found_or_inaccessible` (GitHub cannot distinguish deleted/hidden),
`inaccessible`, `transferred`, `api_error`, `incomplete_response`, or `invalid_issue`.
A request-wide failure aborts before new refresh writes. Recovery of unfinished
transactions happens first and may already have committed earlier writes when
a subsequent request fails.

A label-only refresh of an existing closed GitHub-owned mirror records an
`import` history event with the changed tags and source update time on PM CLI
2026.11.22 and newer. Other refreshes add an audit comment. `--atomic` applies the batch in one
SDK workspace writer transaction with rollback; otherwise each changed item gets
its own transaction. Every update transaction persists its exact plan beside the
SDK journal before writing. If a run dies mid-transaction, the next refresh
detects unfinished journals for the selected items, validates every saved plan
in replay order on one disposable tracker, and refuses recovery from another
repository. A guard refusal identifies the blocked journal and includes its
diagnostic without disposable audit receipts. It replays the original
plan — committing the journal without duplicating the audit comment — before
unchanged items are skipped, and reports it in `resumed`. A preview
(`--dry-run`) validates fresh changes against configured workflow policy and active mutation guards in a disposable tracker. It refuses while such a journal is open; a missing plan fails closed
naming the transaction id instead of silently reporting a no-op. Review the preview before publishing tracker changes and
apply the existing privacy gate to any proposed commit.

For a weekly refresh, run this in a checkout with the extension installed, token
available and `PM_PATH` set to the intended tracker. For example, a cron entry:

```cron
0 6 * * 1 cd "$MIRROR_CHECKOUT" && pm github refresh owner/repo --atomic --json >> "$MIRROR_LOG" 2>&1
```

Configure those environment variables in the crontab. The command updates the
tracker locally; review and commit changes using your normal workflow.

### `pm github import <owner/repo>` (or `pm gh-issues import`)

```bash
pm github import unbraind/pm-cli
pm github import owner/repo --issue 189
pm github import owner/repo --issue '189,#190,owner/repo#191'
pm github import owner/repo --limit 10
pm github import owner/repo --state all
pm github import owner/repo --labels bug,enhancement
pm github import owner/repo --since 2026-01-01T00:00:00Z   # incremental sync
pm github import owner/repo --assignee octocat
pm github import owner/repo --milestone "v1.0"
pm github import owner/repo --include-prs
pm github import owner/repo --atomic
pm github import owner/repo --link-deps    # map issue-body dependencies to pm edges
pm github import owner/repo --dry-run
```

**Flags**

| Flag | Type | Description |
|---|---|---|
| `--issue <N[,N...]>` | string | Fetch only selected issue endpoints; accepts numbers, `#N`, and same-repo `owner/repo#N` references. Conflicts with `--state`, `--all`, `--labels`, `--since`, `--assignee`, `--milestone`, and `--limit`. |
| `--limit <n>` | positive integer | Cap list-mode imports, newest-updated first. Returns `limit` and `truncated` (true when more matching issues exist). Invalid with `--issue`. |
| `--all` | boolean | Include closed issues (shorthand for `--state all`) |
| `--state <state>` | string | `open` \| `closed` \| `all` (default: open) |
| `--labels <labels>` | string | Comma-separated label filter |
| `--since <iso>` | string | Only issues updated after this ISO timestamp (incremental sync) |
| `--assignee <login>` | string | Filter by assignee login |
| `--milestone <name>` | string | Filter by milestone title |
| `--include-prs` | boolean | Include pull requests (default: skip PRs) |
| `--skip-drafts` | boolean | Exclude draft pull requests (only meaningful with `--include-prs`) |
| `--with-comments` | boolean | Fetch issue comments and append them to the item body |
| `--comments-mode <mode>` | `body`\|`annotations`\|`both` | How fetched GitHub comments are persisted (default `body`). `annotations` syncs comments into the pm item's native comments collection via the SDK; `both` writes the body section AND native comments. `annotations`/`both` are idempotent on re-import (dedupe by GitHub comment id) |
| `--atomic` | boolean | Commit every create, update, close, and reopen in one workspace-writer-locked, crash-resumable transaction (requires pm CLI/SDK >=2026.7.20). Normal failure compensation restores updated/closed items and deletes newly created items; an incomplete compensation is reported explicitly for retry or repair. |
| `--adopt-cited` | boolean | Explicitly opt in to conservative prose citation adoption and eligible gated duplicate delivery links (default: off). Set `github_url` to link an owner explicitly. |
| `--link-deps` | boolean | After import, map dependency references in issue **bodies** (`Blocked by #N`, `Depends on owner/repo#N`, `Blocks #N`) to pm dependency edges between the linked items. Idempotent, best-effort, and re-runnable; see [Dependency linking](#dependency-linking---link-deps) below. |
| `--gate` | boolean | Fail-closed privacy gate: verify plan completeness (every fetched issue accounted for exactly once) and provenance idempotency (every re-import lands on exactly one explicit importer identity) before the write. Validate the ordered mutations against workflow policy in a disposable tracker when mutation validation is available. If an atomic preview needs to update a matched item without restorable history, it returns `mutationValidation: "unavailable"`. Scan the tracker diff with [`pm github gate`](#pm-github-gate) before and after the import write phase. Any finding — or any unreadable scan input — exits non-zero so an automated pipeline can never commit or push the change. Embeds `gate` receipts in the result. |
| `--dry-run` | boolean | Preview without writing |
| `--expect-source <sha256>` | string | Require the `source_snapshot` from a gated preview before writing items, comments, or dependency edges. |
| `--type <type>` | string | Set the type of new items and full mirrors updated atomically. Without it, new items are `Issue` and existing items keep their type. Per-item updates always keep the existing type. |

Each imported item records GitHub provenance: a `gh:owner/repo#N` reference tag, a `github_author:<login>` tag, and an enriched description (`author @<login> · state reason <reason> · created <iso> · updated <iso>`). GitHub issues closed as `not_planned` import as pm `canceled` instead of `closed`, preserving the difference between completed work and deliberately dropped work. The integration declares the `github_url`, `github_number`, `github_state`, `github_author`, `github_created_at`, and `github_updated_at` schema fields.

To reuse a curated local item, set its `github_url` field to the exact issue URL.
A `gh:owner/repo#N` tag or prose URL alone grants no write authority.
On a gated issue import, a likely duplicate with that issue's tag can be
linked in place only with `--adopt-cited`, and only if it is the sole
referencing item, carries no other GitHub reference or provider ownership,
and the issue has no owner. The dry run previews a **link** and apply writes
`github_url` and `github_number` without changing the local title, body, type
or status. Other references continue to receive relationship edges.
Without the opt-in, a would-be delivery link is reported as a duplicate
with the item ID and an explicit `pm update` command to link the intended owner.
Preview and apply use the same native duplicate threshold and limit and
stop on unresolved strict collisions before any tracker writes.
When an issue has an importer-owned mirror, issue import and refresh add a native
`related` edge from the mirror to each local item carrying the matching tag or
`github_url`. The citing items and their history stay byte-for-byte unchanged.
A bare `github_url` beside a verified mirror of the same source is a citation.
Without a mirror, an explicit URL can still select a curated owner.
Link-only and curated owners keep their existing refresh policy. Only full
mirrors receive citation edges. Prose mentions use the citation-adoption rules below.

Preview and apply report new edges in `local_issue_references` in JSON and TOON.
Atomic imports and atomic refreshes record the relationship updates in the same
saved transaction as the mirror updates. A retry replays the original edges
with the original item mutations. Before writing a pending edge, the native lock
guard verifies the mirror still qualifies for full import. Issue citations created
in the same batch are planned from the final tag projection, and reciprocal citations
share one edge.
Older mirror pairs gain the edge on the next import. Identical subsequent imports
preserve tracker bytes. The gated sync PR reports new edges under
**Local items referencing imported issues**. Use `pm get <mirror> --full` or
`pm deps <either-item> --format context --kind related` to inspect the edge.
In `pm context --section activity`, plain writes name the citing IDs and atomic
writes show the SDK transaction event for the mirror. The dependency context
shows both endpoint IDs and the relationship kind.

**Prose citation adoption is off by default.** Manual imports, the legacy
alias and scheduled gated syncs report read-only `citation_candidates` so
an agent can explicitly link the correct item, including when several candidates
exist. Prose candidates do not block creates by default. Gated duplicate
preflight still applies the delivery-link and strict-duplicate rules above.

Use `--adopt-cited` on the CLI, `adoptCited: true` in SDK import options, or
`adopt-cited: true` on the reusable sync workflow to enable the fallback. The
fallback deliberately favors refusal over overwriting an unrelated item:

1. **Normalize before checking.** Decode complete named/numeric HTML entities and
   percent-encoded bytes repeatedly until stable, bounded to eight passes.
   Apply NFKC and remove zero-width/bidi control characters. Unwrap Markdown
   link destinations and reference definitions and join soft line breaks for
   intent matching. Retain normalized source as well as the unwrapped view for
   exclusion, so a link label cannot hide a second reference. Joined-line views
   also expose split references. A normalization bound exhaustion is a refusal.
2. **Allowlisted ownership.** A qualified target issue reference must appear in
   the title, directly follow `Fix`, `Fixes`, `Fixed`, `Close`, `Closes`, `Closed`,
   `Resolve`, `Resolves` or `Resolved` at the start of the description, or be a
   URL on a whole body line `Issue: <url>` or `Tracks: <url>`. Matching ignores
   case. Body fix phrases, `Related:` mentions, unanchored phrases and bare
   numbers cannot authorize adoption.
3. **Exclude every other reference.** Across all normalized fields, any other
   `github.com` URL, foreign repository, different `#<digits>` or
   `issues`/`pull` token followed by another number vetoes adoption. Unattributed
   paths/bare hashes also refuse adoption: this item projection has no verified
   owning-repository context. PR URLs, including a same-number PR URL, are other
   URLs. The scan over-counts code and incidental text deliberately. These
   checks reduce risk; they do not make arbitrary prose an ownership contract.

| Existing prose | Default | With `--adopt-cited` |
| --- | --- | --- |
| Description: `Fixes acme/widgets#30` | Create + `adoption_disabled` hint | Eligible if no other reference |
| Body line: `Issue: https://github.com/acme/widgets/issues/30` | Create + hint | Eligible if no other reference |
| Title: `Handle acme/widgets#30` | Create + hint | Eligible if no other reference |
| Body: `Fixes acme/widgets#30` | Create + `missing_intent` hint | Create + hint |
| Body: `Related: acme/widgets#30` | Create + `missing_intent` hint | Create + hint |
| Title cites issues 30 and 31 | Create + `multiple_issues` hint | Create + hint |
| Description fixes issue 30; body has `**https://github.com/other/widgets/issues/30**` | Create + hint | Create + `multiple_issues` hint |
| Description fixes issue 30; body has `[other](https://github.com/other/widgets/issues&sol;31)` or `issues%2F31` | Create + hint | Create + `multiple_issues` hint |

Plans include `citation_candidates: [{id, reason}]`; aggregate dry-run and write
receipts include `citation_candidates: [{issue, id, reason}]`. Reasons are
`adoption_disabled`, `missing_intent`, `multiple_issues`, `normalization_limit` or `structured_owner` (the item already carries a `github_*` field, a core `external_ref` or `source_owner`, a `linear_*`/`jira_*`/`ado_*` identity field, provider provenance, a GitHub issue URL in its links or a native declaration, so prose citing another issue never re-owns it).
Candidate reporting never changes the referenced item's status, content or
fields, including a closed item's completion state.

With explicit opt-in, one eligible untagged candidate produces an `adopt` plan:
its ID receives the provenance tag and `github_*` fields through normal upsert.
Closed/canceled owners remain eligible. Two or more eligible owners refuse the
batch with typed `ambiguous_citation`, IDs and a remedy to set `github_url` on the correct item.
The default path never applies that fallback ambiguity refusal. Existing
structured-identity collision checks still apply in both modes.

Dry runs show `adopt` and `wouldAdopt`; write receipts report `adopted` separately
from `imported`/`updated`. Gated idempotency counts an opt-in adopt as one landing
item. Status push, export and Projects matching retain their scope. Citation
reporting and opt-in adoption work in non-git trackers; actual `--gate` writes
still require a Git worktree for the proposed-change privacy scan.

`--issue` deduplicates references and fetches each selected issue directly, including closed issues, without listing the repository. Every selected number is fetched and checked before any tracker write. A missing number fails the whole import; `--dry-run` instead reports `missingIssues` and previews the available selection. Pull request numbers require `--include-prs`. Selection combines with comment modes, dependency linking, atomic imports, gates, dry runs, and custom item types, preserving provenance-based re-import idempotency.

`--limit` bounds the matching list after PR, draft, and milestone filters. Pagination stops once one extra matching issue establishes truncation, so at most `n + 1` eligible issues are retained; GitHub pages may also contain excluded entries. Without a limit, existing list ordering is unchanged.

`--atomic` derives its durable transaction identity from the repository, complete rendered issue state, and exact ordered mutation plan (including target item ids), and derives each create id from the stable `owner/repo#number` external key rather than fetch position. Every producer mode saves its complete plan before the SDK writes. An interrupted or partially compensated attempt replays that original plan and transaction ID before polling new input, even if content, workspace prefixes or resolved targets have changed. Once recovery finishes, a subsequent sync can plan new input. Released update-only refresh-plan mutation formats remain readable; recovery requires a saved passing privacy preflight and a fresh passing scan. Refresh also discovers retained plans after SDK commit before polling new source data. Plans with not-yet-created targets are reported in `deferred_imports`, with a resume command for the original import; refresh neither creates those items nor partially replays the transaction. Lost ownership on selected existing targets still refuses before replay, while scoped refreshes may continue on unrelated items. If delete compensation leaves an original create ID reserved by SDK history, recovery refuses with `github_import_plan_drift` and retains its plan: inspect `pm history`, explicitly restore the original live version with `pm restore`, then retry the same transaction. Native comment annotations run only after the item transaction commits and retain their cross-process deduplication lock. Package-owned plans, comment leases and webhook receipts/cursors publish complete fsynced state atomically; exclusive publication preserves an existing owner. A corrupt or unreadable original plan refuses with `github_import_plan_corrupt`: restore the verified original plan or reconcile its SDK journal while retaining native history, then retry. Unpublished staging files never become recovery identities.

If tracker documents and their history are reset while a completed SDK journal
remains, atomic import reconciles the source in a fresh transaction. It keeps
the old journal and uses the same GitHub mirror IDs.

### Importing into trackers with workflow policies

When workflow policy refuses a GitHub closure, the import keeps the mirror
nonterminal and records GitHub's closed state and source closure date. The
`needs_curation` receipt names the issue, mirror, rules, and missing fields.
Other issues continue through the same import. Fill in the required evidence
and re-run the import to close the same mirror. Warning rules allow closure.
`--dry-run` reports the same deferral and proposed native status.

### Importing into strict trackers

When the tracker defaults to strict creation, `pm github import` uses progressive
creation for new GitHub mirrors and explicitly defers unknown acceptance
criteria, assignee, deadline, and estimate. This supersedes per-issue refusal
because an issue could otherwise stay unmirrored indefinitely while its delivery
fields await triage. Import preflight reports the strict policy and how many
issues will be admitted with deferrals. A gated sync lists each newly deferred
mirror, its GitHub issue number, and its deferred fields under **Needs curation**
in the sync PR body and job summary.

Updates to existing full GitHub mirrors apply explicit unassignment. An omitted
GitHub assignee preserves the current assignment. For a new mirror under strict
creation, both an explicit null and an omitted assignee leave the item
unassigned and record assignee as a deferred field. If a strict tracker refuses
a supplied assignee, the atomic import fails and compensation rolls back linked
updates from the same batch. This
limitation is tracked in [pm-github-s6xa](.agents/pm/issues/pm-github-s6xa.toon).
Updates to existing items still follow the tracker's normal mutation policy.
Other create errors also trigger compensation in an atomic import.

Scheduled sync uses the calling repository's PM CLI. Use PM CLI 2026.11.17 or
newer to see native `deferred_fields` entries in `pm validate`. A host SDK
without native deferrals records the reason in an item note.

### Native comment sync (`--comments-mode`)

For importer-created records, by default (`--comments-mode body`, or `--with-comments`), fetched GitHub issue comments are flattened into the item body as blockquoted markdown under a `### GitHub comments (N)` heading — the historical behavior, byte-identical across releases.

Curated linked items always retain their body: fetched comments use native annotations in every comment mode.

`--comments-mode annotations` instead syncs each GitHub comment into the pm item's **native comments collection** via the public SDK `comments()` primitive, so agents get structured, queryable comments (`pm comments <id>`) instead of body-embedded text. Each stored comment carries a hidden marker with the GitHub comment id (`<!-- pm-github:comment:N -->`), so re-running import is **idempotent** — already-synced comments are skipped and never duplicated. `--comments-mode both` writes the body section *and* the native comments.

When `--with-comments` is combined with `--comments-mode annotations`, the two are reconciled to `both` (the legacy flag asks for body embedding, the mode asks for native comments → both), so neither is silently dropped.

```bash
pm github import owner/repo --comments-mode annotations   # native comments only
pm github import owner/repo --comments-mode both            # body section + native comments
pm github import owner/repo --with-comments                 # legacy body embedding (default shape)
pm github import owner/repo --with-comments --comments-mode annotations  # same as --comments-mode both
```

### Dependency linking (`--link-deps`)

GitHub issue authors declare cross-issue dependencies in prose — `Blocked by #12`, `Depends on owner/repo#5`, `Blocks #9`. A flat import throws that structure away, leaving pm items with no blocker graph. `--link-deps` runs an opt-in second pass that parses those references from each issue's **body** and materializes them as pm dependency edges between the corresponding pm items, resolved through the same explicit identities the import writes.

The effect is context you can act on: `pm next` and `pm deps` surface the real ready/blocked ordering instead of an undifferentiated list.

```bash
pm github import owner/repo --link-deps
pm github import owner/repo --atomic --link-deps
pm github import owner/repo --link-deps --dry-run   # reports candidate reference count only
```

**Reference grammar** (case-insensitive; `-`/`:` glue tolerated; multiple refs like `#1, #2 and #3`):

| Phrase | pm edge on the source item |
|---|---|
| `Blocked by #N` | `blocked_by` → the referenced item |
| `Depends on #N` | `blocked_by` → the referenced item |
| `Blocks #N` | `blocks` → the referenced item |

Both bare `#N` (resolved against the imported repo) and explicit `owner/repo#N` cross-repo references are supported, the latter only when that issue is also present in the workspace.

**Guarantees**

- **Idempotent** — edges dedupe by id + kind, so re-running import never duplicates them.
- **Path-agnostic** — runs identically after the normal and `--atomic` import.
- **Safe** — the importer ignores references inside fenced or inline code spans and skips self-references. It counts references to issues outside the workspace in `unresolvedDependencyRefs`. Live edge failures with recoverable codes (`github_import_owner_conflict`, `dependency_target_not_found`, `lock_conflict`, `lock_lost`, `ownership_conflict`) remain retryable and are reported in `dependencyLinkFailures`. On live apply, a configured `workflow_policy_refused` also skips the edge and adds a receipt to `dependencyPolicyRefusals` with rule details, the total violation count and the durable workspace audit hash when available. Gated and source-bound staging refuse those policy violations before applying the batch. All project guard refusals stop the command with their original code. If the SDK cannot record a mandatory policy audit, the command refuses.
- **Cycle-aware, not cycle-blocking** — ordering cycles the mapped edges introduce are reported in `orderingCycleWarnings` (computed via the pm SDK `collectNewOrderingCycleWarnings` advisory over the workspace before/after the pass) rather than rejected, mirroring the SDK's warn-don't-reject contract for legacy graph debt.

The import result gains `linkedDependencies` (edges added during this run), `unresolvedDependencyRefs`, `orderingCycleWarnings` (and `dependencyLinkFailures` or `dependencyPolicyRefusals` when nonempty). A `--dry-run --link-deps` result reports `wouldLinkDependencyCandidates`. Refresh also reports live dependency failures and policy refusal receipts when replaying a retained import plan.

## Export (pm → GitHub)

### `pm github export`

**Safe by default.** Export previews the create/update plan and writes *nothing* unless you explicitly opt in with `--apply` **and** name a `--repo`. With a `--repo`, items with explicit upstream identity in that repo (for example `github_url`) are **updated** (upsert) instead of duplicated.

```bash
pm github export --repo owner/repo            # DRY-RUN: print the create/update plan, write nothing
pm github export --repo owner/repo --format md
pm github export --repo owner/repo --ids pm-12,pm-34
pm --json github export --repo owner/repo     # return the plan as JSON
pm github export --repo owner/repo --apply    # actually create/update issues (requires a token)
pm github export --repo owner/repo --ids pm-12,pm-34 --apply
```

| Flag | Type | Description |
|---|---|---|
| `--repo <owner/repo>` | string | Target repo; decides create-vs-update and is required for `--apply` |
| `--allow-reference-tags` | boolean | Deprecated compatibility flag; tags remain references |
| `--ids <pm-1,pm-2>` | string | Scope export to specific pm item IDs (comma-separated); unknown IDs fail fast |
| `--format <json\|md>` | string | Dry-run output format (default: json) |
| `--apply` | boolean | Perform real GitHub writes (alias: `--no-dry-run`, legacy `--push`). Requires a token + `--repo` |
| `--dry-run` | boolean | Force preview even alongside `--apply` (dry-run always wins) |

GitHub creates every issue open. For a finished item the export closes the new issue in a second request, and a canceled item's issue is closed as not planned, so that an import reads it back as canceled. An issue that is closed already keeps its reason, because GitHub changes a reason only together with the state. Use `--ids` to leave finished items out.

Export saves one binding per native item and destination repository in the tracker's `github-exports/` directory. Keep these records with the tracker when backing it up or moving it. A confirmed issue number changes the next preview to `update`. Applying an older create plan returns `already_bound` without sending its stale payload. Export preserves the native item and its history, including any links to other repositories.

SDK callers can pass `{ pmRoot, corpus }` as the fifth argument to `buildExportPlan` to include the tracker's export bindings in a preview. When applying a serialized native plan, select the original tracker with `PM_PATH` or pass its path as the sixth argument to `applyExportPlan`. Detached transport entries without a native tracker identity retain caller-managed delivery.

JSON and TOON apply receipts include a `creates` row for each confirmed or uncertain create. A `created` row identifies the item, issue number and URL. A `binding_failed` row includes the confirmed remote identity when local confirmation failed. A `created` row with `closeError` names an issue that is still open although its item is finished; the next export closes it. A dropped response, a server error or a response without a usable issue number yields `ambiguous`. An empty plan and an all-`already_bound` replay both exit successfully. The command exits nonzero when at least one item fails and no issue write is confirmed. It reports `github_export_ambiguous` with the affected rows only if at least one create has an `ambiguous` outcome. A batch that only receives definitive refusals such as HTTP 422 exits through the generic failure path.

REST export and status sync hold the workspace ownership lease and the selected
item's native writer lease through revalidation and the GitHub request. An
ordinary pm write to that item waits or receives a lock refusal. Status sync
checks confirmed bindings from live peers even outside `--ids`. A binding-only
item still needs explicit native ownership to drive Status. An unreadable
binding that still exists blocks the write. If a later validation aborts an
export batch, its error details carry the earlier create receipts. If lease
cleanup fails after a create completes, the receipt retains the issue number
and reports `cleanupError`.

Before a REST create is dispatched, the reservation file is flushed. On POSIX, the containing directory and its parent are also flushed. If that fails before dispatch, no POST is sent and the exporter attempts to remove only its own unsent reservation. On Windows, Node cannot fsync directories, so the exporter flushes the file through a writable handle only. Rename and other directory-entry durability rely on NTFS metadata journaling. An abrupt shutdown can still lose the reservation or its confirmation, so Windows does not provide the same crash-durability guarantee.

A pending record survives process restarts. Preview shows `reconcile` and holds the POST. Check the destination repository. If GitHub created the issue, set `github_url` on the original pm item to the verified issue URL **before importing**, then preview the export again. Importing while the issue number is still unknown can create a second pm item. If you have independently established that GitHub rejected the request, stop concurrent exports and remove only the pending JSON record matching that repository and item before retrying. Normal definitive client refusals release their reservation automatically.

With a confirmed issue number, importing the repository links the GitHub issue to its exported pm item automatically if the item has no native GitHub owner or already owns that same issue. A confirmed binding takes precedence over citation adoption. An explicit `github_link_only: true` marker preserves the item’s lifecycle even when no other provider is recorded. Export can bind the same item to issues in multiple repositories, but a second import cannot replace its first native GitHub owner. Import verifies the binding again at write time. Repeating the import with the same source leaves the item and its history unchanged.

## Status sync (pm → GitHub state)

### `pm github sync`

Push pm status changes back to GitHub: close/reopen the explicitly linked issue to match the pm item's status. A canceled item closes its issue as not planned. Requires a token and explicit `--repo`. Shared reference tags do not select a target; the deprecated `--allow-reference-tags` flag does not grant ownership.

```bash
pm github sync --repo owner/repo --dry-run    # preview the close/reopen plan
pm github sync --repo owner/repo --ids pm-12,pm-34 --dry-run
pm github sync --repo owner/repo              # push the changes
```

`--ids` scopes sync to specific pm item IDs (comma-separated). Unknown IDs fail fast so agent runs do not silently skip typoed targets.

## GitHub Projects v2 (bidirectional board sync)

GitHub Projects v2 boards are a GraphQL-only surface, distinct from Issues. These commands keep a pm workspace and a Projects v2 board in lockstep — *project management = context management* — **without ever losing data**: nothing is deleted or archived on either side, every action is idempotent via a `gh-project:owner/number#itemId` provenance tag, and a pm status (or board Status) that has no clear counterpart is **skipped, never guessed**.

Needs a token with `project`/`read:project` scope (`GITHUB_TOKEN`/`GH_TOKEN` or `gh auth login`).

### `pm github project list <owner>`

Discover the Projects v2 owned by a user or org (read-only).

```bash
pm github project list unbraind
pm github project list unbraind --json
```

### `pm github project fields <owner/number>`

Introspect a board's fields and — crucially — its **Status** single-select options, so you can design a `--status-map` (read-only).

```bash
pm github project fields unbraind/5
```

### `pm github project import <owner/number>`

Import board items, including draft issues, into pm. An existing link reuses the
same item. Preview and apply skip matching content and mapped status, and an
already-closed item keeps its closure and history on repeat.
Project import and pull require one-to-one links between board cards and tracker
items. Ambiguity during planning stops preview and apply before writes.
Both modes first execute the planned native mutations on a disposable tracker
with the real workflow policy. A refused step stops the batch before native
item changes. A mapping to the canonical closed status uses native close with
a factual reason after any required create or content update. Other mappings
use native create or update and remain subject to tracker policy.
Native writes recheck the planned card against the current tracker links.
An update also refuses a newer edit to a content field it would replace.
If a claim, link, or such an edit changes after planning, the affected
mutation stops and a fresh plan is required. Completed actions remain in place.
Projects import and sync recheck the planned board Status and its field options
in one GraphQL query before each guarded write. Imports and pulls check the board
inside the native mutation guard, where they also compare tracker Status and
check for intervening Status history under the native item lock. This includes edits that
return Status to its starting value. A changed Status or missing item is
reported as `conflict_newer_native_edit` in the summary and the receipt's
`refusals`. A renamed or removed
Status option is reported as `project_status_option_changed`. Import rechecks
the board before closing after a content update or create. If that close is
refused, the receipt records the prior write.
In both cases, preview a fresh plan before applying again.
An existing description that declares the item's verified issue or pull request
is preserved. The Projects tag records the board-card link.

```bash
pm github project import unbraind/5 --dry-run
pm github project import unbraind/5
pm github project import unbraind/5 --status-map in_progress=Doing,closed=Shipped
```

### `pm github project sync <owner/number>`

Bidirectionally sync pm items and a board. **Safe by default**: with no `--apply` it previews *both* directions and writes nothing.

- `--push` (pm → board): adds missing pm items to the board — attaching the existing GitHub issue when the pm item is issue-linked, otherwise creating a draft issue — and sets each item's **Status** from its pm status. A card stays in a column that says the same: an item that is `in_progress` does not move its card from "In Review" to "In Progress".
- `--pull` (board → pm): updates each linked pm item's status from the board's Status column (status only — never touches title/body/tags). A status of your own keeps its name while the column has the same role.
- `--apply` writes; with neither direction flag it defaults to `--push` (so pm is never mutated silently).
- `--prefer pm|github` resolves conflicts when applying both directions (default `pm`).

Before attaching a card, push takes the workspace ownership lease and checks the
complete live board and tracker. A second apply of an older plan reuses a card
the first apply linked. A missing card is not a live binding. Competing claims
on a live card still block writes for that item. An existing issue card can
have its tracker tag repaired without changing Status.

When applying both directions, a push binding block or a failed push recheck
also stops the pull for that same tracker item, regardless of preference.
Other uniquely bound items still sync.

Draft creation records a local reservation before the first request. A confirmed
card ID stays in that journal until the native tag is verified. If delivery was
uncertain, a fresh complete inventory can recover the card when its unique body
marker matches the per-attempt proof in the local reservation, even if the
tracker tag is already present. Keep the marker until the tracker link is saved.
A failure to make the reservation durable before dispatch does not send a
mutation and removes that attempt's reservation if it can be safely cleared. Preview lists a marker-only candidate as
blocked pending verification. A marker alone never authorizes an automatic
link. Verify the card and explicitly confirm its tracker binding before
continuing. If the card cannot be verified, the reservation blocks
another creation attempt. The lease serializes updated clients using the same
tracker. Avoid concurrent pushes from older clients during rollout. The lease
cannot make the GitHub Status read and write atomic or coordinate different trackers.

JSON and TOON include `pushReceipts` with independent `attachment`, `status`,
and `trackerTag` outcomes, plus `cardId` when known. `pushPartial` counts rows
with both a confirmed effect and a failure. For example, a confirmed draft and
saved tracker tag remain visible when Status is refused. An acknowledged issue
attachment counts only after the live board confirms the returned card and
wrapped issue. Once confirmed, Status may precede the tracker tag because the
issue already has native provenance. A targeted read checks the card and its
wrapped content immediately before saving a tracker tag and again after the
write. A failed verification leaves the tag outcome unknown. A tag is unbound
only when a complete inventory confirms the card is absent. Before replacing
stale tags or linking wrapped content, the locked writer checks the complete
inventory again for revived or competing cards. A divergent Status not authorized by the original plan
is skipped, not reported as unchanged. If ownership changes during the Status request and
blocks the tag, the receipt still reports the confirmed Status and failed tag
separately. Such a row counts as both pushed and failed. The existing
`writeFailures` entries retain their `confirmedEffects` and distinguish
unconfirmed delivery from a request stopped before mutation. `board_item_added` confirms creation, and `board_item_existing`
confirms association without claiming creation. Total-failure error details retain
both the aggregate failures and the per-step push receipts. A pathless request refusal with a known
GitHub error type and no data clears the draft reservation. A path-qualified
error can reflect a mutation that ran, so the reservation stays in place.
Projects mutations are not retried in place.

```bash
pm github project sync unbraind/5                                  # preview both directions
pm github project sync unbraind/5 --push --apply                  # pm → board
pm github project sync unbraind/5 --pull --apply                  # board → pm
pm github project sync unbraind/5 --push --pull --apply --prefer pm
pm github project sync unbraind/5 --push --apply --ids pm-1,pm-2  # scope by id
pm github project sync unbraind/5 --push --apply --no-add-missing # only reconcile linked items
```

> The GitHub Projects v2 item node id is case-sensitive but pm normalizes tag values to lowercase, so the node id is hex-encoded inside the provenance tag to round-trip losslessly. This is what makes re-sync idempotent instead of silently double-adding.

## Search (pm search → GitHub)

### `github` search provider

Registers a `github` search provider so `pm search ... --semantic` can reach GitHub. It asks GitHub which issues in the target repo match your query, then returns hits for the **pm items you've already imported** from those issues (matched by consistent explicit provenance or a verified importer ID; reference tags alone do not establish ownership).

```bash
pm config project set ...                      # set search.provider = "github" in .agents/pm/settings.json
export PM_GITHUB_REPO=owner/repo               # or pass the repo another way
pm search "uppercase dashes" --semantic        # hits = imported items whose upstream issue matches
```

Enable it by setting `search.provider` to `"github"` in `.agents/pm/settings.json` and pointing it at a repo via the `PM_GITHUB_REPO` env var.

## Privacy gate

### `pm github gate`

GitHub issue text is untrusted: anyone who can open an issue can put a credential, a personal email, or a host path in it. An automated import writes that text into the pm tracker, and a sync pipeline then pushes the tracker to a public branch — publishing the leak with it. `pm github gate` is the fail-closed step between the write and any push:

```bash
pm github gate                       # scan the proposed tracker change in the working tree
pm github gate --json               # machine-readable report (also via the global --json)
pm github gate --diff sync.patch     # scan an explicit unified diff file instead
pm github gate --allowlist .pm-github-gate-allowlist.json
```

It scans **only the proposed change** — the added lines and their filenames in the staged/working/untracked diff under the resolved pm tracker path (never a hardcoded `.agents/pm`; the SDK-resolved path wins), or an explicit `--diff` file — so pre-existing reviewed content is not re-litigated on every run, and removed content (which cannot publish anything new) is never scanned. A finding in a filename uses `field: "file_path"` and redacts a sensitive item id. It fails closed (non-zero, machine-readable report with `item_id` + `field` + `rule` + the sha256 `hash` of the matched content, **never the matched content itself**) on:

- **credentials** — GitHub (`ghp_/gho_/ghu_/ghs_/ghr_` and fine-grained `github_pat_`), npm, AWS access key ids, Slack (including app and cookie credentials), OpenAI, Anthropic tokens, generic `Authorization: Bearer` values, `-----BEGIN … PRIVATE KEY-----` blocks, and high-entropy assignments to secret-named identifiers (`token = "…"`, `api_key: …`, `accessToken: …`) whose value has high measured entropy. UUID-shaped credential values and values containing dates receive the same checks;
- **personal data** — email addresses other than the reserved-domain fixtures described below and no-reply identities (`@users.noreply.github.com`, `noreply@…`, `@noreply.…`), phone numbers in international (`+…`) or North-American (`(555) 123-4567`, `555-123-4567`) notation, and unformatted numbers under phone/tel/mobile contact labels;
- **host paths** — absolute local filesystem paths (POSIX home/system directories and Windows drive paths with either separator), and named home-directory references.

Public technical forms pass without a hash allowlist:

- procfs interfaces: `/proc`, `/proc/`, `/proc/self/…`, `/proc/<placeholder>/…` (including the bare `root` entry directly after the `self` pid, but no path below it; a concrete numeric pid stays a refusal); sysfs interfaces under `/sys`;
- hosted runner workspaces: the suffix `runner/work/<seg>/<seg>/…` under either `/home` or `/Users`, Windows `D:/a/<seg>/<seg>/…` with either separator, and `/opt/hostedtoolcache/…` — including the runner's own `tmp` scratch directory inside the workspace;
- fixture emails on exactly `example.com`, `example.net`, `example.org`, bare `localhost`, or domains ending in `.example`, `.invalid`, `.test` or `.localhost`, compared case-insensitively against the whole domain;
- SSH transport using only the `git` account: `git@host:owner/repo.git` or `ssh://git@host/owner/repo.git` (including a numeric SSH port);
- placeholder account segments `example`, `<placeholder>`, `{placeholder}`, `$USER`, `${USER}` or `%USERNAME%` directly after `/home/`, `/Users/` or Windows `C:\Users\` (either separator, also mixed within one path).
- markup around a path: a closing tag that names one word (`</var>`, `</root>`, `</data>`) is not a path, and a path match ends before it, so `<var>/home/<placeholder>/x</var>` is judged as the path alone. A closing tag that carries a path, such as `</home/alice>`, is still matched.

Concrete home accounts, named tilde home paths (`~name/…`, also straight after any character other than a letter, a number, `.`, `_`, `~`, `-`, `/` or `\`, such as `]`, `)` or `;`; a bare `~name` token without a path is not matched), `/root`, every `/tmp` path and `/var/folders` remain refusals. Several leading slashes before a path count as one (`//home/<name>/x`), except for a URL host after a scheme. So do runner paths outside that workspace shape, placeholders below a concrete account, dot-segment traversal, percent/backslash escape variants, embedded identity roots (including `/root`, `/tmp`, `/private`, `/Volumes` and the mount roots continuing into a permitted tail), any path below procfs's own `root` entry, and a second host path hiding behind any punctuation (a bracket, label colon, assignment equals, `[`, `(`, `|`, `@` and the rest) inside a permitted form. Real emails, `git` contact addresses without a transport path, other SSH account names on non-reserved domains, and look-alikes such as `notexample.com` or `example.com.evil.io` remain refused. The table-driven corpus and `node scripts/prove-gate-public-forms.ts` verify these boundaries; [measurement and mutation evidence](https://github.com/unbraind/pm-github/blob/main/docs/gate-public-forms-evidence.md) records the eight-repository read-only scan.

Unreadable input, malformed or truncated diffs, binary input, invalid UTF-8, Git failures, malformed allowlists, and scanner errors fail the gate. Untracked operational state in the tracker root (`locks/`, `extensions/`, `checkpoints/`) is excluded. Explicitly staged operational files remain in scope. Staged and unstaged changes are scanned separately, including staged content that the working copy subsequently removed.

**False positives** are allowlisted by *content hash*, not by pattern: put the sha256 from the finding into `.pm-github-gate-allowlist.json` at the repository root (or pass `--allowlist <file>`) with a written justification. An entry suppresses exactly the reviewed content, can never widen to a pattern, and a missing justification fails the gate:

```json
{
  "<sha256 of the reviewed finding content>": { "reason": "Reviewed: public support address in the import docs item." }
}
```

### `pm github import --gate`

`--gate` composes the gate into the import pipeline, in the order a sync workflow needs:

1. **dry-run plan** — every fetched issue is prepared up front;
2. **completeness check** — every fetched issue is accounted for exactly once (planned or explicitly skipped), nothing outside the fetch appears, counts reconcile — all before any mutation;
3. **idempotency check** — no duplicate explicit importer identities in the existing corpus, every new entry born with its tag, no two plan entries resolving to the same item — so a second run reuses the existing item;
4. **workflow policy** — the gated preview stages the ordered item mutations, including source finalization, pending annotations and requested dependency edges, against a disposable tracker. A policy refusal stops the preview and identifies any missing fields in JSON and TOON. If an atomic preview needs to update a matched item without restorable history, it returns the plan with `mutationValidation: "unavailable"` and the reason in `mutationValidationWarning`. Workflow-policy checks were skipped for that preview.
5. **write** — first verify the tracker diff is readable and passes the gate, then run the ordinary import or replay. A gated write requires a Git worktree. A plan-only scan or an ungated replay also works in a plain tracker.
6. **gate** — the proposed tracker change is scanned; a finding exits non-zero, so the caller never commits or pushes.

Every field persisted in the recovery plan, including source bodies and dependency inputs, is scanned in memory before staging, so a known finding cannot be written to disk. For a full mirror, the saved match contains only its target ID and item type, normalized ownership claim when present, and native closure date when present. This lets a clean source body replace a stale mirror body. Local acceptance fields stay on the item. Findings identify the destination item and field, including during replay. A dependency source outside the transaction is identified by its GitHub issue URL. Preflight compares the full SDK destination path and scans the native fields retained whenever a write creates a new file. This covers type changes and conversion from legacy Markdown to TOON in the same folder, including writes that only add annotations or dependencies. When refresh finds pending transactions, it checks live relocation fields for every selected plan before replaying any of them. A refusal during that check preserves the items, histories, journals, and recovery plans for all selected transactions. The native write guard rechecks the verified source document before relocation. A same-file refresh scans its new writes, so an unchanged local field can be corrected separately.

For a mirror originally imported as a `Task` with GitHub comments embedded in its body, use the same type and comment options on both calls. Preview with `pm github import owner/repo --issue N --atomic --gate --type Task --with-comments --comments-mode body --dry-run --json`. Review the target ID, `previous_type`, `type`, and the GitHub comment counts in `github_comments`. Apply with `pm github import owner/repo --issue N --atomic --gate --type Task --with-comments --comments-mode body --expect-source SNAPSHOT`, substituting the preview's `source_snapshot`.

For other mirrors, substitute the existing item's type and replace the entire comment flag set in both commands.

| Original comment destination | Complete comment flags |
| --- | --- |
| Body only | `--with-comments --comments-mode body` |
| Native annotations only | `--comments-mode annotations` |
| Body and native annotations | `--comments-mode both` |
| Without comments | Omit both flags |

Remove `--with-comments` or its `--include-comments` alias for native annotations only. Combining it with `--comments-mode annotations` selects both destinations. The import replaces the full mirrored body using the selected comment mode. The preview counts the GitHub comments selected for each destination. Native annotation writes deduplicate existing comments. For local metadata such as `expected_result`, use `pm update <item-id> --expected-result "<reviewed text>"` if it also needs correction. Existing tracker history is append-only.

After mutation, the importer verifies that each planned issue has exactly one consistent importer owner at the intended item, then scans the tracker diff. Any number of items may share its reference tag. If the SDK validates a completed journal for the exact original steps and no side writes remain, recovery verifies the owners and retires only the operational plan. The publication check verifies the owners again and requires a readable Git diff. A completed SDK journal cannot substitute for missing item files.

The `gate` receipt reports the verdict, scanned file count, findings, and allowlisted count. Each finding includes `match_offset` (the starting character offset of the hashed match within the scanned field value, or the serialized added line for tracker text) and `excerpt`. Host-path excerpts show only the root initial, such as `/h***/…`; other matches use `[redacted]`. Human-readable workflow diagnostics include the same evidence. Full paths and secrets never appear. Recognizable bare-root JavaScript regex literals immediately used with `.test()` or `.exec()` are distinguished from paths; quoted host paths and slash-separated host paths remain refused, including inside code and regex source. Ambiguous quote contexts remain refused. Whole JSON-serialized fields retain the same distinction after decoding; TOON wrappers are recognized only in tracker text.

With `--json`, successful reports go to stdout and failures use the host CLI’s JSON error envelope on stderr. Privacy failures serialize the redacted gate report in `detail` (`jq '.detail | fromjson' gate-error.json`). A workflow-policy refusal has code `workflow_policy_refused` and names the rule and any missing fields in `detail`. In default TOON mode the host prints that diagnostic on stderr. Both modes exit nonzero on refusal.

A gated preview reports a `source_snapshot` in JSON and TOON. Pass it to
`--expect-source` with the same import selection, type, and comment options to verify
the selected issue data, comments, and closure evidence before any tracker
write. If the source changes or an explicitly selected issue is no longer
available, the import exits with `github_import_source_drift`.
Take a fresh gated preview to retry. Finish any pending transaction using its
original options before starting a new snapshot-bound import.

## Verified Dependabot auto-merge

Use [the reusable merge workflow](.github/workflows/pm-github-dependabot-merge.yml)
instead of copying merge logic into each repository. It clears existing
auto-merge before tooling or metadata, then requests squash auto-merge only for
pull request events whose PR author, event actor and re-run actor are all
`dependabot[bot]`. It reads **every page** of the PR commits API and requires
each commit's API-linked author to be Dependabot and its committer to be either
Dependabot or `web-flow`. Every commit must also have GitHub verification
`verified: true, reason: valid`; account attribution alone can be forged through
Git email fields.
The verified `web-flow` case was checked against real fleet PR data, including
the Dependabot commit in `pm-context#211`.

The commit list must match the PR's positive commit count, contain unique full
SHAs, end at its current head and remain stable across fresh API reads. Only
successful `dependabot/fetch-metadata` classification permits the `pm-toolchain`
group, extra explicitly allowed groups, or semver minor/patch updates. Major
updates outside those groups wait for review. The arm request includes
`--match-head-commit`; another read revokes it if the head changes while arming.

```yaml
name: dependabot-auto-merge
on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review, edited]
  schedule:
    - cron: "23 4 * * *"
  workflow_dispatch:
permissions: {}
jobs:
  verified-auto-merge:
    if: github.event_name == 'pull_request' && github.event.pull_request.user.login == 'dependabot[bot]'
    permissions:
      contents: write
      pull-requests: write
    uses: unbraind/pm-github/.github/workflows/pm-github-dependabot-merge.yml@RELEASE_COMMIT_SHA # pm-github RELEASE_VERSION
    with:
      extra-allowed-groups: "" # Optional exact names, separated by commas or whitespace
    secrets:
      merge_token: ${{ secrets.DEPENDABOT_MERGE_TOKEN }}
  audit-armed-requests:
    if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'
    permissions:
      contents: write
      pull-requests: write
    uses: unbraind/pm-github/.github/workflows/pm-github-dependabot-merge.yml@RELEASE_COMMIT_SHA # pm-github RELEASE_VERSION
    with:
      audit-only: true
    secrets:
      merge_token: ${{ secrets.DEPENDABOT_MERGE_TOKEN }}
```

Replace `RELEASE_COMMIT_SHA` with the full 40-character SHA of the reviewed
release **containing this workflow**, and `RELEASE_VERSION` with that release's
version. This workflow is new; earlier releases do not contain it. Configure
Dependabot's `github-actions` ecosystem to maintain the SHA and same-line
`# pm-github <version>` comment. No release is created by this change.

GitHub documents [read-only tokens for Dependabot-triggered pull requests](https://docs.github.com/en/code-security/reference/supply-chain-security/troubleshoot-dependabot/dependabot-on-actions).
Provide `DEPENDABOT_MERGE_TOKEN` as both an Actions secret and a Dependabot
secret, restricted to the calling repository with Contents and Pull requests
write permissions. The optional `merge_token` falls back to `github.token`;
that fallback can arm or revoke only when repository/event policy actually
grants the necessary writes. Reusable workflows cannot elevate caller
permissions. Keep auto-merge enabled in repository settings and required checks
and review rules on the protected base branch.

Foreign commits revoke auto-merge and produce a successful job, a summary and
`::notice` listing **short SHA and author login only**. Disallowed metadata,
unsupported arm events (including `pull_request`), API failures and incomplete
pagination also leave auto-merge unarmed with a clear notice. Every CLI call is
limited to three attempts of 60 seconds each by default. The TypeScript policy
adapter reads `DEPENDABOT_GH_TIMEOUT_SECONDS` (integer 1–60, default 60) and also
accepts a millisecond timeout option. Invalid adapter deadlines fail before
starting a CLI call. Pre-tooling shell calls retain a fixed 60-second deadline.
Failed attempts discard partial
output. A timed-out state read still attempts revocation. An
inability to revoke is an operational failure that warns the request may remain
armed, rather than a false successful safety claim.
No PR files, Git author names/emails, commit messages or raw API errors are
printed. Actions are SHA-pinned and no PR code is checked out or executed.
The caller runs on `pull_request`. GitHub refuses `pull_request_target` on public
repositories by default since December 2026, and every such run ends before it
starts ([GitHub's guidance](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)).
So the caller comes from the pull request. That is safe because the policy arms
nothing unless every commit is a verified one of Dependabot: a change of somebody
else to the caller ends the request. Remote callers pin the reusable workflow to a
reviewed release SHA, and the policy is fetched from that exact `job.workflow_sha`.
A repository whose Actions policy allows `pull_request_target` can still use it.

Three things to know about `pull_request`:

- Arming needs a pin of the release after 2026.12.29. Older releases revoke on this
  event but never arm.
- GitHub starts no `pull_request` run while a branch has a conflict. A request that
  was armed before stays armed until the daily audit; it cannot merge while the
  conflict lasts.
- Whoever can push to a branch of the repository can also change the caller there,
  and the run then has the token of `merge_token`. Such a person can write to the
  repository anyway. Pull requests from forks get no secrets and no write access.

Migration: replace the **entire** copied `dependabot-auto-merge.yml` with the
caller above. Retain `synchronize` and the PR-author-only caller guard. Other
PR automation keeps its own merge requests; a foreign push to a Dependabot PR
still runs because the PR author remains Dependabot. An actor guard on the
calling job would skip that foreign push and prevent revocation.
Keep `auto_merge_enabled` out of the caller's event types: a custom token's arm
event belongs to its automation account and would immediately revoke its own
request under the strict Dependabot actor policy.
Remove any other workflow that arms Dependabot auto-merge, and clear existing
requests when adopting the caller; installing a workflow does not retroactively
trigger it for every open PR. This repository uses the supported local path.

Keep the scheduled audit job when adopting the caller. GitHub can suppress
workflow-generated events or park their `pull_request` runs awaiting approval;
changing only the PR trigger does not establish an independent revocation path.
The daily schedule and manual dispatch audit every armed Dependabot PR,
including every page of its commits, with the same provenance validator used to
arm. Unsafe or unverifiable snapshots are revoked; valid requests are preserved.
Fleet callers must not schedule the audit more often than hourly; prefer daily
plus `workflow_dispatch` to preserve shared runner capacity. Stagger daily run
times across repositories. Use manual dispatch when an immediate sweep is needed.
Audits never arm requests or depend on PR actor/metadata. Listing, policy-load
or revocation failures fail visibly. Scheduled runs can be delayed or disabled
by GitHub, so this is eventual revocation and requires operational monitoring,
not an atomic merge guard. See [GitHub's token event rules](https://docs.github.com/en/actions/concepts/security/github_token).

GitHub auto-merge is asynchronous. This workflow verifies the head it arms and
revokes on subsequent events; it cannot atomically prevent GitHub merging a
later push before the next workflow runs. A literal guarantee for future
commits also needs server-enforced branch protection/review requirements that
remain unsatisfied for unreviewed commits. Do not treat an earlier successful
policy run as approval of a later head.

## Self-versioned workflows and Dependabot

The sync and closeout reusable workflows resolve their own **exact** pm-github release version at
runtime and verify the installed package version. GitHub's documented
[`job.workflow_sha`](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context)
is the commit of the workflow that defines the current job, including a reusable
workflow. `github.job_workflow_sha` is not a documented context property;
`job_workflow_sha` is an OIDC claim. The caller checkout and caller commit are
never used to discover the reusable workflow's version. These workflow identity
context properties are not available on GitHub Enterprise Server.

The resolver fetches public `package.json` from
`https://raw.githubusercontent.com/unbraind/pm-github/<job.workflow_sha>/package.json`.
It validates the package name and exact numeric version `N.N.N` or `N.N.N-N`,
then strips leading zeros from date components as the daily release plan does
(for example `v2026.11.04` publishes `2026.11.4`). The SHA is resolved by GitHub
for both SHA and tag pins; no ref string parsing, local tags, mutable branch,
or caller package metadata participates. Missing or invalid workflow metadata
fails closed even with an explicit input. Release version discovery needs no
GitHub App, and no release-time workflow stamping is required. The release
workflow keeps its existing token behavior.

**Migration:** remove `pm-github-version` from existing callers in the same change
that moves their workflow pin; a pin update alone keeps a stale input as an
explicit hold. Pin the workflow
release SHA and keep its same-line release tag comment for Dependabot. With the
input omitted, a workflow pin update also updates the installed extension,
including the curated import identity fix released in `2026.11.14`.
An explicit exact version selects the extension to install. A differing value
emits `::warning::` naming both the workflow and extension versions. The sync
workflow requires the selected extension to return `source_snapshot` from gated
preview and accept `--expect-source` on apply and repeat. A hold such as
`2026.11.26` lacks that support and stops at preview before the import writes
items or history. Pin a published workflow release with snapshot support and
remove the hold, or explicitly hold a compatible published extension. Both
versions are validated and normalized before comparison or diagnostic output.
No `latest`, range, or floating install tag is accepted.

Before checkout/setup can write any tracker data, the resolver verifies the
selected extension using the public exact-version npm registry endpoint
`https://registry.npmjs.org/pm-github/<version>` and checks its name and version.
A missing release, network error, or invalid response stops the job before
tracker writes. Installation still verifies the installed version independently.
An untagged development commit uses its own manifest version and therefore
requires that exact version to be published. Development runs can select an
explicit published hold that supports the workflow's required features. See
[the caller inventory](docs/workflow-version-callers.md)
for the follow-up migration sweep; this change does not edit callers.

GitHub documents [reusable-workflow updates](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/auto-update-actions)
and [SHA pins and same-line version comments](https://docs.github.com/en/code-security/reference/supply-chain-security/supported-ecosystems-and-repositories#github-actions).
Dependabot updates SHA-pinned remote `uses:` references and their version comments
when the pinned commit has a matching release tag. GitHub warns that untagged
commits can instead advance to the latest commit, which may differ from the latest
release. A SHA update therefore selects the new runtime-resolved install version without
editing any caller input.

Merge this entry into the caller's `.github/dependabot.yml` (retain other ecosystems
and disjoint groups such as `codeql-action`):

```yaml
version: 2
updates:
  - package-ecosystem: "github-actions"
    directory: "/"
    schedule:
      interval: "daily"
    open-pull-requests-limit: 5
    groups:
      pm-toolchain:
        patterns:
          - "unbraind/pm-github"
        # No update-types filter: calendar-version year changes must also update.
    commit-message:
      prefix: "chore"
      include: "scope"
    labels:
      - "dependencies"
      - "github_actions"
```

The group pattern is the repository name, covering both reusable workflow paths.
Use exactly `pm-toolchain`: the fleet's existing
[dependabot-auto-merge.yml](.github/workflows/dependabot-auto-merge.yml) enables
`gh pr merge --auto --squash` for Dependabot PRs in that group, including calendar
version major changes. The workflow checks the Dependabot author, then the
metadata group or minor/patch update type. Commit prefix and
labels do not control merge eligibility; the explicit values above keep PRs
consistent. Ensure the two labels exist (GitHub ignores unknown custom labels).
Repository auto-merge must be enabled and required branch-protection checks must
pass; this configuration does not bypass them. It uses the existing workflow's
`contents: write` and `pull-requests: write` token permissions. See GitHub's
[Dependabot option definitions](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference)
for schedules, groups, commit messages and labels.

### Upgrade the pm CLI and both workflow pins together

When upgrading the caller's pm CLI, move both the sync and closeout workflow
pins to the same reviewed pm-github release that supports the new CLI. Update
the caller's npm lockfile and both workflow SHAs (and matching tag comments)
in the same change. Remove any stale `pm-github-version` hold. If the workflows
refuse the new CLI, remove or update the `pm-github-version` hold that selected
the release, or move the workflow pin to a release that supports it.

Dependabot can move both pins in one pull request. Without a group it opens one
for each workflow, and a check that wants both on one release refuses each of
them. Add the group to the `github-actions` entry of `.github/dependabot.yml`:

```yaml
updates:
  - package-ecosystem: "github-actions"
    directory: "/"
    schedule:
      interval: "weekly"
    groups:
      pm-github-workflows:
        patterns:
          - "unbraind/pm-github/*"
        exclude-patterns:
          - "unbraind/pm-github/.github/workflows/pm-github-dependabot-merge.yml"
```

The excluded workflow can merge pull requests. If you call it, its updates come
in a pull request of their own, and a major one waits for you. Minor and patch
updates still merge by themselves under the rules of the auto-merge below.

pm-github is versioned by the calendar, so the first release of a year reads as
a semver-major update. If these pull requests should merge by themselves, allow
the group: `extra-allowed-groups: pm-github-workflows` in the
[verified auto-merge](#verified-dependabot-auto-merge), or a condition on the
dependency names in a workflow of your own.

Let a test hold the pair together. [The one in pm-csv](https://github.com/unbraind/pm-csv/blob/main/test/pm-github-callers.test.ts)
reads both callers and refuses different releases, a pin without its release
comment, a release that is too old for the caller's pm CLI, and a missing group.
Do not compare with one fixed SHA: then every update fails.

Both workflows check the actual caller-local `pm --version` immediately after
`npm ci`, before installing the extension, previewing the sync, or applying
closeout. The inclusive tested host range is recorded in the selected release's
immutable npm metadata. Its lower endpoint is the minimum exercised by the
packed minimum-SDK consumer test and declared by the peer dependency. Its upper
endpoint is the release's exact pm CLI development dependency, which the release
tests install from its lockfile. A deliberate extension hold uses the held
release's own range.

A host below the tested minimum, an unreadable or prerelease local launcher, or
an unreadable, inverted or self-contradictory tested range stops the job before
tracker commands. The error annotation, JSON diagnostic and job summary name the
chosen pm-github release, installed version (or that it is unreadable), the
tested range when available, and the remedy: remove or update the
`pm-github-version` hold when one selected the release, otherwise move the
workflow pin to a release that supports the installed CLI. For an unreadable
version, restore the caller's local CLI installation first. A prerelease host is
refused with its own remedy: install a stable pm CLI release within the tested
range. No extension pin or hold can make a release support a prerelease host.

A host newer than the tested upper endpoint does not stop the job. The preflight
emits one warning annotation and one job-summary line: the summary heading
names the selected pm-github release, and the line names the installed CLI,
the newest tested host and the same hold-aware remedy: `pm CLI X is newer than
the newest host this pm-github release was tested with (Y); continuing. If the
apply step fails, remove or update the pm-github-version hold that selected the
release, or move the workflow pin to a newer pm-github release.` The run then
continues with the preview and apply. When the apply or closeout write then
fails, its failure message and the sync failure alert lead with that
compatibility hint before the preserved underlying error. Adopting a newer
pm-github release whose tests cover the newer host ends the warning.

A release may declare the first pm CLI version it is known not to work with.
Maintainers add a reviewed `pmCliIncompatibleFrom` string to the release's
package.json before publishing: an exact stable version above the tested upper
endpoint. Only hosts at or above that declared version turn the newer-host
warning back into a stop; a declaration at or below the tested ceiling, or an
unstable value, contradicts the recorded range and fails closed instead. The
field is absent unless a maintainer sets it deliberately.

## Automated closeout workflow

For scheduled failures, start with the [November 6 watch matrix and caller actions](docs/scheduled-workflow-watch-1106.md). The [historical run evidence and refusal guide](docs/scheduled-workflow-refusals.md) retains earlier incident context.
Both maintenance workflows select one actionable reason from private command
receipts and privacy-scan it before emitting an error annotation. Closeout
accepts GitHub's numeric pagination aliases only after verifying repository
identity; denied reads identify the endpoint and status, and close validation
identifies the item and required fields without exposing raw exception prose.

[`.github/workflows/pm-github-closeout.yml`](.github/workflows/pm-github-closeout.yml)
is a reusable `workflow_call` that opens or updates **one** PR titled
`chore(pm): close items delivered by merged pull requests` from `pm-github/closeout`
when the plan closed at least one item. A plan that closes nothing but holds at
least one `needs_review` candidate or policy-refused close opens the same PR
with the review-only title `chore(pm): record merged-PR closeout review candidates`,
and its summary states that no items were closed. Both forms report the
per-action counts (close, skip, refuse, needs_review) derived from the plan JSON
the run wrote. When there are no closes, held candidates or policy-refused
closes, the run closes any stale closeout PR it owns.
Copy [the caller template](docs/closeout-workflow-caller.yml) into the caller's
workflows directory and replace `RELEASE_COMMIT_SHA` with a reviewed release
commit and `vRELEASE_VERSION` with its matching release tag containing
`github closeout`. The template schedules a daily run and allows manual dispatch.
Adopting callers is a separate change.

The workflow resolves the caller's default branch through the repository API,
with event metadata as fallback, and refuses other run refs before checkout.
This works for scheduled payloads without a `repository` object and for branches
such as `trunk` or `release/stable`. The caller's pinned PM CLI comes from
`npm ci --ignore-scripts` in `npm-project-dir` (default `.`), which must resolve
inside the workspace and contain `package.json`. The SDK resolves the tracker
from the repository root. The exact release version resolved from the workflow commit is installed and verified.

`required-checks` is an optional workflow input with an empty default. `GITHUB_TOKEN`
reads classic required checks through the branch summary, so callers usually leave it
empty. Set it to all required context names, **one context name per line**, only when the
token cannot read either source: the classic required checks (protection endpoint or branch
summary) or the ruleset metadata:

```yaml
with:
  required-checks: |
    test (22)
    test (26)
```

Each line is trimmed and empty lines are ignored. Spaces within names such as
`CI / build` are preserved; names are never split on spaces. The workflow passes
the newline-joined list as one quoted command argument for TypeScript to parse.
Without a declaration, unavailable
metadata refuses closeout and prevents publishing a branch or PR. Keep this list
aligned with the caller's required checks; it is a caller-owned policy declaration.

Each run rebuilds the bot branch from the current default branch and invokes
`pm github closeout --since 1970-01-01 --apply --json`. Scanning all merge history
avoids losing deliveries during schedule outages; it costs more API reads for
large repositories. Terminal items are skipped and the command retains its
normal eligibility, child/epic, required-check and strict-close rules. The raw
closeout receipt stays in runner scratch storage. The PR body includes action
totals and routine skip counts. When the full rendered body is under 65,536
UTF-8 bytes, it also lists the actionable plan and changed tracker links inline.
Otherwise the body explains the omission and links to the complete actionable
plan, any skipped rows carrying candidate evidence, and the tracker diff at the
proposed commit SHA. Superseded candidates retain their item and PR numbers,
reported gaps, and separate head-check and commit evidence. The legacy closeout
receipt leaves the original commit read unreported for superseded candidates.
The workflow records a bounded recheck as readable, unavailable, or not checked.
Held or refused closes include the reason in the PR plan and the separate JSON
review report. Both decisions disable automatic landing.

The workflow uses `closeout-summary.json` and `closeout-review.json` for new
reports when those paths are available. It reuses existing files whose staged
bytes match the report after Git's checkout and staging conversions. An
ignored or conflicting path falls back to a filename with the report's SHA-256
digest. A report larger than 16 MiB links to a Markdown index with ordered
UTF-8 parts. Download the raw parts, remove the final marker and newline from
each, then concatenate the remaining bytes in the listed order to recover
the exact JSON. The index includes its byte count and SHA-256.
Publication stops if both paths for a file are unavailable. A caller clean
filter that would rewrite the report bytes never publishes the rewritten content:
the filtered destination is refused, the digest-named alternate carries the exact
scanned bytes while it stays unfiltered, and publication stops when every
destination would change the bytes. The workflow preserves
existing files, stages any required reports, and scans the proposed changes
before running the caller generator. It scans
the result and verifies the generator's tracker inputs before running the
caller policy.

The workflow privacy-scans the plan and final body, verifies the final size
before pushing, and reuses the owned PR on retry. An unreadable pushed branch
gets bounded transport retries, while a different head refuses publication
immediately. A create response that says the PR already exists is reconciled
against the owned PR after an ambiguous create. Closeout finalization respects
the provider wait deadline, using the later of Retry-After and the reset time
when GitHub reports an exhausted quota. The no-op
fallback still tries to close its owned stale PR after a transient disarm
failure and reports both outcomes.
The workflows give rate-limit and authorization advice only when GitHub
identifies that cause. The
`post-closeout-script` input uses the same automatic policy as
`post-import-script`. With pm-changelog 2026.12.4 or later, closeout normally
publishes the tracker and any declared artifacts. Older callers can also
publish their regenerated root changelog. The caller's read-only
`changelog:check` still runs after the scan when tracker changes are ready to
publish. See the [shared post-script and migration rules](#automated-sync-workflow).

| Safety boundary | Closeout and sync parity |
| --- | --- |
| Entry and install | Caller default-branch guard, contained npm project, exact package version, SHA-pinned Actions, no persisted checkout credentials |
| Proposed publication | SDK-resolved tracker, declared generated files and, for legacy callers, root changelog. The workflow excludes setup, extension, lock and checkpoint files and checks every changed path. |
| Privacy | Both workflows scan the full-context staged diff after the caller script and before commit. Closeout also runs that full staged-diff scan before its caller script. Unreadable input refuses publication. |
| Validation | Strict PM health; explicit item/history scope committed together |
| Branch and PR | Explicit force-with-lease against the observed bot ref; push only bot branch; owned PR lookup excludes forks |
| No-op | Publication requires a tracker diff and at least one close or held decision. The workflow discards caller-only changelog drift and closes stale owned PRs. |
| CI and landing | Dispatch caller checks after publication; request protected squash auto-merge in both token modes; report parked approval-required runs; exit without waiting for caller CI |

`ci-workflows` defaults to `ci.yml codeql.yml`, covering the fleet's CI and
CodeQL workflows without querying branch protection. An explicit list replaces
that inventory (use `ci.yaml` or `codeql.yaml` when appropriate). Missing files
emit a notice; existing files without a recognized `workflow_dispatch` trigger
emit a warning naming the one-line repair. Standard block triggers and compact
`on: workflow_dispatch` / `on: [pull_request, workflow_dispatch]` forms are
supported. Each dispatched workflow must emit its required context names on
that event. Zero dispatchable workflows fails; `""` deliberately disables both
dispatch and automatic landing. Dispatch errors fail the run.

GitHub does not evaluate `workflow_dispatch` job checks for PR branch rules,
even when those checks pass on the head SHA. For unattended landing, configure
`automation-app-client-id` and the optional `automation_app_private_key` secret.
After the local gates, the pinned official App-token action mints a token for
only the caller repository, with contents/pull-requests/actions write and
checks/statuses read. Publication and auto-merge arming use that token, so native
`pull_request` workflows run without the GITHUB_TOKEN approval prompt and
provide eligible required checks. Manual head dispatch remains additional
verification. Empty credentials retain GITHUB_TOKEN and emit a setup notice;
partial or failed App credentials stop publication. The private key is passed
only to the token action, after caller scripts have completed.

In both token modes, after dispatch the workflow requests `gh pr merge --auto --squash`
with the expected head SHA and exits; required checks decide the merge, and no
runner is held while they run. A repository that disallows auto-merge — no
branch protection, or the repository setting disabled — emits a notice naming
the reason and exits. The step checks the repository setting and protected
base once before invoking `gh`, because `--auto` can merge immediately when
nothing blocks the PR. Failed or unverifiable reads use the same fallback.
The base must require at least one named PR CI status check, through classic
protection or an applicable ruleset; reviews or conversations alone are
insufficient. No required check produces `required_checks_unconfigured`, and an
unreadable branch-rules API produces `required_checks_unverified`. Both notices
use the scheduled-retry fallback.
Require branches to be up to date before merging, or configure an applicable
merge queue. The guard verifies ruleset strictness/merge queue or the matching
classic GraphQL branch-protection rule before arming. Loose checks produce
`required_checks_not_strict`; an unreadable classic freshness policy produces
`branch_freshness_unverified`. Configure every intended CI check as required:
the presence guard accepts a nonempty required context name and does not match
that name to caller CI jobs.
The next scheduled run rebuilds and retries; persistent settings or protection
problems require maintainer attention before unattended landing can work.
Without an App, maintainers must approve the native PR runs before required
checks can pass; the already armed auto-merge then lands the protected PR.
The `github_token_requires_approval` notice explains this approval step and the
optional App configuration for unattended checks. A merge performed with
GITHUB_TOKEN does not trigger default-branch `push` workflows; use the App when
those follow-up workflows must run automatically. GitHub documents the
[PR approval exception and suppressed push events](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).
GitHub enforces required checks and conversation resolution. **Never wait in-job
for caller CI: it takes runners from the same account pool**, so polling here can
only lengthen the queue it waits on. After dispatch and auto-merge preparation, a separate receipt step confirms only
that each selected workflow run has appeared. It shares a 60-second budget
across all selected workflows (including API time), with at most 12 discovery
rounds. Queued or running runs count immediately; no check conclusion is read.
The query matches the workflow, branch, published head, dispatch event and
dispatch start time, so an older run for the same head cannot confirm a new
dispatch. Timeout or API failure emits a notice and keeps the sync successful.
The job summary lists the PR URL, registered CI run URLs and any runs already
parked as `action_required`. The reusable outputs are `pr-url`, `ci-run-urls`
and `parked-run-urls` (both run lists are JSON arrays), and `ci-confirmation`
(`confirmed`, `timed_out`, or `disabled`). The hourly approval sweep or a
maintainer approves parked native runs; protected native auto-merge or a later
scheduled retry owns landing. Callers need the workflow pin bump already
covered by the #238 sweep, with any caller-set `pm-github-version` input removed in the
same commit; no other input or permission change is required. See the
[migration notes](docs/no-ci-polling-migration.md). The closeout armed flag records only an observed
successful arm, so a failed arm stays revocable by the always() cleanup. A base advance after publication, or an unavailable
auto-merge, waits for the next scheduled rebuild, which force-rebuilds the bot
branch from the current default branch and re-arms. The existing daily schedules
and separate sync/closeout concurrency groups remain. Unresolved conversations
continue to block landing. Every job in the reusable workflows declares an
explicit `timeout-minutes` (60 for sync, closeout and Dependabot; 10 for
sync alerts), and each sync/closeout dispatch step has a five-minute hard limit.
That limit covers dispatch API failures or hangs. The separate registration
receipt step has a two-minute hard limit and its own 60-second discovery budget;
neither step waits for checks to finish.

See [the caller audit and one-time setup](docs/bot-pr-automation.md) for the App
credential mapping, CodeQL trigger changes and explicit CI overrides. GitHub
documents [the token approval behavior](https://docs.github.com/en/actions/concepts/security/github_token)
and [why manual job checks do not satisfy PR branch rules](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks).

The caller template uses top-level `permissions: {}` and grants its
`gated-closeout` job only `contents: write`, `pull-requests: write`, `checks: read`
and `actions: write`. Closeout uses `checks: read` instead of sync's `issues: write`
to retrieve head-check evidence ([GitHub Checks API permissions](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference)).
The reusable workflow cannot elevate the caller's token
permissions ([GitHub reusable workflow permissions](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations)).
Repository Actions settings must allow Actions to create PRs. Read denial stops
closeout before push with a diagnostic, including `required_checks_unverified` and
unavailable head-check evidence
reported by the command as a skip when it blocks a local, existing, non-terminal,
non-excluded tracker item. Unlinked PRs and foreign/terminal/excluded links do
not fail the run for unavailable evidence. Incomplete merge facts use a separate
`incomplete_merge` refusal before any head lookup. The pinned extension must
emit plan decision codes; repin to a release containing this contract. A push/PR denial fails publication and
CI dispatch denial fails the job explicitly. A PR creation denial may leave the
gated bot branch pushed, and a dispatch denial leaves the review PR open; neither
case changes the default branch or merges anything. Explicit dispatch is used
for reliable caller CI invocation with `GITHUB_TOKEN`
([GitHub token event behavior](https://docs.github.com/en/actions/concepts/security/github_token)).

## Automated sync workflow

The reusable workflow's first step resolves the caller's default branch using the repository API with the job token, falling back to `github.event.repository.default_branch` only when present. Scheduled payloads need no `repository` object. If neither source provides a valid branch, the job fails closed with a clear error before checkout. It requires `github.ref` to equal `refs/heads/<resolved-default-branch>`. A mismatch fails before checkout or any sync operation with a one-line error naming both refs. Scheduled calls and manual `workflow_dispatch` calls on the default branch are accepted; manual dispatches selecting another branch are refused. Checkout, sync-branch preparation, PR lookup/base and tracker links all use that resolved branch, including defaults such as `trunk` or `release/stable`. Callers need no guard of their own. Repin the reusable workflow to a release commit containing this guard to receive it.

Fleet repos sync their issues into pm through ONE audited implementation: the reusable `workflow_call` workflow at [`.github/workflows/pm-github-sync.yml`](.github/workflows/pm-github-sync.yml). Its safety order is validate → dry-run plan → **gated import** → verify the repeat import is a no-op → caller post-import script → **full changed-path scope check and privacy gate** → caller changelog check for tracker changes → strict health → repeat scope check and scan immediately before commit/push/review PR → caller CI dispatch. Actions are pinned by commit SHA. The sync job requests `contents: write`, `pull-requests: write`, `issues: read`, and `actions: write` for dispatch. The separate failure-issue job inherits the caller grant and needs `issues: write` to create or update one tracking issue and close it after recovery. An owned alert is authored by GitHub Actions (`github-actions[bot]`) and carries the hidden body marker `<!-- pm-github-sync-status -->`. The job also recognizes legacy bot alerts by exact title and adds the marker on the next failure. It leaves same-title issues from other authors untouched and reports them in the job summary. The visible body contains the failing step, current-attempt run URL and rule names. Older read-only callers keep syncing but cannot write alerts; updating a workflow pin cannot elevate their permissions. See [daily sync recovery](docs/daily-sync-recovery.md) for source triage, no-op guarantees and rollout requirements.

After validation succeeds, a run with no tracker changes skips the caller changelog check and discards any regenerated `CHANGELOG.md` drift. The sync closes any owned open review PR and exits without pushing or dispatching CI. Legacy changelog changes are published only alongside tracker changes.

For both new and existing sync PRs, the workflow measures the final Markdown in
UTF-8 bytes before pushing and requires fewer than 65,536 bytes. The summary and
all category counts always stay inline. If the full body does not fit, the
workflow commits the full review as `sync-review-<content hash>.md` at the
tracker root and links to it at the exact proposed commit. The compact body
omits the tracker link list first and retains all conflict, local-reference,
and curation sections inline if they fit together with the report link.
Otherwise those sections are available in full in the report. No rows are cut.
The report and the final PR body both pass the privacy gate, and a report that
cannot be staged and committed byte-for-byte stops publication.

Both reusable workflows verify the generated scope helper against its generation-step
digest before sourcing it. Missing or changed bytes stop the step before publication.
If the publication helper cannot load, fallback cleanup re-reads the inventoried PR
immediately before closing it. An advanced or unverifiable head stays open and the step
summary reports `PR_CLEANUP_HEAD_CHANGED`.

The workflow passes the preview's source snapshot to both the apply and the
repeat import. Source drift stops the run before publication. The repeat must
still pass the tracked and untracked diff checks and the privacy scan.
An extension that cannot provide the snapshot stops at preview. See
[workflow and extension version pins](#self-versioned-workflows-and-dependabot)
for how to update an older hold.
When citation adoption is blocked by competing candidates, preview stops with
the ownership remedy. Set `github_url` on the intended tracker item before retrying.

Before extension and attributes setup, both reusable maintenance workflows require `.gitattributes` and the tracker’s `extensions/.managed-extensions.json` to match the checkout, including the index and ignored untracked files. Immediately after setup they save the runtime artifacts outside the checkout, then restore original tracked bytes or remove setup-created files before any privacy or publication scan. Strict health temporarily uses the saved runtime files after checking that both paths still match the baseline; an exit trap restores the baseline even when health fails. No caller script runs inside either setup window. Preexisting edits and later caller edits to either artifact fail closed and remain untouched, including ignored files.

The explicit allowed scope for changed paths is:

- Files beneath the SDK-resolved repository-local pm tracker, excluding its `extensions/`, `locks/`, and `checkpoints/` runtime directories. The extension setup files `settings.json` and `history/_workspace.jsonl` are permitted during setup, then restored before publication and excluded from both the scan and commit.
- For a legacy caller, the repository-root `CHANGELOG.md`.
- Repository-root files explicitly named in `generated-paths`, after the caller's post-script generates them for a tracker change.

After the caller script and again immediately before committing, `git status --porcelain=v1 -z --untracked-files=all` enumerates staged, unstaged, and untracked changes, including both sides of renames. Every path outside this list produces an error and prevents publication. Allowed changes are staged and the privacy gate scans the exact NUL-delimited path list passed to `git commit --only --pathspec-from-file` with literal pathspecs. The final scan is regenerated from current content; any finding, unreadable input, or script failure prevents publication. The restricted commit also excludes unrelated staged content if a scope check is bypassed.

Optional inputs:

| Input | Default | Behavior |
| --- | --- | --- |
| `pm-github-version` | workflow release version | Deprecated exact extension hold. The selected release must supply `source_snapshot` at gated preview and accept `--expect-source` on apply and repeat. |
| `adopt-cited` | `false` | Enable conservative prose citation adoption and eligible gated duplicate delivery links for preview, import and repeat verification. Use `github_url` to link an owner explicitly. Without opt-in, preflight reports would-be delivery links. |
| `npm-project-dir` | `.` | Relative npm project directory for `npm ci --ignore-scripts`, the CLI `node_modules/.bin` PATH entry, and `post-import-script`. Must have `package.json`, contain no `..` segments, and resolve inside the workspace (including symlinks); invalid paths fail before caching/install. The tracker and publication scope stay at the repository root. |
| `post-import-script` | Automatic | Omit to select the caller's changelog policy. An empty string disables the hook when no artifacts are declared. A named npm script runs after import and before the final scan. Missing scripts are skipped unless generated paths are declared. The same project's `changelog:check` runs when tracker changes are ready to publish. |
| `generated-paths` | `""` | Whitespace-separated literal filenames at the repository root. Each name starts with an ASCII letter, digit or underscore and may also contain periods and hyphens. The legacy changelog has its own scope. The input rejects dotfiles, nested paths, and reserved root filenames case-insensitively. Reserved names include `package.json` and standard dependency lockfile names such as `package-lock.json`, `Package.resolved`, and `pylock.toml`. The same input works with `post-closeout-script` in the closeout workflow. |
| `automation-app-client-id` | `""` | Optional GitHub App client ID, paired with the `automation_app_private_key` workflow-call secret. Enables eligible native PR runs through a fresh repo-scoped token; absent credentials retain GITHUB_TOKEN with a notice. |
| `ci-workflows` | `ci.yml codeql.yml` | Explicit whitespace-separated filename override in the caller's `.github/workflows`. Missing/non-dispatchable workflows are reported; zero dispatchable workflows fails. Empty disables dispatch and auto-merge. See the CI and landing contract above. |

Both workflows require the installed `pm-changelog` launcher in
`npm-project-dir` to support `--check-pending` and its package metadata to report
2026.12.4 or newer, which preserves published release blocks. When both
requirements are met, the automatic hook is empty unless there are declared
generated paths. The commit contains the tracker and declared generated files.
A missing launcher, unreadable package metadata, or a CLI without both
capabilities retains `changelog:full` as the automatic hook, with one notice
naming the minimum version. Release generation continues
to write the complete changelog.

Explicit scripts still run without added arguments, including npm lifecycle
hooks. With a pending-aware caller, the workflow restores any root
`CHANGELOG.md` output from the hook before checking and committing. The
caller's `changelog:check` and its lifecycle hooks must be read-only. A strict
`--check-pending` check can reject the proposed changes and prevent publication.

After upgrading, omit an explicit `changelog:full` override when it only
regenerates the changelog. Both workflows emit a deprecation notice for the
explicit name with a pending-aware caller. Callers can remove the `changelog:automation`
wrapper and its input override only if the wrapper solely delegates to
`changelog:full` and neither `prechangelog:automation` nor
`postchangelog:automation` is defined. If it adds flags or sets environment
variables, keep the wrapper and override or move that policy into
`changelog:full`. Keep any declared artifact or lifecycle hook behavior in an
explicit script.

With `generated-paths`, the workflow starts from clean output paths and stages
the tracker for generators that enumerate indexed files. On a tracker change,
the selected npm script must succeed and leave each declared output as a regular,
publishable file. Omission retains `changelog:full` for this case. No-op runs skip
the artifact generator. Changed artifacts join the tracker in one commit and
pass the same fail-closed privacy scan.

For a package that commits a source bundle, set `generated-paths: selfhost.bundle`
and `post-import-script: self-host:write` under `with:`. For a pending-aware
caller, build a bundle that includes the changelog from the committed
`CHANGELOG.md` and the proposed tracker files. Those are the bytes available
when checking the resulting commit. A legacy caller can use a script such as
`pm-sync:generate` that runs `changelog:full` before generating the bundle.
Generators that enumerate the index should stage a legacy changelog before
reading the candidate tree.

A fleet repo owns the schedule and calls it with a pinned release SHA (see [`docs/sync-workflow-caller.yml`](docs/sync-workflow-caller.yml)):

```yaml
name: Sync GitHub issues into pm
on:
  schedule:
    - cron: "17 2 * * *"
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write
  issues: write # Failure tracking issue creation, updates and recovery closure.
  actions: write

jobs:
  gated-sync:
    uses: unbraind/pm-github/.github/workflows/pm-github-sync.yml@RELEASE_COMMIT_SHA # vRELEASE_VERSION
    with:
      automation-app-client-id: ${{ vars.PM_GITHUB_APP_CLIENT_ID }}
      adopt-cited: false # Set github_url on intended owners; opt in only for deliberate adoption.
    secrets:
      automation_app_private_key: ${{ secrets.PM_GITHUB_APP_PRIVATE_KEY }}
```

Replace `RELEASE_COMMIT_SHA` with a reviewed release commit containing this change and `vRELEASE_VERSION` with its matching tag. Configure [Dependabot](#self-versioned-workflows-and-dependabot) to maintain future pins automatically. The selected npm project needs a committed npm lockfile (`package-lock.json` or `npm-shrinkwrap.json`) and `@unbrained/pm-cli` as a devDependency (the workflow's `npm ci` provides the CLI) and its pm tracker at `.agents/pm` committed on the caller's default branch. Under **Settings → Actions → General → Workflow permissions** it must allow read and write token permissions and enable **Allow GitHub Actions to create and approve pull requests** (an organization can disable this), or the run pushes the sync branch and then fails to open the review PR. The caller must grant `actions: write`; a reusable workflow cannot elevate its caller's permissions.

For a caller such as `unbraind/pm-rust` with no root `package.json`, add
`npm-project-dir: tests/oracle` under `with:`. Its `tests/oracle/package.json`
provides the CLI and post-import npm script; Git and pm tracker operations still
run from the repository root. A legacy changelog generator writes the
repository-root `CHANGELOG.md`, which is the path accepted by both workflows.

Bot-created PRs using GITHUB_TOKEN may have `pull_request` runs parked in
`action_required`. The optional App token makes publication start native
eligible PR workflows automatically. Configured manual workflows
are also dispatched on the bot head; these jobs are additional verification,
because GitHub excludes manual job checks from PR branch-rule evaluation. Each
manual workflow must support `workflow_dispatch` and produce its intended check
names on that event. Parked-run notices include their URLs. A no-change sync
closes its stale owned review PR and dispatches nothing. See GitHub's
[token event rules](https://docs.github.com/en/actions/concepts/security/github_token)
and [required-check eligibility](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks).

### Installed CLI timeout acceptance

`node test/helpers/public-acceptance.ts` packs the candidate, installs it beside
its pinned host CLI in a disposable Git project, retrieves a paginated public
issue/comment snapshot, and replays the unchanged responses through the installed
HTTP client. It verifies a nonempty gated Node import, byte-identical Node and
three native Bun repeats, and strict health. No remote is configured.

Each import retains the original 45-second execution deadline. The acceptance
watchdog sends SIGTERM to the process group, then SIGKILL after a five-second
cleanup window; any timeout fails acceptance even if the child later exits zero.
A real spinning-child negative control verifies forced cleanup and unchanged
fixture bytes. The HTTP client also enforces a 30-second wall-clock deadline through redirect
and response-body completion, even when native socket timeouts do not fire.
The comment-lock retry honors its existing wait budget when
an exclusive-create collision cannot be statted, including a dangling symlink.
This reproduced lock defect is separate from the intermittent historical Bun
repeat: recent packed repeats pass, but its original cause is not established.

## Validate / diagnostics

### `pm github validate`

Read-only check of the integration: `gh` CLI presence, token resolvability (and source), and—with `--repo`—repo accessibility. When `--repo` is given it also surfaces the remaining GitHub API quota (`X-RateLimit-Remaining`/`Limit`/`Reset`) and warns when the quota is running low. Never mutates anything.

```bash
pm github validate
pm github validate --repo owner/repo
pm --json github validate --repo owner/repo
```

## License

MIT

## Release Automation

Release checks require type checking, docstrings, ESLint, zero source duplication, exact 100/100/100/100 coverage across authored TypeScript and JavaScript modules including operational scripts, production dependency audit, package packing, Bun behavior, strict PM health, and pm-changelog validation. Unloaded modules count at zero; no source ignores or lowered thresholds are accepted. Coverage shortfalls block release. The shell changelog-date verifier is exercised separately and is outside the V8 percentage denominator. The daily release workflow publishes only when commits exist after the latest release tag and uses pm-changelog to generate CHANGELOG.md and GitHub release notes.

`npm run changelog:full` reads the complete tracker through the SDK and feeds pm-changelog. Closed work supplies release history; the explicit `changelog-unreleased` tag includes a pending candidate without closing its PM item. Other open work stays excluded.

Daily Release measures the successful `test (22)` and `test (26)` jobs from the last 20 successful main push CI runs. Its merge wait is the nearest-rank p95 duration plus the larger of 15 minutes or 25%, bounded to 60–120 minutes. Missing history uses the 60-minute floor. The log and job summary record the samples, p95, margin and bounds; the job timeout is 360 minutes.

A main advance during preparation or waiting can update the release branch once. Every intervening commit must preserve `package.json` and lockfile release versions, `CHANGELOG.md`, `manifest.json`, and release notes, including changes later reverted. Dependency-only changes are eligible. A conflict, metadata change, non-ancestor main, or second advance aborts. A successful update uses a head-specific push lease, restarts the full measured wait, and requires protected checks on the new head. Publication still verifies the merged commit and runs the release gate again.

## Multi-agent merge safety

This repo tracks its project management in `.agents/pm/` and ships a committed `.gitattributes`
that maps those tracker artifacts to pm-cli's field-aware Git merge drivers, so concurrent-branch
tracker edits merge cleanly. The driver definitions live in per-clone Git config; `npm install` /
`npm ci` wires them automatically via the `prepare` script, `scripts/prepare-merge-driver.ts`: the launcher template pm-ops ships, copied unchanged, which a test compares byte for byte with the pinned template. It runs pm-ops's installer, which calls `pm merge install` when the `pm` CLI is on `PATH` and skips with a notice when it is not. A production install of a clone (`npm ci --omit=dev`) has no `pm-ops`, so the launcher skips with one notice, while a stale or broken `pm-ops` fails the install. Registry installs of this package never run `prepare`. Being Node-based, it behaves identically on POSIX shells and Windows `cmd.exe`. To (re)run
manually: `npm run merge:install`.

After merging a branch that touched `.agents/pm/`, reconcile any residual history-hash drift with
**`pm merge reconcile`** (pm-cli ≥ 2026.7.22): preview with `pm merge reconcile --dry-run`, apply with
`pm merge reconcile --message "post-merge reconcile"`, then confirm with `pm validate`, which scans the
whole tracker and flags remaining history drift across **every** affected item (`pm merge reconcile`
itself lists each affected stream in its output; `pm history --verify <id>` spot-checks one item). The field-aware driver already unions every author's
content, so `reconcile` only re-greens the hash chain (no data loss) — see the authoritative
[pm-cli merge-safety guide](https://github.com/unbraind/pm-cli/blob/main/docs/MERGE_SAFETY.md). The
older blunt `pm history-repair --all` remains available as a lower-level primitive.

## What an imported issue looks like

An issue owned by the GitHub importer keeps GitHub's creation and closure dates in the native lifecycle fields used by momentum and cycle-time readers. The import records a new, append-only before/after history event at the time of synchronization; it does not rewrite old events. The public SDK's high-level create/update commands reserve these dates, so finalization uses its public item lock, serialization and history primitives.

```yaml
status: closed
created_at: "2026-09-02T10:00:00Z"
updated_at: "2026-10-16T12:00:00Z"
closed_at: "2026-09-04T12:00:00Z"
completed_at: "2026-09-04T12:00:00Z"
close_reason: 'Closed on GitHub as completed on 2026-09-04T12:00:00Z; closing PR https://github.com/example/project/pull/8 ("Restore the parser")'
release: v2026.9.5
github_url: https://github.com/example/project/issues/7
github_number: 7
github_state: closed
github_state_reason: completed
github_created_at: "2026-09-02T10:00:00Z"
github_updated_at: "2026-09-04T12:00:00Z"
github_closed_at: "2026-09-04T12:00:00Z"
github_release: v2026.9.5
github_link_only: false
```

`completed` maps to `closed`; `not_planned` and `duplicate` map to `canceled`. An open or reopened issue maps to `open` and clears old closure evidence and import-assigned release attribution. A closure reason names the closing commit from the REST timeline or closing PR/commit identified by GraphQL `ClosedEvent`, when available. A `ConnectedEvent` supplies a quoted linked PR without claiming that the association caused the closure. Otherwise it says `Closed on GitHub as <reason> on <date>`. Closing a report alone does not establish that its described defect or privacy exposure was repaired.

GitHub can record `closed_at` a few seconds after `updated_at`. Import and refresh accept a closure up to **5 seconds inclusive** after the last update, comparing instants at millisecond precision. Both commands preserve the original GitHub timestamps. If a selected issue has an invalid timestamp, an update or closure before creation, or a closure beyond that limit, the command exits nonzero before writing the batch. Check the issue and timestamps in the diagnostic, then retry when GitHub reports a consistent record. To sync other issues independently, select them with `pm github import <owner/repo> --issue <numbers>`.

Release attribution uses the actual dates of locally available calendar tags, including annotated tag dates. A closed issue belongs to the first tag at or after its closure that its changelog does not contradict. When the CHANGELOG.md at a tag was generated by pm-changelog (it links at least one tracker item file, `.../<id>.toon`), the tag counts only if the changelog's own release section for that tag — the `##` heading naming the tag's version, up to the next `##` heading — references the item, by its pm item id (pm-changelog's bracketed, `.toon` blob-link or plain label reference) or its GitHub issue URL, so an item listed only under an older release's heading never claims the later tag. Changelogs are read on demand, memoized per import batch, so a growing release history never inflates an import. The daily release flow prepares a changelog before cutting the tag, and an issue closed in that window must not land in a release whose changelog omits it. A closure that no pm-managed tag lists leaves the item's `release` untouched, so the next release cut lists the item. A tag without a CHANGELOG.md, or with one pm-changelog did not generate (a hand-written changelog, or a tag cut before the repository adopted pm-changelog), keeps the date rule: its changelog cannot speak for pm items. Before the first tag the issue stays pending. Fetch the complete tag history before importing; the reusable sync workflow already does this. Regenerate with pm-changelog's `--respect-item-release` so a historical import stays in its declared release window.

Before creating an item, import checks the complete tracker for authoritative ownership: `github_repo` plus `github_number`, a whole-value `github_url` (including supported aliases), a GitHub `external_ref`, a verified importer-created ID, or a compatible leading native `GitHub issue` / `GH issue #N` declaration. Generic provenance, URLs in other link fields, body URLs and `gh:` reference tags alone never select an existing owner. Linear/Jira/ADO backlinks in the incoming issue body can authorize a separate first-link match; a unique external owner then receives source metadata while retaining its curated content and provider identity. A persisted `github_link_only` marker preserves the linked-owner treatment on later syncs. Contradictory or competing claims refuse in-scope targets before writes; conflicts between unrelated, unselected items produce warnings. All import modes resolve the complete identity plan before writing.

With `--gate` and a nonempty filtered issue list, both preview and apply results include a `plan` with source dates, closure reason, release, target identity, link/create/update action and state-conflict decision. When preparation skips every issue in a nonempty selection, gated preview returns an empty `plan`, the source digest and the skipped count. Apply refuses the all-skipped batch. An empty filtered issue list returns without a `plan`, including with `--gate --dry-run`. GitHub wins lifecycle conflicts for GitHub-owned imports. Plain and atomic issue imports record GitHub closure, cancellation and reopening as source lifecycle changes under the SDK’s `import` operation. Rules scoped to native `close` still govern local closes. Unscoped rules and rules selecting `import` can refuse source finalization. A GitHub closure supplies its source dates and reason. Structured fields such as `resolution` require independent evidence. When GitHub supplies a different closure instant, the previous resolution expires even if the importer missed the reopen. An undated closed observation retains the last known source closure instant. A linked external owner keeps its local status, and the plan records `preserve-provider-owner`; `github_state` still records the source state. Atomic transaction identity includes the latest external edit or different lifecycle generation in history. Local state edits and repeated state cycles force reconciliation, while staging and compensation keep crash retries on the same journal.

With PM CLI 2026.11.22 and newer, atomic imports and refreshes use an SDK
`finalize` row for source lifecycle changes. The journal owns the exact source
timestamps and GitHub metadata, so compensation restores them together with
earlier item mutations if a later step fails. The SDK's history ownership
check protects intervening writes by other actors. A new finalize row that clears resolution checks its observed closure and history head under the item lock, so intervening edits require a fresh plan.

Recovery replays the original journal and its persisted mutation rows. Plans
created by older hosts keep their original finalization path. Hosts from
2026.10.26 through 2026.11.21 cannot compensate an independent finalization
write after a transaction failure. The
[original SDK finalization analysis](docs/atomic-finalization-sdk.md) records
the old failure and its test quarantines.

An atomic apply skips the item transaction when the normalized source projection
already matches every item. Native annotation synchronization, dependency
linking, and the post-write privacy gate still run. The receipt reports
`addedComments` when native comments were appended and `linkedDependencies`
when dependency linking ran. It reports `unchanged: true` when the item
transaction and both writers leave the tracker untouched. Normal recovery still
runs for an unfinished GitHub SDK journal.

SDK limitation: native `updated_at` remains the local mutation clock because the bulk SDK uses it to address rollback history. The GitHub update date is retained exactly in `github_updated_at`, and the gated plan discloses this policy. Backdating native `updated_at` safely requires an SDK import mutation whose version identity is independent of source time. Native creation, closure and completion dates still preserve GitHub lifetimes for momentum and cycle-time readers.

## Provider identity collisions

Use `pm github identity --json` for a bounded offline graph of conflicting
`external_ref`, GitHub provenance tags and native/provider ownership. Copied
prose appears as a weaker mention; genuine provider links retain distinct
ownership evidence. Inspect one group with
`pm github identity --identity 'gh:example/project#7'`.

Preview a narrowly scoped repair with `--identity`, `--owner` and `--detach`;
apply only after reviewing its exact `--approve` digest. Ambiguous identities
refuse with typed remedies. The SDK supplies complete reads, semantic preview,
writer transactions, immutable audit history and idempotent replay. See the
[worked example and SDK contracts](docs/identity-collisions.md).
