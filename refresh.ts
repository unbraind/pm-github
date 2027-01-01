import { applyLocalIssueReferences, canLinkImportReferences, localIssueReferenceReceipt, type IssueMirror, type LocalIssueReference } from "./import-references.ts";
import { buildGithubOwnershipIndex, warnGithubOwnershipScope, githubOwnedIdentityKeys, GithubImportOwnershipError, ownershipStateOf } from "./import-ownership.ts";
import { normalizeGithubRepository, parseGithubIssueUrl } from "./github-url.ts";
import { readGithubItemCorpus, readGithubWorkspace, type GithubStatusRegistry } from "./workspace.ts";
import { ownValue } from "./own-record.ts";
import { importTagValues } from "./import-tags.ts";
/** Refresh an explicit local GitHub mirror through the importer's existing mapping and transaction. */
import { mkdtemp, cp, rm, chmod, readdir, lstat, readFile, writeFile, copyFile, stat } from "node:fs/promises";
import { AsyncResource } from "node:async_hooks";
import { tmpdir } from "node:os";
import { join, relative, resolve, isAbsolute, sep, dirname } from "node:path";
import { getActiveExtensionRegistrations, runWithActiveExtensions, setActiveExtensionRegistrations, setActiveExtensionHooks, runActiveBeforeMutationHooks, runActiveOnReadHooks, runActiveOnWriteHooks, runActiveOnIndexHooks, writeStderr, resolvePmRoot, type PmCliError } from "@unbrained/pm-cli/sdk";
import {
  CommandError, EXIT_CODE, applyGithubImportReferences, decodeCompletePmItems, githubGraphQLResponse, importGithubAtomic, previewGithubTransaction, classifyImportError, throwImportError,
  listUnfinishedGithubImports, listRetainedGithubImportPlans, parseImportOptions, planImportReferences, prepareGithubImport, readGithubImportPlan, withImportReferences,
  resolveGitHubToken, resumeGithubImport, assertGithubImportReplayPreflight, validateGithubImportFidelity, validateGithubImportPlan,
  type DepLinkResult, type GhIssue, type GithubImportPlanRecord, type PmItem, type PreparedGithubImport,
} from "./index.ts";
import { fetchImportTimeline, type LegacyGithubIdentityConflict, githubLifecycleFields, normalizeImportValue, readImportReleases } from "./import-fidelity.ts";

/** An existing item and its unique linked issue number. */
export interface RefreshTarget { id: string; number: number; item: PmItem }
/** A machine-readable field delta; null means absent. */
export interface RefreshChange { field: string; old: unknown; new: unknown }
/** Per-item result, including non-destructive failures. */
export interface RefreshEntry {
  id: string;
  number: number;
  changes: RefreshChange[];
  reason?: "not_found_or_inaccessible" | "inaccessible" | "transferred" | "api_error" | "incomplete_response" | "invalid_issue";
}

/** Select only explicit provenance, refusing conflicting links and duplicate local owners. */
export function selectRefreshTargets(items: readonly PmItem[], repo: string, numbers?: readonly number[]): RefreshTarget[] {
  const targets = new Map<number, RefreshTarget>();
  repo = normalizeGithubRepository(repo) ?? "";
  const ownership = buildGithubOwnershipIndex(items, [repo]);
  const requested = numbers && new Set(numbers.map(number => `${repo}#${number}`));
  const selected = items.filter(item => {
    const { claims } = ownershipStateOf(ownership, item);
    if (requested) return claims.some(key => requested.has(key));
    return claims.some(key => key.startsWith(`${repo}#`)) ||
      typeof item.github_number === "number" && normalizeGithubRepository(item.github_repo) === repo;
  });
  warnGithubOwnershipScope(ownership, selected);
  for (const item of selected) {
    if (!item.id) continue;
    const state = ownershipStateOf(ownership, item);
    // PRs are excluded only after checking their complete ownership claims.
    if (state.kinds.includes("pull")) { githubOwnedIdentityKeys(item, ownership, repo); continue; }
    const numbers = new Set<number>();
    for (const key of state.claims) {
      const [repository, number] = key.split("#");
      if (repository === repo) numbers.add(Number(number));
    }
    // Invalid explicit numbers remain a refusal even when they cannot form a
    // valid ownership key. Neither this validation nor tags create ownership.
    if (typeof item.github_number === "number" && normalizeGithubRepository(item.github_repo) === repo) numbers.add(item.github_number);
    for (const number of numbers) if (!Number.isSafeInteger(number) || number < 1) throw new CommandError(`Refresh found an invalid issue number for ${item.id}.`);
    if (numbers.size > 1) throw new GithubImportOwnershipError(item.id, `Refresh found conflicting GitHub identities in ${repo}`, state.claims);
    githubOwnedIdentityKeys(item, ownership, repo);
    for (const number of numbers) {
      if (targets.has(number)) throw new CommandError(`Refresh found multiple existing owners for issue #${number}.`);
      targets.set(number, { id: item.id, number, item });
    }
  }
  return [...targets.values()].sort((a, b) => a.number - b.number);
}

/** Requested issue fields, projected to the REST-shaped shared import planner. */
interface RefreshNode {
  number: number; title: string; body: string; state: string; stateReason: string | null;
  createdAt: string; updatedAt: string; closedAt: string | null; url: string;
  author: { login: string; __typename?: string } | null;
  labels: { nodes: Array<{ name: string }>; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
}

const ISSUE_FIELDS = `number title body state stateReason createdAt updatedAt closedAt url author { __typename login }
  labels(first:100) { nodes { name } pageInfo { hasNextPage endCursor } }`;

/** Fetch only the selected numbers, preserving partial failures and every label page. */
async function fetchRefreshBatch(repo: string, targets: readonly RefreshTarget[], token: string | undefined) {
  const [owner, name] = repo.split("/");
  const fields = targets.map(target => `i${target.number}: issue(number:${target.number}) { ${ISSUE_FIELDS} }`).join("\n");
  const response = await githubGraphQLResponse<{ repository: Record<string, RefreshNode | null> | null }>(token,
    `query($owner:String!,$name:String!) { repository(owner:$owner,name:$name) { ${fields} } }`, { owner, name });
  const results: Array<{ target: RefreshTarget; issue?: GhIssue; reason?: RefreshEntry["reason"] }> = [];
  for (const target of targets) {
    const alias = `i${target.number}`;
    const error = response.errors?.find(error => !error.path || (error.path[0] === "repository" && (error.path.length === 1 || error.path[1] === alias)));
    let reason: RefreshEntry["reason"];
    const node = ownValue(response.data!.repository, alias);
    if (error && error.type !== "NOT_FOUND") reason = error.type === "FORBIDDEN" ? "inaccessible" : "api_error";
    else if (response.data!.repository === null || node === null) reason = "not_found_or_inaccessible";
    else if (node === undefined) reason = "incomplete_response";
    else if (parseGithubIssueUrl(node.url)?.key !== `${repo}#${target.number}` || parseGithubIssueUrl(node.url)?.kind !== "issues") reason = "transferred";
    else if (node.number !== target.number || !node.title.trim() || !["OPEN", "CLOSED"].includes(node.state)) reason = "invalid_issue";
    if (reason) { results.push({ target, reason }); continue; }
    const issue = node!;
    const labels = [...issue.labels.nodes];
    let page = issue.labels.pageInfo;
    const cursors = new Set<string>();
    while (page.hasNextPage) {
      if (!page.endCursor || cursors.has(page.endCursor)) throw new CommandError(`Refresh labels for issue #${target.number} have an invalid cursor.`);
      cursors.add(page.endCursor);
      const next = await githubGraphQLResponse<{ repository: { issue: { labels: RefreshNode["labels"] } | null } | null }>(token,
        `query($owner:String!,$name:String!,$number:Int!,$cursor:String!) { repository(owner:$owner,name:$name) { issue(number:$number) { labels(first:100,after:$cursor) { nodes { name } pageInfo { hasNextPage endCursor } } } } }`,
        { owner, name, number: target.number, cursor: page.endCursor });
      // A repository or issue can vanish between requests (transfer or delete);
      // guard the connection so the host sees a CommandError, not a TypeError.
      const connection = next.data?.repository?.issue?.labels ?? null;
      if (next.errors?.length || connection === null) throw new CommandError(`Refresh could not read every label for issue #${target.number}.`);
      labels.push(...connection.nodes);
      page = connection.pageInfo;
    }
    results.push({ target, issue: {
      number: issue.number, title: issue.title, body: issue.body, state: issue.state.toLowerCase() as GhIssue["state"],
      state_reason: issue.stateReason?.toLowerCase() as GhIssue["state_reason"], labels,
      created_at: issue.createdAt, updated_at: issue.updatedAt, closed_at: issue.closedAt,
      html_url: issue.url, user: issue.author ? { login: issue.author.__typename === "Bot" ? `${issue.author.login.replace(/\[bot\]$/i, "")}[bot]` : issue.author.login } : null,
      assignee: null, milestone: null,
    } });
  }
  return results;
}

/** Compare only refresh-owned fields; use the same source lifecycle projection as import finalization. */
export function refreshChanges(entry: PreparedGithubImport, statuses?: GithubStatusRegistry): RefreshChange[] {
  const desired = { ...githubLifecycleFields(entry.fidelity!, Boolean(entry.linkOnly), statuses, entry.match, entry.preserveContent,
    undefined, entry.deferClosure ? entry.status : undefined),
    ...(entry.linkOnly ? {} : { ...(!entry.preserveContent ? { title: entry.title } : {}), status: entry.status }), tags: importTagValues(entry) };
  return Object.entries(desired).flatMap(([field, value]) => {
    const old = ownValue(entry.match, field) ?? null;
    const next = value ?? null;
    const equal = JSON.stringify(normalizeImportValue(field, old, undefined, statuses)) === JSON.stringify(normalizeImportValue(field, next, undefined, statuses));
    return equal ? [] : [{ field, old, new: next }];
  });
}

/** Tracker directories excluded from the copy unless a schema input explicitly names a file there. */
const isolatedTrackerExclusions = new Set(["runtime", "locks", "github-webhooks", "extensions", ".git", "node_modules"]);

/** Rebase schema paths and copy external schema inputs before the SDK can scaffold them. */
async function isolateSchemaPaths(source: string, root: string): Promise<void> {
  const file = join(root, "settings.json");
  const raw = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (classifyImportError(error, ["ENOENT"]) !== "recoverable-skip") throwImportError(error);
  });
  if (!raw) return;
  const settings = JSON.parse(raw) as { schema?: { files?: Record<string, unknown> } };
  const files = settings.schema?.files;
  if (!files) return;
  const external = new Map<string, string>();
  let changed = false;
  for (const [section, value] of Object.entries(files)) {
    if (typeof value !== "string" || !value.trim()) continue;
    const configured = resolve(source, value.trim());
    let scoped = relative(source, configured);
    if (scoped === ".." || scoped.startsWith(`..${sep}`) || isAbsolute(scoped) || isolatedTrackerExclusions.has(scoped.split(sep)[0]!)) {
      let copy = external.get(configured);
      if (!copy) {
        copy = join(dirname(root), `external-schema-${external.size}.json`);
        const info = await stat(configured).catch((error: NodeJS.ErrnoException) => {
          if (classifyImportError(error, ["ENOENT"]) !== "recoverable-skip") throwImportError(error);
        });
        if (info && !info.isFile()) throw new CommandError("Offline tracker operations require ordinary schema files.");
        if (info) await copyFile(configured, copy);
        external.set(configured, copy);
      }
      scoped = copy;
    }
    if (scoped !== value) {
      files[section] = scoped;
      changed = true;
    }
  }
  if (changed) await writeFile(file, JSON.stringify(settings));
}

/** Retain the origin of guard errors without changing the extension's diagnostic. */
const githubMutationGuardRefusals = new WeakSet<object>();

/** Keep guard attribution when the caller adds context to its diagnostic. @internal */
export function rememberGithubMutationGuardRefusal(error: object): void {
  githubMutationGuardRefusals.add(error);
}

/** Identify a guard denial even when an extension chooses its own refusal code. @internal */
export function isGithubMutationGuardRefusal(error: unknown): error is PmCliError {
  return githubMutationGuardRefusals.has(error as object);
}

/** Track the origin of native guard errors in both live writes and disposable previews. @internal */
export function withGithubMutationGuards<T>(pmRoot: string, run: () => Promise<T>, stagedRoot?: string): Promise<T> {
  const registrations = getActiveExtensionRegistrations();
  // Bind delegates before opening an extension-free scope.
  const onRead = AsyncResource.bind(runActiveOnReadHooks), onWrite = AsyncResource.bind(runActiveOnWriteHooks), onIndex = AsyncResource.bind(runActiveOnIndexHooks);
  /** Keep live SDK hook diagnostics in the caller's output channel. */
  const warn = async (result: Promise<string[]>) => {
    for (const warning of await result) writeStderr(`Warning: ${warning}\n`);
  };
  const sourceGuard = AsyncResource.bind(runActiveBeforeMutationHooks);
  return runWithActiveExtensions({ path: stagedRoot ?? pmRoot, noExtensions: true }, async () => {
    setActiveExtensionRegistrations(registrations);
    const name = "pm-github-guard";
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [],
      onRead: stagedRoot ? [] : [{ name, layer: "project", run: context => warn(onRead(context)) }],
      onWrite: stagedRoot ? [] : [{ name, layer: "project", run: context => warn(onWrite(context)) }],
      onIndex: stagedRoot ? [] : [{ name, layer: "project", run: context => warn(onIndex(context)) }],
      beforeMutation: [{ name, layer: "project",
        run: context => {
          // Older SDKs supply the mutation document but have no actor field.
          const { author } = { author: "unknown", ...(context as { actor?: { author: string } }).actor };
          // The SDK's read-only view remains bound to the staged copy.
          const input = { ...context, author, ...(stagedRoot ? { pm_root: pmRoot, dry_run: true } : {}) };
          return sourceGuard(input).catch((error: Error) => {
            rememberGithubMutationGuardRefusal(error);
            throw error;
          });
        } }] });
    return run();
  });
}

/**
 * Isolate SDK-derived cache writes for offline diagnostics, previews and no-op applies.
 *
 * @param pmRoot - The tracker that stays as it is.
 * @param run - The work, with the root of the copy.
 * @param leaveOut - Folders of the tracker that the work does not read. The histories are most of a large tracker.
 * @internal
 */
export async function withIsolatedGithubTracker<T>(pmRoot: string, run: (root: string) => Promise<T>, leaveOut: readonly string[] = []): Promise<T> {
  pmRoot = resolvePmRoot(process.cwd(), pmRoot);
  const scratch = await mkdtemp(join(tmpdir(), "pm-github-refresh-read-"));
  try {
    if (!(await lstat(pmRoot)).isDirectory()) throw new CommandError("Offline tracker reads need an ordinary tracker directory; replace a linked root with a regular copy.");
    const root = join(scratch, "pm");
    const leftOut: string[] = [];
    /** A link could lead the read out of the tracker, so it is refused wherever it is. */
    const entries = async (folder: string) => {
      const top = await lstat(folder);
      const found = top.isDirectory() ? await readdir(folder, { recursive: true, withFileTypes: true }) : [];
      if (!top.isDirectory() || found.some(entry => !entry.isDirectory() && !entry.isFile())) throw new CommandError("Offline tracker reads refuse linked or special files; use an ordinary tracker copy.");
      return found;
    };
    await cp(pmRoot, root, { recursive: true, filter: source => {
      const [folder] = relative(pmRoot, source).split(sep);
      if (leaveOut.includes(folder!)) { leftOut.push(source); return false; }
      return !isolatedTrackerExclusions.has(folder!);
    } });
    // Source permissions are retained by cp; only the disposable copy may host SDK caches.
    await chmod(root, 0o700);
    for (const folder of leftOut) await entries(folder);
    for (const entry of await entries(root)) {
      await chmod(join(entry.parentPath, entry.name), entry.isDirectory() ? 0o700 : 0o600);
    }
    await isolateSchemaPaths(pmRoot, root);
    return await withGithubMutationGuards(pmRoot, () => run(root), root).catch(error => {
      throwImportError(error, { preview: true });
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Read configured types and all items from the same disposable tracker. */
async function readRefreshState(pmRoot: string) {
  return withIsolatedGithubTracker(pmRoot, async root => {
    const workspace = await readGithubWorkspace(root);
    const items = decodeCompletePmItems(await readGithubItemCorpus(root));
    return { items, workspace };
  }, ["history"]);
}

/** Read a complete isolated tracker corpus without exposing the temporary workspace. @internal */
export async function readRefreshItems(pmRoot: string): Promise<PmItem[]> { return (await readRefreshState(pmRoot)).items; }

/** Build a zero-create refresh plan, then commit changed existing targets with import transactions. */
export async function runRefresh(repoArg: string | undefined, pmRoot: string, options: Record<string, unknown>, scope?: { numbers: readonly number[] }) {
  if (!repoArg || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoArg)) throw new CommandError("Usage: pm github refresh <owner/repo> [--dry-run] [--since <date|relative>] [--limit N] [--atomic]", EXIT_CODE.USAGE);
  const repo = repoArg.toLowerCase();
  const opts = parseImportOptions(options);
  pmRoot = resolvePmRoot(process.cwd(), pmRoot);
  /** Selected targets bounded by the caller's --limit, in ascending order. */
  const bounded = (candidates: readonly RefreshTarget[]): RefreshTarget[] =>
    (opts.limit === undefined ? [...candidates] : candidates.slice(0, opts.limit)).filter(target => scope === undefined || scope.numbers.includes(target.number));
  const state = await readRefreshState(pmRoot);
  const workspace = state.workspace;
  let items = state.items;
  const identityConflictFields: { identity_conflicts?: LegacyGithubIdentityConflict[] } = {};
  let all = selectRefreshTargets(items, repo, scope?.numbers);
  const initialTargets = bounded(all);
  const token = resolveGitHubToken();
  // Resume interrupted transactions for the selected targets BEFORE the
  // unchanged filter: a crash after finalization leaves linked items already
  // matching the source, so the pending journal would otherwise hide behind an
  // ordinary no-op report and never commit.
  const pending = (await listUnfinishedGithubImports(pmRoot))
    .filter(journal => !journal.itemIds.length || journal.itemIds.some(id => initialTargets.some(target => target.id === id)));
  // Retained side-data plans can outlive a committed SDK journal. Recover those
  // before polling, so a newly fetched plan is never reported as the old replay.
  const recovery = new Map(pending.map(journal => [journal.transactionId, { transactionId: journal.transactionId, status: String(journal.status) }]));
  const deferredImports: Array<{ transaction_id: string; code: string; item_ids: string[]; issue_numbers: number[]; message: string; resume_argv: string[] }> = [];
  const currentItems = new Map(items.map(item => [item.id, item]));
  const selectedIds = new Set(initialTargets.map(target => target.id));
  const selectableKeys = new Set(all.map(target => `${target.number}:${target.id}`));
  const requestedNumbers = scope && new Set(scope.numbers);
  const deferredIds = new Set<string>();
  for (const record of await listRetainedGithubImportPlans(pmRoot)) {
    const pairs = record.itemIds ?? record.entries.flatMap(entry => entry.match?.id ? [[entry.issueNumber, entry.match.id] as [number, string]] : []);
    const ids = pairs.map(([, id]) => id);
    if (record.repo.toLowerCase() === repo) {
      // A recorded source number scopes recovery diagnostics; it never grants ownership.
      const selected = pairs.filter(([number, id]) => (!requestedNumbers || requestedNumbers.has(number)) &&
        (opts.limit === undefined || selectedIds.has(id)));
      const creates = new Set(record.mutations.filter(mutation => mutation.op === "create").map(mutation => mutation.id));
      const matchedIds = new Set(record.entries.flatMap(entry => entry.match?.id ? [entry.match.id] : []));
      const pendingCreates = new Set(ids.filter(id => !currentItems.has(id) && creates.has(id) && !matchedIds.has(id)));
      const selectedRecordIds = new Set(selected.map(([, id]) => id));
      const orphaned = selected.filter(([number, id]) => !pendingCreates.has(id) && !selectableKeys.has(`${number}:${id}`)).map(([, id]) => id);
      if (orphaned.length) throw new GithubImportOwnershipError(orphaned.join(", "), `${repo} (retained transaction ${record.transactionId})`, ["recorded target is no longer selectable; restore its intended explicit ownership before retrying recovery"]);
      // A refresh cannot create items or partially replay an atomic import outside its scope.
      if (pendingCreates.size || selected.length !== pairs.length) {
        recovery.delete(record.transactionId);
        for (const id of ids) deferredIds.add(id);
        deferredImports.push({ transaction_id: record.transactionId,
          code: pendingCreates.size ? "github_import_pending_creates" : "github_import_outside_refresh_scope",
          item_ids: pendingCreates.size ? [...pendingCreates] : ids.filter(id => !selectedRecordIds.has(id)),
          issue_numbers: pairs.map(([number]) => number),
          message: "Retained atomic import is deferred; resume the original import before refreshing those targets.",
          resume_argv: ["pm", "github", "import", repo, "--atomic"] });
        continue;
      }
    }
    if (ids.some(id => selectedIds.has(id))) recovery.set(record.transactionId, { transactionId: record.transactionId, status: "retained" });
  }
  let targets = initialTargets.filter(target => !deferredIds.has(target.id));
  let resumed = 0;
  const recoveredLinks: LocalIssueReference[] = [];
  const dependencyLinkFailures: string[] = [];
  const dependencyPolicyRefusals: NonNullable<DepLinkResult["policyRefusals"]> = [];
  if (recovery.size) {
    if (opts.dryRun) {
      throw new CommandError(`Refresh cannot preview while GitHub transaction ${[...recovery.keys()].join(", ")} is unfinished for selected linked items. Re-run without --dry-run to complete it.`);
    }
    // Validate the complete recovery set before the first transaction can write.
    const records: GithubImportPlanRecord[] = [];
    for (const journal of recovery.values()) {
      const record = await readGithubImportPlan(pmRoot, journal.transactionId);
      if (!record || record.transactionId !== journal.transactionId) {
        throw new CommandError(
          `Refresh found unfinished GitHub transaction ${journal.transactionId} (status ${journal.status}) for selected linked items, but its original plan is missing or mismatched. If it came from \`pm github import --atomic\`, re-run that import to resume it; otherwise resolve the durable journal at ${join(pmRoot, "transactions", "sdk", `${journal.transactionId}.json`)} manually; nothing was refreshed.`,
          EXIT_CODE.GENERIC_FAILURE,
        );
      }
      validateGithubImportPlan(record, items);
      assertGithubImportReplayPreflight(pmRoot, record);
      if (record.repo.toLowerCase() !== repo) {
        throw new CommandError(`Refresh cannot replay GitHub transaction ${journal.transactionId} for ${record.repo} while refreshing ${repo}. Re-run refresh for ${record.repo} first; nothing was refreshed.`);
      }
      records.push(record);
    }
    let staging = records[0]!.transactionId;
    try {
      await withIsolatedGithubTracker(pmRoot, async root => {
        for (const record of records) {
          staging = record.transactionId;
          await resumeGithubImport(root, record, {}, pmRoot);
        }
      });
    } catch (error) {
      const prefix = `Refresh cannot replay unfinished GitHub transaction ${staging}`;
      if (classifyImportError(error) === "fatal-propagate") {
        throwImportError(error, { preview: true, diagnostic: `${prefix}:`, recovery: "Nothing was refreshed." });
      }
      throwImportError(error, { preview: true, diagnostic: `${prefix}: its persisted plan cannot resume the durable journal; nothing was refreshed.` });
    }
    for (const record of records) {
      const result = await resumeGithubImport(pmRoot, record);
      recoveredLinks.push(...result.referenceLinks ?? []);
      dependencyLinkFailures.push(...result.depLink?.failures ?? []);
      dependencyPolicyRefusals.push(...result.depLink?.policyRefusals ?? []);
      resumed++;
    }
    // The replay finalized the interrupted targets; re-read so this run
    // compares the committed state instead of the pre-replay snapshot.
    items = await readRefreshItems(pmRoot);
    all = selectRefreshTargets(items, repo, scope?.numbers);
    targets = bounded(all).filter(target => !deferredIds.has(target.id));
  }
  const plan: RefreshEntry[] = [];
  const prepared: PreparedGithubImport[] = [];
  const rendered: PreparedGithubImport[] = [];
  const mirrors: IssueMirror[] = [];
  let unchanged = 0;
  let missing = 0;
  let filtered = 0;
  const context = { statuses: workspace.statuses, items, snapshotWorkspace: opts.dryRun ? undefined : { ...workspace, pmRoot },
    releases: readImportReleases(pmRoot), timeline: fetchImportTimeline };
  for (let offset = 0; offset < targets.length; offset += 100) {
    const batch = await fetchRefreshBatch(repo, targets.slice(offset, offset + 100), token);
    for (const result of batch) {
      const row: RefreshEntry = { id: result.target.id, number: result.target.number, changes: [] };
      if (result.reason) { row.reason = result.reason; missing++; }
      else {
        const issue = result.issue!;
        if (opts.since && Date.parse(issue.updated_at) < Date.parse(opts.since)) { filtered++; continue; }
        const entry = (await prepareGithubImport(issue, repo, opts, token, result.target.item, undefined, context))!;
        row.changes = refreshChanges(entry, workspace.statuses);
        rendered.push(entry);
        if (canLinkImportReferences(entry)) mirrors.push({ issue: row.number, item: row.id });
        if (row.changes.length) prepared.push(entry);
        else unchanged++;
      }
      plan.push(row);
    }
  }
  // Validate all finalization projections even when applying one item at a time.
  for (const entry of prepared) validateGithubImportFidelity(entry, repo, `Refresh issue #${entry.issueNumber}`, items);
  const referencePlan = planImportReferences(items, repo, mirrors, rendered);
  let links: readonly LocalIssueReference[] = referencePlan;
  /** Apply each mode’s original ordering, including the final citation updates. */
  const apply = async (root: string) => {
    const commit = (entries: readonly PreparedGithubImport[]) => opts.dryRun
      ? previewGithubTransaction(root, repo, entries, { updateOnly: true }, pmRoot)
      : importGithubAtomic(root, repo, entries, { updateOnly: true });
    if (opts.atomic) {
      const transaction = withImportReferences(prepared, rendered, referencePlan);
      return transaction.length ? (await commit(transaction)).referenceLinks ?? [] : [];
    }
    for (const entry of prepared) await commit([entry]);
    return opts.dryRun ? applyLocalIssueReferences(root, repo, mirrors, referencePlan) : applyGithubImportReferences(root, repo, mirrors, referencePlan);
  };
  if (!opts.dryRun) links = await apply(pmRoot);
  else if (prepared.length || referencePlan.length) await withIsolatedGithubTracker(pmRoot, apply);
  return { ...localIssueReferenceReceipt([...recoveredLinks, ...links]), ...(deferredImports.length ? { deferred_imports: deferredImports } : {}), ...identityConflictFields, repo, dryRun: opts.dryRun, atomic: opts.atomic, selected: targets.length, filtered,
    unchanged, updated: prepared.length, missing, created: 0, resumed, plan,
    ...(dependencyLinkFailures.length ? { dependencyLinkFailures } : {}),
    ...(dependencyPolicyRefusals.length ? { dependencyPolicyRefusals } : {}),
  };
}
