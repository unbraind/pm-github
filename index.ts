import { GITHUB_REPO_SHAPE, validExportRepository, confirmedExport, createExportIssue, createdIssueNumber, readExportBinding, refuseGithubFailure, readExportBindings, type CreateReceipt } from "./export-binding.ts";
import { applyLocalIssueReferences, canLinkImportReferences, guardLocalIssueReferences, localIssueReferenceMutation, localIssueReferenceReceipt, planLocalIssueReferences, type IssueMirror, type LocalIssueReference } from "./import-references.ts";
import { writeGithubStateAtomic, reserveGithubState, syncGithubStatePath, type GithubStateWriteOptions } from "./durable-state.ts";
import { buildGithubOwnershipIndex, warnGithubOwnershipScope, withGithubOwnershipLock, withGithubItemConsistency, readGithubOwnershipSnapshot, githubRepositoryHash, githubOwnershipClaims, githubOwnedIdentityKeys, assertGithubOwnershipConsistency, assertGithubImportOwner, GithubImportOwnershipError, readGithubImportOwner, withGithubImportOwners, mutateGithubOwnedItem, type GithubOwnershipIndex, type GithubOwnedTarget, ownershipStateOf } from "./import-ownership.ts";
import { parseGithubIssueUrl, githubUrlTokens } from "./github-url.ts";
import { canonicalGithubStatus, githubInvocationPath, githubStatusIsTerminal, githubStatusKind, readGithubItemCorpus, readGithubWorkspace, repairScopeArgs, withGithubInvocationScope, type GithubStatusRegistry } from "./workspace.ts";
import { ownValue } from "./own-record.ts";
import { uniqueGithubLabelNames } from "./label-names.ts";
import { githubLabelsToTags, importTagArguments, importTagOptions, importTagValues, nativeTagAdditions } from "./import-tags.ts";
import { importSourceSnapshot } from "./import-source.ts";
import { githubHttpRefusal, isGithubHttpRefusal } from "./github-http-error.ts";
export { githubLabelsToTags } from "./import-tags.ts";
// pm-github — GitHub Issues + Projects v2 sync for pm-cli
// Capabilities (see manifest.json):
//   commands   — `pm gh-issues import` (legacy) + `pm github sync` +
//                `pm github gate` (fail-closed pre-push privacy gate) +
//                `pm github project list|fields|import|sync` (Projects v2)
//   importers  — `pm github import <owner/repo>` (idempotent native import)
//   exporters  — `pm github export` (render pm items as a GitHub-issues payload)
//   schema     — declares github_url / github_number / github_state /
//                github_author / github_created_at / github_updated_at item fields
//   hooks      — afterCommand: actionable sync hint for github-linked items
//   preflight  — local guard for mutating github commands (token presence)
//
// Issues use the REST API; Projects v2 is GraphQL-only (see the Projects v2
// section below and the pure plan/mapping logic in ./projects.ts).

import type {
  AfterCommandHookContext,
  CommandHandlerContext,
  ExtensionApi,
  ExtensionModule,
  ImportExportContext,
  PreflightOverrideContext,
  SearchProviderQueryContext,
} from "@unbrained/pm-cli/sdk/authoring";
import { CloseoutUsageError, compactCloseoutReport, runCloseout } from "./closeout.ts";
import { readWorkflowFailure } from "./workflow-diagnostic.ts";
import { compileIssueForm, completeIssueForm, readRepositoryIssueForm, refuseIssueForm, type IssueFormCompletion } from "./issue-forms.ts";
export { compileIssueForm, completeIssueForm, readRepositoryIssueForm } from "./issue-forms.ts";
export type { IssueFormInput, IssueFormSelection, IssueFormContract, IssueFormReport, IssueFormCompletion, IssueFormRefusalCode, FormField, FormRepair, IssueFormReader } from "./issue-forms.ts";
import {
  AmbiguousCitationError, type LegacyGithubIdentityConflict, indexByImportIdentity, importerCreatedItem, buildImportFidelity, fetchImportTimeline, githubLifecycleFields, importFidelityFields, legacyGithubDescriptionIdentity, matchImportedIssue, normalizeImportValue, persistImportFidelity, readImportReleases, selectImportContextIndex, serializeImportTags, validateImportLifetime,
  canFirstLinkDelivery, deliveryReferenceKeys, deliveryReferenceAdoption, type AmbiguousCitationPlan, type CitationCandidate, type ImportFidelity, type ClosedMirrorLabelFields,
  transactionStepOf,
} from "./import-fidelity.ts";
import { isGithubMutationGuardRefusal, rememberGithubMutationGuardRefusal, refreshChanges, runRefresh, withGithubMutationGuards, withIsolatedGithubTracker } from "./refresh.ts";
import { exploreGithubIdentities, planGithubIdentityRepair, applyGithubIdentityRepair } from "./identity.ts";
import { planGithubLabelMigration, readLabelMigrationJson, type GithubLabelMigrationInput } from "./labels.ts";
import { captureGithubDiscussion, refuseDiscussion } from "./discussions.ts";
export { captureGithubDiscussion, readGithubDiscussionComment, validateDiscussionCaptureReport } from "./discussions.ts";
export type { DiscussionCaptureOptions, DiscussionCommentReader, DiscussionRefusalCode } from "./discussions.ts";
export type { DiscussionCaptureInput, DiscussionCaptureReport, DiscussionDecisionEvidence } from "./discussion-schema.ts";
import type { DiscussionCaptureInput } from "./discussion-schema.ts";
export { planGithubLabelMigration, readGithubLabelCatalog, validateGithubLabelMigrationReport } from "./labels.ts";
export type { GithubLabelMigrationInput, GithubLabelCatalog, GithubLabelCatalogReader, GithubLabelMigrationReport, LabelMigrationRefusalCode } from "./labels.ts";
export { exploreGithubIdentities, planGithubIdentityRepair, applyGithubIdentityRepair } from "./identity.ts";
export type { IdentityRefusalCode, IdentityEdge, IdentityNode, IdentityReport, IdentityRepairPlan } from "./identity.ts";
import { acceptGithubWebhook, reconcileGithubWebhooks, WebhookRefusal } from "./webhooks.ts";
export { acceptGithubWebhook, reconcileGithubWebhooks, WebhookRefusal } from "./webhooks.ts";
export type { GithubWebhookDelivery, WebhookProposal, WebhookReconciliation, WebhookRefusalCode } from "./webhooks.ts";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AsyncResource } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { appendGithubComment, readStoredComments } from "./comment-mirror.ts";
import { withReservedIdRepair } from "./import-repair.ts";

import {
  PmClient, PmCliError, createPmCliExpectedError, isPmCliExpectedError,
  comments as pmCommentsFn,
  commitItemMutations as sdkCommitItemMutations,
  isExternalDependencyReference,
  normalizeItemId as sdkNormalizeItemId,
  locateItem as sdkLocateItem,
  readLocatedItem as sdkReadLocatedItem,
  previewItemMutations as sdkPreviewItemMutations,
  readSettings as sdkReadSettings,
  resolveAuthorIdentity,
  readWorkspaceTransaction as sdkReadWorkspaceTransaction,
  resolvePmRoot as sdkResolvePmRoot,
  renderPmCommand, findSimilarItems,
  resolvePmCliVersion,
  TOOL_CREATE_OPTION_CONTRACT_SOURCE,
  toImportTags,
  generateItemId,
  getHistoryPath as sdkGetHistoryPath,
  getItemPath as sdkGetItemPath,
  hashDocument as sdkHashDocument,
  readHistorySnapshot as sdkReadHistorySnapshot,
  acquireLockLease, locateItem, readLocatedItem,
  getActiveExtensionRegistrations, runWithActiveExtensions, setActiveExtensionRegistrations, setActiveExtensionHooks,
  runActiveBeforeMutationHooks, runActiveOnReadHooks, runActiveOnWriteHooks, runActiveOnIndexHooks,
  type BulkItemMutation,
  type CommitItemMutationsOptions,
  type CommitItemMutationsResult,
  type ItemDocument,
  type ItemMetadata,
  type PmClientOptions, type PmCliExpectedError,
  type WorkspaceTransactionJournal,
} from "@unbrained/pm-cli/sdk";
import { collectNewOrderingCycleWarnings as sdkCollectNewOrderingCycleWarnings } from "@unbrained/pm-cli/sdk/graph";

import {
  type TrackerGateInput,
  type GateReport,
  type GateVerdict,
  GateInputError,
  formatGateReport,
  runTrackerGate,
  parseUnifiedDiff,
  runGitDefault,
  resolvePmDataDir,
} from "./gate.ts";

export { resolvePmDataDir } from "./gate.ts";

import { assertProjectWriteBinding, getProjectWriteBinding, getProjectPushStatus, nativeProjectStatus,
  type BoardStatus, type ImportPlanEntry, type NativeProjectStatus,
  missingProjectItemTags,
  type ProjectItem,
  type ProjectItemContent,
  type ProjectMeta,
  type ProjectRef,
  type ProjectStatusField,
  type ProjectStatusOption,
  type PushPlanOptions,
  buildProjectImportPlan,
  buildProjectPullPlan,
  buildProjectPushPlan,
  parseProjectItemTag,
  parseProjectRef,
  parseStatusMap,
  parseAssignmentMap,
  projectItemTag,
  projectDraftBody,
  projectDraftProof,
  findProjectDraftMarker,
} from "./projects.ts";


// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * One GitHub issue or pull request as returned by the REST issues endpoint.
 *
 * The REST issues endpoint lists PRs alongside issues (a PR is an issue that
 * also carries a `pull_request` object); {@link isDraftPr} and the
 * `includePrs` / `skipDrafts` filters decide which of those survive into an
 * import.
 */
export interface GhIssue {
  /** Issue/PR number within its repo (the `N` in `gh:owner/repo#N` provenance). */
  number: number;
  /** One-line issue title, imported as the pm item title. */
  title: string;
  /** Markdown body, imported as the pm item body (`null` when GitHub stored none). */
  body: string | null;
  /** GitHub lifecycle state; mapped to a pm status by {@link mapState}. */
  state: "open" | "closed";
  /** Why a closed issue was closed; `not_planned` maps to `canceled`, not `closed`. */
  state_reason?: "completed" | "not_planned" | "duplicate" | "reopened" | null;
  /** Labels on the issue, converted through the importer's CSV/SDK native tag rules. */
  labels: Array<{ name: string }>;
  /** Author login, surfaced as a `github_author:` tag when present. */
  user?: { login: string } | null;
  /** Assigned user, or explicit source unassignment with `null`. */
  assignee: { login: string } | null;
  /** Milestone title, or `null` (filtered client-side by `--milestone`). */
  milestone: { title: string } | null;
  /** ISO 8601 creation timestamp. */
  created_at: string;
  /** ISO 8601 last-update timestamp, used by the `--since` incremental filter. */
  updated_at: string;
  /** GitHub completion timestamp (`null` while the issue is open); carried as `--completed-at` on close. */
  closed_at?: string | null;
  /** Browser URL of the issue, embedded in the imported description. */
  html_url: string;
  /** Comment count GitHub reports; drives whether comments are fetched at all. */
  comments?: number;
  /** REST URL of the issue's comments collection (paginated when present). */
  comments_url?: string;
  /** Present (opaque) when the issue is actually a pull request; its presence is the PR signal. */
  pull_request?: unknown;
  /** `true` when the issue is a draft pull request (GitHub sets this only on draft PRs). */
  draft?: boolean;
}

/** One comment of an imported issue, as the REST endpoint lists it. The author is
 * `null` once GitHub no longer retains the account, so the import records an
 * unknown author instead of failing on a deleted user. */
export interface GhComment {
  id: number;
  user: { login: string } | null;
  created_at: string;
  body: string | null;
}

// How fetched GitHub issue comments are persisted on the pm item.
//
// - "body"        — (default, byte-identical to pre-2026.7.14 behavior) flatten
//                   comments into the item body as blockquoted markdown under a
//                   `### GitHub comments (N)` heading. Governed by --with-comments.
// - "annotations" — sync comments into the pm item's native comments collection
//                   via the SDK annotation store. Comments are fetched
//                   regardless of --with-comments. Re-sync is idempotent: each
//                   stored comment carries a stable `<!-- pm-github:comment:N -->`
//                   marker (the GitHub comment id), so re-running import never
//                   duplicates.
// - "both"        — write the body section AND sync the native comments.
type CommentsMode = "body" | "annotations" | "both";

const COMMENTS_MODES: readonly CommentsMode[] = ["body", "annotations", "both"];

/**
 * Normalized options governing one GitHub issue import.
 *
 * Produced by {@link parseImportOptions} from the raw CLI flag bag so the rest
 * of the import path consumes a typed shape rather than re-parsing strings.
 */
export interface ImportOptions {
  /** Explicitly allow conservative prose citation adoption and eligible gated duplicate delivery links. */
  adoptCited?: boolean;
  /** Explicit comma-separated issue numbers or same-repository references. */
  issue?: string;
  /** Positive cap on list-mode issues, ordered by latest update. */
  limit?: number;
  /** GitHub issue state to fetch: `open`, `closed`, or `all`. */
  state: "open" | "closed" | "all";
  /** Comma-separated label filter applied server-side. */
  labels?: string;
  /** ISO timestamp; only issues updated after it are fetched (server-side). */
  since?: string;
  /** Assignee login filter applied server-side. */
  assignee?: string;
  /** Milestone title filter applied client-side (the API keys milestones by number, not title). */
  milestone?: string;
  /** Whether pull requests are included (filtered out by default). */
  includePrs: boolean;
  /** Whether draft pull requests are excluded (only meaningful with {@link includePrs}). */
  skipDrafts: boolean;
  /** Whether fetched comments are also embedded in the item body (legacy behavior). */
  withComments: boolean;
  /** How fetched comments are persisted: body, native annotations, or both. */
  commentsMode: CommentsMode;
  /** pm item type assigned to every created item (default `Issue`). */
  itemType: string;
  /** The caller gave no type, so an existing item keeps its own. */
  keepItemType?: boolean;
  /** When true, preview the plan without writing to the tracker or GitHub. */
  dryRun: boolean;
  /** When true, commit the batch as one crash-resumable SDK transaction. */
  atomic: boolean;
  /** When true, run the `--link-deps` dependency-edge second pass after import. */
  linkDeps: boolean;
  /** When true, verify plan completeness + provenance idempotency before the
   *  write, and run the fail-closed tracker privacy gate after it, failing the
   *  import (non-zero) on any credential, personal-data, or host-path finding. */
  gate: boolean;
  /** Refuse a fresh plan whose GitHub source evidence differs from this preview receipt. */
  expectSource?: string;
}

type CommitItemMutations = (
  options: CommitItemMutationsOptions,
) => Promise<CommitItemMutationsResult>;

type NormalizeItemId = (input: string, prefix: string) => string;
type ReadSettings = (pmRoot: string) => Promise<{ id_prefix?: string }>;

/**
 * Injectable collaborators for the atomic import path.
 *
 * Lets the crash-resumable transaction be exercised hermetically against fake
 * SDK functions. Every member is optional because production wires the real SDK
 * defaults; a test overrides only the ones it needs.
 */
export interface AtomicImportOptions {
  /** Observe a fully flushed recovery plan before its atomic exclusive publication. */
  onPlanStaged?: GithubStateWriteOptions["onStaged"];
  /** Refuse unmatched entries and emit updates only, including deterministic imported ids. */
  updateOnly?: boolean;
  /** Require complete side data for gated callers; every atomic import requires passing privacy preflight. */
  gate?: boolean;
  /** Require a readable Git diff before changing tracker content. */
  requireGitGate?: boolean;
  /** A snapshot-bound invocation cannot resume an unrelated recorded source plan. */
  requireFreshSource?: boolean;
  /** Recover issue dependency side effects from the recorded source bodies. */
  linkDeps?: boolean;
  /** Complete original source batch, including unchanged entries needing dependency repair. */
  dependencyIssues?: readonly GhIssue[];
  /** Carry a failed command-level dependency preflight into the fresh transaction. */
  dependencySnapshotWarning?: string;
  /** Author identity stamped onto the transaction's mutations (default `pm-github`). */
  atomicAuthor?: string;
  /** SDK transaction observer; explicit failure injection still exercises real rollback. */
  onTransition?: CommitItemMutationsOptions["onTransition"];
  /** SDK bulk-mutation primitive that applies and journals the transaction. */
  commitItemMutations?: CommitItemMutations;
  /** SDK id normalizer that derives each item's stable external-key id. */
  normalizeItemId?: NormalizeItemId;
  /** SDK settings reader used to resolve the workspace's id prefix. */
  readSettings?: ReadSettings;
}

/** Collaborators one import run may receive instead of using this module's own
 * GitHub, tracker and SDK calls. A member that a caller leaves out falls back to the
 * real implementation, with two exceptions: injected issues have no timeline unless
 * `fetchIssueTimeline` is injected too, and a test hook that is left out does nothing. */
export interface ImportRunDependencies {
  resolveToken?: () => string | undefined;
  fetchIssues?: (
    repo: string,
    opts: ImportOptions,
    token?: string,
  ) => Promise<GhIssue[]>;
  fetchIssueTimeline?: typeof fetchImportTimeline;
  fetchIssueComments?: (
    issue: GhIssue,
    repo: string,
    token?: string,
  ) => Promise<GhComment[]>;
  readItems?: (pmRoot: string) => PmItem[];
  commitAtomic?: typeof importGithubAtomic;
  /** Test seam for a local annotation edit after the apply plan is computed. */
  afterAnnotationPlan?: () => Promise<void>;
  // --link-deps second-pass hooks (all optional; defaults wire the real SDK /
  // `pm` CLI). Injecting all three keeps the pass fully hermetic for tests.
  /** Snapshot workspace item metadata for the ordering-cycle advisory. Defaults to the SDK `listAllItemMetadata`. */
  listItemMetadata?: (pmRoot: string) => Promise<DepLinkSnapshotItem[]>;
  /** Warnings for ordering cycles a mutation newly introduced. Defaults to the SDK `collectNewOrderingCycleWarnings`. */
  collectOrderingCycleWarnings?: (
    before: readonly DepLinkSnapshotItem[],
    after: readonly DepLinkSnapshotItem[],
    changedItemId: string,
  ) => string[];
  /** Apply one resolved dependency edge. Defaults to spawning `pm update --dep`. */
  applyDependencyLink?: (edge: ResolvedDepEdge, pmRoot: string) => { ok: boolean; stderr: string };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A decoded GitHub HTTP response: status, body, headers, and the parsed
 * `Link` header (used for REST pagination). Now public so HTTP-boundary tests
 * can assert on the exact response the client observed.  *
 * @internal Exported only so the HTTP-boundary tests can drive the real client.
 * `stripInternal` keeps it out of the published `.d.ts`, so this is NOT a public API
 * commitment and must not be relied on from outside this package.
*/
export interface FetchResult {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
  linkHeader?: string;
}

/** Resolve a GitHub token so the importer is not stuck on the 60 req/hr
 * unauthenticated quota and can read private repos. Order: explicit env vars,
 * then the locally authenticated `gh` CLI if present. Returns `undefined` when
 * neither source yields one, and the import then runs unauthenticated. */
export function resolveGitHubToken(): string | undefined {
  const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (envToken && envToken.trim()) return envToken.trim();
  // spawnSync never throws for a missing executable: it reports ENOENT through
  // `result.error`/`status: null` (verified against the Node subprocess
  // contract), and the arguments here are fixed and valid, so there is no
  // throwable failure left — the status check below is the whole boundary.
  const result = spawnSync("gh", ["auth", "token"], { encoding: "utf-8", env: { ...process.env } });
  if (result.status === 0) {
    const token = result.stdout.trim();
    if (token) return token;
  }
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => { setTimeout(r, ms); });

/**
 * Decide whether the Authorization token may be forwarded across a redirect.
 *
 * Only same-origin (scheme + host + port) redirects keep the credential; any
 * origin change drops it so the bearer token can never leak to a third party.
 *
 * @param fromUrl - The URL the redirect originated from.
 * @param toUrl - The redirect target URL.
 * @returns True when both URLs share an origin.
 */
export function sameOrigin(fromUrl: string, toUrl: string): boolean {
  try {
    return new URL(fromUrl).origin.toLowerCase() === new URL(toUrl).origin.toLowerCase();
  } catch {
    return false;
  }
}

// Resolve the GitHub REST/GraphQL API origin. Production always targets
// `https://api.github.com`, but the whole HTTP stack must be exercisable against
// a local server for the failure-surface tests (retry, backoff, pagination,
// redirect token handling, mid-batch errors). Reading the override at CALL time
// (not module-eval time) means a test can flip `PM_GITHUB_API_BASE` per-case
// without import-order coupling, and production is unchanged when it is unset.
//
// SECURITY: every request built from this base carries the resolved GITHUB_TOKEN,
// so an unvalidated override is a token-exfiltration and TLS-downgrade primitive:
// anything able to set an env var for this process could point authenticated
// traffic at an attacker host over plain HTTP. The same-origin redirect guard
// below does NOT mitigate that, because the base *is* the origin — the very first
// request already carries the bearer token. The override is therefore constrained
// to what the tests actually need:
//   - `https:` anywhere (no credential exposure on the wire), or
//   - `http:` ONLY for loopback, which cannot leave the machine.
// Anything else throws rather than being silently ignored, so a misconfiguration
// is loud instead of quietly redirecting traffic.
/**
 * Resolve the GitHub API origin, honouring a constrained test-only override.
 *
 * @internal Exported only so the HTTP-boundary tests can drive the real client.
 * `stripInternal` keeps it out of the published `.d.ts`, so this is NOT a public API
 * commitment and must not be relied on from outside this package.
 */
export function githubApiBase(): string {
  const raw = process.env.PM_GITHUB_API_BASE?.trim();
  if (!raw) return "https://api.github.com";

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`PM_GITHUB_API_BASE is not a valid absolute URL: ${raw}`);
  }

  const isLoopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]" ||
    parsed.hostname === "localhost";

  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(
      `PM_GITHUB_API_BASE must be https, or http on loopback for a local test server; got ${raw}. ` +
        "Requests carry the GitHub token, so a plaintext non-loopback base would leak it.",
    );
  }

  // Strip a trailing slash so `${base}/repos/...` cannot produce `//repos/...`.
  let end = raw.length;
  while (raw[end - 1] === "/") end--;
  return raw.slice(0, end);
}

/**
 * One low-level HTTP request, with no retry or backoff.
 *
 * That orchestration lives in the surrounding {@link request} wrapper. This
 * function follows up to `redirectsLeft` redirects, rejecting on a cycle or an
 * over-long chain rather than overflowing the stack, and forwards the bearer
 * token only to same-origin targets via {@link sameOrigin}.
 */
function requestOnce(
  method: string,
  url: string,
  token: string | undefined,
  payload: string | undefined,
  redirectsLeft: number,
): Promise<FetchResult> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  return new Promise<FetchResult>((resolve, reject) => {
    const headers: Record<string, string> = {
      "User-Agent": "pm-github",
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }
    // Dispatch on the URL scheme: production URLs are `https://` (GitHub), but
    // a `PM_GITHUB_API_BASE` override pointing at a local `http://` test server
    // must reach it over plain HTTP so the real request/response code runs.
    const target = new URL(url);
    const transport = target.protocol === "http:" ? http : https;
    const req = transport.request(target, { method, headers }, (res) => {
      const status = res.statusCode!; // Node guarantees an Integer statusCode on every ClientResponse.
      if (status >= 300 && status < 400 && res.headers.location) {
        // Drain the redirect response so the socket is returned to the pool.
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error(`too many redirects following ${url}`));
          return;
        }
        // Resolve the (possibly relative) Location against the current URL, and
        // only carry the token forward on a same-origin redirect. Named
        // distinctly from the outer `target` URL: shadowing it here worked only
        // because nothing read the outer binding first, so a later edit
        // referencing the parsed URL would hit a TDZ ReferenceError at runtime
        // rather than a type error at build time.
        let redirectUrl: string;
        try {
          redirectUrl = new URL(res.headers.location, url).toString();
        } catch {
          reject(new Error(`invalid redirect Location from ${url}`));
          return;
        }
        const forwardToken = sameOrigin(url, redirectUrl) ? token : undefined;
        requestOnce(method, redirectUrl, forwardToken, payload, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status,
          body: Buffer.concat(chunks).toString("utf-8"),
          headers: res.headers as Record<string, string | string[] | undefined>,
          linkHeader: typeof res.headers.link === "string" ? res.headers.link : undefined,
        });
      });
    });
    req.on("error", reject);
    // A wall-clock deadline also bounds redirects and stalled response bodies.
    // Bun's ClientRequest socket timeout can fail to fire on a silent server.
    deadline = setTimeout(() => {
      const error = Object.assign(new Error("request timed out after 30s"), { code: "github_transport_timeout" });
      // Reject before destroy: Bun can synchronously emit response end during
      // destruction, which must never turn a truncated timed-out body into success.
      reject(error);
      req.destroy(error);
    }, 30000);
    if (payload) req.write(payload);
    req.end();
  }).finally(() => clearTimeout(deadline));
}

/**
 * Compute how long (ms) to wait before retrying a rate-limited or transient
 * response.
 *
 * Honors `Retry-After` (seconds) and the primary rate-limit reset window
 * (`X-RateLimit-Remaining: 0` + `X-RateLimit-Reset` epoch), then falls back to
 * exponential backoff. The result is capped so a CLI run is never hung
 * indefinitely.
 *
 * @param headers - Response headers to read the retry hints from.
 * @param attempt - Zero-based retry index feeding the exponential backoff floor.
 * @param nowMs - Current epoch ms, used to measure the reset window's remaining time.
 * @returns The capped wait in milliseconds.
 */
export function computeBackoffMs(
  headers: Record<string, string | string[] | undefined>,
  attempt: number,
  nowMs: number = Date.now(),
): number {
  const get = (k: string): string | undefined => {
    const v = ownValue(headers, k) ?? ownValue(headers, k.toLowerCase());
    return Array.isArray(v) ? v[0] : v;
  };
  const cap = 60_000;
  const retryAfter = get("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, cap);
  }
  const remaining = get("x-ratelimit-remaining");
  const reset = get("x-ratelimit-reset");
  if (remaining === "0" && reset) {
    const resetMs = Number(reset) * 1000;
    if (Number.isFinite(resetMs)) {
      const wait = resetMs - nowMs;
      if (wait > 0) return Math.min(wait + 1000, cap);
    }
  }
  // Exponential backoff: 1s, 2s, 4s … capped.
  return Math.min(1000 * 2 ** attempt, cap);
}

/**
 * Structured view of GitHub's rate-limit headers off one response.
 *
 * Fields are `undefined` when the corresponding header is absent or non-numeric
 * so callers can degrade gracefully; `reset` is the epoch-second timestamp at
 * which the current window reopens.
 */
export interface RateLimitInfo {
  /** Remaining requests in the current window. */
  remaining?: number;
  /** Total requests permitted per window. */
  limit?: number;
  /** Epoch seconds at which the window resets. */
  reset?: number;
  /** True when the remaining quota is at/under the low-water mark. */
  low: boolean;
}

/** Read GitHub's x-ratelimit-* headers into a structured snapshot, reporting a
 * low-remaining warning once the budget drops below `lowThreshold`. Header names
 * are matched case-insensitively and a missing or non-numeric header stays
 * `undefined` rather than becoming `0`, which would read as an exhausted quota. */
export function parseRateLimit(
  headers: Record<string, string | string[] | undefined>,
  lowThreshold = 10,
): RateLimitInfo {
  // Node lowercases response header names, but be defensive: scan
  // case-insensitively so a mixed-case key (e.g. from a different runtime or a
  // mocked response) is still found.
  const lower = new Map<string, string | string[] | undefined>();
  for (const [hk, hv] of Object.entries(headers)) lower.set(hk.toLowerCase(), hv);
  const get = (k: string): string | undefined => {
    const v = lower.get(k.toLowerCase());
    return Array.isArray(v) ? v[0] : v;
  };
  const num = (s: string | undefined): number | undefined => {
    if (s === undefined) return undefined;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
  };
  const remaining = num(get("x-ratelimit-remaining"));
  const limit = num(get("x-ratelimit-limit"));
  const reset = num(get("x-ratelimit-reset"));
  return {
    remaining,
    limit,
    reset,
    low: remaining !== undefined && remaining <= lowThreshold,
  };
}

/** Human-readable one-liner for a rate-limit snapshot, e.g.
 * "GitHub API quota: 4998/5000 remaining (resets 2026-06-04T01:00:00.000Z)".
 * Returns undefined when no quota headers were present, so a response without
 * rate-limit headers prints nothing rather than a misleading zero. */
export function formatRateLimit(info: RateLimitInfo): string | undefined {
  if (info.remaining === undefined) return undefined;
  const limitPart = info.limit !== undefined ? `/${info.limit}` : "";
  let resetPart = "";
  if (info.reset !== undefined) {
    try {
      resetPart = ` (resets ${new Date(info.reset * 1000).toISOString()})`;
    } catch {
      resetPart = "";
    }
  }
  return `GitHub API quota: ${info.remaining}${limitPart} remaining${resetPart}`;
}

// Decide whether a failed HTTP response is worth retrying: 429, any 5xx, or a
// 403 that is actually a primary/secondary rate-limit wall (remaining=0).
//
/**
 * Decide whether a failed HTTP response is worth retrying.
 *
 * Retries 429, any 5xx, and a 403 that is actually a primary/secondary
 * rate-limit wall (remaining=0 or a Retry-After). Mixed-case header keys are
 * honored defensively: Node's HTTP client lowercases response names, but the
 * shared headers record also serves boundary tests that pass other shapes.
 *
 * @internal Exported only so the HTTP-boundary tests can drive the real
 * decision. `stripInternal` keeps it out of the published `.d.ts`.
 * @param status - The HTTP status code of the failed response.
 * @param headers - The response headers to read the rate-limit hints from.
 * @returns True when the request should be retried with backoff.
 */
export function isRetryableStatus(status: number, headers: Record<string, string | string[] | undefined>): boolean {
  if (status === 429) return true;
  if (status >= 500) return true;
  // Secondary/primary rate limit surfaces as 403 with remaining=0.
  if (status === 403) {
    const v = ownValue(headers, "x-ratelimit-remaining") ?? ownValue(headers, "X-RateLimit-Remaining");
    const remaining = Array.isArray(v) ? v[0] : v;
    if (remaining === "0") return true;
    if (ownValue(headers, "retry-after") ?? ownValue(headers, "Retry-After")) return true;
  }
  return false;
}

/** Retry throttled or transient responses with Retry-After or reset backoff,
 * and expose terminal statuses as provider refusals.
 */
async function request(
  method: string,
  url: string,
  token: string | undefined,
  payload?: string,
  maxRetries = 4,
  issueCreate = false,
): Promise<FetchResult> {
  let attempt = 0;
  for (;;) {
    const res = await requestOnce(method, url, token, payload, issueCreate ? 0 : 5);
    if (res.status >= 200 && res.status < 300) return res;
    if (attempt < maxRetries && (!issueCreate || res.status < 500) && isRetryableStatus(res.status, res.headers)) {
      const wait = computeBackoffMs(res.headers, attempt);
      console.error(
        `GitHub returned HTTP ${res.status}; retrying in ${Math.round(wait / 1000)}s ` +
          `(attempt ${attempt + 1}/${maxRetries})…`,
      );
      await sleep(wait);
      attempt++;
      continue;
    }
    throw githubHttpRefusal(res.status, method, new URL(url).pathname, token);
  }
}

/** Fetch a single GitHub REST endpoint via GET and return the decoded
 * {@link FetchResult}. Runs the full retry/backoff/redirect stack (`request` →
 * `requestOnce`), so it is the public entry point the failure-surface tests use
 * to exercise that stack against a local server.  *
 * @internal Exported only so the HTTP-boundary tests can drive the real client.
 * `stripInternal` keeps it out of the published `.d.ts`, so this is NOT a public API
 * commitment and must not be relied on from outside this package.
*/
export function fetchJSON(url: string, token?: string): Promise<FetchResult> {
  return request("GET", url, token);
}

/** Follow GitHub's RFC 5988 Link header so repos with more than one page of
 * issues are fully imported instead of silently truncated at per_page. Returns
 * `undefined` when there is no `rel="next"` part, which is how the last page
 * ends the loop. */
export function parseNextLink(linkHeader?: string): string | undefined {
  if (!linkHeader) return undefined;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/^\s*<([^>]{1,2048})>\s*;\s*rel="next"/);
    if (match) return match[1];
  }
  return undefined;
}

/** Map a GitHub issue/PR state (+ optional stateReason) onto a pm status,
 * preserving `not_planned` and `duplicate` closures as `canceled` rather than
 * `closed`, so a rejected issue does not count as delivered work. */
export function mapState(state: string, stateReason?: string | null): string {
  if (state === "closed" && (stateReason === "not_planned" || stateReason === "duplicate")) return "canceled";
  return state === "closed" ? "closed" : "open";
}

/** Read a boolean flag. Flags may arrive under their kebab-case (`dry-run`) or
 * camelCase (`dryRun`) key depending on runtime normalization, so every candidate
 * key is checked; the string forms `"true"` and `"1"` count as set. */
export function optionEnabled(options: Record<string, unknown>, ...keys: string[]): boolean {
  return keys.some((k) => {
    const v = ownValue(options, k);
    return v === true || v === "true" || v === "1";
  });
}

/** Read the first non-empty trimmed string option under any of the given
 * (kebab- or camel-case) keys; returns undefined when none are set, so callers
 * can treat an omitted flag and an empty value alike. */
export function optionString(options: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = ownValue(options, k);
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

/** Whether an option key was explicitly provided (even if empty/falsey). Used to
 * tell an omitted flag from one the user passed with an empty value: the latter
 * is a usage error, the former falls back to defaults. */
export function optionProvided(options: Record<string, unknown>, ...keys: string[]): boolean {
  return keys.some((k) => Object.hasOwn(options, k));
}

/** Parse a `--since` value into an ISO timestamp the GitHub `since` query param
 * accepts. Accepts either an ISO 8601 timestamp (passed through, invalid date
 * returns undefined) or a relative duration like `7d` / `12h` / `1w` / `30m`,
 * resolved against `now`. This enables incremental imports without the caller
 * having to compute an absolute timestamp first. A zero or negative relative
 * duration is rejected like an unparsable date, so `0d` never means "everything". */
export function parseSince(value: string | undefined, nowMs: number = Date.now()): string | undefined {
  if (!value || !value.trim()) return undefined;
  const v = value.trim();
  const rel = /^(\d+)\s*(m|h|d|w)$/i.exec(v);
  if (rel) {
    const n = Number(rel[1]);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    const unit = rel[2].toLowerCase();
    const ms =
      unit === "m" ? n * 60_000 :
      unit === "h" ? n * 3_600_000 :
      unit === "d" ? n * 86_400_000 :
      n * 604_800_000;
    const relativeDate = new Date(nowMs - ms);
    if (Number.isNaN(relativeDate.getTime())) return undefined;
    return relativeDate.toISOString();
  }
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
}

/** Parse a `--label-map` option into a translation table from pm tag/label
 * names to GitHub label names. Accepts `from=to` pairs, comma-separated in a
 * single value ("bug=kind/bug,enhancement=kind/enhancement") or repeated as an
 * array. Entries without a `=` or with an empty side are skipped. Returns
 * undefined when no usable mapping was provided so callers can short-circuit.
 * When no keys are given, both `label-map` and `labelMap` are read. */
export function parseLabelMap(
  options: Record<string, unknown>,
  ...keys: string[]
): Map<string, string> | undefined {
  const lookup = keys.length > 0 ? keys : ["label-map", "labelMap"];
  const raw = optionCsv(options, ...lookup);
  return parseAssignmentMap(raw);
}

/** Apply a label translation table to a list of labels. Labels with a mapping
 * are replaced; unmapped labels pass through unchanged. Two source labels that
 * map to the same GitHub label are collapsed (GitHub rejects duplicate labels
 * on an issue with a 422), preserving first-seen order. An undefined map still
 * collapses duplicates, so it is safe to call without a `--label-map`. */
export function applyLabelMap(
  labels: string[],
  labelMap: Map<string, string> | undefined,
): string[] {
  return uniqueGithubLabelNames(labels.map(label => labelMap?.get(label) ?? label));
}

/** Parse one or more CSV-like option values into a deduplicated string list.
 * Accepts a single string ("a,b") or repeated values (["a,b", "c"]). Empty
 * pieces are dropped and order follows first appearance; non-string values
 * are ignored rather than stringified. */
export function optionCsv(options: Record<string, unknown>, ...keys: string[]): string[] {
  const rawChunks: string[] = [];
  for (const k of keys) {
    const v = ownValue(options, k);
    if (typeof v === "string") {
      rawChunks.push(v);
      continue;
    }
    if (Array.isArray(v)) {
      for (const entry of v) {
        if (typeof entry === "string") rawChunks.push(entry);
      }
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const chunk of rawChunks) {
    for (const piece of chunk.split(",")) {
      const id = piece.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** pm's extension command runtime only treats a thrown error as a cleanly
 * handled non-zero exit when the error carries a numeric `exitCode` property
 * (see @unbrained/pm-cli runCommandHandler). A plain `Error` makes the runtime
 * fall through to its "unhandled" path, which RE-INVOKES the command handler a
 * second time — doubling side effects (e.g. a second GitHub fetch) and exiting
 * with a generic code instead of a semantic one. We mirror the SDK's EXIT_CODE
 * contract here rather than importing it: standalone-installed extensions load
 * only their own `dist/`, so `@unbrained/pm-cli` is not resolvable at runtime.
 * Codes are thrown on a {@link CommandError}; the SDK's three are failures,
 * while a code above them reports a finding. */
export const EXIT_CODE = {
  GENERIC_FAILURE: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  // `pm github blockers`: at least one revalidated item is cleared (every
  // blocker closed or merged) or partially cleared. Distinct from a failure so
  // a scheduled sync can alert on a lifted blocker without reading the report.
  BLOCKERS_CLEARED: 4,
} as const;

/**
 * Error that carries a semantic process exit code.
 *
 * pm's command runtime treats a thrown error as a cleanly handled non-zero exit
 * only when it exposes a numeric `exitCode`; a plain `Error` instead falls
 * through to the "unhandled" path, which re-invokes the handler (doubling side
 * effects such as a second GitHub fetch) and exits with a generic code. Throwing
 * this routes a failure to a clean, single exit at the chosen code.
 */
export class CommandError extends Error {
  /** Numeric exit code the runtime propagates to the shell (one of {@link EXIT_CODE}). */
  exitCode: number;
  constructor(message: string, exitCode: number = EXIT_CODE.GENERIC_FAILURE, cause?: unknown) {
    super(message, { cause });
    this.name = "CommandError";
    this.exitCode = exitCode;
  }
}

// ---------------------------------------------------------------------------
// Provenance — link a pm item back to a specific GitHub issue
// ---------------------------------------------------------------------------

/**
 * Build the `gh:owner/repo#N` provenance tag linking a pm item to a GitHub issue.
 *
 * Tags are portable references for search and review. Import identity comes
 * from importer-owned provenance; shared references never select an owner.
 *
 * @param repo - `owner/repo`, lowercased into the tag.
 * @param issueNumber - The issue/PR number.
 * @returns The provenance tag string.
 */
export function provenanceTag(repo: string, issueNumber: number): string {
  return `gh:${repo.toLowerCase()}#${issueNumber}`;
}

const githubProvenanceTagShape = /^gh:([^#\s]+)#(\d+)$/;

/**
 * Parse a `gh:owner/repo#N` provenance tag back into its repo and issue number.
 *
 * Returns `undefined` for anything that is not a provenance tag, so a caller
 * scanning a tag list can skip foreign tags without a try/catch.
 *
 * @param tag - The candidate tag string.
 * @returns The parsed repo (lowercased) and number, or `undefined`.
 */
export function parseProvenanceTag(tag: string): { repo: string; number: number } | undefined {
  const m = githubProvenanceTagShape.exec(tag.trim());
  if (!m) return undefined;
  const number = Number(m[2]);
  return Number.isSafeInteger(number) && number > 0 ? { repo: m[1].toLowerCase(), number } : undefined;
}

/**
 * Build the `github_author:login` tag recording who opened a GitHub issue.
 *
 * Mirrors how provenance rides on tags so the author survives a round-trip.
 * Returns `undefined` when the API supplied no usable login, so an empty tag is
 * never emitted.
 *
 * @param issue - The issue whose author to tag.
 * @returns The author tag, or `undefined`.
 */
export function authorTag(issue: GhIssue): string | undefined {
  const login = issue.user?.login?.trim();
  if (!login) return undefined;
  return `github_author:${login}`;
}

// ---------------------------------------------------------------------------
// pm workspace I/O
// ---------------------------------------------------------------------------

/**
 * The slice of a pm item this package reads and writes.
 *
 * A deliberately loose projection of the full tracker item: only the fields the
 * import / export / sync paths touch, so JSON from `pm list --all` parses without
 * depending on every SDK field.
 */
export interface PmItem {
  /** Full proven-complete metadata, including provider links and source lifecycle. */
  [key: string]: unknown;
  /** Stable item id (absent for items not yet created). */
  id?: string;
  /** One-line title. */
  title?: string;
  /** Lifecycle status (`open`, `in_progress`, `closed`, `canceled`, …). */
  status?: string;
  /** Long-form markdown body. */
  body?: string;
  /** Short summary shown in listings. */
  description?: string;
  /** Tag set, carrying provenance and labels. */
  tags?: string[];
}

/** Items narrowed to explicit ids, together with the requested ids that matched
 * nothing, so a handler can report the unknown ids instead of ignoring them. */
export interface ItemScopeResult<TItem> {
  selected: TItem[];
  missing: string[];
}

/** Narrow a set of pm items to explicit IDs. Unknown IDs are surfaced so
 * command handlers can fail fast instead of silently ignoring typos. Without ids
 * every item is selected and nothing is missing. */
export function scopeItemsByIds<TItem extends { id?: string }>(
  items: TItem[],
  ids: string[] | undefined,
): ItemScopeResult<TItem> {
  if (!ids || ids.length === 0) {
    return { selected: [...items], missing: [] };
  }
  const wanted = new Set(ids);
  const selected = items.filter((item) => item.id && wanted.has(item.id));
  const found = new Set(
    selected
      .map((item) => item.id)
      .filter((id): id is string => typeof id === "string"),
  );
  const missing = ids.filter((id) => !found.has(id));
  return { selected, missing };
}

/** True only for a JSON object, excluding arrays and `null`. */
function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Render an untrusted JSON value compactly inside a read-contract error. */
function describeJsonValue(value: unknown): string {
  const rendered = JSON.stringify(value);
  return rendered === undefined ? String(value) : rendered;
}

/** Require one exact field value from the `pm list --all` truthfulness envelope. */
function requireCompletePmField(
  actual: unknown,
  expected: string | number | boolean | null,
  field: string,
): void {
  if (actual !== expected) {
    throw new CommandError(
      `Refusing unverifiable pm list --all output: ${field} must be ${describeJsonValue(expected)}; received ${describeJsonValue(actual)}.`,
    );
  }
}

/** Installed CLI receipt version and command accepted by the complete reader. */
const COMPLETE_PM_READ_CONTRACT = {
  version: 1,
  command: "list",
} as const;

/**
 * Build the canonical installed-CLI invocation for a whole-workspace read.
 *
 * The output controls are deliberately explicit. `list --all` includes terminal
 * items, `--output-include full` plus `--include-body` retains every field this
 * integration consumes, `--strict-read` rejects unreadable records, and both
 * amount and cost are unbounded. An arbitrary `--limit` must never be added:
 * callers use this corpus to prevent duplicate imports and missing syncs.
 *
 * @param pmRoot - Workspace or tracker root accepted by the pm CLI `--pm-path` flag.
 * @returns Argument vector passed to the installed `pm` executable.
 * @internal Exported so the acceptance test can bind the safety contract to the
 * exact production invocation; it is removed from the published declaration.
 */
export function completePmListArgs(pmRoot: string): string[] {
  return [
    "--pm-path",
    pmRoot,
    "--output-include",
    "full",
    "--output-limit",
    "unbounded",
    "--output-budget",
    "unbounded",
    "list",
    "--all",
    "--json",
    "--include-body",
    "--strict-read",
  ];
}

/**
 * Decode only a complete, unbounded `pm list --all` response.
 *
 * The subprocess JSON is untrusted. This gate independently verifies every
 * completeness signal emitted by the current CLI, reconciles envelope counts,
 * rejects duplicate identities, and validates each field consumed by GitHub
 * import, export, state sync, Projects v2 sync, and search fallback paths.
 * Missing receipts fail closed because an unverifiable read is not a whole
 * workspace read.
 *
 * @param parsed - JSON decoded from the installed pm CLI.
 * @returns Fresh runtime-validated item objects.
 * @throws {@link CommandError} When a receipt, count, identity, or consumed row
 * field is absent, incomplete, or contradictory.
 * @internal Exported for direct adversarial contract tests and stripped from
 * the published declaration surface.
 */
export function decodeCompletePmItems(parsed: unknown): PmItem[] {
  if (!isJsonRecord(parsed)) {
    throw new CommandError(
      "Refusing unverifiable pm list --all output: the response must be a top-level object with completeness receipts.",
    );
  }
  if (!Array.isArray(parsed.items)) {
    throw new CommandError("Refusing unverifiable pm list --all output: items must be an array.");
  }

  requireCompletePmField(parsed.truncated, false, "truncated");
  requireCompletePmField(parsed.has_more, false, "has_more");
  requireCompletePmField(parsed.next_cursor, null, "next_cursor");

  const completeness = isJsonRecord(parsed.completeness) ? parsed.completeness : {};
  requireCompletePmField(completeness.status, "complete", "completeness.status");
  requireCompletePmField(completeness.unreadable_item_count, 0, "completeness.unreadable_item_count");
  requireCompletePmField(
    completeness.unreadable_directory_count,
    0,
    "completeness.unreadable_directory_count",
  );

  const omission = isJsonRecord(parsed.omission_receipt) ? parsed.omission_receipt : {};
  requireCompletePmField(omission.has_omissions, false, "omission_receipt.has_omissions");
  requireCompletePmField(
    omission.omitted_field_group_count,
    0,
    "omission_receipt.omitted_field_group_count",
  );
  if (!Array.isArray(omission.omitted_field_groups) || omission.omitted_field_groups.length !== 0) {
    throw new CommandError(
      "Refusing unverifiable pm list --all output: omission_receipt.omitted_field_groups must be empty.",
    );
  }

  const projection = isJsonRecord(parsed.projection) ? parsed.projection : {};
  requireCompletePmField(projection.mode, "full", "projection.mode");

  const readOutput = isJsonRecord(parsed.read_output) ? parsed.read_output : {};
  requireCompletePmField(
    readOutput.contract_version,
    COMPLETE_PM_READ_CONTRACT.version,
    "read_output.contract_version",
  );
  requireCompletePmField(
    readOutput.command,
    COMPLETE_PM_READ_CONTRACT.command,
    "read_output.command",
  );
  requireCompletePmField(readOutput.within_budget, true, "read_output.within_budget");
  requireCompletePmField(readOutput.strings_compacted, false, "read_output.strings_compacted");
  requireCompletePmField(readOutput.rows_compacted, false, "read_output.rows_compacted");
  requireCompletePmField(readOutput.result_omitted, false, "read_output.result_omitted");
  if (
    !Array.isArray(readOutput.requested_dimensions)
    || !readOutput.requested_dimensions.includes("include")
    || !readOutput.requested_dimensions.includes("amount")
    || !readOutput.requested_dimensions.includes("cost")
  ) {
    throw new CommandError(
      "Refusing unverifiable pm list --all output: read_output.requested_dimensions must include include, amount, and cost.",
    );
  }
  if (Object.hasOwn(parsed, "output_budget_truncation") || Object.hasOwn(parsed, "output_budget_exceeded")) {
    throw new CommandError(
      "Refusing unverifiable pm list --all output: a budget truncation or omission disclosure was present.",
    );
  }

  if (!Number.isSafeInteger(parsed.count) || (parsed.count as number) < 0) {
    throw new CommandError(
      `Refusing unverifiable pm list --all output: count must be a non-negative safe integer; received ${describeJsonValue(parsed.count)}.`,
    );
  }
  if (!Number.isSafeInteger(parsed.total) || (parsed.total as number) < 0) {
    throw new CommandError(
      `Refusing unverifiable pm list --all output: total must be a non-negative safe integer; received ${describeJsonValue(parsed.total)}.`,
    );
  }
  if (parsed.items.length !== parsed.count) {
    throw new CommandError(
      `Refusing unverifiable pm list --all output: items.length ${parsed.items.length} must equal count ${String(parsed.count)}.`,
    );
  }
  if (parsed.count !== parsed.total) {
    throw new CommandError(
      `Refusing incomplete pm list --all output: count ${String(parsed.count)} must equal total ${String(parsed.total)}.`,
    );
  }

  const ids = new Set<string>();
  const items: PmItem[] = [];
  for (const [index, item] of parsed.items.entries()) {
    if (!isJsonRecord(item)) {
      throw new CommandError(`Refusing unverifiable pm list --all output: item ${index} must be an object.`);
    }
    if (typeof item.id !== "string" || item.id.trim().length === 0) {
      throw new CommandError(`Refusing unverifiable pm list --all output: item ${index} must have a non-empty id.`);
    }
    if (ids.has(item.id)) {
      throw new CommandError(`Refusing unverifiable pm list --all output: duplicate item id ${item.id}.`);
    }
    const title = item.title;
    const status = item.status;
    const body = item.body;
    const description = item.description;
    if (typeof title !== "string") {
      throw new CommandError(`Refusing unverifiable pm list --all output: item ${item.id} title must be a string.`);
    }
    if (typeof status !== "string") {
      throw new CommandError(`Refusing unverifiable pm list --all output: item ${item.id} status must be a string.`);
    }
    if (typeof body !== "string") {
      throw new CommandError(`Refusing unverifiable pm list --all output: item ${item.id} body must be a string.`);
    }
    if (typeof description !== "string") {
      throw new CommandError(
        `Refusing unverifiable pm list --all output: item ${item.id} description must be a string.`,
      );
    }
    if (!Array.isArray(item.tags) || item.tags.some((tag) => typeof tag !== "string")) {
      throw new CommandError(
        `Refusing unverifiable pm list --all output: item ${item.id} tags must be an array of strings.`,
      );
    }
    ids.add(item.id);
    items.push({
      ...item,
      id: item.id,
      title,
      status,
      body,
      description,
      tags: [...item.tags],
    });
  }
  return items;
}

/**
 * Read every pm item, including terminal items, through a proven-complete CLI response.
 *
 * The enlarged byte buffer prevents Node's default 1 MiB cap from killing a
 * mature tracker, while {@link decodeCompletePmItems} refuses any successful
 * process response that does not prove the entire item corpus and every
 * consumed field were returned intact.
 *
 * @param pmRoot - Workspace or tracker root accepted by the pm CLI.
 * @param platform - Runtime platform; injectable only to exercise the secure
 * Windows launcher strategy on non-Windows CI.
 * @param pmPackageRoot - Host pm CLI package root from `PM_CLI_PACKAGE_ROOT`;
 * injectable only to reproduce installed-extension layout in tests.
 * @returns The complete runtime-validated item corpus.
 * @throws {@link CommandError} On process, buffer, JSON, or completeness failure.
 * @internal Exported for installed-CLI acceptance and stripped from the public declaration.
 */
export function readPmItems(
  pmRoot: string,
  platform: NodeJS.Platform = process.platform,
  pmPackageRoot: string | undefined = process.env.PM_CLI_PACKAGE_ROOT,
): PmItem[] {
  const maxBuffer = pmJsonMaxBuffer();
  const listArgs = completePmListArgs(pmRoot);
  let command = "pm";
  let args = listArgs;
  if (platform === "win32") {
    if (typeof pmPackageRoot !== "string" || pmPackageRoot.trim().length === 0) {
      throw new CommandError(
        "The pm host did not publish PM_CLI_PACKAGE_ROOT for a secure Windows CLI relaunch.",
      );
    }
    const hostRoot = path.resolve(pmPackageRoot.trim());
    const packageJsonPath = path.join(hostRoot, "package.json");
    let packageMetadata: unknown;
    try {
      packageMetadata = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as unknown;
    } catch {
      throw new CommandError("Could not read the installed pm CLI package metadata.");
    }
    const bin = isJsonRecord(packageMetadata) && isJsonRecord(packageMetadata.bin)
      ? packageMetadata.bin.pm
      : undefined;
    if (typeof bin !== "string" || bin.trim().length === 0) {
      throw new CommandError("The installed pm CLI package does not declare its pm executable.");
    }
    const cliEntry = path.resolve(hostRoot, bin);
    const relativeEntry = path.relative(hostRoot, cliEntry);
    if (relativeEntry.startsWith("..") || path.isAbsolute(relativeEntry)) {
      throw new CommandError("The installed pm CLI package declares an executable outside its package root.");
    }
    command = process.execPath;
    args = [cliEntry, ...listArgs];
  }
  const result = spawnSync(
    command,
    args,
    { encoding: "utf-8", maxBuffer, env: { ...process.env } },
  );
  // A buffer overrun kills the child with status null and no stderr, so name the
  // real cause instead of reporting an unexplained failure.
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOBUFS") {
      throw new CommandError(
        `pm list --all output exceeded the ${maxBuffer} byte read buffer. ` +
          "The complete corpus cannot be narrowed safely. Only raise the " +
          "PM_JSON_MAX_BUFFER env var after confirming the workspace size and available memory.",
      );
    }
    throw new CommandError(`pm list --all failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new CommandError(result.stderr || "pm list --all failed");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout) as unknown;
  } catch {
    throw new CommandError("Could not parse `pm list --all --json` output.");
  }
  return decodeCompletePmItems(parsed);
}

/** Decode the SDK's certified tracker snapshot for GitHub callers. */
async function readGithubItems(pmRoot: string): Promise<PmItem[]> {
  return decodeCompletePmItems(await readGithubItemCorpus(pmRoot));
}

// Associate remote search hits with uniquely owned local issue identities.
/**
 * Narrow one runtime search document to a {@link PmItem}.
 *
 * The SDK declares `SearchProviderQueryContext.documents` as `ItemDocument[]`
 * with a REQUIRED `metadata`, but the runtime also hands raw pm items straight
 * through on some paths — `SearchProviderQueryContext` carries an
 * `[key: string]: unknown` index signature, so its shape is looser than the
 * declared type. Trusting `d.metadata` unconditionally therefore yields
 * `undefined` entries and crashes `indexByProvenance` with a TypeError; the
 * pre-typing code guarded this with `d?.metadata ? d.metadata : d`, and that
 * guard is preserved here rather than dropped in the name of the declared type.
 * Anything matching neither shape is skipped instead of poisoning the index.
 */
export function searchDocumentToItem(document: ItemDocument | PmItem | null | undefined): PmItem | undefined {
  if (!document || typeof document !== "object") return undefined;
  const wrapped = (document as ItemDocument).metadata;
  if (wrapped && typeof wrapped === "object") return wrapped as PmItem;
  return Object.hasOwn(document, "id") ? (document as PmItem) : undefined;
}

/**
 * Resolve the corpus the search provider matches remote hits against.
 *
 * Prefers the runtime-provided documents (already the current corpus) and falls
 * back to a fresh workspace read when absent. This is the provider's REAL mapping,
 * extracted so it is directly testable: the surrounding `query` handler performs
 * network I/O first, so an end-to-end test cannot reach the mapping without
 * stubbing internals, and an inline expression would be untestable in practice.
 */
export async function resolveSearchCorpus(documents: unknown, pmRootValue: unknown): Promise<PmItem[]> {
  const pmRoot = typeof pmRootValue === "string" && pmRootValue ? pmRootValue : ".agents/pm";
  if (!Array.isArray(documents)) return readGithubItems(pmRoot);
  return documents
    .map((document) => searchDocumentToItem(document as ItemDocument | PmItem | null | undefined))
    .filter((item): item is PmItem => item !== undefined);
}

/**
 * Index complete pm items by their normalized GitHub issue provenance.
 *
 * References alone never identify a local owner. Contradictory or competing
 * ownership is refused before associating a search result with a tracker item.
 *
 * @param items - Complete runtime-validated pm item corpus.
 * @returns Map keyed by lowercase `owner/repo#N` provenance.
 */
export function indexByProvenance(items: PmItem[], targets?: ReadonlySet<string>): Map<string, PmItem> {
  const index = new Map<string, PmItem>();
  const claims = buildGithubOwnershipIndex(items);
  const selected = items.filter(item => !targets || ownershipStateOf(claims, item).claims.some(key => targets.has(key)));
  warnGithubOwnershipScope(claims, selected);
  for (const item of selected) if (item.id) for (const key of githubOwnedIdentityKeys(item, claims)) if (!targets || targets.has(key)) index.set(key, item);
  return index;
}

/** Render thrown values consistently across subprocess, SDK, and HTTP boundaries. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Atomic GitHub issue import (pm-cli >= 2026.7.20 commitItemMutations)
// ---------------------------------------------------------------------------

// Node's spawnSync defaults to a 1 MiB stdout cap. A mature tracker's full JSON
// dump (`pm --output-include full list --all --include-body`) passes that at a few hundred items,
// and the child is then killed with ENOBUFS, status null and EMPTY stderr — which
// surfaced as a bare "pm list --all failed" with nothing to diagnose. Reproduced on
// a real 443-item workspace at 1,052,859 bytes. 64 MiB matches the cap the sibling
// pm packages settled on (pm-changelog, pm-context, pm-brief).
/** Read-buffer cap for `pm` output, in bytes. 64 MiB by default; override with the
 * `PM_JSON_MAX_BUFFER` env var. Resolved per call so the override takes effect
 * without an import-order dependency. Invalid or non-positive values fall back to
 * the default rather than silently disabling the guard. */
function pmJsonMaxBuffer(): number {
  // Number(), not parseInt(): parseInt("64MiB") silently yields 64, which would
  // impose a 64-BYTE cap and break every ordinary read while appearing to honor
  // the documented invalid-value fallback. Number() rejects the whole string.
  const raw = Number(process.env.PM_JSON_MAX_BUFFER);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 64 * 1024 * 1024;
}

const ATOMIC_IMPORT_PREFIX = "github-import-";
const sdkVersion = resolvePmCliVersion(import.meta.resolve("@unbrained/pm-cli/sdk"));
const sdkVersionDate = String(sdkVersion).split(".").map(part => part.padStart(2, "0")).join("");
const sdkOwnsFinalization = Number(sdkVersionDate) >= 20261122;

/** Serialized finalize row supported by SDKs from 2026.11.22 onward. */
interface GithubFinalizeMutation {
  op: "finalize";
  id: string;
  set: Record<string, string | number | boolean | string[]>;
  unset: string[];
}

/** Native workflow policy detail retained with a deferred closure. */
interface GithubClosureDeferral {
  fields: string[];
  policies: NonNullable<PmCliExpectedError["context"]["policy_violations"]>;
  policy_violation_count: number;
}

/** Curation needed on a particular imported mirror. */
interface GithubClosureCuration extends GithubClosureDeferral {
  item: string;
  issue: number;
}

/** Plan citations from the final tag projection, including items created in this batch. */
export function planImportReferences(items: readonly PmItem[], repo: string, mirrors: readonly IssueMirror[], entries: readonly PreparedGithubImport[]) {
  const ids = new Map(mirrors.map(mirror => [mirror.issue, mirror.item]));
  const projected = entries.filter(entry => ids.has(entry.issueNumber)).map(entry => ({
    id: ids.get(entry.issueNumber), tags: importTagValues(entry),
  }));
  return planLocalIssueReferences(items, repo, mirrors, projected);
}

/** Include link-only mirrors in the transaction without rewriting their source projection. */
export function withImportReferences(changed: readonly PreparedGithubImport[], prepared: readonly PreparedGithubImport[], references: readonly LocalIssueReference[]): PreparedGithubImport[] {
  const byIssue = new Map<number, LocalIssueReference[]>();
  for (const edge of references) {
    const group = byIssue.get(edge.issue) ?? [];
    group.push(edge);
    byIssue.set(edge.issue, group);
  }
  const content = new Set(changed);
  return prepared.flatMap(entry => {
    const localReferences = byIssue.get(entry.issueNumber);
    if (localReferences) return [{ ...entry, localReferences, ...(content.has(entry) ? {} : { referenceOnly: true as const }) }];
    return content.has(entry) ? [entry] : [];
  });
}

/** Identify replay entries that carry side writes without changing mirror content. */
function isImportSideWriteOnly(entry: PreparedGithubImport): boolean {
  return entry.referenceOnly === true || entry.annotationOnly === true;
}

/** Carry unchanged annotation targets into a transaction that already has item mutations. */
function withPendingImportAnnotations(transaction: PreparedGithubImport[], prepared: readonly PreparedGithubImport[],
  pending: PendingGithubAnnotations): PreparedGithubImport[] {
  if (!transaction.length || !pending.size) return transaction;
  const included = new Map(transaction.map(entry => [entry.issueNumber, entry]));
  return prepared.flatMap(entry => {
    const planned = included.get(entry.issueNumber);
    if (planned) return [planned];
    return pending.has(entry.issueNumber) ? [{ ...entry, annotationOnly: true as const }] : [];
  });
}

/** Append required relationship mutations after all batch endpoints have been created and updated. */
function importReferenceMutations(entries: readonly PreparedGithubImport[]) {
  return [...entries].sort((a, b) => a.issueNumber - b.issueNumber).flatMap(entry =>
    entry.localReferences?.length ? [localIssueReferenceMutation(entry.localReferences)] : []);
}

/** Report citation edges from the original entries in stable source order. */
function importReferenceLinks(entries: readonly PreparedGithubImport[]): LocalIssueReference[] {
  return [...entries].sort((a, b) => a.issueNumber - b.issueNumber).flatMap(entry => entry.localReferences ?? []);
}

/** Keep persisted rows readable when compiling the package against its minimum SDK. */
type GithubImportMutation = BulkItemMutation | GithubFinalizeMutation;

/** Pass exact rows to commit and recovery preview only on a host that supports their format. @internal */
export function githubImportSdkMutations(plan: Pick<GithubImportPlanRecord, "mutations" | "finalization">): CommitItemMutationsOptions["mutations"] {
  if (plan.finalization === "transaction" && !sdkOwnsFinalization) {
    throw new CommandError("Replaying this GitHub import plan requires PM CLI 2026.11.22 or newer.");
  }
  return plan.mutations as CommitItemMutationsOptions["mutations"];
}

/** Plan exact source metadata from the same projection used by native plain writes. */
function buildGithubFinalizeMutation(entry: PreparedGithubImport, id: string, statuses: GithubStatusRegistry, updateOnly: boolean): GithubFinalizeMutation {
  const fields = githubLifecycleFields(entry.fidelity!, Boolean(entry.linkOnly), statuses, entry.match, entry.preserveContent,
    updateOnly ? undefined : entry.assignee, entry.deferClosure ? entry.status : undefined);
  const row: GithubFinalizeMutation = { op: "finalize", id, set: {}, unset: [] };
  for (const [field, value] of Object.entries(fields)) {
    if (updateOnly && normalizeImportValue(field, ownValue(entry.match, field), undefined, statuses) === normalizeImportValue(field, value, undefined, statuses)) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") row.set[field] = value;
    else row.unset.push(field);
  }
  return row;
}
let cachedCommitItemMutations: CommitItemMutations | undefined;

/** Fully rendered desired state for one GitHub issue import. */
export interface PreparedGithubImport {
  issueNumber: number;
  title: string;
  itemType: string;
  status: string;
  /** Keep native closure pending while recording closed GitHub provenance. */
  deferClosure?: GithubClosureDeferral;
  description: string;
  body: string;
  /** Required relationships replay with the SDK mutation rows. */
  localReferences?: readonly LocalIssueReference[];
  /** Link-only backfill skips source content and lifecycle writes. */
  referenceOnly?: true;
  /** Unchanged mirror included only to replay pending annotations before dependencies. */
  annotationOnly?: true;
  /** Original remote body for dependency replay, independent of body comment rendering. */
  sourceBody?: string;
  tags: string[];
  /** Null is a source unassignment; absent is the representation in older saved plans. */
  assignee?: string | null;
  milestone?: string;
  comments: GhComment[];
  syncAnnotations: boolean;
  /** Source completion timestamp; full issue plans finalize it together with source creation. */
  closedAt?: string;
  /** Source dates, closure evidence and tag-date attribution in the verified plan. */
  fidelity?: ImportFidelity;
  /** Existing external owner receives a link without replacing its provider context. */
  linkOnly?: boolean;
  /** Existing local content is curated; only source lifecycle and provenance may merge. */
  preserveContent?: boolean;
  /** Auditable identity and lifecycle conflict decision. */
  identity?: { via: string; delivery_adoption?: true; title_conflict?: boolean; conflict?: { local: string; github: string; rule: string } };
  /** Rejected prose references remain visible for explicit manual provenance tagging. */
  citation_candidates?: CitationCandidate[];
  match?: PmItem;
}

/** Narrow one SDK export to its function type, or fail with a usage error that
 * names the missing export and the SDK version that introduces it, so an
 * outdated install is reported as an upgrade requirement instead of crashing at
 * the first call. */
function assertSdkFunction<F>(fn: unknown, exportName: string): F {
  if (typeof fn !== "function") {
    throw new CommandError(
      `--atomic requires @unbrained/pm-cli>=2026.7.20 with the commitItemMutations SDK primitive, but the installed SDK does not export ${exportName} as a function. Upgrade @unbrained/pm-cli to >=2026.7.20.`,
      EXIT_CODE.USAGE,
    );
  }
  return fn as F;
}

/** Minimal shape of the SDK module the atomic import path reads. */
interface AtomicSdkModule {
  commitItemMutations?: CommitItemMutations;
}

/** Resolve the atomic bulk-mutation helper. Accepts an optional SDK override for
 * tests that simulate a missing export; the default path uses the top-level
 * imported `commitItemMutations` so normal imports never touch the dynamic
 * loader. */
export async function resolveCommitItemMutations(
  importSdk?: () => Promise<AtomicSdkModule>,
): Promise<CommitItemMutations> {
  if (importSdk) {
    const mod = await importSdk();
    return assertSdkFunction<CommitItemMutations>(mod.commitItemMutations, "commitItemMutations");
  }
  if (cachedCommitItemMutations) return cachedCommitItemMutations;
  cachedCommitItemMutations = assertSdkFunction<CommitItemMutations>(
    sdkCommitItemMutations,
    "commitItemMutations",
  );
  return cachedCommitItemMutations;
}

/** Fill the atomic import's SDK collaborators from the injected options, falling
 * back to the real SDK for every member a caller did not supply. Each fallback is
 * checked once here, so the transaction never reaches an SDK that lacks a
 * primitive it needs. */
async function resolveAtomicSdkFunctions(opts: AtomicImportOptions): Promise<{
  commitItemMutations: CommitItemMutations;
  normalizeItemId: NormalizeItemId;
  readSettings: ReadSettings;
}> {
  return {
    // Each `??` fallback runs only when the injected option is absent, so the
    // SDK function is always the value handed onward; a separate `needsSdk ?`
    // branch inside the fallback can never select anything else (when every
    // option is injected the fallbacks do not run at all), so the SDK binding
    // is passed directly.
    commitItemMutations: opts.commitItemMutations ?? assertSdkFunction<CommitItemMutations>(
      sdkCommitItemMutations,
      "commitItemMutations",
    ),
    normalizeItemId: opts.normalizeItemId ?? assertSdkFunction<NormalizeItemId>(
      sdkNormalizeItemId,
      "normalizeItemId",
    ),
    readSettings: opts.readSettings ?? assertSdkFunction<ReadSettings>(
      sdkReadSettings,
      "readSettings",
    ),
  };
}

/**
 * Derive an order-independent transaction id from the desired import state and
 * exact ordered mutation plan. Content or target changes produce a fresh
 * transaction; a reordered retry of the same plan resumes the durable journal.
 * External history revisions distinguish a local edit from a retry of import-owned writes.
 */
export function deriveAtomicTransactionId(
  repo: string,
  entries: readonly PreparedGithubImport[],
  mutations: readonly GithubImportMutation[],
  contextVersions: readonly string[] = [],
): string {
  const canonical = [...entries]
    .sort((a, b) => a.issueNumber - b.issueNumber)
    .map((entry) => ({
      issueNumber: entry.issueNumber,
      title: entry.title,
      itemType: entry.itemType,
      status: entry.status,
      description: entry.description,
      body: entry.body,
      tags: [...entry.tags].sort(),
      assignee: entry.assignee,
      milestone: entry.milestone ?? null,
      fidelity: entry.fidelity ?? null,
      linkOnly: entry.linkOnly ?? false,
      ...(entry.preserveContent ? { preserveContent: true } : {}),
    }));
  const payload = crypto
    .createHash("sha256")
    .update(repo.toLowerCase())
    .update("\x1f")
    .update(JSON.stringify(canonical))
    .update("\x1f")
    // Recovery requires the exact ordered step plan. Include targets and
    // options so a changed id_prefix or provenance match gets a fresh journal
    // instead of colliding with an incompatible prior attempt.
    .update(JSON.stringify(mutations));
  if (contextVersions.length > 0) payload.update("\x1f").update(JSON.stringify([...contextVersions].sort()));
  return `${ATOMIC_IMPORT_PREFIX}${payload.digest("hex").slice(0, 16)}`;
}

/** Stable create id keyed by the external GitHub issue, never by fetch order. */
export function deriveAtomicItemId(
  repo: string,
  issueNumber: number,
  idPrefix: string,
  normalizeItemId: (input: string, prefix: string) => string,
): string {
  const repoToken = githubRepositoryHash(repo);
  return normalizeItemId(`github-${repoToken}-${issueNumber}`, idPrefix);
}

const sdkCreateOptions = new Set<string>(TOOL_CREATE_OPTION_CONTRACT_SOURCE.map(option => option.param));
const githubImportDeferralOptions = {
  deadline: "deadline",
  acceptance_criteria: "ac",
  estimated_minutes: "estimate",
  assignee: "assignee",
} as const;

/** Derive the unknown delivery fields for a new mirror from its source projection. */
function githubImportDeferredFields(entry: Pick<PreparedGithubImport, "assignee">) {
  return (Object.keys(githubImportDeferralOptions) as (keyof typeof githubImportDeferralOptions)[])
    .filter(field => field !== "assignee" || !entry.assignee);
}

/** Admit imported records under strict defaults while preserving their missing-field evidence. */
function githubImportCreateOptions(
  createMode: string | undefined,
  entry: Pick<PreparedGithubImport, "issueNumber" | "assignee">,
  message: string,
): Record<string, unknown> {
  if (createMode !== "strict") return { message };
  const deferReason = `Imported from GitHub issue #${entry.issueNumber}. Required fields can be filled after triage.`;
  const progressive = { message, createMode: "progressive" };
  // Older runtimes refuse unrecognized options instead of ignoring them.
  if (!sdkCreateOptions.has("defer") || !sdkCreateOptions.has("deferReason")) {
    return { ...progressive, note: [deferReason] };
  }
  return {
    ...progressive,
    defer: githubImportDeferredFields(entry).map(field => githubImportDeferralOptions[field]),
    deferReason,
  };
}

/** Map one rendered import entry to its reversible SDK mutation sequence. */
export function buildAtomicImportMutations(
  repo: string,
  entry: PreparedGithubImport,
  idPrefix: string,
  normalizeItemId: (input: string, prefix: string) => string,
  updateOnly = false,
  statuses?: GithubStatusRegistry,
  createMode?: string,
): { itemId: string; mutations: BulkItemMutation[] } {
  if (updateOnly && !entry.match?.id) throw new CommandError("Refresh refuses an unlinked target; no item may be created.");
  const closing = canonicalGithubStatus(entry.status, statuses) === canonicalGithubStatus("closed", statuses);
  const changed = updateOnly ? new Set(refreshChanges(entry, statuses).map(change => change.field)) : undefined;
  const audit = updateOnly ? { comment: [`Refreshed linked GitHub issue ${repo.toLowerCase()}#${entry.issueNumber}`] } : {};
  if ((entry.linkOnly || entry.preserveContent) && entry.match?.id) {
    return { itemId: entry.match.id, mutations: [{ op: "update", id: entry.match.id, options: { ...(!changed || changed.has("tags") ? importTagOptions(entry) : {}), ...audit } }] };
  }
  const sharedOptions: Record<string, unknown> = {
    title: entry.title,
    type: entry.itemType,
    description: entry.description,
    body: entry.body,
    ...importTagOptions(entry),
    ...(entry.assignee ? { assignee: entry.assignee } : {}),
    ...(entry.milestone ? { sprint: entry.milestone } : {}),
    ...(((!entry.fidelity || updateOnly) && !closing && githubStatusIsTerminal(entry.status, statuses)) ? { closeReason: entry.fidelity?.github_close_reason ?? `GitHub issue #${entry.issueNumber} closed` } : {}),
  };

  // Source lifecycle is applied together in the fenced finalizer. A forced
  // native close invents an import-time closed_at even for an already-closed
  // item. Keep this plan independent of current status so replay stays stable.
  const statusOptions = closing || (!updateOnly && entry.fidelity)
    ? {}
    : { status: entry.status };
  const managedItemId = deriveAtomicItemId(
    repo,
    entry.issueNumber,
    idPrefix,
    normalizeItemId,
  );

  // A missing match and a match at our deterministic external-key id use the
  // SAME create+update upsert plan. This is essential for crash recovery: if a
  // prior attempt stopped after create, the next provenance scan sees that
  // item, but commitItemMutations must still receive the original plan. The
  // create step treats an existing stable id as already applied; update then
  // makes later content-bearing transactions refresh the item normally.
  if (!updateOnly && (!entry.match?.id || entry.match.id === managedItemId)) {
    const createStatus = closing || (entry.fidelity && githubStatusIsTerminal(entry.status, statuses)) ? "open" : entry.status;
    const mutations: BulkItemMutation[] = [{
      op: "create",
      id: managedItemId,
      options: { ...sharedOptions, author: "pm-github", status: createStatus,
        ...githubImportCreateOptions(createMode, entry, `pm-github import create ${repo.toLowerCase()}#${entry.issueNumber}`) },
    }, {
      op: "update",
      id: managedItemId,
      options: {
        ...sharedOptions,
        ...statusOptions,
      },
    }];
    if (closing && !entry.fidelity) {
      mutations.push({
        op: "close",
        id: managedItemId,
        reason: `GitHub issue #${entry.issueNumber} closed`,
        // Legacy callers can supply completion directly; full plans finalize both lifecycle dates.
        ...(entry.closedAt ? { options: { completedAt: entry.closedAt } } : {}),
      });
    }
    return {
      itemId: managedItemId,
      mutations,
    };
  }

  const itemId = entry.match!.id!;
  const updateOptions: Record<string, unknown> = {
    ...(updateOnly ? {
      ...(changed!.has("title") ? { title: entry.title } : {}),
      ...(changed!.has("tags") ? importTagOptions(entry) : {}),
      ...(changed!.has("status") && sharedOptions.closeReason !== undefined ? { closeReason: sharedOptions.closeReason } : {}),
    } : sharedOptions), ...(!changed || changed.has("status") ? statusOptions : {}), ...audit,
  };
  const mutations: BulkItemMutation[] = [{
    op: "update",
    id: itemId,
    options: updateOptions,
  }];
  if (closing && !entry.fidelity) {
    mutations.push({
      op: "close",
      id: itemId,
      reason: `GitHub issue #${entry.issueNumber} closed`,
      // Legacy callers can supply completion directly; full plans finalize both lifecycle dates.
      ...(entry.closedAt ? { options: { completedAt: entry.closedAt } } : {}),
    });
  }
  return { itemId, mutations };
}

/**
 * Bind atomic plans to the latest external edit or different lifecycle generation.
 * The importer's desired-state and compensation writes leave retries stable;
 * local edits and later state cycles invalidate completed journals.
 */
async function importContextVersions(pmRoot: string, entries: readonly PreparedGithubImport[], statuses?: GithubStatusRegistry): Promise<string[]> {
  const versions: string[] = [];
  for (const entry of entries) {
    if (!entry.fidelity || !entry.match?.id) continue;
    const snapshot = await sdkReadHistorySnapshot(sdkGetHistoryPath(pmRoot, entry.match.id), entry.match.id);
    const context = entry.localReferences?.length ? snapshot.entries.at(-1)
      : snapshot.entries[selectImportContextIndex(snapshot.entries, entry.status, statuses)];
    if (context) versions.push(`${entry.match.id}:${crypto.createHash("sha256").update(JSON.stringify(context)).digest("hex")}`);
  }
  return versions;
}

/** Durable outcome of one committed (or recovered) github-import transaction. */
export interface GithubImportCommitResult {
  /** Stable transaction identifier that owns the journal. */
  transactionId: string;
  /** True when this invocation resumed any durable journal. */
  recovered: boolean;
  /** New items created by a fresh (non-recovered) transaction. */
  imported: number;
  /** Existing items updated by a fresh (non-recovered) transaction. */
  updated: number;
  /** Entries covered by a recovered journal; present only when recovered. */
  recoveredItems?: number;
  /** Evidence required to finish closures whose source state was imported. */
  needs_curation?: GithubClosureCuration[];
  /** Retained recovery receipt when a fresh update-only transaction also committed. */
  recovery?: GithubImportCommitResult;
  /** Required relationship receipts from the original persisted plan. */
  referenceLinks?: readonly LocalIssueReference[];
  /** Dependency receipts from the original persisted plan. */
  depLink?: DepLinkResult;
  /** Native annotation failures are best-effort after the item transaction commits. */
  commentWriteFailures?: number;
  /** Native comments added by this invocation, including during recovery. */
  addedComments?: number;
  /** Entries whose annotations this transaction already attempted, including failed attempts. */
  annotationIssueNumbers?: number[];
  /** Post-commit routing map from GitHub issue number to pm item id. */
  itemIds: Map<number, string>;
}

/** One durable github-import journal that still owes a commit or a finished compensation. */
export interface UnfinishedGithubImport {
  /** Stable transaction id; also the journal file name inside the tracker. */
  transactionId: string;
  /** Durable journal state the SDK reported when the tracker was scanned. */
  status: "applying" | "compensating";
  /** Mutation target item ids extracted from the journal's planned step ids. */
  itemIds: string[];
}

/** The exact pre-commit transaction plan persisted beside the SDK journal. */
export interface GithubImportPlanRecord {
  /** Original privacy preflight receipt; missing or failed receipts cannot authorize replay. */
  preflight?: ImportGateReceipt;
  /** Complete source batch used by the original dependency pass. */
  dependencyIssues?: readonly GhIssue[];
  /** Whether the original caller requested dependency side effects. */
  linkDeps?: boolean;
  /** Absent on released refresh plans; those plans are update-only. */
  updateOnly?: boolean;
  /** Current plans own source metadata in native finalize rows, even if no row is needed. */
  finalization?: "transaction";
  /** Immutable history heads observed before a new row may clear closure evidence. */
  resolutionHeads?: Readonly<Record<string, string>>;
  /** History heads captured with the item snapshots used to plan closure writes. */
  closureHeads?: Readonly<Record<string, string>>;
  /** Original target mapping, including deterministic targets not yet created. */
  itemIds?: readonly (readonly [number, string])[];
  /** Stable transaction id the plan belongs to. */
  transactionId: string;
  /** Lowercased repository the transaction planned to refresh. */
  repo: string;
  /** Original complete prepared entries, reused for finalization and reporting. */
  entries: readonly PreparedGithubImport[];
  /** Original ordered mutation steps; a resumed journal validates them verbatim. */
  mutations: readonly GithubImportMutation[];
}

/** Durable SDK journals live per tracker under `transactions/sdk`. */
function sdkJournalDir(pmRoot: string): string {
  return path.join(pmRoot, "transactions", "sdk");
}

/** Persisted import plans live beside the SDK journals, under `transactions/pm-github`. */
function importPlanDir(pmRoot: string): string {
  return path.join(pmRoot, "transactions", "pm-github");
}

/** Read a journal that must exist. Only the SDK knows the file format: since 2026.12.24 it appends each step to the file. */
async function readSdkJournal(pmRoot: string, transactionId: string): Promise<WorkspaceTransactionJournal> {
  const journal = await sdkReadWorkspaceTransaction(pmRoot, transactionId);
  if (!journal) throw new Error(`Transaction ${transactionId} has no journal.`);
  return journal;
}

/** Extract the mutation target ids from journal step ids like `1-update-<item>-<hash>`. @internal */
export function journalStepItemIds(stepIds: readonly string[]): string[] {
  const ids = new Set<string>();
  for (const step of stepIds) {
    const id = /^\d+-(?:create|update|close|release|finalize)-(.+)-[0-9a-f]{12}$/.exec(step)?.[1];
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}

/** List pending github-import journals without changing plans or tracker bytes. */
export async function listUnfinishedGithubImports(pmRoot: string): Promise<UnfinishedGithubImport[]> {
  pmRoot = sdkResolvePmRoot(process.cwd(), pmRoot);
  const unfinished: UnfinishedGithubImport[] = [];
  const journalNames = await fs.promises.readdir(sdkJournalDir(pmRoot)).catch((error: NodeJS.ErrnoException) => {
    if (classifyImportError(error, ["ENOENT"]) === "recoverable-skip") return [];
    throw new CommandError("Refresh cannot inspect GitHub transaction journals.");
  });
  for (const name of journalNames) {
    if (!name.startsWith(ATOMIC_IMPORT_PREFIX) || !name.endsWith(".json")) continue;
    const transactionId = name.slice(0, -".json".length);
    let journal: WorkspaceTransactionJournal;
    try {
      journal = await readSdkJournal(pmRoot, transactionId);
    } catch (error: unknown) {
      // The pm host reports the code from the error context, so callers can tell a refused journal from a plan conflict.
      throw createPmCliExpectedError(`Refresh cannot inspect GitHub transaction ${transactionId}: its durable journal is unreadable.`,
        { exitCode: EXIT_CODE.GENERIC_FAILURE, context: { code: "transaction_journal_invalid" }, cause: error });
    }
    if (journal.status === "applying" || journal.status === "compensating") {
      unfinished.push({ transactionId, status: journal.status,
        itemIds: journalStepItemIds(journal.stepIds) });
    }
  }
  return unfinished.sort((left, right) => left.transactionId.localeCompare(right.transactionId));
}

/** Discover retained producer plans even when their SDK journals already committed. */
export async function listRetainedGithubImportPlans(pmRoot: string): Promise<GithubImportPlanRecord[]> {
  const names = await fs.promises.readdir(importPlanDir(pmRoot)).catch((error: NodeJS.ErrnoException) => {
    if (classifyImportError(error, ["ENOENT"]) === "recoverable-skip") return [];
    throw new GithubImportRecoveryError("github_import_plan_missing", "GitHub recovery plans could not be read; restore readable original plans before retrying.");
  });
  const records: GithubImportPlanRecord[] = [];
  for (const name of names.filter(name => name.startsWith(ATOMIC_IMPORT_PREFIX) && name.endsWith(".json")).sort()) {
    const record = await readPersistedGithubImportPlan(pmRoot, name.slice(0, -5));
    if (!record || record.transactionId !== name.slice(0, -5)) throw new GithubImportRecoveryError("github_import_plan_missing", `Retained GitHub transaction ${name.slice(0, -5)} original plan is missing or mismatched; restore its readable original plan before recovery.`);
    validateGithubImportPlan(record);
    records.push(record);
  }
  return records;
}

/** Persist the exact pre-commit plan so an interrupted journal can be replayed verbatim. */
async function persistGithubImportPlan(pmRoot: string, record: GithubImportPlanRecord, onStaged?: GithubStateWriteOptions["onStaged"]): Promise<void> {
  const file = path.join(importPlanDir(pmRoot), `${record.transactionId}.json`);
  try { await writeGithubStateAtomic(file, `${JSON.stringify(record, null, 2)}\n`, { exclusive: true, onStaged }); }
  catch (error) {
    if (classifyImportError(error, ["EEXIST"]) === "recoverable-skip") throw new GithubImportRecoveryError("github_import_plan_drift", `Transaction ${record.transactionId} already has a recorded plan. Retry to replay that plan; no new plan was written.`);
    throw new GithubImportRecoveryError("github_import_plan_write_failed", `Transaction ${record.transactionId} original plan could not be published durably. Retain any original plan and retry the import; no SDK mutation started.`);
  }
}

/** A read-time relocation refusal belongs only to the selected plan object, never its persisted payload. */
const recoveryMoveRefusals = new WeakMap<GithubImportPlanRecord, { error: unknown }>();

/** Read a selected recovery plan and inspect live relocation fields during read-only batch admission. */
export async function readGithubImportPlan(pmRoot: string, transactionId: string): Promise<GithubImportPlanRecord | null> {
  const record = await readPersistedGithubImportPlan(pmRoot, transactionId);
  if (record) {
    try {
      const itemIds = validateGithubImportPlan(record);
      const pendingAnnotations = await planPendingGithubAnnotations(pmRoot, record.entries, itemIds);
      await preflightGithubImportFileMoves(await readGithubWorkspace(pmRoot), record.mutations,
        replayFileMoveSideData(record, itemIds, pendingAnnotations));
    } catch (error) {
      // Surface the refusal through the batch validator after the caller validates this plan's scope.
      recoveryMoveRefusals.set(record, { error });
    }
  }
  return record;
}

/** Decode the durable plan without inspecting live relocation fields for unselected targets. */
async function readPersistedGithubImportPlan(pmRoot: string, transactionId: string): Promise<GithubImportPlanRecord | null> {
  if (!/^[a-zA-Z0-9._-]+$/.test(transactionId)) return null;
  const file = path.join(importPlanDir(sdkResolvePmRoot(process.cwd(), pmRoot)), `${transactionId}.json`);
  try {
    const record: unknown = JSON.parse(await fs.promises.readFile(file, "utf8"));
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("Invalid plan document");
    validateGithubImportPlan(record as GithubImportPlanRecord);
    if ((record as GithubImportPlanRecord).transactionId !== transactionId) throw new Error("Mismatched recovery identity");
    return record as GithubImportPlanRecord;
  } catch (error) {
    const classification = classifyImportError(error, ["ENOENT"]);
    if (classification === "recoverable-skip") return null;
    if (classification === "fatal-propagate" || error instanceof GithubImportRecoveryError) throwImportError(error);
    throw new GithubImportRecoveryError("github_import_plan_corrupt", `Transaction ${transactionId} original plan is corrupt or unreadable. Restore its original plan from a verified copy or reconcile its SDK journal before retrying; retain tracker history and do not start a new import.`);
  }
}

/** Remove a persisted plan once its journal reached a durable terminal state. */
async function removeGithubImportPlan(pmRoot: string, transactionId: string): Promise<void> {
  await fs.promises.rm(path.join(importPlanDir(pmRoot), `${transactionId}.json`), { force: true });
  await syncGithubStatePath(importPlanDir(pmRoot), true);
}

/** Since 2026.12.9 the SDK checks these controls even for a read-only replay. */
const githubImportControls = { createCompensation: "delete", createConflict: "adopt" } as const;

type GithubImportPlanConflict = "reserved" | "mismatch";
type GithubImportRecoverySource = Pick<GithubImportPlanRecord, "transactionId" | "entries" | "mutations"> & { pmRoot: string };

/** Identify native conflicts that require retaining the producer's original plan. */
function githubImportPlanConflict(code: string | undefined): GithubImportPlanConflict | undefined {
  if (code === "item_identity_reserved" || code === "transaction_create_reserved") return "reserved";
  if (code === "transaction_plan_mismatch") return "mismatch";
}

/** Name the transaction consistently in the commit and replay preview diagnostics. */
function githubImportTransactionLabel(transactionId: string, updateOnly?: boolean): string {
  return `${updateOnly ? "Refresh" : "Atomic GitHub import"} transaction ${transactionId}`;
}

/** Translate a native plan conflict using only recovery evidence in the source tracker. */
async function githubImportPlanDrift(conflict: GithubImportPlanConflict, source: GithubImportRecoverySource, label: string): Promise<GithubImportRecoveryError> {
  if (conflict === "mismatch") {
    return new GithubImportRecoveryError("github_import_plan_drift", `${label} has recorded mutations and an SDK journal that no longer match. Keep both files, restore the one that changed, then retry. This retry applied nothing; writes from the earlier attempt may remain.`);
  }
  const commands = await githubImportRestoreCommands(source);
  const correction = commands.length
    ? `Run the following commands, then retry this same transaction with its recorded plan:\n${commands.join("\n")}`
    : "Review the retained history and reconcile the reserved identity before retrying its recorded plan.";
  return new GithubImportRecoveryError("github_import_plan_drift", `${label} cannot recreate an original target because its history reserves the identity. ${correction}`);
}

/** Finalize source metadata and commit one github-import transaction through the SDK. */
async function commitGithubImportTransactionUnchecked(config: {
  pmRoot: string;
  repo: string;
  entries: readonly PreparedGithubImport[];
  mutations: readonly GithubImportMutation[];
  finalization?: GithubImportPlanRecord["finalization"];
  resolutionHeads?: GithubImportPlanRecord["resolutionHeads"];
  closureHeads?: GithubImportPlanRecord["closureHeads"];
  transactionId: string;
  itemIds: Map<number, string>;
  opts: AtomicImportOptions;
  staged?: boolean;
  pendingAnnotations: PendingGithubAnnotations;
  privacyRoot: string;
  dependencyReads?: Pick<ImportRunDependencies, "listItemMetadata">;
  commit: CommitItemMutations;
  moves: GithubImportMoveProof;
}): Promise<GithubImportCommitResult> {
  const { pmRoot, entries, mutations, finalization, transactionId, itemIds, opts, commit } = config;
  const ownsFinalization = finalization === "transaction";
  const content = entries.filter(entry => !isImportSideWriteOnly(entry));
  /** Released journals must replay their exact original rows and finalization path. */
  const finalizeLegacy = async (beforeCommit: boolean): Promise<void> => {
    for (const entry of content) {
      const id = itemIds.get(entry.issueNumber)!;
      if (entry.fidelity) {
        const owner = beforeCommit ? githubImportTarget(config.repo, entry, id, false, pmRoot) : githubImportOwnershipTarget(config.repo, entry, id);
        await persistImportFidelity(pmRoot, id, entry.fidelity, Boolean(entry.linkOnly), opts.updateOnly,
          opts.updateOnly ? undefined : entry.assignee, entry.preserveContent, owner);
      }
    }
  };
  const sdkMutations = githubImportSdkMutations(config);
  let committed = false;
  let annotating = false;
  try {
    const result = await commit({
      pmRoot,
      transactionId,
      author: opts.atomicAuthor ?? "pm-github",
      mutations: sdkMutations,
      // This option selects how CREATE steps are compensated. The SDK's
      // commitItemMutations contract independently snapshots and version-
      // restores every UPDATE and CLOSE step (covered by the mixed rollback
      // integration test below this implementation).
      ...githubImportControls,
      onTransition: async context => {
        if (!ownsFinalization && context.transition === "committing") await finalizeLegacy(true);
        await opts.onTransition?.(context);
      },
    });
    committed = true;
    for (const entry of entries) if (entry.fidelity) {
      await readGithubImportOwner(pmRoot, githubImportOwnershipTarget(config.repo, entry, itemIds.get(entry.issueNumber)!));
    }
    if (!ownsFinalization) await finalizeLegacy(false);
    let commentFailures = 0;
    let addedComments = 0;
    annotating = true;
    for (const entry of entries) {
      const id = itemIds.get(entry.issueNumber)!;
      const owner = githubImportOwnershipTarget(config.repo, entry, id);
      const synced = await syncGithubImportEntryAnnotations(pmRoot, entry, owner, config.pendingAnnotations, config.privacyRoot, config.staged);
      commentFailures += synced.failed;
      addedComments += synced.added;
    }
    annotating = false;
    const depLink = opts.linkDeps ? await linkImportedDependencies(config.repo, opts.dependencyIssues ?? entries.map(entry => ({
      number: entry.issueNumber, title: entry.title, body: entry.sourceBody ?? entry.body,
      state: entry.fidelity?.github_state === "closed" ? "closed" : "open", labels: [], assignee: null, milestone: null,
      created_at: entry.fidelity?.github_created_at ?? "", updated_at: entry.fidelity?.github_updated_at ?? "", html_url: entry.fidelity?.github_url ?? "",
    })), pmRoot, config.dependencyReads, config.moves, {
      gated: opts.gate === true, sourceBound: opts.requireFreshSource === true, phase: config.staged ? "staged" : "live",
    }) : undefined;
    // A recovered journal may include work applied by the interrupted process
    // as well as steps resumed now. The SDK intentionally returns the durable
    // final results, not a per-invocation delta, so create/update counts cannot
    // be reconstructed truthfully. Report the recovered batch separately.
    const recovered = Boolean(result?.recovered);
    const referenceLinks = importReferenceLinks(entries);
    return {
      transactionId,
      recovered,
      ...(entries.some(entry => entry.syncAnnotations) ? { commentWriteFailures: commentFailures, annotationIssueNumbers: entries.filter(entry => entry.syncAnnotations).map(entry => entry.issueNumber) } : {}),
      ...(addedComments > 0 ? { addedComments } : {}),
      ...(depLink ? { depLink } : {}),
      ...(referenceLinks.length ? { referenceLinks } : {}),
      imported: recovered ? 0 : content.filter((entry) => !entry.match?.id).length,
      updated: recovered ? 0 : content.filter((entry) => Boolean(entry.match?.id)).length,
      ...(recovered ? { recoveredItems: entries.length } : {}),
      ...githubClosureCuration(entries, itemIds),
      itemIds,
    };
  } catch (err: unknown) {
    const classification = classifyImportError(err);
    if (annotating) {
      // The item journal is committed. A normal import can now retry annotations.
      if (!config.staged) {
        await removeGithubImportPlan(pmRoot, transactionId).catch(() => {
          console.error("GitHub import could not durably retire its committed recovery plan. Inspect the tracker before retrying.");
        });
      }
      throwImportError(err, { preview: config.staged });
    }
    const sdkCode = importErrorCode(err);
    const planConflict = githubImportPlanConflict(sdkCode);
    let compensating = false;
    // A committed legacy journal can still need source finalization. Annotation failures
    // are reported separately and never retain a committed item plan for replay.
    // Only known compensation or a failure before journal creation permits cleanup;
    // an unreadable journal cannot establish that recovery has finished.
    if (!committed && !planConflict) {
      const journal = await sdkReadWorkspaceTransaction(pmRoot, transactionId).catch(() => null);
      compensating = journal?.status === "compensating";
      if (journal?.status === "committed") committed = true;
      else if (journal === undefined || journal?.status === "compensated" || journal?.status === "abandoned") {
        await removeGithubImportPlan(pmRoot, transactionId).catch(() => {});
      }
    }
    const msg = errorMessage(err);
    const label = githubImportTransactionLabel(transactionId, opts.updateOnly);
    if (compensating || isSdkCompensationFailure(err)) {
      const recovery = config.staged ? undefined
        : `${label}: compensation was incomplete. The tracker may contain partially applied state; retry to resume transaction ${transactionId}, then inspect its durable journal if recovery still fails.`;
      throwImportError(err, { preview: config.staged, recovery });
    }
    if (classification === "fatal-propagate" ||
        ["github_import_owner_conflict", "github_identity_conflict"].includes(sdkCode ?? "")) {
      throwImportError(err, { preview: config.staged });
    }
    if (planConflict) throw await githubImportPlanDrift(planConflict, config, label);
    if (committed) throw new CommandError(`${label} has a committed journal but source side data could not be finalized. Retry transaction ${transactionId}; nothing may be pushed. Underlying error: ${msg}`, EXIT_CODE.GENERIC_FAILURE, err);
    if (err instanceof Error && err.name === "WorkspaceTransactionInterruptedError") {
      throw new CommandError(
        `${label} was interrupted. Its durable journal is resumable; retry to continue transaction ${transactionId}. Underlying error: ${msg}`,
        EXIT_CODE.GENERIC_FAILURE, err,
      );
    }
    throw new CommandError(
      `${label} failed after the SDK completed its normal compensation path; no new partial committed state is expected. Underlying error: ${msg}`,
      EXIT_CODE.GENERIC_FAILURE, err,
    );
  }
}

type ClosureHistoryEntry = Awaited<ReturnType<typeof sdkReadHistorySnapshot>>["entries"][number];

/** Hash one immutable history entry, including the empty history of a new target. */
function hashClosureHistoryHead(head?: ClosureHistoryEntry): string {
  return crypto.createHash("sha256").update(JSON.stringify([head])).digest("hex");
}

/** Index the immutable step attribution and author once per SDK attempt. */
async function readGithubImportJournalOwnership(pmRoot: string, transactionId: string) {
  return githubImportJournalOwnership(await readSdkJournal(pmRoot, transactionId));
}

/** Match immutable history to the journal's exact actor and steps. */
function githubImportJournalOwnership(journal: WorkspaceTransactionJournal) {
  const { transactionId } = journal;
  const steps = new Map<string, string>(journal.stepIds.flatMap(step => journalStepItemIds([step]).map(id =>
    [`bulk-item-transaction ${transactionId} ${step}`, id] as const)));
  /** SDK 2026.11.22 writes compensation attribution in the message. */
  return (id: string, entry: ClosureHistoryEntry, phase: "apply" | "compensate") =>
    entry.author === journal.author && [entry.context?.item_transaction_step, entry.message?.split(" | ", 1)[0]]
      .some(marker => typeof marker === "string" && marker.endsWith(` ${phase}`) &&
        steps.get(marker.slice(0, -phase.length - 1)) === id);
}

type GithubImportJournalOwnership = Awaited<ReturnType<typeof readGithubImportJournalOwnership>>;

/** Keep completed journals and use a new key when their writes have been reset. */
async function githubImportTransactionAfterReset(transactionId: string, workspace: Awaited<ReturnType<typeof readGithubWorkspace>>,
  entries: readonly PreparedGithubImport[], mutations: readonly GithubImportMutation[], itemIds: ReadonlyMap<number, string>): Promise<string> {
  const { pmRoot, settings, types, statuses } = workspace;
  for (;;) {
    const journal = await sdkReadWorkspaceTransaction(pmRoot, transactionId);
    if (journal?.status !== "committed" || !isDeepStrictEqual(ownValue(journal.recoveryData as Record<string, unknown> | undefined, "mutations"),
      JSON.parse(JSON.stringify(mutations)))) return transactionId;
    const owns = githubImportJournalOwnership(journal);
    const typeNames = new Map(Object.entries(types.alias_to_type));
    let reset = false;
    for (const entry of entries) {
      if (entry.annotationOnly) continue;
      const id = itemIds.get(entry.issueNumber)!;
      const located = await sdkLocateItem(pmRoot, id, settings.id_prefix, settings.item_format, types.type_to_folder);
      if (located && !entry.referenceOnly) {
        const { document } = await sdkReadLocatedItem(located, { schema: settings.schema });
        const match = { ...document.metadata, body: document.body };
        if (importEntryUnchanged({ ...entry, match }, typeNames, statuses)) continue;
      }
      const { entries: history } = await sdkReadHistorySnapshot(sdkGetHistoryPath(pmRoot, id), id);
      if (history.some(event => owns(id, event, "apply"))) continue;
      reset = true;
      break;
    }
    if (!reset) return transactionId;
    transactionId = deriveAtomicTransactionId("", [], [], [transactionId, "tracker-reset"]);
  }
}

/** Find the original live document and classify writes by their journal attribution. */
async function readGithubImportHistory(pmRoot: string, id: string, journalOwns: GithubImportJournalOwnership) {
  const { entries } = await sdkReadHistorySnapshot(sdkGetHistoryPath(pmRoot, id), id);
  const first = entries[0];
  const birth = first?.op === "create" && journalOwns(id, first, "apply") ? first : undefined;
  /** A compensated create leaves a tombstone for the original live document. */
  const isBirthDeletion = (entry: ClosureHistoryEntry | undefined) => birth !== undefined &&
    entry?.op === "delete" && journalOwns(id, entry, "compensate") && entry.before_hash === birth.after_hash;
  return { entries, birth, isBirthDeletion,
    /** Exclude documented SDK writes from the external closure generation. */
    owns: (entry: ClosureHistoryEntry) => journalOwns(id, entry, entry.op === "restore" || entry.op === "delete" ? "compensate" : "apply") };
}

/** Render the exact restore command for each still-compensated create in the recorded batch. */
async function githubImportRestoreCommands(config: GithubImportRecoverySource): Promise<string[]> {
  const prior = new Set(config.entries.map(entry => entry.match?.id));
  const commands: string[] = [];
  // Without a readable journal no create can be attributed to this transaction, and the caller's general advice applies.
  const journalOwns = await readGithubImportJournalOwnership(config.pmRoot, config.transactionId).catch(() => undefined);
  if (!journalOwns) return commands;
  for (const { id } of config.mutations.filter(row => row.op === "create" && !prior.has(row.id))) {
    const { entries, birth, isBirthDeletion } = await readGithubImportHistory(config.pmRoot, id, journalOwns);
    if (birth && isBirthDeletion(entries.at(-1))) {
      commands.push(renderPmCommand([...repairScopeArgs(githubInvocationPath()), "restore", id, birth.ts]));
    }
  }
  return commands;
}

/** Identify the latest external history entry before the transaction's closure write. */
async function closureHistoryHead(pmRoot: string, id: string, journalOwns?: GithubImportJournalOwnership, plannedAbsent = false): Promise<string> {
  if (!journalOwns) {
    const { entries } = await sdkReadHistorySnapshot(sdkGetHistoryPath(pmRoot, id), id);
    return hashClosureHistoryHead(entries.at(-1));
  }
  const { entries, birth, isBirthDeletion, owns } = await readGithubImportHistory(pmRoot, id, journalOwns);
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const exactRecovery = plannedAbsent && entry.op === "restore" &&
      isBirthDeletion(entries[index - 1]) && entry.after_hash === birth?.after_hash;
    if (!exactRecovery && !owns(entry)) return hashClosureHistoryHead(entry);
  }
  return hashClosureHistoryHead();
}

/** Associate a locked read's history head with that exact item snapshot. */
const importSnapshots = new WeakMap<PmItem, { head: string; hash: string }>();

/** Refuse a closure write when its original item generation is no longer current. */
function closureEvidenceChanged(id: string) {
  return createPmCliExpectedError(`GitHub closure evidence changed for ${id}. The plan conflicts with its current native dates or recorded history. Fetch the issue and build a fresh import plan.`,
    { exitCode: EXIT_CODE.GENERIC_FAILURE, context: { code: "github_import_closure_changed" } });
}

/** Take the item and its history head under the same lock used by SDK item mutations. */
async function captureGithubImportMatch(id: string, workspace: Awaited<ReturnType<typeof readGithubWorkspace>>): Promise<PmItem> {
  const { pmRoot, settings, types } = workspace;
  const located = await locateItem(pmRoot, id, settings.id_prefix, settings.item_format, types.type_to_folder);
  if (!located) throw closureEvidenceChanged(id);
  const lease = await acquireLockLease(pmRoot, located.id, settings.locks.ttl_seconds, "pm-github",
    false, settings.governance.force_required_for_stale_lock, settings.locks.wait_ms);
  try {
    return await lease.fence(async () => {
      const { document } = await readLocatedItem(located, { schema: settings.schema });
      const match = { ...document.metadata, body: document.body };
      importSnapshots.set(match, { head: await closureHistoryHead(pmRoot, located.id), hash: sdkHashDocument(document) });
      return match;
    });
  } finally {
    await lease.release();
  }
}

/** Recheck the closure snapshot and history generation inside the native item lock. */
function withClosureEvidenceFence<T>(config: Parameters<typeof commitGithubImportTransactionUnchecked>[0], run: () => Promise<T>): Promise<T> {
  const heads = config.closureHeads ?? config.resolutionHeads;
  // Released plans can carry exact finalize rows without any closure baseline.
  // Replay their original SDK mutations under the normal ownership guard.
  if (!heads || Object.keys(heads).length === 0) return run();
  const matches = new Map(config.entries.map(entry => [entry.match?.id, entry.match]));
  let journalOwnership: ReturnType<typeof readGithubImportJournalOwnership> | undefined;
  const sourceGuard = AsyncResource.bind(runActiveBeforeMutationHooks);
  const onRead = AsyncResource.bind(runActiveOnReadHooks), onWrite = AsyncResource.bind(runActiveOnWriteHooks), onIndex = AsyncResource.bind(runActiveOnIndexHooks);
  const registrations = getActiveExtensionRegistrations();
  return runWithActiveExtensions({ path: config.pmRoot, noExtensions: true }, async () => {
    setActiveExtensionRegistrations(registrations);
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [],
      onRead: [{ name: "pm-github-closure-fence", layer: "project", run: async context => { await onRead(context); } }],
      onWrite: [{ name: "pm-github-closure-fence", layer: "project", run: async context => { await onWrite(context); } }],
      onIndex: [{ name: "pm-github-closure-fence", layer: "project", run: async context => { await onIndex(context); } }],
      beforeMutation: [{ name: "pm-github-closure-fence", layer: "project", run: async context => {
        const before = context.before?.metadata;
        const id = before?.id;
        if (context.operation === "import" && id && Object.hasOwn(heads, id)) {
          const match = matches.get(id);
          // A native reopen in this transaction can retire resolution before finalize.
          // The history head distinguishes that write from an external evidence change.
          const sameClosure = ownValue(match, "github_state") === ownValue(before, "github_state") &&
            normalizeImportValue("github_closed_at", ownValue(match, "github_closed_at")) ===
            normalizeImportValue("github_closed_at", ownValue(before, "github_closed_at"));
          if (!sameClosure) throw closureEvidenceChanged(id);
          journalOwnership ??= readGithubImportJournalOwnership(config.pmRoot, config.transactionId);
          if (heads[id] !== await closureHistoryHead(config.pmRoot, id, await journalOwnership, !match)) {
            throw closureEvidenceChanged(id);
          }
        }
        // Older SDKs supply the mutation document but have no actor field.
        const { author } = { author: "unknown", ...(context as { actor?: { author: string } }).actor };
        const input = { ...context, author };
        await sourceGuard(input);
      } }],
    });
    return run();
  });
}

/** Fields that establish a GitHub closure, its native lifecycle or its resolution. */
const githubClosureFields = new Set(["status", "resolution", "closed_at", "completed_at", "close_reason", "release",
  "github_state", "github_state_reason", "github_closed_at", "github_close_reason", "github_release"]);

/** Identify closure-writing rows, retaining the original scope for older journals. */
function closureEvidenceTargets(mutations: readonly GithubImportMutation[], legacy = false): string[] {
  return mutations.flatMap(row => {
    if (row.op !== "finalize") return [];
    const touchesClosure = legacy ? row.unset?.includes("resolution")
      : Object.hasOwn(row.set ?? {}, "tags") || Object.keys({ ...row.set }).some(field => githubClosureFields.has(field)) ||
        row.unset?.some(field => githubClosureFields.has(field));
    return touchesClosure ? [row.id] : [];
  });
}

/** Refuse competing export owners before writing, under the lease that publishes bindings. */
async function withCurrentImportBindings<T>(root: string, repo: string, targets: readonly GithubOwnedTarget[], write: () => Promise<T>): Promise<T> {
  const planned = new Map(targets.map(target => [target.number, target.id]));
  return withGithubOwnershipLock(root, async () => {
    const competing = readExportBindings(root, repo).filter(binding => planned.has(binding.number) && planned.get(binding.number) !== binding.id);
    if (competing.length) {
      const peers = await readGithubOwnershipSnapshot(root, [repo]);
      for (const binding of competing) {
        if (peers.byId.has(binding.id)) {
          const key = `${binding.repo}#${binding.number}`;
          throw new GithubImportOwnershipError(planned.get(binding.number)!, key, [`${key} claimed by ${binding.id}`]);
        }
      }
    }
    return write();
  });
}

/** Bind every recorded target to its source owner before replay and during each locked SDK write. */
async function commitGithubImportTransaction(config: Parameters<typeof commitGithubImportTransactionUnchecked>[0]): Promise<GithubImportCommitResult> {
  let compensation: GithubImportMoveCompensation | undefined;
  const targets = config.entries.map(entry => {
    const id = config.itemIds.get(entry.issueNumber)!;
    const target = githubImportTarget(config.repo, entry, id, !config.opts.updateOnly && !entry.match?.id, config.pmRoot);
    return guardGithubImportFileMove(config.pmRoot, target, config.moves, () => compensation);
  });
  const commitOwnedImport = () => commitGithubImportTransactionUnchecked({ ...config,
    opts: { ...config.opts, onTransition: async context => {
      compensation = undefined;
      await config.opts.onTransition?.(context);
      if (context.transition === "step_compensating") {
        compensation = await readGithubImportMoveCompensation(config, String(context.stepId));
      }
    } },
    commit: input => withReservedIdRepair(targets, () => withGithubImportOwners(config.pmRoot, targets,
      () => withCurrentImportBindings(config.pmRoot, config.repo, targets,
        () => withClosureEvidenceFence(config, () => config.commit(input))))),
  });
  try { return await (config.staged ? commitOwnedImport() : withGithubMutationGuards(config.pmRoot, commitOwnedImport)); }
  catch (error: unknown) {
    if (classifyImportError(error, ["github_import_owner_conflict", "github_identity_conflict"]) === "recoverable-skip") {
      const missing = await fs.promises.lstat(path.join(sdkJournalDir(config.pmRoot), `${config.transactionId}.json`))
        .then(() => false, failure => classifyImportError(failure, ["ENOENT"]) === "recoverable-skip");
      if (missing) await removeGithubImportPlan(config.pmRoot, config.transactionId);
    }
    throw error;
  }
}

/** Describe the durable ownership that must exist once the original item mutation has finished. */
function githubImportOwnershipTarget(repo: string, entry: PreparedGithubImport, id: string): GithubOwnedTarget {
  return { id, repo, number: entry.issueNumber, mirrorContent: !entry.linkOnly && !entry.preserveContent };
}

/** Carry a verified first-link decision without letting it override an existing GitHub owner. */
export function githubImportTarget(repo: string, entry: PreparedGithubImport, id: string, allowCreate = false, pmRoot?: string): GithubOwnedTarget {
  return { ...githubImportOwnershipTarget(repo, entry, id), allowCreate, preserveContent: entry.preserveContent,
    ...(entry.localReferences?.length ? { verifyPeers: guardLocalIssueReferences(repo, entry.localReferences) } : {}),
    ...(entry.match?.id === id && entry.identity?.via && entry.identity.via !== "new" && githubOwnedIdentityKeys(entry.match).length === 0 ? {
      initialLink: (item: PmItem, peers: GithubOwnershipIndex) => {
        if (entry.identity?.via === "export-binding") {
          return item.id === id && pmRoot !== undefined && readExportBinding(pmRoot, repo, id)?.number === entry.issueNumber;
        }
        if (entry.identity?.via === "delivery-reference") {
          const decision = deliveryReferenceAdoption(peers, `${repo.toLowerCase()}#${entry.issueNumber}`, entry.identity.delivery_adoption === true);
          return decision?.allowed === true && decision.item.id === item.id;
        }
        return matchImportedIssue([item], {
          number: entry.issueNumber, html_url: entry.fidelity!.github_url, body: entry.sourceBody ?? entry.body,
        } as GhIssue, undefined, entry.identity?.via === "citation").item?.id === id;
      },
    } : {}),
  };
}

/** Keep the matched mirror facts replay uses without copying its previous document into a new plan. */
function recoveryEntry(entry: PreparedGithubImport): PreparedGithubImport {
  if (!entry.match || entry.linkOnly || entry.preserveContent) return entry;
  // Retain the original normalized claim in a form understood by released readers.
  // The write guard still checks the live item and its creation provenance.
  const [owner] = githubOwnedIdentityKeys(entry.match);
  return { ...entry, match: { id: entry.match.id, type: entry.match.type, closed_at: entry.match.closed_at,
    github_state: entry.match.github_state, github_closed_at: entry.match.github_closed_at,
    ...(owner ? { external_ref: `gh:${owner}` } : {}) } };
}

/** Build the same ordered rows for dry-run file projection and native commit. */
function buildGithubAtomicRows(
  repo: string,
  entries: readonly PreparedGithubImport[],
  workspace: Awaited<ReturnType<typeof readGithubWorkspace>>,
  idPrefix: string,
  normalizeItemId: NormalizeItemId,
  updateOnly = false,
) {
  const mutations: GithubImportMutation[] = [];
  const itemIds = new Map<number, string>();
  // The transaction journal fingerprints the ordered step plan. Canonicalize
  // by the stable GitHub issue number so a retry whose API page/order changed
  // supplies the exact same plan as well as the same transaction id.
  const types = new Map(Object.entries(workspace.types.alias_to_type));
  for (const entry of [...entries].sort((a, b) => a.issueNumber - b.issueNumber)) {
    if (isImportSideWriteOnly(entry) && entry.match?.id) {
      itemIds.set(entry.issueNumber, entry.match.id);
      continue;
    }
    const labels = sdkOwnsFinalization && closedMirrorLabelFields(entry, types, workspace.statuses, updateOnly ? "refresh" : "atomic");
    if (labels) {
      const id = entry.match!.id!;
      itemIds.set(entry.issueNumber, id);
      mutations.push({ op: "finalize", id, set: labels, unset: [] });
      continue;
    }
    const planned = buildAtomicImportMutations(repo, entry, idPrefix, normalizeItemId, updateOnly, workspace.statuses,
      workspace.settings.governance.create_mode_default);
    itemIds.set(entry.issueNumber, planned.itemId);
    mutations.push(...planned.mutations);
    if (sdkOwnsFinalization && entry.fidelity) {
      const row = buildGithubFinalizeMutation(entry, planned.itemId, workspace.statuses, Boolean(updateOnly));
      if (Object.keys(row.set).length || row.unset.length) mutations.push(row);
    }
  }
  mutations.push(...importReferenceMutations(entries));
  return { mutations, itemIds };
}

/** Commit a complete issue-import batch under one crash-resumable transaction. */
export async function importGithubAtomic(
  pmRoot: string,
  repo: string,
  entries: readonly PreparedGithubImport[],
  opts: AtomicImportOptions = {},
): Promise<GithubImportCommitResult> {
  return runGithubAtomicImport(pmRoot, repo, entries, opts);
}

/** Apply or resume the transaction, reusing a pending-annotation plan when called by the importer. */
async function runGithubAtomicImport(pmRoot: string, repo: string, entries: readonly PreparedGithubImport[],
  opts: AtomicImportOptions, pendingAnnotations?: PendingGithubAnnotations): Promise<GithubImportCommitResult> {
  pmRoot = sdkResolvePmRoot(process.cwd(), pmRoot);
  const selectedIds = opts.updateOnly ? new Set(entries.map(entry => {
    if (!entry.match?.id) throw new CommandError("Refresh refuses an unlinked target. Build a plan of existing GitHub mirrors.");
    return entry.match.id;
  })) : undefined;
  const pending = await resumePendingGithubImport(pmRoot, repo, opts, opts.requireFreshSource ? refuseSnapshotRecovery : undefined, selectedIds);
  if (pending && !opts.updateOnly) return pending;
  // The retained plan wins for its own targets. Do not feed stale prepared
  // entries for those items back into the SDK, or drop unrelated fresh work.
  // Reaching this point with a pending replay requires validated update-only IDs.
  const recoveredIds = new Set(pending?.itemIds.values());
  const fresh = pending ? entries.filter(entry => !recoveredIds.has(entry.match!.id!)) : entries;
  if (pending && !fresh.length) return pending;
  const applyFresh = async () => {
    if (pending) {
      // Another refresh can commit a newer source observation while recovery
      // runs. Read again under the same lease used by import commits.
      const current = (await readGithubOwnershipSnapshot(pmRoot, [repo])).byId;
      for (const entry of fresh) {
        const observed = current.get(entry.match!.id!)?.github_updated_at;
        const proposed = entry.fidelity?.github_updated_at;
        if (typeof observed === "string" && proposed && Date.parse(observed) > Date.parse(proposed)) {
          throw new GithubImportRecoveryError("github_import_source_drift", `Replayed transaction ${pending.transactionId}, but GitHub issue #${entry.issueNumber} has newer source evidence on the tracker. Fetch current GitHub state before applying fresh updates.`);
        }
      }
    }
    const { plan, config } = await prepareGithubTransaction(pmRoot, repo, fresh, opts, pmRoot, pendingAnnotations);
    if (opts.requireGitGate) await assertGithubImportGitGate(await readGithubWorkspace(pmRoot), githubImportBodyReplacements(plan.mutations));
    await persistGithubImportPlan(pmRoot, plan, opts.onPlanStaged);
    const result = await commitGithubImportTransaction(config);
    await removeGithubImportPlan(pmRoot, plan.transactionId);
    failClosedOnPlanDivergence(opts.gate === true, 0, 0, result.commentWriteFailures ?? 0);
    if (!pending) return result;
    return {
      ...result, recovery: pending,
      recovered: result.recovered || pending.recovered,
      ...(pending.recoveredItems !== undefined ? { recoveredItems: pending.recoveredItems } : {}),
      itemIds: new Map([...pending.itemIds, ...result.itemIds]),
      referenceLinks: [...pending.referenceLinks ?? [], ...result.referenceLinks ?? []],
    };
  };
  return withGithubOwnershipLock(pmRoot, applyFresh);
}

/** Run the same ordered SDK transaction on a disposable tracker using the source privacy allowlist. @internal */
export async function previewGithubTransaction(root: string, repo: string, entries: readonly PreparedGithubImport[], opts: AtomicImportOptions,
  sourceRoot: string, dependencyReads?: Pick<ImportRunDependencies, "listItemMetadata">, pendingAnnotations?: PendingGithubAnnotations) {
  const { config } = await prepareGithubTransaction(root, repo, entries, opts, sourceRoot, pendingAnnotations);
  return commitGithubImportTransaction({ ...config, staged: true, dependencyReads });
}

/** Build the complete, ordered SDK transaction before either staging or publication. */
async function prepareGithubTransaction(pmRoot: string, repo: string, entries: readonly PreparedGithubImport[],
  opts: AtomicImportOptions, privacyRoot: string, pendingAnnotations?: PendingGithubAnnotations) {
  const { commitItemMutations: commit, normalizeItemId, readSettings } = await resolveAtomicSdkFunctions(opts);

  const workspace = await readGithubWorkspace(pmRoot);
  let idPrefix = "pm-";
  try {
    const settings = await readSettings(pmRoot);
    if (settings?.id_prefix) idPrefix = String(settings.id_prefix);
  } catch (error) {
    // A missing or unreadable optional setting can use the canonical prefix.
    if (classifyImportError(error, ["ENOENT", "EACCES", "EPERM", "EIO"]) !== "recoverable-skip") throwImportError(error);
  }

  const submittedMatches: PmItem[] = [];
  // The transaction journal fingerprints the ordered step plan. Canonicalize
  // by the stable GitHub issue number so a retry whose API page/order changed
  // supplies the exact same plan as well as the same transaction id.
  const snapshots = [...entries];
  for (const [index, entry] of snapshots.entries()) {
    // Direct SDK callers may supply a match from a list or get. Build their
    // finalize projection from a fresh paired snapshot in that case.
    if (sdkOwnsFinalization && entry.fidelity && entry.match?.id && !isImportSideWriteOnly(entry) && !importSnapshots.has(entry.match)) {
      submittedMatches.push(recoveryEntry(entry).match!);
      snapshots[index] = { ...entry, match: await captureGithubImportMatch(entry.match.id, workspace) };
    }
  }
  const { mutations, itemIds } = buildGithubAtomicRows(repo, snapshots, workspace, idPrefix, normalizeItemId, opts.updateOnly);
  const matches = new Map(snapshots.flatMap(entry => entry.match?.id ? [[entry.match.id, entry.match] as const] : []));
  for (const entry of entries) {
    const id = itemIds.get(entry.issueNumber)!;
    const target = githubImportTarget(repo, entry, id, !opts.updateOnly && !entry.match?.id, pmRoot);
    if (!entry.linkOnly && !entry.preserveContent) {
      try { assertGithubImportOwner({ ...entry.match, id, author: entry.match?.author ?? "pm-github", description: entry.description, tags: importTagValues(entry) }, target); }
      catch (error: unknown) {
        if (!(error instanceof GithubImportOwnershipError)) throw error;
        throw new GithubImportRecoveryError("github_import_plan_ownership_invalid", `Import plan for ${repo.toLowerCase()}#${entry.issueNumber} does not retain import ownership through its content updates. Build it with prepareGithubImport and retain explicit provenance or its proven importer-created ID.`);
      }
    }
  }
  const contextVersions = await importContextVersions(pmRoot, snapshots, workspace.statuses);
  const closureHeads = new Map(closureEvidenceTargets(mutations).map(id => {
    const match = matches.get(id);
    const head = match ? importSnapshots.get(match)!.head : hashClosureHistoryHead();
    contextVersions.push(`closure:${id}:${head}`);
    return [id, head] as const;
  }));
  const transactionId = await githubImportTransactionAfterReset(
    deriveAtomicTransactionId(repo, snapshots, mutations, contextVersions), workspace, snapshots, mutations, itemIds);
  // Save all producer modes, before any SDK mutation, with their original targets.
  if (opts.updateOnly || sdkOwnsFinalization) for (const entry of snapshots) validateGithubImportFidelity(entry, repo, `GitHub transaction ${transactionId}`);
  const payload = { transactionId, repo: repo.toLowerCase(), entries: snapshots.map(recoveryEntry), mutations, updateOnly: Boolean(opts.updateOnly),
    ...(closureHeads.size ? { closureHeads: Object.fromEntries(closureHeads) } : {}),
    ...(sdkOwnsFinalization ? { finalization: "transaction" as const } : {}), ...(opts.linkDeps ? { linkDeps: true, dependencyIssues: opts.dependencyIssues } : {}), itemIds: [...itemIds] };
  const preflight = scanGithubImportPreflight(privacyRoot, snapshots, mutations, { ...payload, submittedMatches });
  if (preflight.verdict !== "pass") throw githubImportPreflightRefusal(preflight);
  const plan = { ...payload, preflight };
  validateGithubImportPlan(plan);
  pendingAnnotations ??= await planPendingGithubAnnotations(pmRoot, snapshots, itemIds);
  const moves = await preflightGithubImportFileMoves(workspace, mutations, {
    ...replayFileMoveSideData(plan, itemIds, pendingAnnotations), dependencySnapshotWarning: opts.dependencySnapshotWarning,
  }, privacyRoot);
  return { plan, config: { pmRoot, repo, entries: snapshots, mutations, finalization: plan.finalization, closureHeads: plan.closureHeads,
    transactionId, itemIds, opts, commit, moves, pendingAnnotations, privacyRoot } };
}

/** Read native codes and the known code-less forms from supported SDK versions. */
function importErrorCode(error: unknown): string | undefined {
  if (error instanceof AmbiguousCitationError) return "ambiguous_citation";
  if (error instanceof PlainImportStepError) return "github_import_step_failed";
  if (isPmCliExpectedError(error)) {
    if (error.context.code) return error.context.code;
    if (error.exitCode === EXIT_CODE.NOT_FOUND && /^Item .+ not found$/.test(error.message)) return "item_not_found";
    if (error.exitCode === EXIT_CODE.USAGE && error.message.startsWith('Invalid type value "')) return "unknown_item_type";
    if (/^GitHub comment \d+ has an invalid source timestamp and was refused\.$/.test(error.message)) return "github_comment_invalid_timestamp";
  }
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  return undefined;
}

/** Recovery is opt-in at each catch and never takes precedence over these refusals. */
const fatalImportCodes = new Set([
  "workflow_policy_audit_failed", "github_import_preflight_failed", "github_import_closure_changed",
  "github_import_source_drift", "item_revision_conflict", "transaction_partial_mutation",
]);

/** Recognize the SDK envelope even when its journal cannot be read. */
function isSdkCompensationFailure(error: unknown): boolean {
  return error instanceof AggregateError && error.message.startsWith("Workspace transaction failed and compensation failed:");
}

/** Classify every member before deciding whether a catch can continue. @internal */
export function classifyImportError(error: unknown, recoverable: readonly string[] = []): "fatal-propagate" | "recoverable-skip" | "unknown" {
  if (error instanceof AggregateError) {
    const members = error.errors.map((member: unknown) => classifyImportError(member, recoverable));
    if (members.includes("fatal-propagate") || isSdkCompensationFailure(error)) return "fatal-propagate";
    return members.length && members.every(kind => kind === "recoverable-skip") ? "recoverable-skip" : "unknown";
  }
  const code = importErrorCode(error);
  if (isGithubMutationGuardRefusal(error) || fatalImportCodes.has(code ?? "")) return "fatal-propagate";
  if (code && recoverable.includes(code)) return "recoverable-skip";
  return code === "workflow_policy_refused" ? "fatal-propagate" : "unknown";
}

/** Select the most severe diagnostic while retaining the complete original error. */
function primaryImportRefusal(error: unknown): unknown {
  if (!(error instanceof AggregateError)) return error;
  const members: unknown[] = error.errors.map(primaryImportRefusal);
  return members.find(member => classifyImportError(member) === "fatal-propagate") ??
    members.find(isPmCliExpectedError) ?? members[0];
}

/** Durable workspace history effects reported in workflow policy receipts. */
export interface ImportPolicySideEffect {
  path: string;
  op: string;
  record_hash?: string;
}

/** Render a refusal without exposing disposable audit receipts or discarding aggregate members. @internal */
export function throwImportError(error: unknown, options: { preview?: boolean; diagnostic?: string; recovery?: string } = {}): never {
  const { preview, diagnostic, recovery } = options;
  if (!diagnostic && !recovery && classifyImportError(error) === "unknown") throw error;
  const refusal = primaryImportRefusal(error);
  if (!isPmCliExpectedError(refusal)) {
    if (!recovery && !diagnostic) throw error;
    const code = importErrorCode(refusal);
    const detail = classifyImportError(refusal) === "fatal-propagate" ? errorMessage(refusal) : undefined;
    const message = [diagnostic, detail, recovery].filter(Boolean).join(" ");
    if (!code) throw new CommandError(message, EXIT_CODE.GENERIC_FAILURE, error);
    throw createPmCliExpectedError(message, { exitCode: EXIT_CODE.GENERIC_FAILURE, context: { code }, cause: error });
  }
  const { code, exitCode, context } = refusal;
  const policyCode = isGithubMutationGuardRefusal(refusal) ? undefined : code;
  let message = refusal.message;
  let evidence = context;
  if (policyCode === "workflow_policy_audit_failed" && preview) {
    message = "Workflow policy refusal could not be recorded during staged validation.";
    evidence = { code };
  } else if (policyCode === "workflow_policy_refused") {
    const violations = (context.policy_violations ?? []).map(({ policy_id, rule, missing_fields }) => ({ policy_id, rule, missing_fields }));
    const count = context.policy_violation_count ?? violations.length;
    const detail = violations.map(row => `${row.policy_id} (${row.rule})`).join(", ");
    const missing = [...new Set(violations.flatMap(row => row.missing_fields))];
    const effects = preview ? [] : (context as typeof context & { side_effects?: ImportPolicySideEffect[] }).side_effects ?? [];
    const omitted = count > violations.length ? ` ${count - violations.length} more policy violation(s) omitted.` : "";
    const audit = effects.length ? " A refusal audit was appended to tracker-relative history/_workspace.jsonl." : "";
    message = `GitHub import refused (workflow_policy_refused): ${detail}.${missing.length ? ` Missing: ${missing.join(", ")}.` : ""}${omitted}${audit}`;
    evidence = { code, policy_violations: violations, policy_violation_count: count, ...(effects.length ? { side_effects: effects } : {}) };
  }
  if (!diagnostic && !recovery && error === refusal && evidence === context) throw error;
  const reported = createPmCliExpectedError([diagnostic, message, recovery].filter(Boolean).join(" "), { exitCode, context: evidence, cause: error });
  if (isGithubMutationGuardRefusal(refusal)) rememberGithubMutationGuardRefusal(reported);
  throw reported;
}

/** Preserve SDK policy evidence when a live citation update is refused. @internal */
export async function applyGithubImportReferences(pmRoot: string, repo: string, mirrors: readonly IssueMirror[], planned: readonly LocalIssueReference[]) {
  try {
    return await applyLocalIssueReferences(pmRoot, repo, mirrors, planned);
  } catch (error) {
    throwImportError(error);
  }
}

/** Validate every source-finalization input against its effective native lifecycle before writes. */
export function validateGithubImportFidelity(entry: PreparedGithubImport, repo: string, context: string, items?: readonly PmItem[]): void {
  // Finalization reads source metadata outside the SDK mutation preview.
  // Validate its entire projection before ANY selected journal can commit.
  const fidelity = entry.fidelity;
  if (fidelity !== undefined) {
    const fields = ["github_url", "github_number", "github_state", "github_state_reason", "github_created_at",
      "github_updated_at", "github_closed_at", "github_close_reason", "github_release"];
    if (!fidelity || typeof fidelity !== "object" || Array.isArray(fidelity) ||
      Object.keys(fidelity).some(field => !fields.includes(field)) ||
      typeof fidelity.github_url !== "string" ||
      parseGithubIssueUrl(fidelity.github_url)?.key !== `${repo.toLowerCase()}#${entry.issueNumber}` ||
      fidelity.github_number !== entry.issueNumber ||
      !["open", "closed"].includes(fidelity.github_state) ||
      typeof fidelity.github_created_at !== "string" || typeof fidelity.github_updated_at !== "string" ||
      [fidelity.github_closed_at, fidelity.github_close_reason, fidelity.github_release, fidelity.github_state_reason]
        .some(value => value !== null && typeof value !== "string")) {
      throw new CommandError(`${context}: its persisted fidelity is invalid.`);
    }
    try {
      // Older plans use an empty string for an absent closure.
      validateImportLifetime({ number: entry.issueNumber, created_at: fidelity.github_created_at,
        updated_at: fidelity.github_updated_at, closed_at: fidelity.github_closed_at || null });
    } catch (error) {
      throw new CommandError(`${context}: ${errorMessage(error)} For recovery, restore the verified original plan before replay.`);
    }
    // Missing source closure dates preserve native completion metadata.
    // Check the effective lifecycle from the current read-only snapshot too.
    const current = items?.find(item => item.id === entry.match?.id) ?? entry.match;
    const projected = { ...current, ...importFidelityFields(fidelity, Boolean(entry.linkOnly), entry.preserveContent ? current : undefined) };
    if (projected.closed_at && Date.parse(String(projected.closed_at)) < Date.parse(String(projected.created_at))) {
      throw new CommandError(`${context}: its persisted fidelity conflicts with the native closure date.`);
    }
  }
  if ((entry.linkOnly !== undefined && typeof entry.linkOnly !== "boolean") || (entry.preserveContent !== undefined && typeof entry.preserveContent !== "boolean")) {
    throw new CommandError(`${context}: its persisted ownership is invalid.`);
  }
}

/** Validate a persisted refresh plan without writing or opening an SDK transaction. */
export function validateGithubImportPlan(record: GithubImportPlanRecord, items?: readonly PmItem[]): Map<number, string> {
  if (typeof record?.transactionId !== "string" || !/^[a-zA-Z0-9._-]+$/.test(record.transactionId) ||
    typeof record.repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(record.repo) ||
    !Array.isArray(record.entries) || !record.entries.length || !Array.isArray(record.mutations) || !record.mutations.length ||
    (record.updateOnly !== undefined && typeof record.updateOnly !== "boolean") ||
    (record.finalization !== undefined && record.finalization !== "transaction") ||
    (record.linkDeps !== undefined && typeof record.linkDeps !== "boolean")) {
    throw new CommandError(
      `Refresh cannot replay unfinished GitHub transaction ${typeof record?.transactionId === "string" ? record.transactionId : "<unknown>"}: its persisted plan is invalid.`,
      EXIT_CODE.GENERIC_FAILURE,
    );
  }
  if (record.dependencyIssues !== undefined && (!Array.isArray(record.dependencyIssues) || record.dependencyIssues.some(issue => !Number.isSafeInteger(issue?.number) || issue.number < 1 || (issue.body !== null && typeof issue.body !== "string")))) throw new GithubImportRecoveryError("github_import_plan_drift", `Transaction ${record.transactionId} has invalid original dependency inputs. Restore its recorded plan before retrying.`);
  const fullImport = record.updateOnly === false;
  const itemIds = new Map<number, string>();
  if (fullImport) {
    if (!Array.isArray(record.itemIds) || record.itemIds.length !== record.entries.length || record.itemIds.some(pair => !Array.isArray(pair) || pair.length !== 2 || !Number.isSafeInteger(pair[0]) || typeof pair[1] !== "string" || !pair[1])) throw new GithubImportRecoveryError("github_import_plan_drift", `Transaction ${record.transactionId} has invalid original targets. Restore its recorded plan before retrying.`);
    for (const [number, id] of record.itemIds) itemIds.set(number, id);
    if (itemIds.size !== record.entries.length || new Set(itemIds.values()).size !== itemIds.size) throw new GithubImportRecoveryError("github_import_plan_drift", `Transaction ${record.transactionId} has duplicate original targets. Restore its recorded plan before retrying.`);
  }
  for (const entry of record.entries) {
    if (typeof entry?.issueNumber !== "number" || (fullImport ? !itemIds.has(entry.issueNumber) || Boolean(entry.match?.id && entry.match.id !== itemIds.get(entry.issueNumber)) : typeof entry?.match?.id !== "string")) {
      throw new CommandError(
        `Refresh cannot replay unfinished GitHub transaction ${record.transactionId}: its persisted plan has an unlinked target.`,
        EXIT_CODE.GENERIC_FAILURE,
      );
    }
    validateGithubImportFidelity(entry, record.repo, `Refresh cannot replay unfinished GitHub transaction ${record.transactionId}`, items);
    if (!fullImport) itemIds.set(entry.issueNumber, entry.match!.id!);
  }
  const invalidReferencePlan = () => new GithubImportRecoveryError("github_import_plan_drift",
    `Transaction ${record.transactionId} has invalid original citation mutations. Restore its recorded plan before retrying.`);
  const pairs = new Set<string>();
  for (const entry of record.entries) {
    const refs = entry.localReferences;
    if (entry.annotationOnly !== undefined && (entry.annotationOnly !== true || !fullImport || !entry.match?.id ||
        !entry.syncAnnotations || !Array.isArray(entry.comments) || !entry.comments.length || refs || entry.referenceOnly ||
        record.mutations.some(row => row?.id === entry.match!.id))) {
      throw new GithubImportRecoveryError("github_import_plan_drift", `Transaction ${record.transactionId} has an invalid annotation-only target.`);
    }
    if (entry.referenceOnly !== undefined && (entry.referenceOnly !== true || !entry.match?.id || !refs?.length)) throw invalidReferencePlan();
    if (refs === undefined) continue;
    if (!Array.isArray(refs) || !refs.length || !canLinkImportReferences(entry)) throw invalidReferencePlan();
    for (const edge of refs) {
      if (edge?.kind !== "related" || edge.issue !== entry.issueNumber || edge.item !== itemIds.get(entry.issueNumber) ||
          typeof edge.local_item !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(edge.local_item) || edge.local_item === edge.item) throw invalidReferencePlan();
      const pair = JSON.stringify([edge.item, edge.local_item].sort());
      if (pairs.has(pair)) throw invalidReferencePlan();
      pairs.add(pair);
    }
  }
  const referenceRows = importReferenceMutations(record.entries);
  if (referenceRows.length && JSON.stringify(record.mutations.slice(-referenceRows.length)) !== JSON.stringify(referenceRows)) throw invalidReferencePlan();
  const allowedOps = new Set(fullImport ? ["create", "update", "close"] : ["update"]);
  if (record.finalization === "transaction") allowedOps.add("finalize");
  if (record.mutations.some(mutation => !allowedOps.has(mutation?.op) || ![...itemIds.values()].includes(mutation.id))) {
    throw new CommandError(`Refresh cannot replay unfinished GitHub transaction ${record.transactionId}: its persisted mutation targets are invalid.`);
  }
  const heads = record.closureHeads ?? record.resolutionHeads;
  // An unrelated legacy record without a usable target cannot authorize replay.
  if (heads !== undefined && [...itemIds.values()].some(Boolean)) {
    const targets = closureEvidenceTargets(record.mutations, record.closureHeads === undefined);
    if (targets.length !== Object.keys(heads).length ||
      targets.some(id => !/^[a-f0-9]{64}$/.test(String(ownValue(heads, id))))) {
      throw new GithubImportRecoveryError("github_import_plan_drift", `Transaction ${record.transactionId} has invalid closure evidence history heads. Restore its original recorded plan before retrying.`);
    }
  }
  return itemIds;
}

/** Check authoritative item files even when the SDK already considers the import committed. */
async function verifyRecoveredImportOwners(pmRoot: string, repo: string, itemIds: ReadonlyMap<number, string>, entries?: readonly PreparedGithubImport[]): Promise<void> {
  const snapshot = await readGithubOwnershipSnapshot(pmRoot, [repo]);
  const byIssue = new Map(entries?.map(entry => [entry.issueNumber, entry]));
  for (const [number, id] of itemIds) {
    const item = snapshot.byId.get(id);
    if (!item) throw new GithubImportRecoveryError("github_import_owner_conflict", `Recovered target ${id} is missing; no publication is permitted.`);
    const entry = byIssue.get(number);
    assertGithubImportOwner(item, entry ? githubImportOwnershipTarget(repo, entry, id) : { id, repo, number }, snapshot);
  }
}

/** Prove the exact saved SDK rows already committed and require no further tracker writes. */
async function importRecoveryIsComplete(pmRoot: string, record: GithubImportPlanRecord): Promise<boolean> {
  if (record.finalization !== "transaction" || record.linkDeps || record.entries.some(entry => entry.syncAnnotations)) return false;
  const journal = await sdkReadWorkspaceTransaction(pmRoot, record.transactionId);
  if (journal?.status !== "committed" || journal.transactionId !== record.transactionId) return false;
  const mutations = githubImportSdkMutations(record);
  // Accept exactly the released shapes. A partial control set, another
  // namespace or extra fields cannot authorize skipping the Git write gate.
  const legacy = { kind: "item-mutations-v1", createCompensation: githubImportControls.createCompensation, mutations };
  if (!isDeepStrictEqual(journal.recoveryData, legacy)) {
    const idPrefix = sdkNormalizeItemId("", (await sdkReadSettings(pmRoot)).id_prefix);
    if (!isDeepStrictEqual(journal.recoveryData, { ...legacy, ...githubImportControls, idPrefix })) return false;
  }
  try {
    const preview = await sdkPreviewItemMutations({ pmRoot, transactionId: record.transactionId, author: "pm-github", mutations, ...githubImportControls });
    return preview.state === "replayed_committed_plan";
  } catch {
    throw new GithubImportRecoveryError("github_import_plan_drift",
      `Transaction ${record.transactionId} does not have a valid committed SDK journal for its original rows. Keep the journal and recovery plan for inspection.`);
  }
}

/**
 * Resume one interrupted github-import journal by replaying its persisted
 * original plan. The plan — never a re-derivation from current item state —
 * supplies the exact ordered mutations and the transaction id, because a
 * partial apply changes both the derived step set and the history context the
 * id is fingerprinted from. When the recorded plan cannot be trusted, the
 * caller fails closed instead of leaving the journal silently unfinished.
 */
export async function resumeGithubImport(
  pmRoot: string,
  record: GithubImportPlanRecord,
  opts: AtomicImportOptions = {},
  stagedSourceRoot?: string,
): Promise<GithubImportCommitResult> {
  pmRoot = sdkResolvePmRoot(process.cwd(), pmRoot);
  const itemIds = validateGithubImportPlan(record);
  assertGithubImportReplayPlanPrivacy(stagedSourceRoot ?? pmRoot, record);
  if (opts.requireGitGate) {
    if (await importRecoveryIsComplete(pmRoot, record)) {
      // Retire only the operational receipt. Running the SDK writer again could
      // recreate a journal if it was concurrently collected after the proof.
      await verifyRecoveredImportOwners(pmRoot, record.repo, itemIds, record.entries);
      await removeGithubImportPlan(pmRoot, record.transactionId);
      return { transactionId: record.transactionId, recovered: true, recoveredItems: record.entries.length,
        imported: 0, updated: 0, itemIds, referenceLinks: importReferenceLinks(record.entries), ...githubClosureCuration(record.entries, itemIds) };
    }
    await assertGithubImportReplayGitGate(pmRoot, record);
  }
  const { commitItemMutations: commit } = await resolveAtomicSdkFunctions(opts);
  const pendingAnnotations = await planPendingGithubAnnotations(pmRoot, record.entries, itemIds);
  const moves = await preflightGithubImportFileMoves(await readGithubWorkspace(pmRoot), record.mutations,
    replayFileMoveSideData(record, itemIds, pendingAnnotations), stagedSourceRoot);
  const result = await commitGithubImportTransaction({
    pmRoot, repo: record.repo, entries: record.entries, mutations: record.mutations, finalization: record.finalization,
    resolutionHeads: record.resolutionHeads, closureHeads: record.closureHeads,
    transactionId: record.transactionId, itemIds, opts: { ...opts, updateOnly: record.updateOnly !== false, linkDeps: record.linkDeps, dependencyIssues: record.dependencyIssues },
    staged: stagedSourceRoot !== undefined, commit, moves, pendingAnnotations, privacyRoot: stagedSourceRoot ?? pmRoot,
  });
  await removeGithubImportPlan(pmRoot, record.transactionId);
  failClosedOnPlanDivergence(opts.gate === true, 0, 0, result.commentWriteFailures ?? 0);
  return result;
}

/** Typed recovery refusal when the original durable plan cannot be safely replayed. */
export class GithubImportRecoveryError extends CommandError {
  /** Machine-readable conflict category for recovery and upstream ownership guards. */
  readonly code: string;
  /** Retain the recovery category and its concrete correction instruction. */
  constructor(code: string, message: string) { super(message); this.code = code; }
}

/** Require explicit recovery before a fresh source snapshot can authorize writes. */
function refuseSnapshotRecovery(): never {
  throw new GithubImportRecoveryError("github_import_plan_pending", "Finish the pending GitHub import with its original options, then take a new source snapshot. The snapshot-bound run did not write anything.");
}

/** Replay one original repository batch before any current input can replace its steps or finalizer. */
async function resumePendingGithubImport(pmRoot: string, repo: string, opts: AtomicImportOptions = {}, beforeReplay?: (record: GithubImportPlanRecord) => Promise<void>,
  selectedIds?: ReadonlySet<string>, previewOnly = false): Promise<GithubImportCommitResult | undefined> {
  const pending = await listUnfinishedGithubImports(pmRoot);
  const names = await fs.promises.readdir(importPlanDir(pmRoot)).catch((error: NodeJS.ErrnoException) => {
    if (classifyImportError(error, ["ENOENT"]) === "recoverable-skip") return [];
    throw error;
  });
  const ids = new Set([...pending.map(journal => journal.transactionId), ...names.filter(name => name.endsWith(".json")).map(name => name.slice(0, -5))]);
  const records: GithubImportPlanRecord[] = [];
  for (const id of ids) {
    const journal = pending.find(journal => journal.transactionId === id);
    if (selectedIds && journal?.itemIds.length && journal.itemIds.every(itemId => !selectedIds.has(itemId))) continue;
    const record = await readPersistedGithubImportPlan(pmRoot, id);
    if (!record || record.transactionId !== id || typeof record.repo !== "string") throw new GithubImportRecoveryError("github_import_plan_missing", `Transaction ${id} has no readable original plan. Restore its original plan or reconcile its journal before retrying; no new import may start.`);
    if (record.repo.toLowerCase() !== repo.toLowerCase()) continue;
    const originalTargets = validateGithubImportPlan(record);
    if (selectedIds && [...originalTargets.values()].every(itemId => !selectedIds.has(itemId))) continue;
    if (selectedIds && record.entries.some(entry => !entry.match?.id)) {
      throw new GithubImportRecoveryError("github_import_pending_creates", `Transaction ${id} includes creates. Resume the original import before refreshing its targets.`);
    }
    if (selectedIds && [...originalTargets.values()].some(itemId => !selectedIds.has(itemId))) {
      throw new GithubImportRecoveryError("github_import_outside_refresh_scope", `Transaction ${id} includes rows outside the refresh selection. Resume its original plan or select all its linked targets.`);
    }
    records.push(record);
  }
  if (!records.length) return undefined;
  if (records.length !== 1) throw new GithubImportRecoveryError("github_import_plan_drift", "Multiple original import plans require recovery. Resume each recorded transaction explicitly before starting another import.");
  const record = records[0]!;
  if (!selectedIds && (await sdkReadWorkspaceTransaction(pmRoot, record.transactionId))?.status === "committed") {
    const reset = () => discardResetGithubImportPlan(pmRoot, record, previewOnly);
    if (await (previewOnly ? reset() : withGithubOwnershipLock(pmRoot, reset))) return undefined;
  }
  await beforeReplay?.(record);
  return resumeGithubImport(pmRoot, record, opts);
}

/** Let a new source read replace a stale plan while retaining its completed journal. */
async function discardResetGithubImportPlan(pmRoot: string, record: GithubImportPlanRecord, previewOnly: boolean): Promise<boolean> {
  const nextId = await githubImportTransactionAfterReset(record.transactionId, await readGithubWorkspace(pmRoot),
    record.entries, record.mutations, validateGithubImportPlan(record));
  if (nextId === record.transactionId) return false;
  assertGithubImportReplayPlanPrivacy(pmRoot, record);
  if (!previewOnly) await removeGithubImportPlan(pmRoot, record.transactionId);
  return true;
}

// ---------------------------------------------------------------------------
// Shared import core (used by both the legacy command and the importer)
// ---------------------------------------------------------------------------

/** Build the REST list URL, leaving milestone titles for client-side filtering. */
export function buildIssuesUrl(repo: string, opts: ImportOptions): string {
  const pageSize = opts.limit === undefined ? 100 : Math.min(100, opts.limit + 1);
  let url = `${githubApiBase()}/repos/${repo}/issues?state=${opts.state}&per_page=${pageSize}`;
  if (opts.limit !== undefined) url += "&sort=updated&direction=desc";
  if (opts.labels) url += `&labels=${encodeURIComponent(opts.labels)}`;
  if (opts.since) url += `&since=${encodeURIComponent(opts.since)}`;
  if (opts.assignee) url += `&assignee=${encodeURIComponent(opts.assignee)}`;
  return url;
}

/**
 * Page through GitHub's issues REST endpoint, following the Link header, applying
 * the import filters, and returning the issue list. Limited runs stop after
 * retaining the cap plus one matching issue so callers can report truncation.
 *
 * @internal Exported only so the HTTP-boundary tests can drive the real client.
 * `stripInternal` keeps it out of the published `.d.ts`, so this is NOT a public API
 * commitment and must not be relied on from outside this package.
 */
export async function fetchAllIssues(repo: string, opts: ImportOptions, token?: string): Promise<GhIssue[]> {
  const issues: GhIssue[] = [];
  let nextUrl: string | undefined = buildIssuesUrl(repo, opts);
  while (nextUrl) {
    const { body, linkHeader } = await fetchJSON(nextUrl, token);
    let page: unknown;
    try {
      page = JSON.parse(body);
    } catch {
      throw new Error("Invalid JSON response from GitHub.");
    }
    if (!Array.isArray(page)) {
      throw new Error("Unexpected GitHub API response (expected an array of issues).");
    }
    const fetched = page as GhIssue[];
    issues.push(...(opts.limit === undefined ? fetched : applyClientFilters(fetched, opts)));
    // One extra eligible issue proves truncation without draining the repo.
    if (opts.limit !== undefined && issues.length > opts.limit) return issues.slice(0, opts.limit + 1);
    nextUrl = parseNextLink(linkHeader);
  }
  return issues;
}

/** Parse, deduplicate, and validate selected issue references before any fetch. */
export function parseIssueNumbers(repo: string, input: string): number[] {
  const numbers = new Set<number>();
  for (const reference of input.split(",")) {
    const match = /^(?:([^/#\s]+\/[^/#\s]+)#|#)?([1-9]\d*)$/.exec(reference.trim());
    if (!match || !Number.isSafeInteger(Number(match[2]))) {
      throw new CommandError("--issue must contain positive issue numbers, #N, or owner/repo#N references.", EXIT_CODE.USAGE);
    }
    if (match[1] && match[1].toLowerCase() !== repo.toLowerCase()) {
      throw new CommandError(`--issue reference ${reference.trim()} conflicts with repository ${repo}.`, EXIT_CODE.USAGE);
    }
    numbers.add(Number(match[2]));
  }
  return [...numbers];
}

/** Fetch selected REST endpoints and report unavailable members to a snapshot-bound caller. */
async function fetchSelectedIssues(repo: string, numbers: readonly number[], opts: ImportOptions, token?: string): Promise<{ issues: GhIssue[]; missingIssues: number[] }> {
  const issues: GhIssue[] = [];
  const missingIssues: number[] = [];
  for (const number of numbers) {
    let body: string;
    try {
      ({ body } = await fetchJSON(`${githubApiBase()}/repos/${repo}/issues/${number}`, token));
    } catch (err: unknown) {
      if (classifyImportError(err, ["github_api_http_404"]) !== "recoverable-skip" || !isGithubHttpRefusal(err)) throwImportError(err);
      if (opts.expectSource !== undefined) return { issues, missingIssues: [number] };
      if (!opts.dryRun) throw createPmCliExpectedError(`GitHub issue ${repo}#${number} was not found (HTTP 404); no issues were imported. ${err.message}`, { exitCode: EXIT_CODE.NOT_FOUND, context: err.context });
      missingIssues.push(number);
      console.error(`[dry-run] Missing issue: ${repo}#${number} (HTTP 404).`);
      continue;
    }
    const issue = JSON.parse(body) as GhIssue;
    if (issue.number !== number) throw new Error(`Unexpected GitHub issue response for ${repo}#${number}.`);
    if (issue.pull_request && !opts.includePrs) {
      if (opts.expectSource !== undefined) return { issues, missingIssues: [number] };
      throw new Error(`${repo}#${number} is a pull request; use --include-prs to import it. No issues were imported.`);
    }
    issues.push(issue);
  }
  return { issues, missingIssues };
}

/**
 * Fetch all review comments for a single issue or PR, paging through the Link header.
 *
 * @internal Exported only so the HTTP-boundary tests can drive the real client.
 * `stripInternal` keeps it out of the published `.d.ts`, so this is NOT a public API
 * commitment and must not be relied on from outside this package.
 */
export async function fetchComments(issue: GhIssue, repo: string, token?: string): Promise<GhComment[]> {
  if (!issue.comments || issue.comments <= 0) return [];
  const comments: GhComment[] = [];
  let nextUrl: string | undefined =
    issue.comments_url ||
    `${githubApiBase()}/repos/${repo}/issues/${issue.number}/comments?per_page=100`;
  while (nextUrl) {
    const { body, linkHeader } = await fetchJSON(nextUrl, token);
    let page: unknown;
    try {
      page = JSON.parse(body);
    } catch {
      throw createPmCliExpectedError("GitHub comments response is not valid JSON.", {
        exitCode: EXIT_CODE.GENERIC_FAILURE, context: { code: "github_comments_invalid_response" },
      });
    }
    if (!Array.isArray(page)) throw createPmCliExpectedError("GitHub comments response must be an array.", {
      exitCode: EXIT_CODE.GENERIC_FAILURE, context: { code: "github_comments_invalid_response" },
    });
    comments.push(...(page as GhComment[]));
    nextUrl = parseNextLink(linkHeader);
  }
  return comments;
}

/** Render the source body with an optional section of embedded issue comments. */
export function composeBody(issue: GhIssue, comments: GhComment[]): string {
  let body = issue.body || "";
  if (comments.length > 0) {
    const rendered = comments
      .map((c) => {
        const who = c.user?.login ?? "unknown";
        const when = c.created_at ? ` (${c.created_at})` : "";
        return `> **@${who}**${when}\n>\n${(c.body || "").split("\n").map((l) => `> ${l}`).join("\n")}`;
      })
      .join("\n\n");
    body = `${body}\n\n---\n\n### GitHub comments (${comments.length})\n\n${rendered}`.trim();
  }
  return body;
}

// ---------------------------------------------------------------------------
// Cross-process comment-sync lock (serializes marker dedupe, pm-github-503u)
// ---------------------------------------------------------------------------
//
// The native comment sync below does a read-markers-then-append sequence that
// spans several pm CLI mutations. Each individual mutation is locked by the pm
// CLI, but the check-then-act as a whole is not atomic across two concurrent
// `pm github import` processes on the same workspace: both can observe a
// GitHub comment id as absent and append it twice. The helper here closes that
// race with a lockfile in the workspace's own locks/ dir, following the pm
// CLI's locking convention (see core/lock/lock.js in pm-cli):
//
//   - location  <pm data dir>/locks/pm-github.comment-sync.<itemId>.lock — the
//     same locks/ dir the pm CLI itself uses (gitignored runtime state), with
//     a payload shape identical to the CLI's so `pm gc` can sweep our stale
//     locks by their embedded ttl_seconds. The "pm-github.comment-sync."
//     prefix keeps our namespace disjoint from the CLI's per-item mutation
//     locks (<itemId>.lock): we hold our lock ACROSS several CLI mutations, so
//     sharing a name would make the very mutations we wrap conflict with it.
//   - acquire   atomic link publishes the fully flushed payload with exclusive-create semantics.
//   - stale     a lock is broken (with a stderr warning) only when its owner
//     is provably gone: the recorded owner PID is dead, or it equals our own
//     PID (we know we don't hold it, so the PID was recycled). A lock with a
//     LIVE owner is never age-broken — a slow-but-alive holder keeps its lock
//     no matter how long it runs (a >TTL holder would otherwise lose the lock
//     mid-append and the race would reopen). The TTL applies when the payload
//     has no usable owner PID. Age comes from the creation timestamp or mtime.
//   - release   token-checked: each acquisition embeds a unique token in the
//     payload and release() unlinks the file only while it still carries that
//     token, so a holder whose lock was stale-broken (or swept by `pm gc`)
//     can never unlink a successor's lock.
//   - breaking  stale locks are removed under a breaker election (an O_EXCL
//     `<lock>.break` sidecar): only the single election winner may unlink,
//     and it re-verifies staleness under that mutex first — two concurrent
//     breakers can therefore never double-break, and a breaker can never
//     unlink a fresh lock that replaced the stale one it inspected.
//   - contend   a live, fresh lock is waited out with jittered backoff up to a
//     budget (default 30s). On timeout the caller reports "contended" and the
//     comment sync for that item is SKIPPED (never run unlocked) — a wedged
//     concurrent import can then cost a comment sync, recoverable by
//     re-running import, but can never produce a duplicate comment. When the
//     lock mechanism itself is unavailable (read-only fs etc.) the caller
//     reports "degraded" and proceeds unlocked with a warning, matching the
//     pre-lock best-effort behavior.

/** Default age for reclaiming a comment lock whose payload has no usable owner PID. */
export const IMPORT_LOCK_TTL_MS_DEFAULT = 5 * 60_000;
/** Default total budget a caller waits to acquire a contended comment-sync lock before giving up and skipping that item's sync. */
export const IMPORT_LOCK_WAIT_MS_DEFAULT = 30_000;

/**
 * Payload JSON written into a comment-sync lock file.
 *
 * Mirrors the pm CLI's own lock payload so the CLI's `pm gc` lock sweep (which
 * reads `ttl_seconds`) treats these locks exactly like its own.
 */
export interface ImportLockPayload {
  /** Lock identity (the lock file's basename without `.lock`). */
  id: string;
  /** OS process id of the holder, used to detect a dead owner. */
  pid: number;
  /** Human-readable holder label (always `pm-github`). */
  owner: string;
  /** Unique per acquisition; release() only unlinks a file carrying it. */
  token: string;
  /** ISO timestamp recorded at acquisition, the staleness age base. */
  created_at: string;
  /** Lock lifetime in seconds, read by `pm gc` to sweep abandoned locks. */
  ttl_seconds: number;
}

/** Handle on one item's comment-sync lock. The holder releases it in a `finally`
 * block; a crash that skips the release leaves the lock to expire by its TTL. */
export interface ImportLock {
  /** Absolute path of the held lock file (diagnostics/tests). */
  path: string;
  /** Release the lock. Best-effort, idempotent, never throws. */
  release(): void;
}

/** Outcome of taking one item's import lock. A contended lock makes the caller
 * skip that item's comment sync rather than wait longer; a degraded acquisition
 * means the lock mechanism itself failed and the caller proceeds unlocked. */
export type ImportLockAcquisition =
  | { status: "acquired"; lock: ImportLock }
  | { status: "contended" }
  | { status: "degraded" };

/**
 * Absolute lock file path for one item's comment-sync critical section.
 *
 * The item id is sanitized defensively: pm ids are already filename-safe, but
 * the lock path must never become a directory-traversal vector if that ever
 * changes.
 *
 * @param pmRoot - Workspace root or pm data dir.
 * @param itemId - The pm item id to serialize.
 * @returns Absolute path under the data dir's `locks/` directory.
 */
export function importCommentSyncLockPath(pmRoot: string, itemId: string): string {
  const safe = itemId.replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(resolvePmDataDir(pmRoot), "locks", `pm-github.comment-sync.${safe}.lock`);
}

/**
 * Read and parse a lock file's payload.
 *
 * Returns `undefined` when the file is absent or holds non-JSON / non-object
 * content (e.g. caught mid-write then abandoned), so the caller treats an
 * unreadable lock as owner-less rather than crashing.
 *
 * @param lockPath - Absolute lock file path.
 * @returns The parsed payload, or `undefined`.
 */
function readImportLockPayload(lockPath: string): ImportLockPayload | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as ImportLockPayload;
  } catch {
    return undefined;
  }
}

/**
 * Whether the process holding a lock is still running.
 *
 * Signals the PID with signal 0 (no effect); `EPERM` means the process exists
 * but belongs to another user (still alive), while `ESRCH` means it is gone.
 * Non-positive PIDs are treated as not-alive. The sole production caller already
 * rejects non-numeric PIDs before calling, so this function does not re-check the type.
 *
 * @internal Exported so the lock tests can drive the PID boundary directly.
 * `stripInternal` keeps it out of the published declarations.
 * @param pid - The recorded owner PID. Callers pass a positive integer; non-positive
 * values are rejected here so a direct call cannot signal the process group.
 * @returns True when the PID names a live process.
 */
export function isLockOwnerAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    // EPERM means the process exists but belongs to another user — still alive.
    // ESRCH means no such process — the lock owner is gone.
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

// A held lock is stale only when its owner is provably gone: the recorded
// owner PID is dead (crash without release), or it equals our own PID (we
// know we do not hold this lock, so the PID must have been recycled). A lock
// with a LIVE recorded owner is never age-broken — breaking a slow-but-alive
// holder mid-critical-section would reopen the duplicate-marker race this
// lock exists to close. Only when there is no usable owner PID (payload
// missing or unparseable — e.g. caught mid-write, then abandoned) does the
// TTL apply, with age taken from the payload's created_at falling back to
// the file mtime. (PID reuse can make a dead lock look alive and thus block
// until the wait budget — conservative; it can never break a live one.)
// Lock paths currently held by THIS process (any async task). Distinguishes a
// same-pid payload that is legitimately ours (in-process contention → wait)
// from a leftover written by a dead process whose PID we inherited (→ break).
const heldImportLocks = new Set<string>();
// A complete lease can become visible before its publisher finishes directory fsync.
const publishingImportLockTokens = new Set<string>();

/**
 * Decide whether a held lock is stale and why.
 *
 * Returns a human-readable reason when the lock should be broken, or
 * `undefined` when it is still legitimately held. A lock is stale only when its
 * owner is provably gone: the recorded PID is dead, or it equals our own PID on
 * a path this process does not hold (a recycled PID). A LIVE owner is never
 * age-broken. A payload with no usable owner PID falls back to the TTL, aged
 * from `created_at` or the file mtime.
 *
 * @param lockPath - Absolute lock file path (also tracked in {@link heldImportLocks}).
 * @param payload - Parsed lock payload, or `undefined` when unreadable.
 * @param mtimeMs - File mtime, the age fallback base.
 * @param ttlMs - Maximum age before an owner-less lock is considered stale.
 * @returns The staleness reason, or `undefined` when the lock is live.
 */
function importLockStaleReason(
  lockPath: string,
  payload: ImportLockPayload | undefined,
  mtimeMs: number,
  ttlMs: number,
): string | undefined {
  const pid = payload?.pid;
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
    if (pid === process.pid) {
      // Our own PID: either another async task in THIS process holds it (the
      // in-process race the caller serializes too — contend, don't break), or
      // we provably don't hold it and the PID was recycled by a dead owner.
      return heldImportLocks.has(lockPath) || (typeof payload?.token === "string" && publishingImportLockTokens.has(payload.token))
        ? undefined
        : `owner pid ${pid} is this process but the lock is not held in-process (pid recycled, lock abandoned)`;
    }
    return isLockOwnerAlive(pid) ? undefined : `owner pid ${pid} is dead`;
  }
  const createdMs = payload ? Date.parse(payload.created_at) : Number.NaN;
  const ageBase = Number.isFinite(createdMs) ? createdMs : mtimeMs;
  if (!Number.isFinite(ageBase) || Date.now() - ageBase > ttlMs) {
    return `no usable owner pid and older than TTL ${Math.round(ttlMs / 1000)}s`;
  }
  return undefined;
}

const IMPORT_LOCK_INITIAL_BACKOFF_MS = 25;
const IMPORT_LOCK_MAX_BACKOFF_MS = 200;
const IMPORT_LOCK_MAX_STALE_BREAKS = 3;
/**
 * Staleness TTL for a breaker election sidecar, in ms.
 *
 * A breaker's critical section is a handful of syscalls (re-stat, re-read,
 * unlink), so a crashed breaker's sidecar goes stale in seconds, not minutes;
 * this short window lets a contender clear and re-run a dead election.
 */
export const IMPORT_LOCK_BREAKER_TTL_MS = 10_000;

/**
 * Break a stale lock under a breaker election.
 *
 * Two contenders may both judge the same file stale; without mutual exclusion
 * the slower unlink would remove a fresh, live lock the winner had just
 * re-created — the exact double-acquire this module exists to prevent. The
 * election is an O_EXCL sidecar (`<lock>.break`): only its single winner may
 * unlink, and it re-verifies staleness under that mutex first, so a lock that
 * became live since the caller's check survives.
 *
 * @param lockPath - Absolute path of the lock judged stale.
 * @param ttlMs - Staleness TTL handed to {@link importLockStaleReason} on re-check.
 * @param reason - Human-readable staleness reason, surfaced in the break warning.
 * @returns True when the stale lock was removed (retry acquire now); false when the election was lost or the lock is live again.
 */
async function breakStaleImportLock(lockPath: string, ttlMs: number, reason: string): Promise<boolean> {
  const breakerPath = `${lockPath}.break`;
  try {
    await writeGithubStateAtomic(breakerPath, "", { exclusive: true });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      // Another breaker is active. If IT crashed mid-break, its sidecar is
      // old — clear it and let the next iteration re-run the election.
      try {
        if (Date.now() - fs.statSync(breakerPath).mtimeMs > IMPORT_LOCK_BREAKER_TTL_MS) {
          fs.unlinkSync(breakerPath);
        }
      } catch {
        // Sidecar vanished (election finished) — retry normally.
      }
    }
    return false;
  }
  try {
    // Re-verify under the mutex: the lock we judged stale may have been
    // broken and re-acquired by a live owner since we looked at it.
    let payload: ImportLockPayload | undefined;
    let mtimeMs = Number.NaN;
    try {
      mtimeMs = fs.statSync(lockPath).mtimeMs;
      payload = readImportLockPayload(lockPath);
    } catch {
      return true; // already gone — acquire can proceed immediately
    }
    if (!importLockStaleReason(lockPath, payload, mtimeMs, ttlMs)) return false;
    console.error(`pm-github: breaking stale comment-sync lock ${lockPath} (${reason})`);
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Already gone.
    }
    return true;
  } finally {
    try {
      fs.unlinkSync(breakerPath);
    } catch {
      // Best-effort: an aged-out sidecar may have been cleared by a peer.
    }
  }
}

/**
 * Acquire the cross-process comment-sync lock for one item.
 *
 * Never throws: every failure mode maps to one of the three acquisition
 * statuses (`acquired`, `contended`, `degraded`) so the caller decides how to
 * degrade. `ttlMs`/`waitMs` are injectable so the wait and staleness windows
 * can be exercised without real timing in tests.
 *
 * @param pmRoot - Workspace root or pm data dir passed to {@link resolvePmDataDir}.
 * @param itemId - The pm item whose comment critical section is serialized.
 * @param opts - Optional TTL/wait overrides and observation of the candidate before publication.
 * @returns The acquisition outcome.
 */
export async function acquireImportLock(
  pmRoot: string,
  itemId: string,
  opts: { ttlMs?: number; waitMs?: number; onStaged?: GithubStateWriteOptions["onStaged"] } = {},
): Promise<ImportLockAcquisition> {
  const ttlMs = opts.ttlMs ?? IMPORT_LOCK_TTL_MS_DEFAULT;
  const waitMs = opts.waitMs ?? IMPORT_LOCK_WAIT_MS_DEFAULT;
  let lockPath: string;
  try {
    lockPath = importCommentSyncLockPath(pmRoot, itemId);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch (err: unknown) {
    const msg = errorMessage(err);
    console.error(`pm-github: comment-sync lock unavailable (${msg}) — proceeding without cross-process serialization`);
    return { status: "degraded" };
  }
  const payload: ImportLockPayload = {
    id: path.basename(lockPath, ".lock"),
    pid: process.pid,
    owner: "pm-github",
    token: crypto.randomUUID(),
    created_at: new Date().toISOString(),
    ttl_seconds: Math.ceil(ttlMs / 1000),
  };
  const startedAt = Date.now();
  let backoffMs = IMPORT_LOCK_INITIAL_BACKOFF_MS;
  let staleBreaks = 0;
  for (;;) {
    try {
      publishingImportLockTokens.add(payload.token);
      await writeGithubStateAtomic(lockPath, `${JSON.stringify(payload, null, 2)}\n`, { exclusive: true, onStaged: opts.onStaged });
      heldImportLocks.add(lockPath);
      let released = false;
      return {
        status: "acquired",
        lock: {
          path: lockPath,
          release() {
            if (released) return;
            released = true;
            heldImportLocks.delete(lockPath);
            try {
              // Token check: only unlink the file while it is still OUR lock.
              // If it was stale-broken or gc-swept and re-acquired, the path
              // now holds the successor's lock — leave it alone.
              const current = readImportLockPayload(lockPath);
              if (current?.token !== payload.token) return;
              fs.unlinkSync(lockPath);
            } catch {
              // Best-effort: already gone (stale-broken by someone else, gc).
            }
          },
        },
      };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        const msg = errorMessage(err);
        console.error(`pm-github: comment-sync lock failed (${msg}) — proceeding without cross-process serialization`);
        return { status: "degraded" };
      }
      // The lock exists for exclusive publication but cannot be stat'd (it vanished, or
      // it is a broken symlink). Retry, but honor the wait budget: a persistent
      // stat failure must not busy-spin the process until an external killer.
      let existing: ImportLockPayload | undefined;
      let mtimeMs = Number.NaN;
      try {
        mtimeMs = fs.statSync(lockPath).mtimeMs;
        existing = readImportLockPayload(lockPath);
      } catch {
        const vanishedForMs = Date.now() - startedAt;
        if (vanishedForMs >= waitMs) return { status: "contended" };
        await sleep(Math.min(backoffMs, Math.max(1, waitMs - vanishedForMs)));
        continue;
      }
      const staleReason = importLockStaleReason(lockPath, existing, mtimeMs, ttlMs);
      if (staleReason && staleBreaks < IMPORT_LOCK_MAX_STALE_BREAKS) {
        staleBreaks++;
        if (await breakStaleImportLock(lockPath, ttlMs, staleReason)) continue;
        // Lost the breaker election or the lock turned out live on re-check —
        // fall through to the normal wait/backoff below.
      }
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= waitMs) return { status: "contended" };
      // Jittered backoff, mirroring the pm CLI's lock wait (0.5x–1.5x jitter).
      const jittered = Math.max(1, Math.round(backoffMs * (0.5 + Math.random())));
      await sleep(Math.min(jittered, waitMs - elapsedMs));
      backoffMs = Math.min(backoffMs * 2, IMPORT_LOCK_MAX_BACKOFF_MS);
    } finally { publishingImportLockTokens.delete(payload.token); }
  }
}

// ---------------------------------------------------------------------------
// Native comment sync (GitHub issue comments → pm comments collection)
// ---------------------------------------------------------------------------
//
// `--comments-mode annotations|both` mirrors a GitHub issue's conversation into
// the pm item's native comments collection, so
// agents get structured, queryable comments instead of body-embedded text.
//
// Re-sync is idempotent: every stored comment carries a stable marker embedding
// the GitHub comment id (`<!-- pm-github:comment:N -->`). On re-import the
// already-synced ids are read back and skipped, so re-running import never
// duplicates a comment.

/**
 * Matches the hidden HTML-comment marker carrying a synced GitHub comment id.
 *
 * HTML comments are invisible in rendered markdown but survive `pm comments`
 * storage verbatim, so the id embedded in the marker is the stable dedupe key.
 */
export const COMMENT_MARKER_REGEX = /<!--\s*pm-github:comment:(\d+)\s*-->\s*$/;

/**
 * Build the text for one native pm comment from a GitHub comment.
 *
 * Appends the marker so a later re-sync can de-duplicate on the GitHub comment
 * id (see {@link COMMENT_MARKER_REGEX}).
 *
 * @param comment - The GitHub comment to render.
 * @returns The comment text with the trailing id marker.
 */
export function buildCommentText(comment: GhComment): string {
  const body = (comment.body || "").trim() || "(empty comment)";
  return `${body}\n\n<!-- pm-github:comment:${comment.id} -->`;
}

/**
 * Collect the GitHub comment ids already synced into an item's native comments.
 *
 * Scans each stored comment's text for the stable marker. Returns the set of
 * synced ids (empty when none match, e.g. for hand-written pm comments).
 *
 * @param stored - The item's existing native comments (each may carry marker text).
 * @returns The set of already-synced GitHub comment ids.
 */
export function extractSyncedCommentIds(stored: { text?: string }[]): Set<number> {
  const ids = new Set<number>();
  for (const entry of stored) {
    if (!entry?.text) continue;
    const m = COMMENT_MARKER_REGEX.exec(entry.text);
    if (m) ids.add(Number(m[1]));
  }
  return ids;
}

// Parse the newly-created item id out of `pm create --json` stdout, which is a
// FLAT envelope — `{ "id": "pm-xxxx", "status": "open", "changed_field_count": N }`
// — with no `item` wrapper.
//
// This function previously read `parsed.item.id`, a shape the CLI has never
// emitted (mutations return a flat receipt; only queries like `pm read`/`pm list`
// wrap, see upstream pm-cli#888). Because it returns undefined rather than
// throwing, the effect was invisible: every closed-issue import was left open and
// every comment sync was skipped, while unit tests that fed the fabricated
// `{item:{id}}` shape kept passing.
//
// No `item` fallback is kept. A fallback for a shape the host has never emitted
// is dead code that cannot be exercised by any real CLI, and a test asserting it
// would re-create the original failure mode: a parser and a test agreeing with
// each other rather than with the CLI. The regression test instead parses the
// output of a REAL `pm create --json` run, so the envelope cannot drift unnoticed.
//
// Returns undefined when the output genuinely cannot be parsed, so callers fall
// back to a safe skip-with-warning instead of crashing the whole import.
/**
 * Extract the newly-created item id from `pm create --json` stdout.
 *
 * The CLI emits a FLAT envelope (`{ "id": "pm-xxxx", … }`) with no `item`
 * wrapper, so this reads `parsed.id` directly. Returns `undefined` when the
 * output genuinely cannot be parsed, so callers skip-with-warning instead of
 * crashing the whole import.
 *
 * @param stdout - Raw `pm create --json` output.
 * @returns The created item id, or `undefined`.
 */
export function parseCreatedItemId(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout);
    const id = parsed?.id;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

// Sync GitHub issue comments into a pm item's native comments collection via
// the SDK annotation store. Idempotent: comments already present (matched
// by their GitHub comment id marker) are skipped, so re-running import never
// duplicates. Each GitHub comment becomes one pm comment authored by the
// GitHub login. Failures are logged and never abort the import.
//
// Concurrency (pm-github-503u, limitation lifted): the read-markers-then-append
// critical section is serialized across processes by a per-item lockfile (see
// acquireImportLock above), so two concurrent `pm github import` runs against
// the same workspace can no longer both observe a comment id as absent and
// append it twice. The lock is per ITEM, not per import run: unrelated issues
// in concurrent imports still sync in parallel, and only the one item whose
// comments are actively being synced is serialized — the smallest scope that
// closes the race. A dead owner permits immediate reclamation. The TTL
// applies when the payload has no usable owner PID. Reclamation emits a warning.
// If a live concurrent import holds the lock
// past the wait budget, this item's comment sync is skipped with a warning
// (never run unlocked, so a wedged peer can cost a sync — recoverable on the
// next import — but never cause a duplicate); if the lock mechanism itself is
// unavailable the sync proceeds unlocked as before, also with a warning.
/**
 * Sync GitHub issue comments into a pm item's native comments collection.
 *
 * Idempotent: comments already present (matched by their marker id) are skipped,
 * so re-running import never duplicates. Each GitHub comment becomes one pm
 * comment with its GitHub author and creation time. The failed count covers unwritten
 * comments after contention, read errors or refused adds (see {@link acquireImportLock}).
 * A staged workflow refusal retains its native policy detail. Gated callers reject
 * incomplete writes. Ungated callers log failures and continue.
 *
 * @param itemId - The pm item to append comments to.
 * @param comments - The GitHub comments to sync.
 * @param pmRoot - Workspace root or pm data dir.
 * @param issueNumber - The source issue number (for log prefixes).
 * @returns How many comments were added, skipped as duplicates, and not written.
 */
export async function syncGithubCommentsToAnnotations(
  itemId: string,
  comments: readonly GhComment[],
  pmRoot: string,
  issueNumber: number,
  ownership?: GithubOwnedTarget,
  staged = false,
): Promise<{ added: number; skipped: number; failed: number }> {
  if (comments.length === 0) return { added: 0, skipped: 0, failed: 0 };
  if (ownership) return withGithubImportOwners(pmRoot, [ownership], () => syncGithubCommentsToAnnotations(itemId, comments, pmRoot, issueNumber, undefined, staged));
  const acquisition = await acquireImportLock(pmRoot, itemId);
  if (acquisition.status === "contended") {
    console.error(
      `#${issueNumber}: comment sync for ${itemId} skipped — another import holds the ` +
        `comment-sync lock; re-run import to pick up the comments`,
    );
    return { added: 0, skipped: 0, failed: comments.length };
  }
  const release = acquisition.status === "acquired" ? () => acquisition.lock.release() : () => {};
  try {
    let existing: { text?: string }[];
    try {
      existing = await readStoredComments(itemId, pmRoot);
    } catch (err: unknown) {
      if (classifyImportError(err, ["item_not_found", "ENOENT"]) !== "recoverable-skip") throwImportError(err, { preview: staged });
      const msg = errorMessage(err);
      console.error(`#${issueNumber}: could not read existing comments for ${itemId} — ${msg}`);
      return { added: 0, skipped: 0, failed: comments.length };
    }
    const synced = extractSyncedCommentIds(existing);
    let added = 0;
    let skipped = 0;
    let failed = 0;
    for (const c of comments) {
      if (synced.has(c.id)) {
        skipped++;
        continue;
      }
      try {
        const writes = await appendGithubComment(itemId, pmRoot, c, buildCommentText(c));
        synced.add(c.id);
        added += writes;
        skipped += 1 - writes;
      } catch (err: unknown) {
        // An internal ownership collision leaves this comment unwritten and can
        // be retried after ownership is repaired. Project guard denials stay fatal.
        if (classifyImportError(err, ["github_comment_invalid_timestamp", "github_import_owner_conflict",
          "lock_conflict", "lock_lost", "ownership_conflict", "EACCES", "EPERM", "EROFS"]) !== "recoverable-skip") {
          throwImportError(err, { preview: staged });
        }
        const msg = errorMessage(err);
        console.error(`#${issueNumber}: comment ${c.id} sync failed — ${msg}`);
        failed++;
      }
    }
    return { added, skipped, failed };
  } finally {
    release();
  }
}

/**
 * Whether a GitHub issue node is a draft pull request.
 *
 * A draft PR is an issue that is BOTH a pull request and flagged `draft: true`;
 * plain issues are never drafts.
 *
 * @param issue - The issue node to test.
 * @returns True only for draft pull requests.
 */
export function isDraftPr(issue: GhIssue): boolean {
  return Boolean(issue.pull_request) && issue.draft === true;
}

/**
 * Apply the client-side import filters the REST API cannot express.
 *
 * Drops pull requests (unless `includePrs`), draft PRs (when `skipDrafts`), and
 * items whose milestone title does not match (the API keys milestones by number,
 * not title). Returns the surviving issues in input order.
 *
 * @param issues - Fetched issues to narrow.
 * @param opts - Import options carrying the filter flags.
 * @returns The filtered issue list.
 */
export function applyClientFilters(issues: GhIssue[], opts: ImportOptions): GhIssue[] {
  let result = issues;
  if (!opts.includePrs) result = result.filter((i) => !i.pull_request);
  // --skip-drafts only takes effect alongside --include-prs (without it, all
  // PRs — drafts included — are already filtered out above).
  if (opts.skipDrafts) result = result.filter((i) => !isDraftPr(i));
  if (opts.milestone) {
    result = result.filter((i) => i.milestone?.title === opts.milestone);
  }
  return result;
}

/**
 * Normalize the raw CLI flag bag into a typed {@link ImportOptions}.
 *
 * Resolves the state filter, labels, assignee, milestone, the `--since` window,
 * PR inclusion, draft skipping, and the comment-fetching mode, throwing a
 * {@link CommandError} with a usage code on a malformed `--since` or
 * `--comments-mode`.
 *
 * @param options - The raw option object from the command handler.
 * @returns The normalized import options.
 */
export function parseImportOptions(options: Record<string, unknown>): ImportOptions {
  const issue = optionString(options, "issue");
  if (optionProvided(options, "issue")) {
    if (!issue) throw new CommandError("--issue requires a non-empty issue list.", EXIT_CODE.USAGE);
    for (const flag of ["state", "all", "labels", "since", "assignee", "milestone", "limit"]) {
      if (optionProvided(options, flag)) throw new CommandError(`--issue conflicts with --${flag}.`, EXIT_CODE.USAGE);
    }
  }
  let limit: number | undefined;
  if (optionProvided(options, "limit")) {
    const input = optionString(options, "limit");
    if (!input || !/^[1-9]\d*$/.test(input) || !Number.isSafeInteger(Number(input))) {
      throw new CommandError("--limit must be a positive integer.", EXIT_CODE.USAGE);
    }
    limit = Number(input);
  }
  // --state takes precedence; --all is the legacy shorthand for "all".
  const stateOpt = optionString(options, "state") as ImportOptions["state"] | undefined;
  const includeAll = optionEnabled(options, "all");
  const state: ImportOptions["state"] =
    stateOpt && ["open", "closed", "all"].includes(stateOpt)
      ? stateOpt
      : includeAll
        ? "all"
        : "open";
  const sinceInput = optionString(options, "since");
  const since = parseSince(sinceInput);
  if (optionProvided(options, "since") && !since) {
    throw new CommandError(
      "--since must be an ISO 8601 timestamp or a positive relative duration such as 30m, 12h, 7d, or 1w.",
      EXIT_CODE.USAGE,
    );
  }
  const expectSource = optionString(options, "expect-source", "expectSource");
  if (optionProvided(options, "expect-source", "expectSource") && !/^[a-f0-9]{64}$/.test(expectSource ?? "")) {
    throw new CommandError("--expect-source requires the full source_snapshot from a gated import preview.", EXIT_CODE.USAGE);
  }
  // --comments-mode controls how fetched GitHub comments are persisted.
  // Default "body" preserves the historical blockquoted-body behavior exactly.
  const commentsModeInput = optionString(options, "comments-mode", "commentsMode");
  if (commentsModeInput && !(COMMENTS_MODES as readonly string[]).includes(commentsModeInput)) {
    throw new CommandError(
      `--comments-mode must be one of: ${COMMENTS_MODES.join(", ")} (got ${commentsModeInput})`,
      EXIT_CODE.USAGE,
    );
  }
  // Resolve --with-comments first so commentsMode can reconcile against it.
  const withCommentsResolved = optionEnabled(options, "with-comments", "withComments", "include-comments", "includeComments");
  let commentsMode: CommentsMode = (commentsModeInput as CommentsMode) || "body";
  // Reconcile with the legacy --with-comments flag. --with-comments historically
  // means "fetch + embed in body". When the user also asks for annotations, the
  // intuitive combined intent is BOTH body and native comments (not silently
  // dropping --with-comments), so upgrade annotations → both. body/both are
  // already consistent with --with-comments and need no adjustment.
  if (withCommentsResolved && commentsMode === "annotations") {
    commentsMode = "both";
  }
  return {
    issue,
    limit,
    state,
    labels: optionString(options, "labels"),
    since,
    assignee: optionString(options, "assignee"),
    milestone: optionString(options, "milestone"),
    includePrs: optionEnabled(options, "include-prs", "includePrs"),
    skipDrafts: optionEnabled(options, "skip-drafts", "skipDrafts"),
    withComments: withCommentsResolved,
    commentsMode,
    itemType: optionString(options, "type") || "Issue",
    ...(optionString(options, "type") ? {} : { keepItemType: true }),
    dryRun: optionEnabled(options, "dry-run", "dryRun"),
    atomic: optionEnabled(options, "atomic"),
    linkDeps: optionEnabled(options, "link-deps", "linkDeps"),
    gate: optionEnabled(options, "gate"),
    ...(expectSource ? { expectSource } : {}),
    adoptCited: optionEnabled(options, "adopt-cited", "adoptCited"),
  };
}

// ---------------------------------------------------------------------------
// --link-deps — map GitHub issue-body dependency references to pm edges
//
// GitHub issue authors declare cross-issue dependencies in prose:
// "Blocked by #12", "Depends on owner/repo#5", "Blocks #9". The flat import
// drops these, leaving pm items with no blocker graph. This opt-in second pass
// parses those references from the RAW issue body and materializes them as pm
// dependency edges between the corresponding pm items (resolved through the
// same `gh:owner/repo#N` provenance tags the import writes). Effect: agents see
// the real ready/blocked ordering (`pm next`, `pm deps`) instead of a flat list
// — project management = context management.
//
// The pass is idempotent (`pm update --dep` dedupes by id+kind), path-agnostic
// (works after both the atomic and non-atomic import), best-effort (a failed
// edge never fails the import; the pass is re-runnable), and it never invents
// self-edges or edges to issues absent from the workspace. Ordering cycles the
// mapped edges introduce are surfaced (not rejected) via the SDK export
// `collectNewOrderingCycleWarnings`, whose whole-workspace before/after diff is
// the authoritative advisory regardless of how the edges were written — the
// `commitItemMutations` atomic path drops the per-item advisory the plain
// `pm update` path prints, so recomputing it here restores parity.
// ---------------------------------------------------------------------------

/** pm dependency kinds a GitHub body reference can map to. */
export type DepRefKind = "blocked_by" | "blocks";

/** One dependency reference parsed out of an issue body. `repo` is lowercased. */
export interface ParsedDepRef {
  repo: string;
  number: number;
  kind: DepRefKind;
  /** Normalized human phrase that produced this ref ("blocked by" | "depends on" | "blocks"). */
  phrase: string;
}

/** A resolved, workspace-concrete edge ready to apply to the source pm item. */
export interface ResolvedDepEdge {
  sourceId: string;
  targetId: string;
  kind: DepRefKind;
  /** GitHub issue number of the source item (for the audit message). */
  sourceIssue: number;
  phrase: string;
}

/** Minimal item-metadata shape the link pass reads (subset of the SDK `ItemMetadata`). */
export interface DepLinkSnapshotItem extends PmItem {
  id: string;
  tags: string[];
  dependencies?: Array<{ id: string; kind: string }>;
}

/** Structured outcome of the `--link-deps` pass, merged into the import result. */
export interface DepLinkResult {
  linked: number;
  unresolved: number;
  orderingCycleWarnings: string[];
  failures: string[];
  /** Durable policy audit and rule details for individual refused edges. */
  policyRefusals?: Array<{
    issue: number;
    source_item: string;
    target_item: string;
    kind: ResolvedDepEdge["kind"];
    code: "workflow_policy_refused";
    policy_violations?: readonly { policy_id: string; rule: string; missing_fields: readonly string[] }[];
    policy_violation_count?: number;
    side_effects?: readonly ImportPolicySideEffect[];
  }>;
  /** Cause reported when dependency linking could not pass its snapshot preflight. */
  snapshotWarning?: string;
}

// Strip fenced (```…```) and inline (`…`) code so `#123` mentions inside code
// samples never masquerade as declared dependencies.
function stripCodeSpans(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ");
}

// A dependency phrase at a word boundary, plus trailing separator. Global +
// case-insensitive; each match anchors where the reference run begins.
const DEP_PHRASE_RE = /\b(blocked[\s-]?by|depends[\s-]?on|blocks)\b[\s:]*/gi;
// One `owner/repo#N` or bare `#N` reference, matched STICKILY (`y`) so it only
// succeeds at the exact scan position — no scanning ahead, no backtracking.
const DEP_REF_STICKY = /(?:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+))?#(\d+)/y;
// Comma/whitespace glue with an optional "and" between consecutive refs
// ("#1, #2 and #3"). Sticky and can match empty, so the ref loop always
// terminates: the next sticky ref match is what decides whether to continue.
const DEP_GLUE_STICKY = /[\s,]*(?:and\b[\s,]*)?/y;

/**
 * Map a dependency phrase captured from an issue body to its pm edge kind.
 *
 * Collapses spacing/hyphen variants and returns both the canonical
 * {@link DepRefKind} and a normalized human phrase ("blocks", "depends on", or
 * "blocked by") for audit messages.
 *
 * @param raw - The raw phrase matched by the dependency-phrase regex.
 * @returns The resolved kind and normalized phrase.
 */
function phraseToKind(raw: string): { kind: DepRefKind; phrase: string } {
  const compact = raw.toLowerCase().replace(/[\s-]/g, "");
  if (compact === "blocks") return { kind: "blocks", phrase: "blocks" };
  if (compact === "dependson") return { kind: "blocked_by", phrase: "depends on" };
  return { kind: "blocked_by", phrase: "blocked by" };
}

/**
 * Parse dependency references from one issue body. Pure. Bare `#N` refs resolve
 * against `sourceRepo` (lowercased); `owner/repo#N` refs keep their explicit
 * repo (lowercased). References are de-duplicated within the body by
 * repo+number+kind so a body repeating a link yields one ref.
 *
 * Scanning is linear: each dependency phrase is found once, then references are
 * consumed one at a time with sticky (`y`) regexes anchored at the exact scan
 * position. There is no nested quantifier or look-ahead over unbounded input,
 * so the parser cannot backtrack catastrophically on adversarial bodies.
 */
export function parseDependencyReferences(body: string | null, sourceRepo: string): ParsedDepRef[] {
  if (!body) return [];
  const text = stripCodeSpans(body);
  const repoLc = sourceRepo.toLowerCase();
  const out: ParsedDepRef[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(DEP_PHRASE_RE)) {
    const { kind, phrase } = phraseToKind(m[1]);
    let pos = m.index + m[0].length;
    // Consume the run of references immediately following the phrase.
    for (;;) {
      DEP_REF_STICKY.lastIndex = pos;
      const ref = DEP_REF_STICKY.exec(text);
      if (!ref) break;
      const repo = (ref[1] ? ref[1] : repoLc).toLowerCase();
      const number = Number.parseInt(ref[2], 10);
      if (Number.isSafeInteger(number) && number > 0) {
        const key = `${repo}#${number}|${kind}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({ repo, number, kind, phrase });
        }
      }
      pos = DEP_REF_STICKY.lastIndex;
      // Skip separator glue; if no further ref follows, the next iteration's
      // sticky match fails at `pos` and the run ends.
      DEP_GLUE_STICKY.lastIndex = pos;
      DEP_GLUE_STICKY.exec(text);
      pos = DEP_GLUE_STICKY.lastIndex;
    }
  }
  return out;
}

/** Index only unique ownership; expose ambiguous keys without selecting an arbitrary claimant. */
export function buildProvenanceIndexFromMetadata(
  items: readonly DepLinkSnapshotItem[],
  ambiguities: Map<string, string[]> = new Map(),
  repositories: readonly string[] = [],
): Map<string, string> {
  const owners = new Map<string, Set<string>>();
  const invalid = new Set<string>();
  const ownership = buildGithubOwnershipIndex(items, repositories);
  for (const item of items) {
    if (!item.id) continue;
    const state = ownershipStateOf(ownership, item);
    for (const key of state.claims) {
      const claimants = owners.get(key) ?? new Set<string>();
      claimants.add(item.id);
      owners.set(key, claimants);
      if (state.claims.length !== 1 || state.owners.length !== 1) invalid.add(key);
    }
  }
  const index = new Map<string, string>();
  for (const [key, claimants] of owners) {
    if (claimants.size === 1 && !invalid.has(key)) index.set(key, [...claimants][0]!);
    else ambiguities.set(key, [...claimants].sort());
  }
  return index;
}

/**
 * Resolve parsed references into concrete workspace edges. Skips references
 * whose source or target issue is not present in the workspace (counted as
 * `unresolved`), self-references, and duplicates. Pure.
 */
export function planDependencyLinks(
  repo: string,
  issues: readonly Pick<GhIssue, "number" | "body">[],
  provenance: ReadonlyMap<string, string>,
): { edges: ResolvedDepEdge[]; unresolved: number } {
  const repoLc = repo.toLowerCase();
  const edges: ResolvedDepEdge[] = [];
  const seen = new Set<string>();
  let unresolved = 0;
  for (const issue of issues) {
    const sourceKey = `${repoLc}#${issue.number}`;
    const sourceId = provenance.get(sourceKey);
    // Source not in the workspace (e.g. its own import was skipped): its edges
    // have nowhere to attach; leave them for a later re-run rather than count
    // them as unresolved targets.
    if (!sourceId) continue;
    for (const ref of parseDependencyReferences(issue.body, repoLc)) {
      const targetKey = `${ref.repo}#${ref.number}`;
      if (targetKey === sourceKey) continue; // self-reference by provenance
      const targetId = provenance.get(targetKey);
      if (!targetId) {
        unresolved++;
        continue;
      }
      if (targetId === sourceId) continue; // self-reference by resolved id
      const dedupeKey = `${sourceId}|${targetId}|${ref.kind}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      edges.push({ sourceId, targetId, kind: ref.kind, sourceIssue: issue.number, phrase: ref.phrase });
    }
  }
  return { edges, unresolved };
}

/** Count candidate references across issues without resolving them (dry-run preview). */
export function countDependencyRefCandidates(repo: string, issues: readonly GhIssue[]): number {
  const repoLc = repo.toLowerCase();
  let n = 0;
  for (const issue of issues) n += parseDependencyReferences(issue.body, repoLc).length;
  return n;
}

interface DepLinkSdk {
  listAllItemMetadata: (pmRoot: string) => Promise<DepLinkSnapshotItem[]>;
  collectNewOrderingCycleWarnings: (
    before: readonly DepLinkSnapshotItem[],
    after: readonly DepLinkSnapshotItem[],
    changedItemId: string,
  ) => string[];
}

/**
 * Build the default SDK-backed dependency-link collaborators.
 *
 * Use the shared certified corpus for dependency ownership and the SDK cycle
 * detector for the structural id, tags and dependency fields it consumes.
 *
 * @returns The default SDK collaborators.
 */
function defaultDepLinkSdk(): DepLinkSdk {
  return {
    listAllItemMetadata: async pmRoot => (await readGithubItemCorpus(pmRoot, false)).items,
    collectNewOrderingCycleWarnings:
      sdkCollectNewOrderingCycleWarnings as DepLinkSdk["collectNewOrderingCycleWarnings"],
  };
}

/**
 * Default edge applier: update one dependency through the guarded native SDK.
 *
 * Records the source issue and the matching phrase in the mutation message so
 * the resulting dependency is auditable. Returns the ok/stderr shape every edge
 * applier shares. Policy validation propagates a typed refusal.
 *
 * @param edge - The resolved workspace edge to write.
 * @param pmRoot - Workspace root for the `pm` invocation.
 * @returns Whether the write succeeded, whether it added an edge, and any stderr.
 */
async function defaultApplyDependencyLink(edge: ResolvedDepEdge, pmRoot: string, repo: string, targetKey: string, moves: GithubImportMoveProof | undefined): Promise<{ ok: boolean; stderr: string; changed?: boolean }> {
  const [targetRepo, targetNumber] = targetKey.split("#");
  const target = { id: edge.sourceId, repo, number: edge.sourceIssue,
    related: [{ id: edge.targetId, repo: targetRepo!, number: Number(targetNumber) }] };
  const receipt = await mutateGithubOwnedItem(pmRoot, moves ? guardGithubImportFileMove(pmRoot, target, moves) : target, "update", {
    dep: [`id=${edge.targetId},kind=${edge.kind}`],
    message: `GitHub #${edge.sourceIssue}: ${edge.phrase}`,
  }) as { changed_field_count?: number };
  return { ok: true, stderr: "", changed: receipt.changed_field_count !== 0 };
}

/** Known edge failures leave just that edge retryable. */
const dependencyWriteFailures = ["github_import_owner_conflict", "dependency_target_not_found", "lock_conflict", "lock_lost", "ownership_conflict"];

/** The run's guarantees and the tracker used for this edge pass. */
interface EdgeErrorContext {
  gated: boolean;
  sourceBound: boolean;
  phase: "staged" | "live";
}

/** Use the live recovery rules in staging, with strict policy refusals for verified runs. @internal */
export function decideEdgeError(error: unknown, { gated, sourceBound, phase }: EdgeErrorContext): ReturnType<typeof classifyImportError> {
  const strict = phase === "staged" && (gated || sourceBound);
  return classifyImportError(error, strict ? dependencyWriteFailures : [...dependencyWriteFailures, "workflow_policy_refused"]);
}

/** Known read failures leave the optional dependency pass retryable. */
const dependencyReadFailures = ["ENOENT", "EACCES", "EPERM", "EIO", "lock_conflict"];

/**
 * The `--link-deps` second pass. Snapshots the workspace, resolves body
 * references to edges, applies them idempotently, then re-snapshots and asks the
 * SDK which ordering cycles the batch newly introduced. A guard refusal fails
 * the command. Recoverable edge and advisory errors are reported in the result.
 */
export async function linkImportedDependencies(
  repo: string,
  issues: readonly GhIssue[],
  pmRoot: string,
  deps: ImportRunDependencies = {},
  moves?: GithubImportMoveProof,
  context: EdgeErrorContext = { gated: false, sourceBound: false, phase: "live" },
): Promise<DepLinkResult> {
  const staged = context.phase === "staged";
  const applyEdge = deps.applyDependencyLink ?? ((edge: ResolvedDepEdge, root: string) => defaultApplyDependencyLink(edge, root, repo, [...provenance].find(([, id]) => id === edge.targetId)![0], moves));
  const failures: string[] = [];
  const policyRefusals: NonNullable<DepLinkResult["policyRefusals"]> = [];
  if (moves?.dependencySnapshotWarning !== undefined) {
    return { linked: 0, unresolved: 0, orderingCycleWarnings: [], failures: [moves.dependencySnapshotWarning],
      snapshotWarning: moves.dependencySnapshotWarning };
  }

  // Resolve the SDK-backed helpers and take the pre-edge snapshot. This runs
  // AFTER the import has already committed, so a failure here (a host whose CLI
  // predates the required SDK exports, or an unreadable workspace) must never
  // reject and discard the successful import result — degrade to a reported
  // failure and skip linking, honoring the "a failure never fails the import"
  // contract for infra errors, not just per-edge errors.
  let listMeta: (pmRoot: string) => Promise<DepLinkSnapshotItem[]>;
  let collect: (
    before: readonly DepLinkSnapshotItem[],
    after: readonly DepLinkSnapshotItem[],
    changedItemId: string,
  ) => string[];
  let before: DepLinkSnapshotItem[];
  try {
    const needsSdk = !deps.listItemMetadata || !deps.collectOrderingCycleWarnings;
    const sdk = needsSdk ? defaultDepLinkSdk() : undefined;
    listMeta = deps.listItemMetadata ?? ((r: string) => sdk!.listAllItemMetadata(r));
    collect = deps.collectOrderingCycleWarnings ?? sdk!.collectNewOrderingCycleWarnings;
    before = await listMeta(pmRoot);
  } catch (err: unknown) {
    if (classifyImportError(err, dependencyReadFailures) !== "recoverable-skip") throwImportError(err, { preview: staged });
    const snapshotWarning = `dependency linking skipped: ${errorMessage(err)}`;
    return { linked: 0, unresolved: 0, orderingCycleWarnings: [], failures: [snapshotWarning], snapshotWarning };
  }

  const ambiguities = new Map<string, string[]>();
  const referenced = new Set(issues.flatMap(issue => [`${repo.toLowerCase()}#${issue.number}`,
    ...parseDependencyReferences(issue.body ?? "", repo).map(ref => `${ref.repo}#${ref.number}`)]));
  const provenance = buildProvenanceIndexFromMetadata(before, ambiguities, [...referenced].map(key => key.split("#")[0]!));
  for (const [key, owners] of ambiguities) if (referenced.has(key)) {
    failures.push(`ambiguous_github_dependency_owner: ${key} is claimed by ${owners.join(", ")}; no edge may use this key. Correct the explicit provenance before retrying.`);
  }
  const { edges, unresolved } = planDependencyLinks(repo, issues, provenance);
  if (edges.length === 0) {
    return { linked: 0, unresolved, orderingCycleWarnings: [], failures };
  }

  const changedSources = new Set<string>();
  let linked = 0;
  for (const edge of edges) {
    let res;
    try {
      // Direct callers need the same guard attribution as the import command.
      res = await withGithubMutationGuards(pmRoot, async () => applyEdge(edge, pmRoot));
    } catch (error: unknown) {
      if (decideEdgeError(error, context) !== "recoverable-skip") throwImportError(error, { preview: staged });
      if (isPmCliExpectedError(error) && error.code === "workflow_policy_refused") {
        // Older published SDK declarations predate the workspace audit receipt.
        const { policy_violations, policy_violation_count } = error.context;
        const { side_effects } = error.context as typeof error.context & { side_effects?: readonly ImportPolicySideEffect[] };
        policyRefusals.push({ issue: edge.sourceIssue, source_item: edge.sourceId, target_item: edge.targetId, kind: edge.kind,
          code: error.code, policy_violations, policy_violation_count, ...(!staged ? { side_effects } : {}) });
      }
      const ownership = importErrorCode(error) === "github_import_owner_conflict" ? "ambiguous_github_dependency_owner: " : "";
      res = { ok: false, stderr: `${ownership}${errorMessage(error)}` };
    }
    if (res.ok) {
      if ("changed" in res && res.changed === false) continue;
      linked++;
      changedSources.add(edge.sourceId);
    } else {
      failures.push(`#${edge.sourceIssue} ${edge.sourceId} —(${edge.kind})→ ${edge.targetId}: ${res.stderr.trim()}`);
    }
  }

  // The ordering-cycle advisory is likewise best-effort: a re-snapshot or
  // detector failure must not discard the edges already written, so it degrades
  // to a reported note rather than throwing.
  const warnings = new Set<string>();
  if (changedSources.size > 0) {
    try {
      const after = await listMeta(pmRoot);
      for (const id of changedSources) {
        for (const w of collect(before, after, id)) warnings.add(w);
      }
    } catch (err: unknown) {
      if (classifyImportError(err, dependencyReadFailures) !== "recoverable-skip") throwImportError(err, { preview: staged });
      failures.push(`ordering-cycle advisory skipped: ${errorMessage(err)}`);
    }
  }
  return { linked, unresolved, orderingCycleWarnings: [...warnings], failures, ...(policyRefusals.length ? { policyRefusals } : {}) };
}

/**
 * Render one GitHub issue into the import-ready desired state.
 *
 * Computes the title, status, provenance/author tags, description, body (with
 * optional embedded comments), and the comment list for native sync. Returns
 * `undefined` for an issue with no usable title so the caller counts it skipped.
 *
 * @param issue - The fetched issue to render.
 * @param repo - `owner/repo`, baked into the provenance tag.
 * @param opts - Import options governing body/comments.
 * @param token - GitHub token for the comment fetch.
 * @param match - The existing pm item linked to this issue, if any (drives update vs create).
 * @param fetchIssueComments - Injectable comment fetcher (defaults to {@link fetchComments}).
 * @returns The prepared import entry, or `undefined` when the issue has no title.
 */
export async function prepareGithubImport(
  issue: GhIssue,
  repo: string,
  opts: ImportOptions,
  token: string | undefined,
  match: PmItem | undefined,
  fetchIssueComments: ImportRunDependencies["fetchIssueComments"] = fetchComments,
  fidelityContext: { items: PmItem[]; ownership?: GithubOwnershipIndex; releases: ReturnType<typeof readImportReleases>; timeline: typeof fetchImportTimeline; statuses?: GithubStatusRegistry;
    exportBindings?: ReadonlyMap<number, PmItem>; snapshotWorkspace?: Awaited<ReturnType<typeof readGithubWorkspace>>;
    preflightCreate?: (issue: GhIssue, title: string) => Promise<PmItem | undefined> },
): Promise<PreparedGithubImport | undefined> {
  const title = issue.title.trim();
  if (!title) return undefined;

  const identity = matchImportedIssue(fidelityContext.items, issue, match, opts.adoptCited === true, fidelityContext.ownership,
    fidelityContext.exportBindings?.get(issue.number));
  match = identity.item;
  if (!match && fidelityContext.preflightCreate) {
    match = await fidelityContext.preflightCreate(issue, title);
    if (match) Object.assign(identity, { item: match, via: "delivery-reference", linkOnly: true });
  }
  if (sdkOwnsFinalization && match?.id && fidelityContext.snapshotWorkspace) {
    match = await captureGithubImportMatch(match.id, fidelityContext.snapshotWorkspace);
  }
  const preserveContent = Boolean(match && !importerCreatedItem(match, repo, issue.number));
  const timeline = await fidelityContext.timeline(issue, repo, token);
  // The matched item's id tells release attribution which changelog entries list it.
  const fidelity = buildImportFidelity(issue, fidelityContext.releases, timeline, match?.id);
  const targetStatus = mapState(issue.state, issue.state_reason);
  const conflict = match?.status && canonicalGithubStatus(match.status, fidelityContext.statuses) !== canonicalGithubStatus(targetStatus, fidelityContext.statuses) && (preserveContent || githubStatusIsTerminal(match.status, fidelityContext.statuses) || issue.state === "closed")
    ? { local: match.status, github: issue.state, rule: identity.linkOnly ? "preserve-provider-owner" : "github-source-wins" } : undefined;
  const kind = issue.pull_request ? "PR" : "issue";
  const labels = issue.labels.map((label) => label.name).filter(Boolean);
  const tag = provenanceTag(repo, issue.number);
  const ghAuthorTag = authorTag(issue);
  const author = issue.user?.login;
  const syncAnnotations = opts.commentsMode === "annotations" || opts.commentsMode === "both" || (preserveContent && opts.withComments);
  const shouldFetchComments = opts.withComments || syncAnnotations;
  const writeCommentsToBody = opts.commentsMode === "body" || opts.commentsMode === "both";
  let comments: GhComment[] = [];
  if (shouldFetchComments) {
    try {
      comments = await fetchIssueComments!(issue, repo, token);
    } catch (err: unknown) {
      if (classifyImportError(err) === "fatal-propagate") throwImportError(err);
      if (opts.gate || opts.expectSource !== undefined) {
        throw new CommandError(`pm github gate: comments for issue #${issue.number} could not be read.`, EXIT_CODE.GENERIC_FAILURE, err);
      }
      const msg = errorMessage(err);
      // The gated case throws above, so this diagnostic always names the plain path.
      console.error(`#${issue.number}: failed to fetch comments — ${msg}`);
    }
  }

  return {
    issueNumber: issue.number,
    title,
    itemType: opts.keepItemType && match?.type ? String(match.type) : opts.itemType,
    status: identity.linkOnly ? match!.status! : targetStatus,
    description:
      `GH ${kind} #${issue.number}: ${issue.html_url}` +
      (author ? ` · author @${author}` : "") +
      (issue.state_reason ? ` · state reason ${issue.state_reason}` : "") +
      ` · created ${issue.created_at} · updated ${issue.updated_at}`,
    body: writeCommentsToBody ? composeBody(issue, comments) : (issue.body || ""),
    sourceBody: issue.body ?? "",
    tags: toImportTags([...(preserveContent || identity.linkOnly || identity.via === "citation" ? match!.tags ?? [] : []), ...githubLabelsToTags(preserveContent ? [tag] : [...labels, tag, ...(ghAuthorTag ? [ghAuthorTag] : [])])]),
    assignee: issue.assignee === null ? null : issue.assignee?.login,
    milestone: issue.milestone?.title,
    comments,
    syncAnnotations,
    closedAt: issue.closed_at ?? undefined,
    fidelity,
    linkOnly: identity.linkOnly,
    ...(preserveContent ? { preserveContent: true } : {}),
    identity: { via: identity.via, ...(identity.via === "delivery-reference" ? { delivery_adoption: true } : {}), ...(preserveContent && match!.title !== title ? { title_conflict: true } : {}), ...(conflict ? { conflict } : {}) },
    ...(identity.citation_candidates ? { citation_candidates: identity.citation_candidates } : {}),
    match,
  };
}

/** Recognize a complete source projection without treating the SDK mutation clock as content. */
export function importEntryUnchanged(entry: PreparedGithubImport, types?: ReadonlyMap<string, string>, statuses?: GithubStatusRegistry, compareType = true): boolean {
  if (!entry.match?.id || !entry.fidelity || refreshChanges(entry, statuses).length !== 0) return false;
  if (entry.linkOnly || entry.preserveContent) return true;
  return matchesImportContent(entry, { ...importContentFields(entry, compareType), description: entry.description }, types, statuses);
}

/** Native content fields that the full importer may replace on an owned mirror. */
function importContentFields(entry: PreparedGithubImport, compareType: boolean): Record<string, unknown> {
  return { ...(compareType ? { type: entry.itemType } : {}), body: entry.body,
    ...(entry.assignee !== undefined ? { assignee: entry.assignee } : {}), ...(entry.milestone ? { sprint: entry.milestone } : {}) };
}

/** Compare content through the same normalization used to recognize an unchanged import. */
function matchesImportContent(entry: PreparedGithubImport, fields: Record<string, unknown>, types?: ReadonlyMap<string, string>, statuses?: GithubStatusRegistry): boolean {
  return Object.entries(fields).every(([field, value]) => normalizeImportValue(field, ownValue(entry.match, field) ?? "", types, statuses) === normalizeImportValue(field, value, types, statuses));
}

/** Project labels and their source bookkeeping for a proven mirror of the same closed issue. */
function closedMirrorLabelFields(entry: PreparedGithubImport, types: ReadonlyMap<string, string>, statuses: GithubStatusRegistry,
  mode: "atomic" | "plain" | "refresh"): ClosedMirrorLabelFields | undefined {
  const { match, fidelity } = entry;
  if (!fidelity || !match?.id || entry.linkOnly || entry.preserveContent ||
      !importerCreatedItem(match, "", entry.issueNumber) || match.github_state !== "closed" ||
      canonicalGithubStatus(match.status, statuses) !== canonicalGithubStatus("closed", statuses)) return;
  const changes = refreshChanges(entry, statuses);
  if (!changes.some(change => change.field === "tags") ||
      changes.some(change => change.field !== "tags" && change.field !== "github_updated_at")) return;
  const fields = { tags: importTagValues(entry),
    ...(changes.some(change => change.field === "github_updated_at") ? { github_updated_at: fidelity.github_updated_at } : {}) };
  if (mode === "refresh") return fields;
  if (!matchesImportContent(entry, importContentFields(entry, mode === "atomic"), types, statuses)) return;
  return { ...fields, description: entry.description };
}

/** Receipts from the gated import's completeness check. */
export interface ImportPlanCompletenessReceipts {
  /** Number of issues the fetch delivered after filtering. */
  readonly fetched: number;
  /** Number of issues the plan prepares to import or update. */
  readonly planned: number;
  /** Number of issues the plan explicitly skips (e.g. empty titles). */
  readonly skipped: number;
}

/** Receipts from the gated import's idempotency check. */
export interface ImportIdempotencyReceipts {
  /** Existing untagged items selected by exact prose citation, each with one landing target. */
  readonly adopted: number;
  /** Distinct durable import identity keys in the existing corpus. */
  readonly provenance_indexed: number;
  /** Number of plan entries matched to an existing importer identity. */
  readonly matched_by_provenance: number;
  /** Number of plan entries that will be born new; each must carry its tag. */
  readonly new_entries: number;
}

/**
 * Verify that a gated import's plan accounts for every fetched issue exactly once.
 *
 * An import that silently drops an issue (or plans one twice) would leave the
 * tracker out of sync with GitHub while reporting success, and the sync PR
 * would then publish an incomplete state. The check is fail-closed: every
 * filtered issue number must appear in the prepared entries or the explicit
 * skip list exactly once, nothing outside the fetched set may appear, and the
 * counts must reconcile. A violation throws {@link CommandError} before any
 * mutation happens.
 *
 * @param issues - The filtered issues the fetch delivered.
 * @param prepared - The plan entries built from them.
 * @param skippedNumbers - Issue numbers the plan explicitly skips.
 * @returns The reconciled counts on success.
 */
export function verifyImportPlanCompleteness(
  issues: readonly GhIssue[],
  prepared: readonly PreparedGithubImport[],
  skippedNumbers: readonly number[],
): ImportPlanCompletenessReceipts {
  const fetched = new Set(issues.map((issue) => issue.number));
  const planned = new Set<number>();
  let duplicates = 0;
  for (const entry of prepared) {
    if (planned.has(entry.issueNumber)) duplicates++;
    planned.add(entry.issueNumber);
  }
  const skippedSet = new Set(skippedNumbers);
  const unaccounted = [...fetched].filter(
    (number) => !planned.has(number) && !skippedSet.has(number),
  );
  const foreign = [...planned, ...skippedNumbers].filter(
    (number) => !fetched.has(number),
  );
  const countsReconcile = prepared.length + skippedNumbers.length === issues.length;
  const overlapping = skippedNumbers.some((number) => planned.has(number));
  const duplicateFetch = fetched.size !== issues.length;
  const duplicateSkip = skippedSet.size !== skippedNumbers.length;
  if (overlapping || duplicateFetch || duplicateSkip || duplicates > 0 || unaccounted.length > 0 || foreign.length > 0 || !countsReconcile) {
    throw new CommandError(
      `pm github gate: import plan is incomplete — fetched ${issues.length}, planned ${prepared.length}, ` +
        `skipped ${skippedNumbers.length}; duplicates ${duplicates}, unaccounted [${unaccounted.join(", ")}], ` +
        `out-of-plan [${foreign.join(", ")}]. No item was written.`,
      EXIT_CODE.GENERIC_FAILURE,
    );
  }
  return { fetched: issues.length, planned: prepared.length, skipped: skippedNumbers.length };
}

/**
 * Verify that explicit import identities and planned targets are unique.
 *
 * Shared gh: references are unrestricted. Persisted importer claims must still
 * identify one item, and every new entry must carry its reference for review.
 * Two planned issues cannot write the same existing local item.
 *
 * @param existing - The complete existing pm item corpus.
 * @param prepared - The plan entries about to be written.
 * @param repo - The `owner/repo` being imported from.
 * @returns The provenance idempotency receipts on success.
 */
export function verifyImportIdempotency(
  existing: readonly PmItem[],
  prepared: readonly PreparedGithubImport[],
  repo: string,
  ownership = buildGithubOwnershipIndex(existing, [repo]),
): ImportIdempotencyReceipts {
  const identityOwners = new Map<string, string>();
  const duplicateIdentities = new Set<string>();
  const targets = new Set(prepared.map(entry => `${repo.toLowerCase()}#${entry.issueNumber}`));
  const selected = existing.filter(item => item.id && ownershipStateOf(ownership, item).claims.some(key => targets.has(key)));
  // Record competing claims before the shared resolver refuses them, preserving
  // the duplicate-identity gate as an independently exercised batch boundary.
  for (const item of selected) for (const key of ownershipStateOf(ownership, item).claims) {
    if (!targets.has(key)) continue;
    const prior = identityOwners.get(key);
    if (prior && prior !== item.id) duplicateIdentities.add(key);
    else identityOwners.set(key, item.id!);
  }
  if (duplicateIdentities.size > 0) {
    const key = [...duplicateIdentities][0]!;
    const owners = [...ownership.claimants.get(key)!.keys()];
    throw new GithubImportOwnershipError(owners[0]!, key, owners.map(id => `${key} claimed by ${id}`));
  }
  for (const item of selected) githubOwnedIdentityKeys(item, ownership);
  const matchedIds: string[] = [];
  let untaggedNewEntries = 0;
  for (const entry of prepared) {
    if (entry.match?.id) {
      matchedIds.push(entry.match.id);
      if (entry.identity?.via === "citation" && !importTagValues(entry).includes(provenanceTag(repo, entry.issueNumber))) untaggedNewEntries++;
      continue;
    }
    if (!importTagValues(entry).includes(provenanceTag(repo, entry.issueNumber))) untaggedNewEntries++;
  }
  const conflictingTargets = matchedIds.length - new Set(matchedIds).size;
  if (untaggedNewEntries > 0 || conflictingTargets > 0) {
    throw new CommandError(
      `pm github gate: import plan is not idempotent — ${duplicateIdentities.size} duplicate import identity claim(s) ` +
        `in the existing corpus, ${untaggedNewEntries} new entr(y/ies) without a provenance tag, ` +
        `${conflictingTargets} conflicting target(s).`,
      EXIT_CODE.GENERIC_FAILURE,
    );
  }
  return {
    adopted: prepared.filter(entry => entry.identity?.via === "citation").length,
    provenance_indexed: identityOwners.size,
    matched_by_provenance: prepared.filter(entry => entry.match?.id && entry.identity?.via !== "citation").length,
    new_entries: prepared.length - matchedIds.length,
  };
}

/**
 * Verify the persisted corpus actually contains every issue in the written plan.
 *
 * A recovered SDK journal alone is insufficient evidence after local files are
 * reset or removed. Require unique durable provenance before a caller may push.
 *
 * @param existing - Complete post-write item corpus.
 * @param prepared - Every entry the verified plan required.
 * @param repo - Source repository whose provenance must be present.
 * @returns Number of durable issue identities verified.
 */
export function verifyImportedProvenance(existing: PmItem[], prepared: readonly PreparedGithubImport[], repo: string): number {
  const index = indexByImportIdentity(existing, buildGithubOwnershipIndex(existing, [repo]), new Set(prepared.map(entry => `${repo.toLowerCase()}#${entry.issueNumber}`)));
  const persisted = prepared.map(entry => ({ ...entry, match: index.get(`${repo.toLowerCase()}#${entry.issueNumber}`) }));
  if (persisted.some(entry => !entry.match?.id)) throw new CommandError("pm github gate: persisted corpus does not account for the complete import plan. Nothing may be pushed.");
  verifyImportIdempotency(existing, persisted, repo);
  return persisted.length;
}

/** Receipt of the fail-closed tracker privacy gate embedded in an import result. */
export interface ImportGateReceipt {
  /** The gate verdict for the proposed tracker change. */
  verdict: GateVerdict;
  /** Shared redacted evidence, retained only on a failed preflight and never staged. */
  diagnostic?: GateReport;
  /** Number of files whose added lines were scanned. */
  scanned_files: number;
  /** Number of findings that survived the allowlist (0 on pass). */
  findings: number;
  /** Number of reviewed findings suppressed by the content-hash allowlist. */
  allowlisted: number;
}

/**
 * Execute the real tracker gate with the shared fail-closed command error boundary.
 *
 * @internal Exported to verify collaborator failures against real Git fixtures.
 * @param input - Tracker root and optional gate input dependencies.
 * @returns A completed gate report; unexpected errors are redacted.
 */
export function runCommandTrackerGate(input: TrackerGateInput): GateReport {
  try {
    return runTrackerGate(input);
  } catch (error: unknown) {
    throw new CommandError(error instanceof GateInputError ? error.message : "pm github gate: scanner error; scan did not complete.", EXIT_CODE.GENERIC_FAILURE, error);
  }
}

/**
 * Run the post-write tracker privacy gate and turn its outcome into a receipt.
 *
 * Runs the real gate over the proposed tracker change the import just wrote,
 * emits the human-readable report to stderr, and throws {@link CommandError}
 * with the findings (rule + item + field + hash — never the matched content)
 * when the verdict is fail, so a caller higher in the pipeline (a sync workflow)
 * never reaches its commit/push step on a gated failure. Gate input failures
 * (not a Git work tree, unreadable change, malformed allowlist) fail identically.
 *
 * @param pmRoot - Workspace root or pm data dir the import wrote to.
 * @returns The pass receipt, embedded into the import result.
 */
function gateImportWrites(pmRoot: string): ImportGateReceipt {
  const report = runCommandTrackerGate({ pmRoot });
  const lines = formatGateReport(report);
  console.error(lines.join("\n"));
  if (report.verdict === "fail") {
    throw new GithubImportRecoveryError("github_import_preflight_failed", JSON.stringify({ ...report, error: "pm github gate: FAIL" }));
  }
  return {
    verdict: report.verdict,
    scanned_files: report.scanned_files,
    findings: report.findings.length,
    allowlisted: report.allowlisted,
  };
}

/** Require a readable, passing gate input before any gated import writes or replays. */
function assertImportWriteGate(input: TrackerGateInput): void {
  const report = runCommandTrackerGate(input);
  if (report.verdict === "fail") throw new GithubImportRecoveryError("github_import_preflight_failed", JSON.stringify({ ...report, error: "pm github gate: FAIL before write" }));
}

/** Project body replacements from the exact native update rows. */
function githubImportBodyReplacements(mutations: readonly GithubImportMutation[]): Map<string, string> {
  return new Map(mutations.flatMap(row =>
    row.op === "update" && typeof row.options?.body === "string" ? [[row.id, row.options.body] as const] : []));
}

/** Use the SDK preview to exclude updates the recovery journal would adopt or skip. */
async function assertGithubImportReplayGitGate(pmRoot: string, record: GithubImportPlanRecord): Promise<void> {
  const report = runCommandTrackerGate({ pmRoot });
  if (report.verdict === "pass") return;
  const mutations = githubImportSdkMutations(record);
  const preview = await sdkPreviewItemMutations({ pmRoot, mutations, transactionId: record.transactionId, author: "pm-github", ...githubImportControls })
    .catch(async (error: unknown) => {
      const conflict = githubImportPlanConflict(importErrorCode(error));
      if (!conflict) throw error;
      const label = githubImportTransactionLabel(record.transactionId, record.updateOnly !== false);
      throw await githubImportPlanDrift(conflict, { ...record, pmRoot }, label);
    });
  const workspace = await readGithubWorkspace(pmRoot);
  const pending = preview.records.flatMap(row => row.execution === "applied" ? [record.mutations[row.index]!] : []);
  await assertGithubImportGitGate(workspace, githubImportBodyReplacements(pending));
}

/** Scan the Git input with the old body masked only on the working side of an exact replacement. */
async function assertGithubImportGitGate(
  workspace: Awaited<ReturnType<typeof readGithubWorkspace>>,
  replacements: ReadonlyMap<string, string>,
  plannedItems?: TrackerGateInput["plannedItems"],
): Promise<void> {
  const { pmRoot, settings, types } = workspace;
  const bodies = new Map<string, { firstLine: number; lines: string[]; raw: string }>();
  for (const [id, body] of replacements) {
    const item = await sdkLocateItem(pmRoot, id, settings.id_prefix, settings.item_format, types.type_to_folder);
    if (!item) continue;
    const file = path.join(fs.realpathSync(path.dirname(item.itemPath)), path.basename(item.itemPath));
    const { document, raw } = await sdkReadLocatedItem(item, { schema: settings.schema });
    if (normalizeImportValue("body", document.body) === normalizeImportValue("body", body)) continue;
    const lines = raw.split("\n");
    if (item.item_format === "toon") {
      const firstLine = lines.findIndex(line => line.startsWith("body:"));
      bodies.set(file, { firstLine, lines: lines.slice(Math.max(0, firstLine), firstLine + 1), raw });
    } else {
      // The SDK exposes the Markdown body as a suffix trimmed at the end.
      // Keep any line it shares with the metadata so that line is still scanned.
      const offset = raw.trimEnd().length - document.body.length;
      const firstLine = raw.slice(0, offset).split("\n").length - Number(raw[offset - 1] === "\n");
      bodies.set(file, { firstLine, lines: lines.slice(firstLine), raw });
    }
  }
  if (!bodies.size) {
    assertImportWriteGate({ pmRoot, plannedItems });
    return;
  }
  const readText = (file: string) => new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
  assertImportWriteGate({ pmRoot, plannedItems, dependencies: {
    readFileSync: file => {
      const raw = readText(file);
      const old = bodies.get(file);
      if (!old || old.raw !== raw || raw.includes("\0")) return raw;
      const lines = raw.split("\n");
      lines.fill("", old.firstLine, old.firstLine + old.lines.length);
      return lines.join("\n");
    },
    runGit: (cwd, args) => {
      const result = runGitDefault(cwd, args);
      if (!result.ok || args[1] !== "diff" || args.includes("--cached")) return result;
      const file = path.resolve(cwd, args.at(-1)!);
      const old = bodies.get(file);
      if (!old || readText(file) !== old.raw) return result;
      // Validate the original input before masking. Hunk counts stay intact,
      // and the index-to-worktree diff is the only layer whose body can change.
      parseUnifiedDiff(result.stdout);
      let lineNumber = -1;
      const stdout = result.stdout.split("\n").map(line => {
        const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
        if (hunk) lineNumber = Number(hunk[1]) - 1;
        if (lineNumber < 0 || (line[0] !== " " && line[0] !== "+")) return line;
        const oldLine = old.lines[lineNumber++ - old.firstLine];
        return oldLine !== undefined && line === `+${oldLine}` ? "+" : line;
      }).join("\n");
      return { ...result, stdout };
    },
  } });
}

/** Use the apply plan's owned fields for both fresh and recovered privacy previews. */
function importGatePlannedItems(planned: readonly PreparedGithubImport[], ids: ReadonlyMap<number, string>): TrackerGateInput["plannedItems"] {
  return planned.map(entry => ({
        itemId: ids.get(entry.issueNumber)!,
        fields: { ...entry.fidelity, type: entry.itemType, previous_type: entry.match?.type, title: entry.preserveContent ? entry.match!.title : entry.title, description: entry.preserveContent ? entry.match!.description : entry.description, body: entry.preserveContent ? entry.match!.body : entry.body, tags: entry.tags,
          assignee: entry.preserveContent ? entry.match!.assignee : entry.assignee, sprint: entry.preserveContent ? entry.match!.sprint : entry.milestone,
          comments: entry.syncAnnotations ? entry.comments.map(comment => ({
            author: comment.user?.login, text: comment.body, created_at: comment.created_at,
          })) : [] },
      }));
}

/** Native fields the importer replaces through its typed SDK update rows. */
const githubImportMoveUpdateFields = ["title", "description", "body", "tags", "assignee", "sprint", "type", "status"] as const;

/** Bind relocation approval to both the source document and the append-only history length. */
function githubImportMoveRevision(pmRoot: string, id: string, item: PmItem) {
  return { item, historyBytes: fs.statSync(sdkGetHistoryPath(pmRoot, id), { throwIfNoEntry: false })?.size };
}

/** One native source revision and the full path it may move to. */
interface GithubImportFileMove {
  source: string;
  destination: string;
  revision: ReturnType<typeof githubImportMoveRevision>;
}

/** Retain relocation approvals for the locked writer. */
interface GithubImportMoveProof {
  readonly moves: ReadonlyMap<string, GithubImportFileMove>;
  readonly dependencySnapshotWarning?: string;
  destination(id: string, type: unknown): string | undefined;
}

/** Bind one reverse move to the SDK's active rollback step and the live revision it owns. */
interface GithubImportMoveCompensation {
  id: string;
  targetUpdatedAt: string;
  revision: ReturnType<typeof githubImportMoveRevision>;
}

/** Read the rollback target and confirm that no other writer followed the type change. */
async function readGithubImportMoveCompensation(
  config: Pick<Parameters<typeof commitGithubImportTransactionUnchecked>[0], "pmRoot" | "transactionId" | "mutations">,
  stepId: string,
): Promise<GithubImportMoveCompensation | undefined> {
  const { pmRoot, transactionId, mutations } = config;
  const row = mutations[Number(stepId.split("-", 1)[0]) - 1];
  if (row?.op !== "update") return;
  const { id } = row;
  const journal = await readSdkJournal(pmRoot, transactionId);
  const targetUpdatedAt = String((ownValue(journal.compensationData, stepId) as { target_updated_at?: unknown } | undefined)?.target_updated_at);
  const { settings, types } = await readGithubWorkspace(pmRoot);
  const located = await sdkLocateItem(pmRoot, id, settings.id_prefix, settings.item_format, types.type_to_folder);
  if (!located) return;
  const { document } = await sdkReadLocatedItem(located, { schema: settings.schema });
  const history = await sdkReadHistorySnapshot(sdkGetHistoryPath(pmRoot, located.id), located.id);
  if (history.entries.at(-1)?.after_hash !== sdkHashDocument(document)) return;
  const lastForward = [...history.entries].reverse().find(entry => {
    return entry.op !== "restore" || transactionStepOf(entry, transactionId)?.endsWith(" compensate") !== true;
  });
  if (transactionStepOf(lastForward, transactionId) !== `bulk-item-transaction ${transactionId} ${stepId} apply`) return;
  return { id, targetUpdatedAt, revision: { item: { ...document.metadata, body: document.body },
    historyBytes: Buffer.byteLength(history.raw!) } };
}

/** Creation uses a new document or leaves an existing upsert target untouched. */
function writesGithubImportItemFile(row: GithubImportMutation): boolean {
  return row.op !== "create";
}

/** Recheck the authorized source at the native lock for every write to a new path. */
function guardGithubImportFileMove(
  pmRoot: string, target: GithubOwnedTarget, proof: GithubImportMoveProof,
  activeCompensation?: () => GithubImportMoveCompensation | undefined,
): GithubOwnedTarget {
  const { id } = target;
  return { ...target, verifyPeers: (peers, before, after) => {
    target.verifyPeers?.(peers, before, after);
    if (!before || !after) return;
    const destination = proof.destination(id, after.type);
    // The SDK refuses ambiguous physical paths before entering this hook. If
    // the unique item already occupies the destination, this is a same-file write.
    if (destination && fs.existsSync(destination)) return;
    assertGithubImportOwner(before, target, peers);
    const revision = githubImportMoveRevision(pmRoot, id, before);
    const compensation = activeCompensation?.();
    if (isDeepStrictEqual(compensation, { id, targetUpdatedAt: after.updated_at, revision })) return;
    const approved = proof.moves.get(id);
    if (!approved || approved.destination !== destination || !fs.existsSync(approved.source) ||
        !isDeepStrictEqual(approved.revision, revision)) {
      throw new GithubImportRecoveryError("github_import_plan_drift", `GitHub import target ${id} changed after relocation preflight. Re-plan before moving its item file.`);
    }
  } };
}

/** Item-file writes scheduled after the content transaction. */
interface GithubImportMoveSideData {
  repo: string;
  pendingAnnotations: PendingGithubAnnotations;
  itemIds: ReadonlyMap<number, string>;
  dependencyIssues?: readonly Pick<GhIssue, "number" | "body">[];
  listItemMetadata?: ImportRunDependencies["listItemMetadata"];
  dependencySnapshotWarning?: string;
}

/** Reuse the saved destinations and original side-data inputs during recovery. */
function replayFileMoveSideData(plan: GithubImportPlanRecord, itemIds: ReadonlyMap<number, string>,
  pendingAnnotations: PendingGithubAnnotations): GithubImportMoveSideData {
  const { repo, entries } = plan;
  return { repo, pendingAnnotations, itemIds, dependencyIssues: plan.linkDeps
    ? plan.dependencyIssues ?? entries.map(entry => ({ number: entry.issueNumber, body: entry.sourceBody ?? entry.body }))
    : undefined };
}

/** Source comments whose markers were missing when the import was planned. */
type PendingGithubAnnotations = ReadonlyMap<number, readonly GhComment[]>;

/** Authorize the exact set handed to the native writer, which deduplicates again under its lock. */
async function syncGithubImportEntryAnnotations(root: string, entry: PreparedGithubImport, owner: GithubOwnedTarget,
  pending: PendingGithubAnnotations, privacyRoot: string, staged = false) {
  const itemIds = new Map([[entry.issueNumber, owner.id]]);
  const writes = staged ? pending : await planPendingGithubAnnotations(root, [entry], itemIds);
  const comments = writes.get(entry.issueNumber);
  if (!comments) return { added: 0, failed: 0 };
  const moves = await preflightGithubImportFileMoves(await readGithubWorkspace(root), [],
    { repo: owner.repo, itemIds, pendingAnnotations: new Map([[entry.issueNumber, comments]]) }, privacyRoot);
  return syncGithubCommentsToAnnotations(owner.id, comments, root, entry.issueNumber,
    guardGithubImportFileMove(root, owner, moves), staged);
}

/** Read each annotation target before staging; the write still deduplicates under its lock. */
async function planPendingGithubAnnotations(pmRoot: string, entries: readonly PreparedGithubImport[],
  itemIds: ReadonlyMap<number, string>): Promise<PendingGithubAnnotations> {
  const pending = new Map<number, readonly GhComment[]>();
  for (const entry of entries) {
    if (!entry.syncAnnotations || !entry.comments.length) continue;
    const read = () => readStoredComments(itemIds.get(entry.issueNumber)!, pmRoot);
    const stored = await read().catch(error => {
      // Retry the observation once before authorizing any file move. Policy and
      // integrity refusals, and errors without a known I/O code, are not retried.
      if (classifyImportError(error, ["EAGAIN", "EBUSY", "EINTR", "EIO", "ESTALE"]) !== "recoverable-skip") throw error;
      return read();
    }).catch(error => {
      if (classifyImportError(error, ["item_not_found", "ENOENT"]) !== "recoverable-skip") {
        throwImportError(error, { diagnostic: `GitHub import could not read existing annotations for issue #${entry.issueNumber} during preflight.` });
      }
      return [];
    });
    const synced = extractSyncedCommentIds(stored);
    const missing = entry.comments.filter(comment => {
      if (synced.has(comment.id)) return false;
      synced.add(comment.id);
      return true;
    });
    if (missing.length) pending.set(entry.issueNumber, missing);
  }
  return pending;
}

/** Resolve annotation and dependency writes that can also materialize an existing item as TOON. */
async function githubImportSideFileWrites(pmRoot: string, input: GithubImportMoveSideData) {
  const { repo, itemIds, dependencyIssues, pendingAnnotations } = input;
  const ids = new Set([...pendingAnnotations.keys()].map(number => itemIds.get(number)!));
  let dependencySnapshotWarning = input.dependencySnapshotWarning;
  if (dependencyIssues && dependencySnapshotWarning === undefined) {
    const references = dependencyIssues.flatMap(issue => parseDependencyReferences(issue.body, repo));
    if (references.length) {
      const repositories = [repo, ...references.map(ref => ref.repo)];
      const ambiguous = new Map<string, string[]>();
      let metadata: DepLinkSnapshotItem[] | undefined;
      try {
        metadata = await (input.listItemMetadata ?? defaultDepLinkSdk().listAllItemMetadata)(pmRoot);
      } catch (error: unknown) {
        if (classifyImportError(error, dependencyReadFailures) !== "recoverable-skip") throwImportError(error);
        dependencySnapshotWarning = `dependency linking skipped: ${errorMessage(error)}`;
      }
      if (metadata) {
        const provenance = buildProvenanceIndexFromMetadata(metadata, ambiguous, repositories);
        for (const [number, id] of itemIds) {
          const key = `${repo.toLowerCase()}#${number}`;
          if (!ambiguous.has(key)) provenance.set(key, id);
        }
        for (const edge of planDependencyLinks(repo, dependencyIssues, provenance).edges) ids.add(edge.sourceId);
      }
    }
  }
  const rows = [...ids].map<GithubImportMutation>(id => ({ op: "update", id, options: {} }));
  return { rows, dependencySnapshotWarning };
}

/** Scan the retained fields of every existing item that the SDK will write to a different file. */
async function preflightGithubImportFileMoves(
  workspace: Awaited<ReturnType<typeof readGithubWorkspace>>,
  mutations: readonly GithubImportMutation[],
  sideData: GithubImportMoveSideData,
  privacyRoot = workspace.pmRoot,
): Promise<GithubImportMoveProof> {
  const { pmRoot, settings, types } = workspace;
  const typeNames = new Map(Object.entries(types.alias_to_type));
  const destination = (id: string, type: unknown) => {
    const canonical = String(normalizeImportValue("type", type, typeNames));
    if (typeof ownValue(types.type_to_folder, canonical) !== "string") return undefined;
    // The SDK's native mutation writer materializes TOON even when it read Markdown.
    return sdkGetItemPath(pmRoot, canonical, id, "toon", types.type_to_folder);
  };
  const moves = new Map<string, GithubImportFileMove>();
  const sources = new Map<string, { id: string; file: string; type: unknown; native: PmItem; retained: Record<string, unknown> } | null>();
  const plannedItems: { itemId: string; fields: Record<string, unknown> }[] = [];
  const sideWrites = await githubImportSideFileWrites(pmRoot, sideData);
  for (const row of [...mutations, ...sideWrites.rows]) {
    if (!writesGithubImportItemFile(row)) continue;
    const requestedType = row.op === "update" && typeof row.options?.type === "string" ? row.options.type : undefined;
    let source = sources.get(row.id);
    if (source === undefined) {
      const current = await sdkLocateItem(pmRoot, row.id, settings.id_prefix, settings.item_format, types.type_to_folder);
      if (current) {
        const { document } = await sdkReadLocatedItem(current, { schema: settings.schema });
        const native = { ...document.metadata, body: document.body };
        source = { id: current.id, file: current.itemPath, type: document.metadata.type, native, retained: native };
      } else source = null;
      sources.set(row.id, source);
    }
    if (!source && requestedType === undefined) continue;
    const type = requestedType ?? source!.type;
    const target = destination(source?.id ?? row.id, type);
    if (!target) throw new CommandError(`The destination type for GitHub import item ${row.id} is not registered.`, EXIT_CODE.USAGE);
    if (!source) continue;
    const fields = { ...source.retained };
    if (row.op === "update") {
      for (const field of githubImportMoveUpdateFields) if (ownValue(row.options, field) !== undefined) delete fields[field];
    } else if (row.op === "finalize") {
      for (const field of Object.keys({ ...row.set })) delete fields[field];
      for (const field of new Set(row.unset)) delete fields[field];
    }
    if (source.file !== target) {
      if (!moves.has(row.id)) moves.set(row.id, { source: source.file, destination: target, revision: githubImportMoveRevision(pmRoot, source.id, source.native) });
      // A later finalize row cannot sanitize the new file before the move writes it.
      plannedItems.push({ itemId: row.id, fields });
    }
    source.file = target;
    source.type = type;
    source.retained = fields;
  }
  if (plannedItems.length) {
    const report = runCommandTrackerGate({ pmRoot: privacyRoot, planOnly: true, plannedItems });
    if (report.verdict !== "pass") throw new GithubImportRecoveryError("github_import_preflight_failed", JSON.stringify({
      ...report, error: "pm github gate: FAIL before write (item relocation); no item file was moved.",
    }));
  }
  return { moves, destination, dependencySnapshotWarning: sideWrites.dependencySnapshotWarning };
}

/** Partition saved JSON by target without dropping unfamiliar fields from the privacy scan. */
function recoveryGateItems(plan: Record<string, unknown>, ids: ReadonlyMap<number, string>) {
  const items: { itemId: string; fields: Record<string, unknown> }[] = [];
  const envelope: Record<string, unknown> = Object.create(null);
  for (const [field, value] of Object.entries(plan)) {
    if (!Array.isArray(value) || !["entries", "dependencyIssues", "mutations", "itemIds"].includes(field)) {
      envelope[field] = value;
      continue;
    }
    for (const row of value as unknown[]) {
      let id: unknown;
      if (field === "itemIds" && Array.isArray(row)) id = row[1];
      if (isJsonRecord(row)) {
        const number = field === "dependencyIssues" ? row.number : row.issueNumber;
        id = field === "mutations" ? row.id : typeof number === "number" ? ids.get(number) : undefined;
        // A dependency source can fall outside the transaction's item targets.
        if (!id && field === "dependencyIssues") id = row.html_url;
      }
      items.push({ itemId: typeof id === "string" ? id : "", fields: { [field]: row } });
    }
  }
  items.push({ itemId: "", fields: envelope });
  return items;
}

/** Scan the rendered writes and all saved plan values before publication or replay. */
export function scanGithubImportPreflight(pmRoot: string, entries: readonly PreparedGithubImport[], mutations: readonly GithubImportMutation[] = [], persisted: unknown = { entries: entries.map(recoveryEntry), mutations }): ImportGateReceipt {
  const plan = isJsonRecord(persisted) ? persisted : { payload: persisted };
  const ids = new Map<number, string>();
  if (Array.isArray(plan.itemIds)) for (const pair of plan.itemIds) {
    if (Array.isArray(pair) && typeof pair[0] === "number" && typeof pair[1] === "string") ids.set(pair[0], pair[1]);
  }
  for (const entry of entries) if (!ids.has(entry.issueNumber)) {
    ids.set(entry.issueNumber, entry.match?.id ?? entry.fidelity?.github_url ?? `#${entry.issueNumber}`);
  }
  const plannedItems = [
    ...importGatePlannedItems(entries, ids)!,
    ...recoveryGateItems(plan, ids),
  ];
  if (plan.mutations !== mutations) {
    for (const mutation of mutations) plannedItems.push({ itemId: mutation.id, fields: { mutation } });
  }
  const report = runCommandTrackerGate({ pmRoot, planOnly: true, plannedItems });
  return { verdict: report.verdict, scanned_files: report.scanned_files, findings: report.findings.length, allowlisted: report.allowlisted, ...(report.findings.length ? { diagnostic: report } : {}) };
}

/** Preserve the shared redacted finding envelope in typed no-write privacy refusals. */
function githubImportPreflightRefusal(preflight: ImportGateReceipt): GithubImportRecoveryError {
  return new GithubImportRecoveryError("github_import_preflight_failed", JSON.stringify({
    ...preflight.diagnostic,
    error: "pm github gate: FAIL before write (privacy preflight); no item or recovery plan was written.",
  }));
}

/** Require the saved-plan scan and read-time live relocation scan before admitting a selected replay. */
export function assertGithubImportReplayPreflight(pmRoot: string, record: GithubImportPlanRecord): void {
  assertGithubImportReplayPlanPrivacy(pmRoot, record);
  const refusal = recoveryMoveRefusals.get(record);
  if (refusal) throw refusal.error;
}

/** A saved passing verdict and a fresh scan of the replay payload are required to resume any plan. */
function assertGithubImportReplayPlanPrivacy(pmRoot: string, record: GithubImportPlanRecord): void {
  if (record.preflight?.verdict !== "pass") throw new GithubImportRecoveryError("github_import_preflight_failed", `Transaction ${record.transactionId} has a failed or missing saved privacy preflight. Review the original plan and establish a passing preflight before explicit recovery.`);
  const current = scanGithubImportPreflight(pmRoot, record.entries, record.mutations, { ...record, entries: record.entries.map(recoveryEntry) });
  if (current.verdict !== "pass") throw new GithubImportRecoveryError("github_import_preflight_failed", JSON.stringify({ ...current.diagnostic, error: `Transaction ${record.transactionId} failed its replay privacy preflight. Recovery stopped.` }));
}

/** Use one typed refusal for unavailable or changed evidence in a snapshot-bound import. */
function refuseImportSourceDrift(): never {
  throw createPmCliExpectedError("GitHub import source drift: the selected issues, comments or closure evidence no longer match the preview. Start a new gated preview; this import wrote no tracker changes.", {
    context: { code: "github_import_source_drift" },
  });
}

/** Render the fields a plain import replaces on its first mirror write. */
function plainGithubMirrorUpdate(entry: PreparedGithubImport): Record<string, unknown> {
  const { title, description, body, assignee, milestone, issueNumber } = entry;
  return { title, description, body, ...importTagOptions(entry), message: `Re-imported from GitHub #${issueNumber}`,
    ...(assignee ? { assignee } : {}), ...(milestone ? { sprint: milestone } : {}) };
}

/** The SDK stores its independently enforced workflow policy at this tracker-relative path. @internal */
export function hasWorkflowPolicy(pmRoot: string): boolean {
  return fs.existsSync(path.join(pmRoot, "schema", "policies.json"));
}

/** A recoverable per-issue failure in the ordinary importer's best-effort batch. */
class PlainImportStepError extends CommandError {}

/** Build the ordinary importer's native content row. */
function plainGithubContentRow(id: string, entry: PreparedGithubImport, workspace: Awaited<ReturnType<typeof readGithubWorkspace>>):
  Extract<BulkItemMutation, { op: "create" | "update" }> | undefined {
  const { match, issueNumber, assignee, milestone } = entry;
  if (entry.linkOnly || entry.preserveContent) {
    return importTagArguments(entry).length ? { op: "update", id, options: importTagOptions(entry) } : undefined;
  }
  if (match?.id) return { op: "update", id, options: plainGithubMirrorUpdate(entry) };
  return { op: "create", id, options: {
    title: entry.title, description: entry.description, body: entry.body, ...importTagOptions(entry),
    ...(assignee ? { assignee } : {}), ...(milestone ? { sprint: milestone } : {}),
    type: entry.itemType, author: "pm-github", status: githubStatusIsTerminal(entry.status, workspace.statuses) ? "open" : entry.status,
    ...githubImportCreateOptions(workspace.settings.governance.create_mode_default, entry, `Imported from GitHub #${issueNumber}`),
  } };
}

/** Ask the SDK which native closure rows policy refuses before any live write. */
async function planGithubClosureDeferrals(workspace: Awaited<ReturnType<typeof readGithubWorkspace>>, repo: string,
  entries: PreparedGithubImport[], ids: ReadonlyMap<number, string>, opts: ImportOptions) {
  const { pmRoot, settings, statuses } = workspace;
  if (!sdkOwnsFinalization || !hasWorkflowPolicy(pmRoot)) return;
  const candidates = new Map<string, PreparedGithubImport>();
  const rows: GithubImportMutation[] = [];
  for (const entry of [...entries].sort((a, b) => a.issueNumber - b.issueNumber)) {
    if (!isNewGithubClosure(entry, statuses)) continue;
    const id = ids.get(entry.issueNumber)!;
    candidates.set(id, entry);
    if (opts.atomic) {
      rows.push(...buildGithubAtomicRows(repo, [entry], workspace, settings.id_prefix, sdkNormalizeItemId).mutations);
    } else {
      const content = plainGithubContentRow(id, entry, workspace);
      if (content) rows.push(content);
      rows.push(buildGithubFinalizeMutation(entry, id, statuses, false));
    }
  }
  const registrations = getActiveExtensionRegistrations();
  while (candidates.size) {
    const mutations = rows.filter(row => candidates.has(row.id));
    try {
      // The usual preflight and commit still run the project's mutation guards.
      await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, () => {
        setActiveExtensionRegistrations(registrations);
        return sdkPreviewItemMutations({ pmRoot, transactionId: `github-closure-preview-${crypto.randomUUID()}`,
          author: "pm-github", mutations: githubImportSdkMutations({ mutations, finalization: "transaction" }), ...githubImportControls });
      });
      break;
    } catch (error) {
      const refusal = primaryImportRefusal(error);
      if (!isPmCliExpectedError(refusal)) break;
      const { transaction_operation: operation, policy_violations: violations = [], policy_violation_count: count = violations.length } = refusal.context;
      if (refusal.code === "workflow_policy_audit_failed") throwImportError(refusal, { preview: true });
      if (!operation) break;
      const entry = candidates.get(operation.id)!;
      candidates.delete(operation.id);
      if (refusal.code !== "workflow_policy_refused" || operation.op !== "finalize") continue;
      const policies = violations.map(({ policy_id, rule, missing_fields }) => ({ policy_id, rule, missing_fields }));
      const status = entry.match?.status;
      entries[entries.indexOf(entry)] = {
        ...entry,
        status: status && !githubStatusIsTerminal(status, statuses) ? canonicalGithubStatus(status, statuses) : "open",
        deferClosure: { fields: [...new Set(policies.flatMap(policy => policy.missing_fields))], policies, policy_violation_count: count },
      };
    }
  }
}

/** Separate new terminal transitions from edits to an existing closure. */
function isNewGithubClosure(entry: PreparedGithubImport, statuses: GithubStatusRegistry): boolean {
  const { match, fidelity } = entry;
  if (entry.linkOnly || fidelity?.github_state !== "closed") return false;
  if (!match || !githubStatusIsTerminal(match.status, statuses) || match.github_state === "open") return true;
  const before = normalizeImportValue("github_closed_at", match.github_closed_at);
  const next = normalizeImportValue("github_closed_at", fidelity.github_closed_at);
  return canonicalGithubStatus(entry.status, statuses) !== canonicalGithubStatus(match.status, statuses) ||
    (typeof before === "number" && typeof next === "number" && before !== next);
}

/** Return the same curation evidence for fresh imports and journal replay. */
function githubClosureCuration(entries: readonly PreparedGithubImport[], ids: ReadonlyMap<number, string>): { needs_curation?: GithubClosureCuration[] } {
  const deferred = entries.flatMap(entry => {
    if (!entry.deferClosure) return [];
    const { fields, policies, policy_violation_count } = entry.deferClosure;
    return [{ item: ids.get(entry.issueNumber)!, issue: entry.issueNumber, fields, policies, policy_violation_count }];
  });
  return deferred.length ? { needs_curation: deferred } : {};
}

/** Name the refused transition without rendering policy prose or item content. */
function reportGithubClosureDeferrals(repo: string, closures: readonly GithubClosureCuration[] = [], dryRun = false): void {
  for (const { issue, item, fields, policies, policy_violation_count } of closures) {
    const detail = policies.map(policy => `${policy.policy_id} (${policy.rule})`).join(", ");
    const missing = fields.length ? ` Missing: ${fields.join(", ")}.` : "";
    const omitted = policy_violation_count - policies.length;
    console.error(`${dryRun ? "[dry-run] Would defer" : "Deferring"} GitHub closure for ${repo}#${issue} (${item}): workflow_policy_refused: ${detail}.${missing}${omitted > 0 ? ` ${omitted} more policy violation(s) omitted.` : ""}`);
  }
}

/** Apply one ordinary mirror's content and source lifecycle, retaining the existing native item type. */
async function applyPlainImportEntry(pmRoot: string, repo: string, entry: PreparedGithubImport, workspace: Awaited<ReturnType<typeof readGithubWorkspace>>, preview = false, moves?: GithubImportMoveProof) {
  const { match, issueNumber, assignee, fidelity } = entry;
  const id = match?.id ?? deriveAtomicItemId(repo, issueNumber, workspace.settings.id_prefix, sdkNormalizeItemId);
  const owner = githubImportTarget(repo, entry, id, !match?.id, preview ? workspace.pmRoot : pmRoot);
  const target = moves ? guardGithubImportFileMove(pmRoot, owner, moves) : owner;
  return withCurrentImportBindings(pmRoot, repo, [target], async () => {
    const types = new Map(Object.entries(workspace.types.alias_to_type));
    if (match?.id && closedMirrorLabelFields(entry, types, workspace.statuses, "plain")) {
      const current = await captureGithubImportMatch(id, { ...workspace, pmRoot });
      const fields = closedMirrorLabelFields({ ...entry, match: current }, types, workspace.statuses, "plain");
      if (!fields) throw closureEvidenceChanged(id);
      const { head, hash: expectedHash } = importSnapshots.get(current)!;
      try {
        await persistImportFidelity(pmRoot, id, fidelity!, false, false, undefined, false, { ...target, expectedHash }, {
          fields, verify: async () => {
            if (await closureHistoryHead(pmRoot, id) !== head) throw closureEvidenceChanged(id);
          },
        });
      } catch (error) {
        const diagnostic = preview && isGithubMutationGuardRefusal(error) ? "GitHub import: 1 planned write(s) failed during preflight." : undefined;
        throwImportError(error, { preview, diagnostic });
      }
      return id;
    }
    const linked = entry.linkOnly || entry.preserveContent;
    const preflightDiagnostic = preview ? "GitHub import: 1 planned write(s) failed during preflight." : undefined;
    const content = plainGithubContentRow(id, entry, workspace);
    if (content) {
      const { op: action, options } = content;
      const hash = await withReservedIdRepair([target], () => readGithubImportOwner(pmRoot, target));
      try {
        await withReservedIdRepair([target], () => mutateGithubOwnedItem(pmRoot, target, action, options, hash));
      } catch (error) {
        const linkFailure = linked ? `Could not link GitHub issue #${issueNumber} to its existing owner.` : undefined;
        if (classifyImportError(error, ["unknown_item_type", "lock_conflict", "lock_lost", "ownership_conflict"]) !== "recoverable-skip") {
          throwImportError(error, { preview, diagnostic: isGithubMutationGuardRefusal(error) ? linkFailure ?? preflightDiagnostic : undefined });
        }
        await withReservedIdRepair([target], () => readGithubImportOwner(pmRoot, target));
        if (linkFailure) throw new CommandError(linkFailure);
        throw new PlainImportStepError(`#${issueNumber}: ${action} failed — ${errorMessage(error)}`);
      }
    }
    try {
      await persistImportFidelity(pmRoot, id, fidelity!, Boolean(entry.linkOnly), false, assignee, entry.preserveContent,
        target, undefined, entry.deferClosure ? entry.status : undefined);
    } catch (error) {
      const cancelFailure = githubStatusKind(entry.status, workspace.statuses) === "canceled" ? `Could not cancel GitHub issue #${issueNumber}.` : undefined;
      // A failed finalizer leaves an incomplete mirror and stops the entire import.
      throwImportError(error, { preview, diagnostic: isGithubMutationGuardRefusal(error) ? cancelFailure ?? preflightDiagnostic : undefined });
    }
    return id;
  });
}

/**
 * Run the full GitHub issue import flow.
 *
 * Idempotent: items already linked by explicit provenance to a fetched issue are
 * UPDATEd; new issues are created. Honors `--atomic` (one crash-resumable
 * transaction) versus the per-item `pm` mutation path, optional `--link-deps`,
 * and `--dry-run`. With `--gate` the plan is verified (completeness + provenance
 * idempotency) BEFORE any mutation, and the proposed tracker change is scanned
 * by the fail-closed privacy gate AFTER it — a gated failure exits non-zero so
 * a caller never commits or pushes the change. Returns a structured result and
 * throws {@link CommandError} (with a semantic exit code) on failure.
 *
 * @param repoArg - The `owner/repo` to import from.
 * @param pmPath - Workspace root or pm data dir.
 * @param opts - Normalized import options.
 * @param deps - Injectable collaborators (token resolver, fetchers, etc.) for tests.
 */
export async function runImport(
  repoArg: string | undefined,
  pmPath: string,
  opts: ImportOptions,
  dependencies: ImportRunDependencies = {},
) {
  if (!repoArg || !repoArg.includes("/")) {
    throw new CommandError(
      "Usage: pm github import <owner/repo> [--all|--state open|closed|all] " +
        "[--labels bug,enhancement] [--since <iso>] [--assignee <login>] " +
        "[--milestone <name>] [--include-prs] [--skip-drafts] [--with-comments] " +
        "[--comments-mode body|annotations|both] [--atomic] [--issue <N[,N...]> | --limit <n>] " +
        "[--link-deps] [--gate] [--dry-run] [--type <type>]",
      EXIT_CODE.USAGE,
    );
  }
  const repo = repoArg;
  const recoveryRoot = sdkResolvePmRoot(process.cwd(), pmPath);
  const recovered = await resumePendingGithubImport(recoveryRoot, repo, { gate: opts.gate, requireGitGate: opts.gate }, async record => {
    if (opts.expectSource !== undefined) refuseSnapshotRecovery();
    if (opts.dryRun) throw new GithubImportRecoveryError("github_import_plan_pending", `Transaction ${record.transactionId} must replay its original plan before a fresh preview. Retry without --dry-run.`);
  }, undefined, opts.dryRun);
  if (recovered) {
    if (opts.gate) {
      await verifyRecoveredImportOwners(recoveryRoot, repo, recovered.itemIds);
      gateImportWrites(recoveryRoot);
    }
    reportGithubClosureDeferrals(repo, recovered.needs_curation);
    return { transactionId: recovered.transactionId, recovered: recovered.recovered, recoveredItems: recovered.recoveredItems,
      imported: recovered.imported, updated: recovered.updated, adopted: 0, skipped: 0, atomic: true, replayedOriginalPlan: true,
      ...(recovered.needs_curation ? { needs_curation: recovered.needs_curation } : {}),
      ...(recovered.commentWriteFailures ? { commentWriteFailures: recovered.commentWriteFailures } : {}),
      ...(recovered.addedComments ? { addedComments: recovered.addedComments } : {}), ...depLinkResultFields(recovered.depLink), ...localIssueReferenceReceipt(recovered.referenceLinks) };
  }
  const selectedNumbers = opts.issue === undefined ? undefined : parseIssueNumbers(repo, opts.issue);

  const token = (dependencies.resolveToken ?? resolveGitHubToken)();
  console.error(
    `Fetching issues from ${repo}…${token ? "" : " (unauthenticated — 60 req/hr)"}`,
  );

  let fetched: GhIssue[];
  let missingIssues: number[] = [];
  try {
    if (selectedNumbers) {
      ({ issues: fetched, missingIssues } = await fetchSelectedIssues(repo, selectedNumbers, opts, token));
    } else {
      fetched = await (dependencies.fetchIssues ?? fetchAllIssues)(repo, opts, token);
    }
  } catch (err: unknown) {
    if (classifyImportError(err) === "fatal-propagate") throwImportError(err);
    const msg = errorMessage(err);
    if (isGithubHttpRefusal(err)) {
      const exitCode = err.code === "github_api_http_404" ? EXIT_CODE.NOT_FOUND : EXIT_CODE.GENERIC_FAILURE;
      throw createPmCliExpectedError(`Failed to fetch issues from ${repo}: ${msg}`, { exitCode, context: err.context });
    }
    throw new CommandError(`Failed to fetch issues from ${repo}: ${msg}`, EXIT_CODE.GENERIC_FAILURE, err);
  }
  if (opts.expectSource !== undefined && missingIssues.length > 0) refuseImportSourceDrift();

  const eligible = applyClientFilters(fetched, opts);
  const filtered = opts.limit === undefined ? eligible : eligible.slice(0, opts.limit);
  const fetchFields = {
    ...(opts.limit === undefined ? {} : { limit: opts.limit, truncated: eligible.length > opts.limit }),
    ...(missingIssues.length === 0 ? {} : { missingIssues }),
  };
  if (opts.limit !== undefined && eligible.length > opts.limit) console.error(`Issue list truncated at --limit ${opts.limit}.`);

  /** Check the source evidence before any item or journal is written. */
  const sourceReceipt = (entries: readonly PreparedGithubImport[]) => {
    if (!opts.gate && opts.expectSource === undefined) return {};
    const assignmentIntent = [...filtered].sort((a, b) => a.number - b.number)
      .map(issue => [issue.number, issue.assignee === undefined ? ["omitted"] : ["supplied", issue.assignee?.login ?? null]]);
    const snapshot = crypto.createHash("sha256").update(importSourceSnapshot(repo, filtered, missingIssues, entries))
      .update(JSON.stringify(assignmentIntent)).digest("hex");
    if (opts.expectSource !== undefined && opts.expectSource !== snapshot) refuseImportSourceDrift();
    return { source_snapshot: snapshot };
  };

  if (filtered.length === 0) {
    const source = sourceReceipt([]);
    console.error("No issues found.");
    // Even a no-op gated import must prove the workspace is gateable (a Git work
    // tree the scanner can read), so the empty-change gate scan runs here too.
    const emptyGateReceipt = opts.gate && !opts.dryRun ? gateImportWrites(pmPath) : undefined;
    if (opts.dryRun && (opts.atomic || missingIssues.length > 0)) {
      return {
        dryRun: true,
        wouldImport: 0,
        wouldUpdate: 0,
        wouldAdopt: 0,
        wouldSkip: 0,
        ...(opts.atomic ? { atomic: true } : {}),
        ...fetchFields,
        ...source,
      };
    }
    return { imported: 0, updated: 0, adopted: 0, skipped: 0, ...fetchFields, ...source, ...(emptyGateReceipt ? { gate: emptyGateReceipt } : {}) };
  }

  console.error(`Found ${filtered.length} issue(s).`);

  const requireStagedPolicy = opts.gate || (opts.linkDeps && opts.expectSource !== undefined) || (opts.dryRun && hasWorkflowPolicy(recoveryRoot));
  const selected = (pmRoot: string) => runSelectedImport({
    repo, pmRoot, sourceRoot: recoveryRoot, opts, dependencies, filtered, token, fetchFields, sourceReceipt, requireStagedPolicy,
  });
  // Even a native corpus read can populate derived caches in an unprimed tracker.
  return opts.dryRun && requireStagedPolicy
    ? withIsolatedGithubTracker(recoveryRoot, selected)
    : withGithubMutationGuards(recoveryRoot, () => selected(recoveryRoot));
}

/** Apply the native create scorer and its configured strict threshold/limit without starting a transaction. */
function githubImportDuplicatePreflight(workspace: Awaited<ReturnType<typeof readGithubWorkspace>>, ownership: GithubOwnershipIndex, repo: string, adoptCited: boolean) {
  const policy = workspace.settings.governance;
  const refusals: string[] = [];
  return {
    refusals,
    async create(issue: GhIssue, title: string) {
      const key = `${repo.toLowerCase()}#${issue.number}`;
      const delivery = issue.pull_request ? undefined : deliveryReferenceAdoption(ownership, key, adoptCited);
      if (!delivery && policy.duplicate_detection_mode !== "strict") return;
      const { items } = await findSimilarItems({ title }, {
        pmRoot: workspace.pmRoot, threshold: policy.duplicate_detection_threshold, limit: policy.duplicate_detection_limit,
      });
      const deliveryDuplicate = delivery && items.some(item => item.id === delivery.item.id);
      if (deliveryDuplicate && delivery.allowed) return delivery.item;
      if (!deliveryDuplicate && (policy.duplicate_detection_mode !== "strict" || items.length === 0)) return;
      const idAndRemedy = items.map(({ id }) => {
        const candidate = ownership.byId.get(id);
        const references = candidate ? deliveryReferenceKeys(candidate).map(value => `gh:${value}`) : [];
        const label = references.length ? `${id} (${references.join(", ")})` : id;
        const link = candidate && (candidate === delivery?.item || references.length === 0 && canFirstLinkDelivery(candidate, ownership))
          ? renderPmCommand([...repairScopeArgs(githubInvocationPath()), "update", id, "--field", `github_url=${issue.html_url}`, "--field", `github_number=${issue.number}`])
          : undefined;
        return link ? `${label}: if this is the intended owner, run \`${link}\`` : `${label}: review its existing ownership`;
      });
      refusals.push(`#${issue.number}: ${idAndRemedy.join("; ")}`);
    },
  };
}

/** Plan a fetched batch against one tracker, using its original Git repository for tags and the privacy allowlist. */
async function runSelectedImport({ repo, pmRoot, sourceRoot, opts, dependencies, filtered, token, fetchFields, sourceReceipt, requireStagedPolicy }: {
  repo: string; pmRoot: string; sourceRoot: string; opts: ImportOptions; dependencies: ImportRunDependencies;
  filtered: GhIssue[]; token: string | undefined; fetchFields: { limit?: number; truncated?: boolean; missingIssues?: number[] };
  requireStagedPolicy: boolean;
  sourceReceipt: (entries: readonly PreparedGithubImport[]) => { source_snapshot?: string };
}) {
  // Build the idempotency index once up-front — including for a dry run. Skipping
  // it on a non-atomic dry run made every issue look like a create, so the preview
  // reported "would import N, skip 0" where the real run performs updates for
  // already-linked issues. A preview that overstates creates reads as "this will
  // duplicate my whole tracker" and is the one thing --dry-run exists to rule out.
  const workspace = await readGithubWorkspace(pmRoot);
  const typeNames = new Map(Object.entries(workspace.types.alias_to_type));
  /** Read the complete raw corpus in-process, retaining all provider metadata and bodies. */
  const readImportItems = async (): Promise<PmItem[]> => {
    if (dependencies.readItems) return dependencies.readItems(pmRoot);
    return readGithubItems(pmRoot);
  };
  const existingItems = await readImportItems();
  const identityConflictFields: { identity_conflicts?: LegacyGithubIdentityConflict[] } = {};
  const ownership = buildGithubOwnershipIndex(existingItems, [repo]);
  const importTargets = new Set(filtered.map(issue => `${repo.toLowerCase()}#${issue.number}`));
  warnGithubOwnershipScope(ownership, existingItems.filter(item => ownershipStateOf(ownership, item).claims.some(key => importTargets.has(key))));
  const existing = indexByImportIdentity(existingItems, ownership, importTargets);
  /** Confirmed export bindings are durable identity for the exported issue; index them once per snapshot. */
  const exportBindings = new Map<number, PmItem>();
  const itemsById = new Map(existingItems.flatMap(item => item.id ? [[item.id, item] as const] : []));
  for (const binding of readExportBindings(pmRoot, repo)) {
    const key = `${binding.repo}#${binding.number}`;
    if (!importTargets.has(key)) continue;
    const bound = itemsById.get(binding.id);
    if (!bound) continue;
    if (exportBindings.has(binding.number)) {
      throw new GithubImportOwnershipError(bound.id!, key, [`${key} claimed by ${exportBindings.get(binding.number)!.id}`]);
    }
    exportBindings.set(binding.number, bound);
  }
  const duplicatePreflight = opts.gate ? githubImportDuplicatePreflight(workspace, ownership, repo, opts.adoptCited === true) : undefined;
  const fidelityContext = { statuses: workspace.statuses, items: existingItems, ownership, exportBindings, preflightCreate: duplicatePreflight?.create,
    snapshotWorkspace: opts.atomic && (requireStagedPolicy || !opts.dryRun) ? workspace : undefined, releases: readImportReleases(sourceRoot),
    timeline: dependencies.fetchIssueTimeline ?? (dependencies.fetchIssues ? async () => [] : fetchImportTimeline) };

  let imported = 0;
  let updated = 0;
  let adopted = 0;
  let skipped = 0;
  // Planned native comments the write phase could not land (contended lock,
  // refused add, unparsable created id). Ungated runs warn and continue; gated
  // runs add this to the plan-divergence refusal at the end.
  let commentWriteFailures = 0;
  let addedComments = 0;

  let commandMoves: GithubImportMoveProof | undefined;
  // Plan every import BEFORE any mutation, including ungated citation refusals.
  // The same prepare step builds every entry up front, so gated completeness
  // (every fetched issue accounted for exactly once) and idempotency (every
  // re-import lands on exactly one provenance-tagged item) are proven while
  // the tracker is still untouched. Both checks throw before any write.
  let gatePlan: readonly PreparedGithubImport[] | undefined;
  let gateCompleteness: ImportPlanCompletenessReceipts | undefined;
  let gateIdempotency: ImportIdempotencyReceipts | undefined;
  let gatePlanByNumber: Map<number, PreparedGithubImport> | undefined;
  const itemIds = new Map<number, string>();
  let sourceFields: ReturnType<typeof sourceReceipt>;
  const citationCandidates: (CitationCandidate & { issue: number })[] = [];
  let citationReceipt: { citation_candidates?: typeof citationCandidates } = {};
  let closureCuration: GithubClosureCuration[];
  {
    const planned: PreparedGithubImport[] = [];
    const skippedNumbers: number[] = [];
    const ambiguous: AmbiguousCitationPlan[] = [];
    for (const issue of filtered) {
      let entry: PreparedGithubImport | undefined;
      try {
        entry = await prepareGithubImport(
          issue,
          repo,
          opts,
          token,
          existing.get(`${repo.toLowerCase()}#${issue.number}`),
          dependencies.fetchIssueComments,
          fidelityContext,
        );
      } catch (error) {
        if (classifyImportError(error, ["ambiguous_citation"]) !== "recoverable-skip" || !(error instanceof AmbiguousCitationError)) throwImportError(error);
        ambiguous.push(error.entry);
        for (const candidate of error.entry.citation_candidates ?? []) citationCandidates.push({ issue: issue.number, ...candidate });
        continue;
      }
      if (!entry) {
        skippedNumbers.push(issue.number);
        continue;
      }
      planned.push(entry);
      for (const candidate of entry.citation_candidates ?? []) citationCandidates.push({ issue: issue.number, ...candidate });
    }
    if (citationCandidates.length > 0) citationReceipt = { citation_candidates: citationCandidates };
    if (ambiguous.length > 0) {
      const refusal = { code: "ambiguous_citation", blocked: true, plan: ambiguous, ...citationReceipt };
      if (!opts.dryRun) throw new CommandError(JSON.stringify(refusal));
      for (const entry of ambiguous) console.error(`[dry-run] #${entry.issue} ambiguous_citation: ${entry.candidates.join(", ")}. ${entry.remedy}`);
      return { dryRun: true, wouldImport: 0, wouldUpdate: 0, wouldAdopt: 0, wouldSkip: skippedNumbers.length,
        ...(opts.atomic ? { atomic: true } : {}), ...refusal, ...fetchFields };
    }
    if (duplicatePreflight?.refusals.length) {
      throw createPmCliExpectedError(`GitHub import duplicate preflight refused before any tracker write:\n${duplicatePreflight.refusals.join("\n")}`,
        { exitCode: EXIT_CODE.GENERIC_FAILURE, context: { code: "likely_duplicate" } });
    }
    sourceFields = sourceReceipt(planned);
    const ownership = planned.length ? await readGithubOwnershipSnapshot(pmRoot, [repo]) : buildGithubOwnershipIndex([], [repo]);
    for (const entry of planned) {
      const id = entry.match?.id ?? deriveAtomicItemId(repo, entry.issueNumber, workspace.settings.id_prefix, sdkNormalizeItemId);
      itemIds.set(entry.issueNumber, id);
      const target = githubImportTarget(repo, entry, id, !entry.match?.id, pmRoot);
      await withReservedIdRepair([target], () => readGithubImportOwner(pmRoot, target, ownership));
      if (!entry.match?.id) assertGithubImportOwner({ id: target.id, author: "pm-github", description: entry.description, tags: importTagValues(entry) }, target);
    }
    if (opts.gate) {
      gateCompleteness = verifyImportPlanCompleteness(filtered, planned, skippedNumbers);
    }
    if (opts.gate || planned.some(entry => entry.identity?.via === "citation")) {
      gateIdempotency = verifyImportIdempotency(existingItems, planned, repo, fidelityContext.ownership);
    }
    skipped = skippedNumbers.length;
    if (opts.atomic && planned.length) {
      const preflight = scanGithubImportPreflight(sourceRoot, planned, [], { entries: planned.map(recoveryEntry), itemIds: [...itemIds], ...(opts.linkDeps ? { dependencyIssues: filtered } : {}) });
      if (preflight.verdict !== "pass") throw githubImportPreflightRefusal(preflight);
    }
    if (opts.gate) {
      const plannedItems = importGatePlannedItems(planned, itemIds);
      if (opts.dryRun) assertImportWriteGate({ pmRoot: sourceRoot, planOnly: true, plannedItems });
      else {
        const replacements = new Map(planned.flatMap(entry =>
          entry.match?.id && !entry.linkOnly && !entry.preserveContent ? [[entry.match.id, entry.body] as const] : []));
        await assertGithubImportGitGate(workspace, replacements, plannedItems);
      }
    }
    await planGithubClosureDeferrals(workspace, repo, planned, itemIds, opts);
    closureCuration = githubClosureCuration(planned, itemIds).needs_curation ?? [];
    gatePlan = planned;
    gatePlanByNumber = new Map(planned.map((entry) => [entry.issueNumber, entry]));
    reportGithubClosureDeferrals(repo, closureCuration, opts.dryRun);
  }

  const strictCreate = workspace.settings.governance.create_mode_default === "strict";
  /** Plain updates preserve the current type while atomic updates carry the requested type. */
  const isUnchanged = (entry: PreparedGithubImport) => importEntryUnchanged(entry, typeNames, workspace.statuses, opts.atomic);
  const deferredMirrors = strictCreate ? gatePlan!.filter(entry => !entry.match?.id) : [];
  if (strictCreate) {
    console.error(`pm github import preflight: strict creation policy — ${deferredMirrors.length} issue(s) will be admitted with deferrals.`);
  }
  const needsCuration = new Map(closureCuration.map(row => [row.issue, row]));
  const curation = opts.gate ? deferredMirrors.map(entry => {
    const closure = needsCuration.get(entry.issueNumber);
    needsCuration.delete(entry.issueNumber);
    return {
      ...closure,
      item: deriveAtomicItemId(repo, entry.issueNumber, workspace.settings.id_prefix, sdkNormalizeItemId),
      issue: entry.issueNumber,
      fields: [...new Set([...githubImportDeferredFields(entry), ...(closure?.fields ?? [])])],
    };
  }) : [];
  curation.push(...needsCuration.values());
  const curationReceipt = curation.length ? { needs_curation: curation } : {};

  // Preview output omits unscanned PR-title quotes and private provider close text.
  const fidelityPlan = () => gatePlan!.map(entry => {
    const source = entry.fidelity!;
    const reason = source.github_close_reason.split(" (", 1)[0]!;
    const preservesBody = entry.linkOnly || entry.preserveContent;
    const plannedType = entry.match && (preservesBody || !opts.atomic) ? entry.match.type : entry.itemType;
    return { issue: entry.issueNumber, item: entry.match?.id,
      previous_type: entry.match?.type, type: normalizeImportValue("type", plannedType, typeNames),
      github_comments: {
        embedded_in_body: !preservesBody && entry.body !== entry.sourceBody ? entry.comments.length : 0,
        mirrored_as_annotations: entry.syncAnnotations ? entry.comments.length : 0,
      },
      action: isUnchanged(entry) ? "unchanged" : entry.identity?.via === "citation" ? "adopt" : entry.linkOnly ? "link" : entry.match?.id ? "update" : "create", status: entry.status,
      ...source, github_close_reason: reason,
      created_at: entry.linkOnly || entry.preserveContent ? entry.match!.created_at : source.github_created_at,
      updated_at_policy: "sdk-mutation-clock; source in github_updated_at",
      closed_at: entry.deferClosure ? undefined : entry.linkOnly ? entry.match!.closed_at : importFidelityFields(source, false, entry.preserveContent ? entry.match : undefined).closed_at,
      close_reason: entry.deferClosure ? undefined : entry.linkOnly ? "preserved-provider-owner" : entry.preserveContent ? "preserved-local-owner" : reason,
      release: entry.deferClosure ? entry.match?.release : entry.linkOnly ? "preserved-provider-owner" : entry.preserveContent ? "preserved-local-owner" : source.github_release,
      identity: entry.deferClosure && entry.identity?.conflict
        ? { ...entry.identity, conflict: { ...entry.identity.conflict, rule: "defer-by-workflow-policy" } } : entry.identity,
      ...(entry.citation_candidates ? { citation_candidates: entry.citation_candidates } : {}) };
  });
  const mirrors = gatePlan!.filter(canLinkImportReferences).map(entry => ({
    issue: entry.issueNumber,
    item: entry.match?.id ?? deriveAtomicItemId(repo, entry.issueNumber, workspace.settings.id_prefix, sdkNormalizeItemId),
  }));
  const referencePlan = planImportReferences(existingItems, repo, mirrors, gatePlan!);
  const adoptionCount = gatePlan!.filter(entry => entry.identity?.via === "citation").length;
  const planFields = { ...identityConflictFields, ...curationReceipt, ...sourceFields, ...(opts.gate || adoptionCount > 0 || citationCandidates.length > 0 ? { plan: fidelityPlan() } : {}), ...citationReceipt };
  const gatePlanFields = { ...planFields, ...(opts.gate ? { gate: { completeness: gateCompleteness, idempotency: gateIdempotency, scan: opts.dryRun ? "plan" : "post-write" } } : {}) };
  if (!gatePlan!.length && (opts.atomic || opts.gate)) {
    if (!opts.dryRun) throw new CommandError(`Imported 0 issue(s); ${skipped} failed.`);
    console.error(`[dry-run] ${opts.atomic ? "Atomic plan would" : "Would"} import 0, update 0, skip ${skipped}.`);
    return { dryRun: true, wouldImport: 0, wouldUpdate: 0, wouldAdopt: 0, wouldSkip: skipped,
      ...(opts.atomic ? { atomic: true } : {}), ...fetchFields, ...gatePlanFields };
  }

  const pendingAnnotations = await planPendingGithubAnnotations(pmRoot, gatePlan!, itemIds);
  if (!opts.dryRun) await dependencies.afterAnnotationPlan?.();
  const syncEntryComments = (root: string, entry: PreparedGithubImport, id: string, staged = false) =>
    syncGithubImportEntryAnnotations(root, entry, githubImportTarget(repo, entry, id), pendingAnnotations, sourceRoot, staged);
  /** Count native comment mutations separately from item content updates. */
  const mirrorAnnotations = async (entry: PreparedGithubImport, id: string) => {
    const receipt = await syncEntryComments(pmRoot, entry, id);
    commentWriteFailures += receipt.failed;
    addedComments += receipt.added;
  };

  const strictCreatePreflight = opts.gate && workspace.settings.governance.duplicate_detection_mode === "strict" &&
    gatePlan!.some(entry => !entry.match?.id);
  const validateWorkflowPolicy = opts.dryRun || hasWorkflowPolicy(pmRoot) || strictCreatePreflight;
  const edgeRun = { gated: opts.gate, sourceBound: opts.expectSource !== undefined };

  let stagedDepLink: DepLinkResult | undefined;
  let stagedMutationWarning: string | undefined;
  let stagedSideWritesDeferred = false;
  const dependencyReads = { listItemMetadata: dependencies.listItemMetadata };
  /** Run the staged edge pass after the item and annotation mutations it depends on. */
  const stageDependencyLinks = async (root: string) => {
    if (opts.linkDeps && commandMoves?.dependencySnapshotWarning === undefined) {
      stagedDepLink = await linkImportedDependencies(repo, filtered, root, dependencyReads, undefined, { ...edgeRun, phase: "staged" });
    }
  };
  /** Combine edge-pass and file-preflight evidence without counting staged writes as live edges. */
  const dependencyWarning = () => stagedDepLink?.snapshotWarning ?? commandMoves?.dependencySnapshotWarning ??
    (opts.linkDeps ? stagedMutationWarning : undefined);
  /** Report verification only after every applicable pre-write check has passed. */
  const reportVerifiedPlan = (mutationGuardsDeferred = false) => {
    const warning = dependencyWarning();
    const failures = stagedDepLink?.failures.length ?? 0;
    if (opts.gate && mutationGuardsDeferred) console.error("pm github gate: mutation guards run on apply.");
    if (stagedSideWritesDeferred) console.error("pm github gate: dependency and citation guards deferred to apply after pending annotations.");
    if (stagedMutationWarning) console.error(`pm github gate: mutation validation unavailable — ${stagedMutationWarning}`);
    if (warning !== undefined) console.error(`--link-deps: dependency validation unavailable — ${warning}`);
    else if (failures > 0) console.error(`--link-deps: dependency validation incomplete — ${failures} failure(s).`);
    else if (opts.gate && !mutationGuardsDeferred && !stagedMutationWarning && !stagedSideWritesDeferred) console.error(
      `pm github gate: plan verified — ${gateCompleteness!.planned} planned, ${gateCompleteness!.skipped} skipped, ` +
      `${gateIdempotency!.matched_by_provenance} matched by provenance, ${gateIdempotency!.adopted} adopted, ${gateIdempotency!.new_entries} new.`);
  };

  const moveSideData = { repo, itemIds, pendingAnnotations,
    dependencyIssues: opts.linkDeps ? filtered : undefined, listItemMetadata: dependencies.listItemMetadata };

  if (opts.atomic) {
    // The gated pipeline already prepared every entry (and counted its skips)
    // during the pre-mutation plan phase; reuse that plan verbatim so the write
    // phase cannot diverge from the verified plan.
    const prepared: PreparedGithubImport[] = [...gatePlan!];

    // Preserve the complete ordered plan while a transaction is resumable.
    // Otherwise omit each normalized no-op, including in mixed batches.
    const changed = (await listUnfinishedGithubImports(pmRoot)).length > 0 ? prepared
      : prepared.filter(entry => !isUnchanged(entry));
    const changedAdoptions = changed.filter(entry => entry.identity?.via === "citation").length;
    const transaction = withPendingImportAnnotations(withImportReferences(changed, prepared, referencePlan), prepared, pendingAnnotations);
    if (opts.dryRun || opts.linkDeps || pendingAnnotations.size) {
      const { mutations } = buildGithubAtomicRows(repo, transaction, workspace, workspace.settings.id_prefix, sdkNormalizeItemId);
      commandMoves = await preflightGithubImportFileMoves(workspace, mutations, moveSideData, sourceRoot);
    }
    const transactionOptions = { gate: opts.gate, requireFreshSource: opts.expectSource !== undefined, linkDeps: opts.linkDeps, dependencyIssues: filtered,
      dependencySnapshotWarning: commandMoves?.dependencySnapshotWarning };
    const hasPlannedMutations = transaction.length > 0 || opts.linkDeps || pendingAnnotations.size > 0;
    if (requireStagedPolicy && validateWorkflowPolicy && hasPlannedMutations) {
      const validate = async (root: string) => {
        if (transaction.length) {
          const missingHistory = opts.dryRun && transaction.find(entry => entry.match && !isImportSideWriteOnly(entry) &&
            importSnapshots.get(entry.match)?.head === hashClosureHistoryHead());
          if (missingHistory && !strictCreatePreflight) {
            // The real SDK requires history for a restorable update. Keep the
            // read-only projection available for legacy items without it.
            stagedMutationWarning = `Item ${missingHistory.match!.id} has no restorable history.`;
            return;
          }
          const result = await previewGithubTransaction(root, repo, transaction, transactionOptions, sourceRoot, dependencyReads, pendingAnnotations);
          failClosedOnPlanDivergence(true, 0, 0, result.commentWriteFailures ?? 0);
          stagedDepLink = result.depLink;
          return;
        }
        for (const entry of prepared) if (pendingAnnotations.has(entry.issueNumber)) {
          const receipt = await syncEntryComments(root, entry, entry.match!.id!, true);
          failClosedOnPlanDivergence(true, 0, 0, receipt.failed);
        }
        await stageDependencyLinks(root);
      };
      if (opts.dryRun) await validate(pmRoot);
      else await withIsolatedGithubTracker(pmRoot, validate);
    }
    reportVerifiedPlan(hasPlannedMutations && !validateWorkflowPolicy);
    if (opts.dryRun) {
      imported = changed.filter((entry) => !entry.match?.id).length;
      updated = changed.length - imported - changedAdoptions;
      for (const entry of prepared) {
        const action = !changed.includes(entry) ? "unchanged" : entry.identity?.via === "citation" ? "adopt" : entry.match?.id ? "update" : "import";
        console.error(`  [dry-run][atomic] #${entry.issueNumber} ${action}: ${opts.gate ? "(gated title)" : entry.title} (${entry.status})`);
      }
      console.error(
        `[dry-run] Atomic plan would import ${imported}, update ${updated}, skip ${skipped}. Adopt ${adoptionCount}.`,
      );
      if (opts.linkDeps) {
        console.error(
          `[dry-run] --link-deps: ${countDependencyRefCandidates(repo, filtered)} candidate reference(s) parsed; ` +
            `source tracker edges are written only on apply.`,
        );
      }
      return {
        dryRun: true,
        wouldImport: imported,
        wouldUpdate: updated,
        wouldAdopt: adoptionCount,
        wouldSkip: skipped,
        atomic: true,
        ...(opts.linkDeps ? { wouldLinkDependencyCandidates: countDependencyRefCandidates(repo, filtered) } : {}),
        ...gatePlanFields,
        ...(stagedMutationWarning ? { mutationValidation: "unavailable", mutationValidationWarning: stagedMutationWarning } : {}),
        ...dependencyPreviewFields(stagedDepLink, dependencyWarning()),
        ...localIssueReferenceReceipt(referencePlan),
        ...fetchFields,
      };
    }

    // Mixed create/update batches can select a fresh journal after the first
    // apply. Replaying an otherwise identical SDK UPDATE advances updated_at.
    // Never hide an interrupted journal behind the unchanged-state shortcut.
    const unchanged = transaction.length === 0;
    const result: Omit<GithubImportCommitResult, "transactionId"> & { transactionId?: string } = unchanged ? { transactionId: undefined, recovered: false, recoveredItems: undefined, imported: 0, updated: 0,
      itemIds: new Map(prepared.map(entry => [entry.issueNumber, entry.match!.id!])) }
      : await (dependencies.commitAtomic ? dependencies.commitAtomic(pmRoot, repo, transaction)
        : runGithubAtomicImport(pmRoot, repo, transaction, { ...transactionOptions, requireGitGate: opts.gate }, pendingAnnotations));
    for (const entry of prepared) if (!changed.includes(entry)) result.itemIds.set(entry.issueNumber, entry.match!.id!);
    if (opts.gate) verifyImportedProvenance(await readImportItems(), prepared, repo);
    // Planned native comments are part of the verified plan: a contended lock,
    // a refused add, or a committed entry whose created id is missing from the
    // post-commit routing map all leave planned comments unwritten, so they are
    // counted and gated runs fail closed below instead of exiting clean.
    commentWriteFailures = "commentWriteFailures" in result ? result.commentWriteFailures ?? 0 : 0;
    addedComments = "addedComments" in result ? result.addedComments ?? 0 : 0;
    const synchronized = new Set("annotationIssueNumbers" in result ? result.annotationIssueNumbers : []);
    for (const entry of prepared) {
      const comments = entry.syncAnnotations ? entry.comments : [];
      if (!comments.length || synchronized.has(entry.issueNumber)) continue;
      const itemId = result.itemIds.get(entry.issueNumber);
      if (itemId) {
        await mirrorAnnotations(entry, itemId);
      } else {
        commentWriteFailures += comments.length;
      }
    }
    failClosedOnPlanDivergence(opts.gate, skipped, skipped, commentWriteFailures);
    const referenceLinks = result.referenceLinks ?? [];
    if (unchanged) console.error("No item transaction was needed for this atomic import.");
    else if (result.recovered) {
      console.error(
        `Atomic import recovered transaction ${result.transactionId} covering ${result.recoveredItems ?? prepared.length} item(s).`,
      );
    } else {
      console.error(
        `Atomically imported ${result.imported} new, updated ${result.updated} existing, skipped ${skipped}.`,
      );
    }
    const atomicDepLink = "depLink" in result && result.depLink ? result.depLink : opts.linkDeps
      ? await linkImportedDependencies(repo, filtered, pmRoot, dependencies, commandMoves, { ...edgeRun, phase: "live" })
      : undefined;
    reportDepLink(atomicDepLink);
    // itemIds is an internal post-commit routing map for native comments. Maps
    // serialize as `{}` in JSON, so keep it out of the public command result.
    // Gated pipeline, phase 2 — the writes are on disk but nothing is committed
    // or pushed; scan the proposed tracker change now and fail closed.
    const gateReceipt = opts.gate ? gateImportWrites(pmRoot) : undefined;
    return {
      transactionId: result.transactionId,
      ...(unchanged && addedComments === 0 && commentWriteFailures === 0 && !atomicDepLink?.linked && !atomicDepLink?.policyRefusals ? { unchanged: true } : {}),
      ...localIssueReferenceReceipt(referenceLinks),
      recovered: result.recovered,
      imported: result.imported,
      updated: result.updated - (result.recovered ? 0 : changedAdoptions),
      adopted: result.recovered ? 0 : changedAdoptions,
      ...(result.recoveredItems !== undefined ? { recoveredItems: result.recoveredItems } : {}),
      skipped,
      atomic: true,
      ...(commentWriteFailures ? { commentWriteFailures } : {}),
      ...(addedComments > 0 ? { addedComments } : {}),
      ...depLinkResultFields(atomicDepLink),
      ...fetchFields,
      ...planFields,
      ...(gateReceipt ? { gate: gateReceipt } : {}),
    };
  }

  commandMoves = opts.gate ? await preflightGithubImportFileMoves(workspace, gatePlan!.flatMap(entry => {
    const id = entry.match?.id;
    if (!id || isUnchanged(entry)) return [];
    return [{ op: "update" as const, id, options: entry.linkOnly || entry.preserveContent ? importTagOptions(entry) : plainGithubMirrorUpdate(entry) }];
  }), moveSideData, sourceRoot) : undefined;
  // Plain apply cannot roll back a partially applied item batch. Gated writes
  // validate it even when the only restrictions come from mutation guards.
  if ((requireStagedPolicy || (!opts.dryRun && validateWorkflowPolicy)) &&
      (referencePlan.length || opts.linkDeps || pendingAnnotations.size || gatePlan!.some(entry => !isUnchanged(entry)))) {
    const validate = async (root: string) => {
      const stagedItemIds = new Map<number, string>();
      for (const entry of gatePlan!) {
        let id = entry.match?.id;
        if (!isUnchanged(entry)) {
          try {
            id = await applyPlainImportEntry(root, repo, entry, workspace, true);
          } catch (error) {
            if (classifyImportError(error, ["github_import_step_failed"]) !== "recoverable-skip" || !(error instanceof PlainImportStepError)) throwImportError(error);
            if (!opts.gate) continue;
            throw new CommandError(`pm github gate: 1 planned write(s) failed during preflight. ${error.message}`);
          }
        }
        stagedItemIds.set(entry.issueNumber, id!);
      }
      // Policy-free apply attempts pending annotations once in the live phase.
      if (!validateWorkflowPolicy && pendingAnnotations.size) {
        stagedSideWritesDeferred = true;
        return;
      }
      for (const [number, id] of stagedItemIds) if (pendingAnnotations.has(number)) {
        const receipt = await syncEntryComments(root, gatePlanByNumber!.get(number)!, id, true);
        failClosedOnPlanDivergence(opts.gate, 0, 0, receipt.failed);
      }
      await stageDependencyLinks(root);
      await applyLocalIssueReferences(root, repo, mirrors, referencePlan);
    };
    if (opts.dryRun) await validate(pmRoot);
    else await withIsolatedGithubTracker(pmRoot, validate);
  }

  reportVerifiedPlan();
  const finalizedItemIds = new Map<number, string>();
  for (const issue of filtered) {
    const entry = gatePlanByNumber!.get(issue.number);
    if (!entry) continue;
    const changed = !isUnchanged(entry);
    if (opts.dryRun) {
      if (!changed) continue;
      const labels = issue.labels.map(label => label.name).filter(Boolean);
      const action = entry.identity?.via === "citation" ? "adopt" : entry.match?.id ? "update" : "import";
      const metadata = !opts.gate && labels.length ? `${entry.status}, ${labels.join(",")}` : entry.status;
      console.error(`  [dry-run] #${issue.number} ${action}: ${opts.gate ? "(gated title)" : entry.title} (${metadata})`);
    } else {
      let id = entry.match?.id;
      if (changed) {
        try {
          id = await applyPlainImportEntry(pmRoot, repo, entry, workspace, false, commandMoves);
        } catch (error) {
          if (classifyImportError(error, ["github_import_step_failed"]) !== "recoverable-skip" || !(error instanceof PlainImportStepError)) throwImportError(error);
          console.error(error.message);
          skipped++;
          continue;
        }
      }
      finalizedItemIds.set(entry.issueNumber, id!);
      if (!changed) continue;
    }
    if (entry.identity?.via === "citation") adopted++;
    else if (entry.match?.id) updated++;
    else imported++;
  }

  if (opts.dryRun) {
    console.error(`[dry-run] Would import ${imported}, update ${updated}, skip ${skipped}. Adopt ${adopted}.`);
    if (opts.linkDeps) {
      console.error(
        `[dry-run] --link-deps: ${countDependencyRefCandidates(repo, filtered)} candidate reference(s) parsed; ` +
          `source tracker edges are written only on apply.`,
      );
    }
    return {
      dryRun: true,
      wouldImport: imported,
      wouldUpdate: updated,
      wouldAdopt: adopted,
      wouldSkip: skipped,
      ...(opts.linkDeps ? { wouldLinkDependencyCandidates: countDependencyRefCandidates(repo, filtered) } : {}),
      ...gatePlanFields,
      ...dependencyPreviewFields(stagedDepLink, dependencyWarning()),
      ...localIssueReferenceReceipt(referencePlan),
      ...fetchFields,
    };
  }

  for (const [number, id] of finalizedItemIds) {
    await mirrorAnnotations(gatePlanByNumber!.get(number)!, id);
  }
  console.error(`Imported ${imported} new, updated ${updated} existing, adopted ${adopted}, skipped ${skipped}.`);
  if (imported === 0 && updated === 0 && adopted === 0 && skipped > 0) {
    throw new CommandError(`Imported 0 issue(s); ${skipped} failed.`);
  }
  // A gated import is all-or-nothing in effect: a planned write that failed
  // (an update, close or reopen reconciliation) or a planned native comment
  // that was not written leaves the tracker different from the verified plan,
  // and provenance alone cannot see that, because the item still carries its
  // tag. Fail closed before anything can be pushed.
  failClosedOnPlanDivergence(
    opts.gate,
    gateCompleteness?.skipped ?? skipped,
    skipped,
    commentWriteFailures,
  );
  const depLink = opts.linkDeps
    ? await linkImportedDependencies(repo, filtered, pmRoot, dependencies, commandMoves, { ...edgeRun, phase: "live" })
    : undefined;
  reportDepLink(depLink);
  const referenceLinks = await applyGithubImportReferences(pmRoot, repo, mirrors, referencePlan);
  // Gated pipeline, phase 2 — the writes are on disk but nothing is committed or
  // pushed; scan the proposed tracker change now and fail closed.
  if (opts.gate) verifyImportedProvenance(await readImportItems(), gatePlan!, repo);
  const gateReceipt = opts.gate ? gateImportWrites(pmRoot) : undefined;
  return { imported, updated, adopted, skipped, ...(commentWriteFailures ? { commentWriteFailures } : {}),
    ...(addedComments > 0 ? { addedComments } : {}), ...fetchFields, ...depLinkResultFields(depLink), ...localIssueReferenceReceipt(referenceLinks), ...planFields, ...(gateReceipt ? { gate: gateReceipt } : {}) };
}

/** Report snapshot availability, staged edge failures, and unresolved references in a preview. */
function dependencyPreviewFields(result: DepLinkResult | undefined, warning: string | undefined): Record<string, unknown> {
  if (warning !== undefined) return { dependencyValidation: "unavailable", dependencyLinkFailures: [warning] };
  if (!result) return {};
  return { unresolvedDependencyRefs: result.unresolved,
    ...(result.failures.length > 0 ? { dependencyValidation: "incomplete", dependencyLinkFailures: result.failures } : {}) };
}

/**
 * Emit the human-readable `--link-deps` summary to stderr.
 *
 * Import progress is written to stderr so stdout stays reserved for the
 * structured result; this prints the linked-edge count, unresolved refs, and
 * any ordering-cycle warnings or per-edge failures.
 */
function reportDepLink(result: DepLinkResult | undefined): void {
  if (!result) return;
  const parts = [`linked ${result.linked} dependency edge(s)`];
  if (result.unresolved > 0) parts.push(`${result.unresolved} unresolved ref(s)`);
  console.error(`--link-deps: ${parts.join(", ")}.`);
  for (const warning of result.orderingCycleWarnings) console.error(`  ⚠ ${warning}`);
  for (const failure of result.failures) {
    const prefix = failure === result.snapshotWarning ? "⚠" : "✗ link failed:";
    console.error(`  ${prefix} ${failure}`);
  }
}

/**
 * The public, JSON-serializable slice of a `--link-deps` result.
 *
 * Kept flat and omitted entirely when the pass did not run, so the default
 * import result is unchanged.
 */
function depLinkResultFields(
  result: DepLinkResult | undefined,
): Record<string, unknown> {
  if (!result) return {};
  return {
    linkedDependencies: result.linked,
    unresolvedDependencyRefs: result.unresolved,
    orderingCycleWarnings: result.orderingCycleWarnings,
    ...(result.failures.length > 0 ? { dependencyLinkFailures: result.failures } : {}),
    ...(result.snapshotWarning !== undefined ? { dependencyValidation: "unavailable" } : {}),
    ...(result.policyRefusals ? { dependencyPolicyRefusals: result.policyRefusals } : {}),
  };
}

/**
 * Fail a gated import when the writes diverged from the verified plan.
 *
 * A gated import is all-or-nothing in effect: a planned item write that failed
 * (an update, close or reopen reconciliation), a planned native comment that
 * was not written, or a comment collection left unreachable by an unparsable
 * created id all leave the tracker different from the verified plan — and
 * provenance alone cannot see that, because the item still carries its tag and
 * missing content cannot leak anything into the post-write privacy scan. Both
 * the non-atomic and the atomic import path funnel their divergence here and
 * fail closed before anything can be pushed; ungated imports already warned.
 *
 * @param gate - Whether the import runs gated; ungated runs never throw here.
 * @param plannedSkipped - Issues the verified plan already accounted as skipped.
 * @param actualSkipped - Issues the write phase actually skipped.
 * @param commentFailures - Planned native comments that were not written.
 * @throws CommandError when any planned write or comment failed on a gated run.
 */
function failClosedOnPlanDivergence(
  gate: boolean,
  plannedSkipped: number,
  actualSkipped: number,
  commentFailures: number,
): void {
  const failed = actualSkipped - plannedSkipped + commentFailures;
  if (!gate || failed <= 0) return;
  throw new CommandError(
    `pm github gate: ${failed} planned write(s) failed; the tracker does not match the verified plan. Nothing may be pushed.`,
  );
}

// ---------------------------------------------------------------------------
// Sync core — push pm status changes back to GitHub (close / reopen)
// ---------------------------------------------------------------------------

/**
 * The state that GitHub shows for an item. A canceled item is closed as not planned, because the import reads that back
 * as canceled. GitHub uses the reason only when the state changes, so an issue that is closed already keeps its own.
 */
function githubIssueState(item: PmItem, statuses?: GithubStatusRegistry): GithubIssueState {
  if (!githubStatusIsTerminal(item.status, statuses)) return { state: "open" };
  return { state: "closed", ...(githubStatusKind(item.status, statuses) === "canceled" ? { state_reason: "not_planned" as const } : {}) };
}

/**
 * One pm → GitHub issue state-change proposed by {@link planSync}.
 *
 * `from`/`to` are GitHub issue states; the executor only PATCHes when GitHub's
 * live state disagrees with `to`.
 */
export interface SyncPlanEntry {
  /** pm item id driving the proposed change. */
  id: string;
  /** GitHub issue number to PATCH. */
  number: number;
  /** Item title, surfaced in progress output. */
  title: string;
  /** GitHub state assumed before the write (the inverse of `to`; re-checked live). */
  from: "open" | "closed";
  /** Desired GitHub state derived from the pm status. */
  to: "open" | "closed";
}

/**
 * Require every requested item before a remote sync or export can begin.
 *
 * @param items - Complete local corpus.
 * @param requested - Selected ids, or an empty list for the complete corpus.
 * @returns Matched items in corpus order.
 * @throws CommandError when any requested identity is absent.
 */
function requireRequestedItems<TItem extends PmItem>(items: TItem[], requested: string[]): TItem[] {
  const scoped = scopeItemsByIds(items, requested.length > 0 ? requested : undefined);
  if (scoped.missing.length > 0) throw new CommandError(`--ids included unknown pm item id(s): ${scoped.missing.join(", ")}`, EXIT_CODE.NOT_FOUND);
  return scoped.selected;
}

/** Legacy option retained for compatibility; tags always remain references. */
export interface UpstreamIdentityOptions { allowReferenceTags?: boolean; corpus?: readonly PmItem[]; pmRoot?: string }

/** Resolve one upstream target per item and reject competing owners before any remote write. */
function upstreamTargets(items: readonly PmItem[], repo: string, ownership: GithubOwnershipIndex): Map<string, number> {
  const targets = new Map<string, number>();
  for (const item of items) {
    if (!item.id) continue;
    for (const key of githubOwnedIdentityKeys(item, ownership, repo)) {
      if (key.slice(0, key.lastIndexOf("#")) === repo.toLowerCase()) targets.set(item.id, Number(key.slice(key.lastIndexOf("#") + 1)));
    }
  }
  return targets;
}

/** Add confirmed bindings from live peers without granting a binding-only item native Status authority. */
function statusSyncOwnership(corpus: readonly PmItem[], repo: string, pmRoot?: string): GithubOwnershipIndex {
  const ids = new Set(corpus.map(item => item.id));
  const recorded = pmRoot ? readExportBindings(pmRoot, repo).filter(binding => ids.has(binding.id)) : [];
  return buildGithubOwnershipIndex([...corpus, ...recorded.map(binding => ({
    id: binding.id, github_repo: binding.repo, github_number: binding.number,
  }))], [repo]);
}

/** Re-resolve current ownership immediately before sending an upstream write. */
export async function assertCurrentUpstreamTarget(pmRoot: string, repo: string, entry: { id?: string; number?: number }, options: UpstreamIdentityOptions): Promise<PmItem> {
  const corpus = await readGithubItems(pmRoot);
  const item = corpus.find(item => item.id === entry.id);
  if (!item) throw new GithubImportOwnershipError(entry.id ?? "<unknown>", `${repo.toLowerCase()}#${entry.number ?? "new"}`, ["missing tracker item"]);
  const ownership = statusSyncOwnership(corpus, repo, sdkResolvePmRoot(process.cwd(), pmRoot));
  const keys = githubOwnedIdentityKeys(item, ownership);
  const current = keys.filter(key => key.startsWith(`${repo.toLowerCase()}#`)).map(key => Number(key.split("#")[1]))[0];
  if (current !== entry.number) throw new GithubImportOwnershipError(item.id!, `${repo.toLowerCase()}#${entry.number ?? "new"}`, githubOwnershipClaims(item).claims);
  return item;
}

/** Reject a changed selected item under its lease without parsing the peer corpus a second time. */
async function assertNativeStatusSyncTarget(workspace: Awaited<ReturnType<typeof readGithubWorkspace>>,
  repo: string, entry: SyncPlanEntry,
): Promise<void> {
  const { pmRoot, settings, types } = workspace;
  const located = await locateItem(pmRoot, entry.id, settings.id_prefix, settings.item_format, types.type_to_folder);
  if (!located) throw new GithubImportOwnershipError(entry.id, `${repo.toLowerCase()}#${entry.number}`, ["missing tracker item"]);
  const { document } = await readLocatedItem(located, { schema: settings.schema });
  assertGithubImportOwner({ ...document.metadata, body: document.body }, { id: entry.id, repo, number: entry.number });
}

/** Fence REST writes with the item-ID lease shared by ordinary pm mutations. */
async function withNativeRestIssueTarget<T>(root: string, repo: string, entry: { id?: string; number?: number }, run: () => Promise<T>): Promise<T> {
  const id = entry.id;
  if (!id || id.includes("/") || id.includes("\\") || id.includes("\0")) {
    throw new GithubImportOwnershipError(id ?? "<unknown>", repo, ["missing tracker item"]);
  }
  const { locks, governance } = await sdkReadSettings(root);
  const lease = await acquireLockLease(root, id, locks.ttl_seconds, "pm-github:rest-issue", false, governance.force_required_for_stale_lock, locks.wait_ms);
  try { return await lease.fence(run); }
  finally { await lease.release(); }
}

/** Build the pm → GitHub state plan from the same explicit ownership resolver used by export.
 * Only items that own an issue in `repo` get an entry, by import or because someone set
 * its `github_url`; a reference tag alone owns nothing. The plan records the issue's current state as the opposite of the
 * desired one, because GitHub's own state is not read here. */
export function planSync(items: PmItem[], repo: string, statuses?: GithubStatusRegistry, options: UpstreamIdentityOptions = {}): SyncPlanEntry[] {
  const ownership = statusSyncOwnership(options.corpus ?? items, repo, options.pmRoot);
  for (const item of items) githubOwnedIdentityKeys(item, ownership);
  warnGithubOwnershipScope(ownership, items);
  const targets = upstreamTargets(items, repo, ownership);
  return items.flatMap(item => {
    const number = item.id ? targets.get(item.id) : undefined;
    if (number === undefined) return [];
    const desired = githubIssueState(item, statuses).state;
    return [{ id: item.id!, number, title: item.title ?? "(untitled)", from: desired === "open" ? "closed" : "open", to: desired }];
  });
}

/** Command handler for `pm github sync`: preview or apply the pm → GitHub issue
 * sync plan, scoped by --ids and honoring --dry-run / --apply. Each issue's live
 * state is read before any write; an issue that cannot be read, or already has
 * the desired state, is counted as skipped. Applying needs a token, a preview
 * does not. */
async function runSync(ctx: CommandHandlerContext) {
  const options = ctx.options;
  const repo = optionString(options, "repo") || (ctx.args[0] as string | undefined);
  const dryRun = optionEnabled(options, "dry-run", "dryRun");
  const idsProvided = optionProvided(options, "ids");
  const scopedIds = optionCsv(options, "ids");

  if (!repo || !repo.includes("/")) {
    throw new CommandError(
      "Usage: pm github sync --repo <owner/repo> [--dry-run]  " +
        "(pushes pm item status to the linked GitHub issue: close/reopen)",
      EXIT_CODE.USAGE,
    );
  }
  if (idsProvided && scopedIds.length === 0) {
    throw new CommandError(
      "--ids requires at least one pm item id (comma-separated), e.g. --ids pm-123,pm-456.",
      EXIT_CODE.USAGE,
    );
  }

  const token = resolveGitHubToken();
  if (!token && !dryRun) {
    throw new CommandError(
      "pm github sync needs a GitHub token to mutate issues " +
        "(set GITHUB_TOKEN/GH_TOKEN or run `gh auth login`). Use --dry-run to preview without a token.",
      EXIT_CODE.USAGE,
    );
  }

  const corpus = await readGithubItems(ctx.pm_root);
  const conflictFields: { identity_conflicts?: LegacyGithubIdentityConflict[] } = {};
  const selected = requireRequestedItems(corpus, scopedIds);
  const workspace = await readGithubWorkspace(ctx.pm_root);
  const plan = planSync(selected, repo, workspace.statuses, { corpus, pmRoot: workspace.pmRoot, allowReferenceTags: optionEnabled(options, "allow-reference-tags", "allowReferenceTags") });

  if (plan.length === 0) {
    const scopeNote = scopedIds.length > 0 ? ` from --ids (${scopedIds.join(", ")})` : "";
    console.error(
      `No pm items${scopeNote} linked to ${repo}. Set github_url explicitly or use pm github import ${repo} --gate --adopt-cited for eligible items. ` +
        `Reference tags grant no GitHub write authority.`,
    );
    return {
      ...conflictFields,
      synced: 0,
      skipped: 0,
      planned: 0,
      ...(scopedIds.length > 0 ? { scoped_ids: scopedIds } : {}),
    };
  }

  let synced = 0;
  let skipped = 0;
  for (const entry of plan) {
    /** Preserve the per-item read failure receipt for either status lookup. */
    const readState = async (): Promise<GhIssue | undefined> => {
      try {
        const { body } = await fetchJSON(`${githubApiBase()}/repos/${repo}/issues/${entry.number}`, token);
        return JSON.parse(body) as GhIssue;
      } catch (err: unknown) {
        console.error(`#${entry.number}: could not read upstream state — ${errorMessage(err)}`);
        skipped++;
        return undefined;
      }
    };
    // Probe before taking a lease so missing issues never block native mutations.
    const preview = await readState();
    if (!preview) continue;
    if (dryRun) {
      if (preview.state === entry.to) { skipped++; continue; }
      console.error(`  [dry-run] #${entry.number} "${entry.title}": ${preview.state} → ${entry.to}`);
      synced++;
      continue;
    }
    try {
      await withGithubOwnershipLock(workspace.pmRoot, () => withNativeRestIssueTarget(workspace.pmRoot, repo, entry, async () => {
        const ownerOptions = { allowReferenceTags: optionEnabled(options, "allow-reference-tags", "allowReferenceTags") };
        await assertNativeStatusSyncTarget(workspace, repo, entry);
        const current = await readState();
        if (!current) return;
        const item = await assertCurrentUpstreamTarget(workspace.pmRoot, repo, entry, ownerOptions);
        const wanted = githubIssueState(item, workspace.statuses), desired = wanted.state;
        if (current.state === desired) { skipped++; return; }
        try {
          await request("PATCH", `${githubApiBase()}/repos/${repo}/issues/${entry.number}`, token, JSON.stringify(wanted));
          console.error(`#${entry.number} "${entry.title}": ${current.state} → ${desired}`);
          synced++;
        } catch (err: unknown) {
          console.error(`#${entry.number}: PATCH failed — ${errorMessage(err)}`);
          skipped++;
        }
      }));
    } catch (err: unknown) {
      if (!isPmCliExpectedError(err) || err.code !== "lock_conflict") throw err;
      console.error(`#${entry.number}: skipped — item lease is held by another writer.`);
      skipped++;
    }
  }

  if (dryRun) {
    console.error(`[dry-run] Would update ${synced} issue(s) on ${repo}; ${skipped} already in sync/failed.`);
    return {
      ...conflictFields,
      dryRun: true,
      wouldSync: synced,
      skipped,
      planned: plan.length,
      ...(scopedIds.length > 0 ? { scoped_ids: scopedIds } : {}),
    };
  }
  console.error(`Synced ${synced} issue(s) on ${repo}; skipped ${skipped}.`);
  return { ...conflictFields, synced, skipped, planned: plan.length, ...(scopedIds.length > 0 ? { scoped_ids: scopedIds } : {}) };
}

// ---------------------------------------------------------------------------
// Export core — render pm items as a GitHub-issues payload
// ---------------------------------------------------------------------------

/** What an export writes to the GitHub issue of one pm item. GitHub creates every issue
 * open, so a finished item's new issue is closed by a second request. `state_reason` marks
 * the issue of a canceled item as not planned. */
export interface GithubExportPayload {
  title: string;
  body: string;
  labels: string[];
  state: "open" | "closed";
  state_reason?: "not_planned";
}

/** The part of an issue that says whether the work is over, and why. */
type GithubIssueState = Pick<GithubExportPayload, "state" | "state_reason">;

/** Convert a pm item into the GitHub issue create/update payload, dropping
 * internal provenance tags from labels and applying the optional label map.
 * Falls back to the description when the body is empty and to "(untitled)"
 * when no title exists, because GitHub rejects an empty title. */
function itemToGithubPayload(item: PmItem, labelMap?: Map<string, string>, statuses?: GithubStatusRegistry): GithubExportPayload {
  // Drop our internal provenance tags from exported labels, then apply any
  // user-supplied label mapping (pm tag → GitHub label). Both issue provenance
  // (`gh:owner/repo#N`) and project provenance (`gh-project:owner/number#itemId`)
  // are stripped, but only via strict anchored matching — user labels that
  // merely contain similar text (e.g. `gh-project-notes`) are preserved.
  const labels = (item.tags ?? []).filter(
    (t) => !githubProvenanceTagShape.test(t.trim()) && !parseProjectItemTag(t),
  );
  return {
    title: item.title ?? "(untitled)",
    body: item.body || item.description || "",
    labels: applyLabelMap(labels, labelMap),
    ...githubIssueState(item, statuses),
  };
}

/** A native export creates, updates a known issue, or holds an unresolved delivery.
 * A `reconcile` entry carries no issue number and is never written: the item's
 * delivery target could not be resolved, so the plan reports it for review. */
export interface ExportPlanEntry {
  id?: string;
  /** Preserve the native target across JSON serialization without exposing a tracker path. */
  target_repo?: string | null;
  action: "create" | "update" | "reconcile";
  number?: number;
  payload: GithubExportPayload;
}

/** Build one export entry per selected item: an update for an issue the item
 * already owns, a create for an item with no recorded delivery, or a reconcile
 * entry for a delivery whose target is unresolved. The complete ownership
 * snapshot is retained to refuse competing peers before each upstream write. */
export function buildExportPlan(
  items: PmItem[],
  repo: string | undefined,
  labelMap?: Map<string, string>,
  statuses?: GithubStatusRegistry,
  options: UpstreamIdentityOptions & { pmRoot?: string } = {},
): ExportPlanEntry[] {
  const repoLc = repo?.toLowerCase();
  const corpus = options.corpus ?? items;
  const bindings = new Map<string, number | null>();
  const recordedOwners: PmItem[] = [];
  if (repoLc && options.pmRoot) {
    const root = sdkResolvePmRoot(process.cwd(), options.pmRoot);
    for (const item of corpus) {
      if (!item.id) continue;
      const binding = readExportBinding(root, repoLc, item.id);
      if (!binding) continue;
      bindings.set(item.id, binding.number);
      if (binding.number !== null) recordedOwners.push({ id: item.id, github_repo: repoLc, github_number: binding.number });
    }
  }
  const ownership = buildGithubOwnershipIndex([...corpus, ...recordedOwners], repo ? [repo] : []);
  for (const item of items) githubOwnedIdentityKeys(item, ownership);
  warnGithubOwnershipScope(ownership, items);
  const targets = repoLc ? upstreamTargets(items, repoLc, ownership) : new Map<string, number>();
  const plan: ExportPlanEntry[] = [];
  for (const item of items) {
    const payload = itemToGithubPayload(item, labelMap, statuses);
    const native = item.id ? targets.get(item.id) : undefined;
    const binding = item.id ? bindings.get(item.id) : undefined;
    if (typeof binding === "number") {
      const target = { id: item.id!, repo: repoLc!, number: binding };
      assertGithubOwnershipConsistency({ id: item.id }, target, ownership);
      if (native !== undefined && native !== binding) throw new GithubImportOwnershipError(target.id, `${repoLc}#${binding}`, [`${repoLc}#${native}`]);
    }
    const number = native ?? binding ?? undefined;
    plan.push({
      id: item.id,
      ...(item.id ? { target_repo: repoLc ?? null } : {}),
      action: number !== undefined ? "update" : binding === null ? "reconcile" : "create",
      ...(number === undefined ? {} : { number }),
      payload,
    });
  }
  exportOwnershipContexts.set(plan, { items, options, repo: repoLc });
  return plan;
}

/** Export is SAFE BY DEFAULT: it only performs real GitHub writes when the user
 * explicitly opts in (--apply / --no-dry-run, or the legacy --push alias) AND
 * has not also passed --dry-run (which always wins). Anything else is a
 * preview that prints the plan without touching GitHub. */
export function exportWillApply(options: Record<string, unknown>): boolean {
  if (optionEnabled(options, "dry-run", "dryRun")) return false;
  if (optionEnabled(options, "no-dry-run", "noDryRun")) return true;
  return optionEnabled(options, "apply", "push");
}

/** A single per-item write failure encountered while applying an export plan.
 * The apply loop records one of these and moves on to the next item, so one bad
 * label does not undo the writes that already succeeded. */
export interface ExportApplyFailure {
  id?: string;
  action: ExportPlanEntry["action"];
  number?: number;
  title: string;
  error: string;
}

/** Outcome of applying an export plan to GitHub. `creates` holds a receipt per
 * issue created in the run; it also travels on the error when a later item aborts
 * the batch, so created issues are never lost track of. */
export interface ExportApplyResult {
  created: number;
  updated: number;
  failed: number;
  failures: ExportApplyFailure[];
  creates?: CreateReceipt[];
}

/** The minimal signature the apply loop needs from `request`. Kept injectable so
 * the per-item isolation can be unit-tested without real network I/O. */
export type ExportRequestFn = (
  method: string,
  url: string,
  token: string | undefined,
  payload?: string,
) => Promise<unknown>;

/** Source snapshots for package-built plans; raw transport plans contain only explicit caller-supplied targets. */
const exportOwnershipContexts = new WeakMap<ExportPlanEntry[], { items: readonly PmItem[]; options: UpstreamIdentityOptions & { pmRoot?: string }; repo?: string }>();

/** Send exactly the issue operation selected by the caller or the live plan. */
function writeExportEntry(entry: ExportPlanEntry, url: string, token: string | undefined, requestFn: ExportRequestFn): Promise<unknown> {
  const { title, body, labels, state, state_reason } = entry.payload;
  const payload = { title, body, labels: uniqueGithubLabelNames(labels) };
  if (entry.action === "update") {
    if (entry.number === undefined) throw new Error("update entry is missing its GitHub issue number");
    return requestFn("PATCH", `${url}/${entry.number}`, token, JSON.stringify({ ...payload, state, state_reason }));
  }
  if (entry.action !== "create") throw new Error("Only a create plan can send an issue POST. Reconciliation requires the original tracker.");
  return requestFn("POST", url, token, JSON.stringify(payload));
}

/** Close the issue that was just created for a finished item. The issue exists by now, so a failure is returned and not thrown. */
async function closeCreatedIssue({ state, state_reason }: GithubIssueState, url: string, token: string | undefined, requestFn: ExportRequestFn): Promise<{ closeError?: string }> {
  if (state !== "closed") return {};
  try {
    refuseGithubFailure(await requestFn("PATCH", url, token, JSON.stringify({ state, state_reason })), "PATCH", new URL(url).pathname);
    return {};
  } catch (error) { return { closeError: errorMessage(error) }; }
}

/** Hold the tracker ownership lease and the native item fence through REST dispatch and binding publication. */
async function applyTrackedExportEntry(root: string, repo: string, entry: ExportPlanEntry, send: () => Promise<unknown>, close: (number: number, state: GithubIssueState) => Promise<{ closeError?: string }>): Promise<CreateReceipt | undefined> {
  const dispatch = async (): Promise<CreateReceipt | undefined> => {
    const corpus = await readGithubItems(root);
    const item = corpus.find(candidate => candidate.id === entry.id);
    // The native fence above already refused a missing or malformed entry id.
    if (!item?.id) throw new GithubImportOwnershipError(entry.id!, repo, ["missing tracker item"]);
    const live = buildExportPlan([item], repo, undefined, undefined, { corpus, pmRoot: root })[0]!;
    if (live.number !== entry.number) {
      if (entry.action !== "update" && live.number !== undefined && readExportBinding(root, repo, item.id)?.number === live.number) {
        return confirmedExport(item.id, repo, live.number, "already_bound");
      }
      throw new GithubImportOwnershipError(item.id, `${repo}#${entry.number ?? "new"}`, [`${repo}#${live.number ?? "new"}`]);
    }
    if (entry.action === "reconcile" || live.action === "reconcile") return { id: item.id, outcome: "ambiguous" };
    if (entry.action !== live.action) throw new GithubImportOwnershipError(item.id, repo, ["export action changed"]);
    if (entry.action === "create") {
      // The item may have been reopened since the plan was made. Read before the request, so that nothing fails after it.
      const state = githubIssueState(item, (await readGithubWorkspace(root)).statuses);
      const receipt = await createExportIssue(root, repo, item.id, send);
      return receipt.outcome === "created" ? { ...receipt, ...await close(receipt.number!, state) } : receipt;
    }
    await send();
    return undefined;
  };
  let completed: { receipt: CreateReceipt | undefined } | undefined;
  try {
    await withGithubOwnershipLock(root, () => withNativeRestIssueTarget(root, repo, entry, async () => {
      completed = { receipt: await dispatch() };
    }));
  } catch (error) {
    if (!completed) throw error;
    const cleanupError = `REST issue write completed but lease cleanup failed — ${errorMessage(error)}`;
    console.error(cleanupError);
    if (completed.receipt) return { ...completed.receipt, cleanupError };
  }
  return completed!.receipt;
}

/** Keep completed creates on every terminal batch error, while preserving typed refusal metadata. */
function abortExport(error: unknown, repo: string, creates: CreateReceipt[]): never {
  if (creates.length === 0) throw error;
  const expected = isPmCliExpectedError(error) ? error : undefined;
  const prior = expected && "details" in expected.context ? expected.context.details : undefined;
  const details = { repo, creates, ...(prior === undefined ? {} : { original_details: prior }) };
  if (error instanceof GithubImportOwnershipError) {
    Object.assign(error.context, { details });
    throw error;
  }
  const context = { code: "github_export_interrupted", ...expected?.context, details };
  throw createPmCliExpectedError(`GitHub export interrupted. ${errorMessage(error)}`, {
    exitCode: expected?.exitCode ?? EXIT_CODE.GENERIC_FAILURE, context, cause: error,
  });
}

/**
 * Apply an already-built export plan to GitHub, one issue at a time.
 *
 * Each create/update is isolated: a single failed write (e.g. a 422 for a label
 * that does not exist on the repo) is recorded and the loop CONTINUES with the
 * remaining items. Identified planner entries use the supplied tracker or the
 * active workspace even after serialization. Detached raw transport entries
 * can opt into the same checks by supplying pmRoot.
 */
export async function applyExportPlan(
  plan: ExportPlanEntry[],
  repo: string,
  token: string | undefined,
  requestFn: ExportRequestFn,
  beforeWrite?: (entry: ExportPlanEntry) => void | Promise<void>,
  pmRoot?: string,
): Promise<ExportApplyResult> {
  let created = 0;
  let updated = 0;
  const failures: ExportApplyFailure[] = [];
  const creates: CreateReceipt[] = [];
  const context = exportOwnershipContexts.get(plan);
  if (!validExportRepository(repo) || context?.repo && context.repo !== repo.toLowerCase()) {
    throw new CommandError("Export requires the planned owner/repo target.", EXIT_CODE.USAGE);
  }
  if (plan.some(entry => entry.target_repo && entry.target_repo !== repo.toLowerCase())) {
    throw new CommandError("Export entry belongs to a different repository.", EXIT_CODE.USAGE);
  }
  try {
    for (const draft of plan) {
      let root = context?.options.pmRoot ?? pmRoot;
      if (context && !root) {
        const corpus = context.options.corpus ?? context.items;
        const item = context.items.find(item => item.id === draft.id);
        const ownership = buildGithubOwnershipIndex(corpus, [repo]);
        const keys = item ? githubOwnedIdentityKeys(item, ownership) : [];
        const number = keys.filter(key => key.startsWith(`${repo.toLowerCase()}#`)).map(key => Number(key.split("#")[1]))[0];
        if (number !== draft.number) throw new GithubImportOwnershipError(draft.id ?? "<unknown>", `${repo.toLowerCase()}#${draft.number ?? "new"}`, item ? githubOwnershipClaims(item).claims : ["missing tracker item"]);
      }
      if (!root && Object.hasOwn(draft, "target_repo") && draft.id) root = sdkResolvePmRoot(process.cwd(), process.env.PM_PATH);
      await beforeWrite?.(draft);
      // Validate and dispatch the same operation across the reservation wait.
      const entry = { ...draft };
      const p = entry.payload;
      try {
        const url = `${githubApiBase()}/repos/${repo}/issues`;
        const send = () => writeExportEntry(entry, url, token, requestFn);
        const close = (number: number, state: GithubIssueState) => closeCreatedIssue(state, `${url}/${number}`, token, requestFn);
        const requireClosed = ({ closeError }: { closeError?: string }, issue: string, remedy: string) => {
          if (closeError) throw new Error(`Created ${issue}, but closing it failed: ${closeError}. ${remedy}`);
        };
        if (root) {
          const receipt = await applyTrackedExportEntry(sdkResolvePmRoot(process.cwd(), root), repo, entry, send, close);
          if (receipt) {
            creates.push(receipt);
            if (receipt.outcome === "ambiguous") throw new Error("Issue creation is ambiguous. Verify delivery on GitHub before reconciling the export binding.");
            if (receipt.outcome === "already_bound") continue;
            created++;
            if (receipt.outcome === "binding_failed") throw new Error(`Created ${receipt.url}, but saving the export binding failed. Reconcile this confirmed issue before retrying.`);
            requireClosed(receipt, receipt.url!, "Export again to close it, before the next import opens the item.");
          } else updated++;
        } else {
          const response = await send();
          if (entry.action === "update") updated++;
          else {
            refuseGithubFailure(response, "POST", `/repos/${repo}/issues`);
            created++;
            if (p.state === "closed") {
              const number = await createdIssueNumber(response, repo);
              requireClosed(await close(number, p), `${repo}#${number}`, "Close it on GitHub; this plan keeps no link to it.");
            }
          }
        }
      } catch (err: unknown) {
        if (err instanceof GithubImportOwnershipError) throw err;
        // Isolate the failure: record it and keep going so one bad item never
        // abandons the items that follow it (and that may already be writable).
        const msg = errorMessage(err);
        const label = entry.action === "update" && entry.number !== undefined
          ? `#${entry.number}`
          : entry.id ?? `"${p.title}"`;
        console.error(`${label}: ${entry.action} failed — ${msg}`);
        failures.push({
          id: entry.id,
          action: entry.action,
          ...(entry.number === undefined ? {} : { number: entry.number }),
          title: p.title,
          error: msg,
        });
      }
    }
  } catch (error) { abortExport(error, repo, creates); }
  return { created, updated, failed: failures.length, failures, creates };
}

// Decide the EXIT STATUS of a completed `export --apply` batch.
//
// The per-item-continue design above is intentional: one bad item never aborts
// the batch. But the batch as a WHOLE still has to report honest success or
// failure to the shell. A non-empty plan with failed operations and no
// confirmed writes must exit nonzero. Returns a CommandError in that case, or
// undefined when the batch should succeed (exit 0):
//   - empty plan (nothing to do)                       → success
//   - any creates/updates landed (partial or full)     → success (per-item
//     failures are already reported; the batch still wrote real changes)
//   - non-empty plan, no confirmed write, >=1 failure  → GENERIC_FAILURE
/**
 * Decide the exit status of a completed `export --apply` batch.
 *
 * Per-item continuation is intentional (one bad item never aborts the batch),
 * but the batch still fails if it records errors and confirms no writes.
 * Returns a {@link CommandError} in that case, otherwise `undefined` (exit 0).
 *
 * @param plan - The plan that was applied.
 * @param result - What the apply loop actually wrote.
 * @param repo - Target repo, included in the failure message.
 * @returns A `CommandError` to throw on total failure, else `undefined`.
 */
export function applyOutcomeError(
  plan: ExportPlanEntry[],
  result: ExportApplyResult,
  repo: string,
): CommandError | undefined {
  if (plan.length > 0 && result.created === 0 && result.updated === 0 && result.failed > 0) {
    const count = result.failed === plan.length ? `All ${result.failed}` : `${result.failed} of ${plan.length}`;
    return new CommandError(
      `${count} item(s) failed to apply to ${repo}; ` +
        "no issue writes were confirmed. See errors above.",
      EXIT_CODE.GENERIC_FAILURE,
    );
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// runExport — shared handler for the `pm github export` exporter + command
// ---------------------------------------------------------------------------
//
// Export is SAFE BY DEFAULT: it previews the create/update plan and writes
// NOTHING. Real writes happen only with --apply (or --no-dry-run / legacy
// --push) AND a token AND --repo <owner/repo>. With --repo, items already
// linked to an issue in that repo by explicit identity or a confirmed export are
// UPDATEd (upsert) rather than duplicated. --label-map translates pm tags to
// GitHub labels. --json returns the plan object; we never write our own
// stdout in JSON mode (pm renders the return value). Used by both the
// `registerExporter("github", ...)` entry point and the `pm github export`
// command so the surface stays consistent.
/** Resolve explicit CLI selection and files through the package's read-only REST client. */
async function selectedIssueForm(ctx: CommandHandlerContext) {
  const token = resolveGitHubToken();
  return readRepositoryIssueForm({ repo: optionString(ctx.options, "repo") ?? "", ref: optionString(ctx.options, "form-ref", "formRef") ?? "", path: optionString(ctx.options, "form") ?? "" },
    url => fetchJSON(url, token), githubApiBase(), { answers: optionString(ctx.options, "form-answers", "formAnswers"), bindings: optionString(ctx.options, "form-bindings", "formBindings") });
}

/** Re-read all selected form answers before constructing or applying the export. */
async function runExport(ctx: CommandHandlerContext) {
  const options = ctx.options;
  const jsonMode = ctx.global.json === true;
  const format = optionString(options, "format") || "json";
  const repo = optionString(options, "repo") || ctx.args[0];
  const apply = exportWillApply(options);
  const idsProvided = optionProvided(options, "ids");
  const scopedIds = optionCsv(options, "ids");
  const labelMap = parseLabelMap(options, "label-map", "labelMap");
  if (idsProvided && scopedIds.length === 0) {
    throw new CommandError(
      "--ids requires at least one pm item id (comma-separated), e.g. --ids pm-123,pm-456.",
      EXIT_CODE.USAGE,
    );
  }

  const items = await readGithubItems(ctx.pm_root);
  const selected = requireRequestedItems(items, scopedIds);
  const completions: IssueFormCompletion[] = [];
  if (optionProvided(options, "form")) {
    const source = await selectedIssueForm(ctx);
    compileIssueForm(source);
    for (const item of selected) completions.push(await completeIssueForm(ctx.pm_root, { ...source, item: item.id }));
    const repairs = completions.flatMap(completion => completion.report.checklist.map(repair => ({ ...repair, field: `${completion.report.item}:${repair.field}` })));
    if (repairs.length) refuseIssueForm("incomplete_answers", repairs, completions.reduce((sum, completion) => sum + completion.report.omitted, 0));
  } else if (["form-ref", "formRef", "form-answers", "formAnswers", "form-bindings", "formBindings"].some(flag => optionProvided(options, flag))) {
    refuseIssueForm("invalid_form_input", [{ field: "form", reason: "selection", remedy: "Pass --form with --repo and --form-ref to enforce an issue-form contract." }]);
  }
  const workspace = await readGithubWorkspace(ctx.pm_root);
  const plan = buildExportPlan(selected, repo, labelMap, workspace.statuses, { pmRoot: workspace.pmRoot, corpus: items, allowReferenceTags: optionEnabled(options, "allow-reference-tags", "allowReferenceTags") });
  for (const [index, completion] of completions.entries()) {
    plan[index]!.payload.body = completion.body;
    plan[index]!.payload.labels = uniqueGithubLabelNames([...plan[index]!.payload.labels, ...completion.report.contract.labels]);
  }
  const creates = plan.filter((e) => e.action === "create").length;
  const updates = plan.filter((e) => e.action === "update").length;

  if (!apply) {
    // Dry-run (default). Emit the plan; in JSON mode return it silently.
    if (!jsonMode) {
      if (format === "md" || format === "markdown") {
        const md = plan
          .map((e) => {
            const head = `## [${e.action === "update" ? `update #${e.number}` : e.action}] ${e.payload.title}`;
            return `${head}\n\n${e.payload.body}\n\n_labels: ${e.payload.labels.join(", ")} · state: ${e.payload.state}_\n`;
          })
          .join("\n");
        // Route the human preview to STDERR so STDOUT stays only the
        // host-rendered return value (parseable JSON when the caller passes
        // the global --json). Writing the preview to stdout via console.log
        // used to corrupt `pm github export --format json` output: the host
        // also renders the exporter's return object to stdout, yielding JSON
        // immediately followed by trailing YAML/markdown — not valid JSON.
        console.error(md);
      } else {
        console.error(JSON.stringify(plan, null, 2));
      }
      const scopeNote = scopedIds.length > 0
        ? ` Scoped to ${selected.length} item(s) via --ids.`
        : "";
      const labelNote = labelMap && labelMap.size > 0
        ? ` Label map applied (${labelMap.size} mapping(s)).`
        : "";
      console.error(
        `[dry-run] Would create ${creates} and update ${updates} issue(s)` +
          `${repo ? ` on ${repo}` : " (no --repo: all treated as create)"}. ` +
          (plan.length > creates + updates ? ` ${plan.length - creates - updates} item(s) need delivery reconciliation.` : "") +
          scopeNote +
          labelNote +
          "Re-run with --apply --repo <owner/repo> to write to GitHub.",
      );
    }
    return {
      dry_run: true,
      plan,
      would_create: creates,
      would_update: updates,
      would_reconcile: plan.length - creates - updates,
      repo,
      ...(labelMap ? { label_map: Object.fromEntries(labelMap) } : {}),
      ...(scopedIds.length > 0 ? { scoped_ids: scopedIds } : {}),
    };
  }

  // --apply path: real writes. Require token + repo.
  const token = resolveGitHubToken();
  if (!token) {
    throw new CommandError(
      "--apply requires a GitHub token (set GITHUB_TOKEN/GH_TOKEN or run `gh auth login`).",
      EXIT_CODE.USAGE,
    );
  }
  if (!repo || !repo.includes("/")) {
    throw new CommandError("--apply requires --repo <owner/repo>.", EXIT_CODE.USAGE);
  }
  // Apply each item independently: a single failed create/update is
  // recorded and the batch CONTINUES, so one bad item (e.g. a 422 for a
  // missing label) never abandons the rest of the export.
  const result = await applyExportPlan(
    plan,
    repo,
    token,
    (method, url, auth, payload) => request(method, url, auth, payload, 4, method === "POST"),
  );
  const { created, updated, failed } = result;
  if (!jsonMode) {
    console.error(`Created ${created} and updated ${updated} issue(s) on ${repo}.`);
    if (failed > 0) {
      console.error(`${failed} item(s) failed to complete (see per-item outcomes above).`);
    }
  }
  // Exit nonzero when the batch records failures and confirms no writes.
  // Emit the summary and per-item errors first.
  const outcomeError = applyOutcomeError(
    plan,
    result,
    repo,
  );
  if (outcomeError && result.creates?.length) {
    const ambiguous = result.creates.some(row => row.outcome === "ambiguous");
    const context = { code: ambiguous ? "github_export_ambiguous" : "github_export_failed",
      required: ambiguous ? "Verify delivery on GitHub before reconciling the export binding." : "Review the failed items before retrying.",
      details: { repo, creates: result.creates } };
    throw createPmCliExpectedError(`${context.code}: ${outcomeError.message}`, { exitCode: outcomeError.exitCode, context });
  }
  if (outcomeError) throw outcomeError;
  return {
    applied: true,
    ...result,
    repo,
    ...(labelMap ? { label_map: Object.fromEntries(labelMap) } : {}),
    ...(scopedIds.length > 0 ? { scoped_ids: scopedIds } : {}),
  };
}

// ---------------------------------------------------------------------------
// Blocker revalidation — `pm github blockers`
// ---------------------------------------------------------------------------
//
// A `blocked_reason` is a static string: nothing re-reads it, so an item whose
// named GitHub blocker has since closed stays blocked indefinitely (the
// motivating incident: two items sat blocked for 27 days after their blocker
// issue closed). This section revalidates blocked items against the LIVE state
// of the GitHub issues and pull requests their blocker text names. It is
// REPORT-ONLY by construction: it never unblocks, reopens, or edits any item;
// the optional `--comment` appends one idempotent comment per cleared item
// so a human — not the tool — decides what the cleared blocker means.

/** Terminal pm lifecycle statuses: an item in one of these can no longer be blocked. */
export const BLOCKER_TERMINAL_STATUSES: ReadonlySet<string> = new Set(["closed", "canceled"]);

/** How many blocker references are resolved per GraphQL request. */
export const BLOCKER_STATES_BATCH_SIZE = 25;

/** The syntactic form a parsed GitHub reference was recognized in. */
export type BlockerReferenceForm =
  | "repo_hash"      // `owner/repo#N`
  | "url"            // https://github.com/owner/repo/issues/N or /pull/N
  | "gh_dash"        // `GH-N`
  | "short_repo_hash" // `name#N` (bare repo short name, resolved against a hint)
  | "bare_hash"       // `#N` (resolved against a hint)
  | "unparsed_url";   // HTTP URL candidate without a supported GitHub identity

/** One GitHub reference found in blocker text, before its repo hint is applied. */
export interface ParsedBlockerReference {
  /** `owner/repo` (lowercase) when the reference carries it; `undefined` for hint-resolved forms. */
  repo?: string;
  /** Issue or PR number; absent for an unparsed URL. */
  number?: number;
  /** The syntactic form the reference was recognized in. */
  form: BlockerReferenceForm;
  /** The literal matched text (for report provenance). */
  raw: string;
}

/** A deduplicated, hint-resolved GitHub reference. `key` is its stable identity. */
export interface BlockerReference {
  /** Stable dedupe/lookup key: `owner/repo#N` when resolved, a normalized unresolved reference otherwise. */
  key: string;
  /** `owner/repo` (lowercase); `undefined` when no hint could resolve the reference. */
  repo?: string;
  /** Issue or PR number; absent for an unparsed URL. */
  number?: number;
  /** The syntactic form the reference was recognized in. */
  form: BlockerReferenceForm;
  /** The literal matched text (for report provenance). */
  raw: string;
}

/** Live state of one blocker reference as queried from GitHub (or why it could not be). */
export interface BlockerReferenceState {
  /** `owner/repo` (lowercase); `undefined` when the reference never resolved to a repo. */
  repo?: string;
  /** Issue or PR number; absent for an unparsed URL. */
  number?: number;
  /** The syntactic form the reference was recognized in. */
  form: BlockerReferenceForm;
  /** The literal matched text (for report provenance). */
  raw: string;
  /** Live state, or the reason it is unknown. */
  state: "open" | "closed" | "merged" | "not_found" | "error" | "unresolved" | "unparsed";
  /** GitHub close reason for issues (`COMPLETED`, `NOT_PLANNED`, `REOPENED`), when known. */
  state_reason?: string;
  /** ISO timestamp the issue closed, when known. */
  closed_at?: string;
  /** ISO timestamp the pull request merged, when known. */
  merged_at?: string;
  /** Canonical GitHub URL, when known. */
  url?: string;
  /** Failure detail, only for `state === "error"`. */
  error?: string;
}

/** Per-item revalidation outcome. `unresolvable` means the item's blockers cannot
 * be rechecked automatically: either the text names no GitHub reference, or
 * every reference it names is unreadable. */
export type BlockerVerdict = "cleared" | "partially_cleared" | "still_blocked" | "unresolvable";

/** One revalidated candidate item, as reported. */
export interface BlockerItemReport {
  /** The pm item id. */
  id: string;
  /** Item status at read time (the status that made it a candidate). */
  status: string;
  /** Revalidation verdict over the item's references. */
  verdict: BlockerVerdict;
  /** Every parsed reference and its live state, sorted deterministically. */
  references: BlockerReferenceState[];
}

/** The full `pm github blockers` report, returned to the host renderer. */
export interface BlockersReport {
  /** Fixed marker naming the producing command. */
  command: "github blockers";
  /** ISO timestamp of the run. */
  generated_at: string;
  /** Items read from the complete corpus (after any `--ids` scoping). */
  items_read: number;
  /** Items revalidated (blocked status, or external GitHub blocked_by dependency). */
  candidates: number;
  /** Per-item reports. */
  items: BlockerItemReport[];
  /** Items per verdict. */
  counts: {
    cleared: number;
    partially_cleared: number;
    still_blocked: number;
    unresolvable: number;
  };
  /** Non-zero host exit status: 4 alerts, 1 query or annotation failures. */
  exit_code?: number;
  /** Receipt for `--comment`, present only when comments were requested. */
  comment?: {
    requested: true;
    dry_run: boolean;
    added: number;
    skipped: number;
    failed: number;
  };
}

// GitHub reference forms, anchored so prose around a match cannot leak into it.
// The prefix class excludes word characters, path separators, dots, and colons,
// so `https://github.com/o/r/issues/N` (slash before owner) and
// `github.com/o/r#N` never produce a second, shorter match inside a URL.
const BLOCKER_OWNER_REPO_RE = /(^|[^\w./:-])([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+)#([1-9]\d{0,8})(?!\w)/g;
const BLOCKER_GH_DASH_RE = /\bGH-([1-9]\d{0,8})\b/gi;
const BLOCKER_SHORT_REPO_RE = /(^|[^\w./:-])([A-Za-z0-9_.-]+)#([1-9]\d{0,8})(?!\w)/g;
const BLOCKER_BARE_HASH_RE = /(^|[^\w./:#-])#([1-9]\d{0,8})(?!\w)/g;

/**
 * Mask foreign tracker locators and the `github:` scheme prefix in blocker text.
 *
 * `gitlab:`/`jira:`/`linear:` locators name blockers pm-github cannot query, so
 * the whole token is blanked to keep its `owner/repo#N` interior from parsing as
 * a GitHub reference. The `github:` scheme — the tracker's canonical external
 * dependency locator (`github:owner/repo#N`) — is replaced by a space so the
 * locator's payload parses through the ordinary `owner/repo#N` form.
 *
 * @param text - One blocker text source (blocked_reason, description, comment, …).
 * @returns The text with foreign locators blanked and the `github:` prefix removed.
 */
function maskNonGithubLocators(text: string): string {
  return text.replace(/\b(?:gitlab|jira|linear):[^\s]+/gi, " ").replace(/\bgithub:/gi, " ");
}

/**
 * Parse every GitHub reference in one text source.
 *
 * Recognized forms: full issue/PR URLs, `owner/repo#N`, `GH-N`, bare `#N`, and
 * `name#N` (a repo short name). URL and `owner/repo#N` references carry their
 * repo; `GH-N`, bare `#N`, and `name#N` do not and are resolved later against
 * the item's provenance repo or `--repo` (see {@link resolveBlockerReferences}).
 * Duplicate mentions within one text are not deduplicated here — the resolver
 * owns the stable identity — but each form's scan is independent, so one text
 * never yields the same (form, raw, number) twice.
 *
 * @param text - One blocker text source (blocked_reason, description, comment, …).
 * @returns Every URL (including unparsed candidates), then owner/repo, GH-N, short and bare forms.
 */
export function parseBlockerReferences(text: string): ParsedBlockerReference[] {
  const masked = maskNonGithubLocators(text);
  const out: ParsedBlockerReference[] = [];
  const tokens = githubUrlTokens(masked);
  const pieces: string[] = [];
  let previous = 0;
  for (const token of tokens) {
    const target = parseGithubIssueUrl(token.raw);
    if (target && !target.api && target.number <= 999999999 && GITHUB_REPO_SHAPE.test(target.repo)) out.push({ repo: target.repo, number: target.number, form: "url", raw: token.raw });
    else out.push({ form: "unparsed_url", raw: token.raw });
    pieces.push(masked.slice(previous, token.index), " ".repeat(token.end - token.index));
    previous = token.end;
  }
  // A malformed URL remains one reference; never guess from a hash/query inside it.
  const shorthand = pieces.join("") + masked.slice(previous);
  for (const m of shorthand.matchAll(BLOCKER_OWNER_REPO_RE)) {
    out.push({ repo: m[2]!.toLowerCase(), number: Number(m[3]), form: "repo_hash", raw: `${m[2]}#${m[3]}` });
  }
  for (const m of shorthand.matchAll(BLOCKER_GH_DASH_RE)) {
    out.push({ number: Number(m[1]), form: "gh_dash", raw: m[0]!.toUpperCase() });
  }
  for (const m of shorthand.matchAll(BLOCKER_SHORT_REPO_RE)) {
    out.push({ number: Number(m[3]), form: "short_repo_hash", raw: `${m[2]}#${m[3]}` });
  }
  for (const m of shorthand.matchAll(BLOCKER_BARE_HASH_RE)) {
    out.push({ number: Number(m[2]), form: "bare_hash", raw: `#${m[2]}` });
  }
  return out;
}

/**
 * Resolve hint-dependent references and deduplicate the result.
 *
 * `GH-N` and bare `#N` take the repository from the strongest evidence that
 * exists: the issue that the item owns, then tags and full references in the
 * same text that name exactly this number, then `--repo` and the other tags. A
 * `name#N` short form accepts only repositories with that name, so `pm-cli#854`
 * can resolve to `unbraind/pm-cli` while `other#854` never guesses an owner. If
 * the evidence names several repositories, the reference stays unresolved,
 * because asking a guessed one could report an open blocker as cleared. It is
 * dropped only if each of these issues is the item itself or named in full.
 * References that resolve to the same `owner/repo#N` collapse to the first-seen
 * form.
 *
 * @param parsed - References from {@link parseBlockerReferences}.
 * @param itemRepo - Repository (`owner/repo`) of the issue that the item owns. Several, if its claims contradict each other.
 * @param fallbackRepo - The `--repo` hint, when given.
 * @param cited - Issues that tags of the item reference without owning them.
 * @param own - Issues (`owner/repo#N`) that are the item itself and never its blocker.
 * @returns Deduplicated references, sorted by repo then number for a deterministic report.
 */
export function resolveBlockerReferences(
  parsed: readonly ParsedBlockerReference[],
  itemRepo: string | readonly string[] | undefined,
  fallbackRepo: string | undefined,
  cited: readonly { readonly repo: string; readonly number: number }[] = [],
  own: ReadonlySet<string> = new Set(),
): BlockerReference[] {
  const validRepos = (repos: readonly (string | undefined)[]): string[] =>
    repos.flatMap((hint) => hint !== undefined && GITHUB_REPO_SHAPE.test(hint) ? [hint.toLowerCase()] : []);
  const owned = [...new Set(validRepos(typeof itemRepo === "string" ? [itemRepo] : itemRepo ?? []))];
  const possible = validRepos([fallbackRepo, ...cited.map((citation) => citation.repo)]);
  const out: BlockerReference[] = [];
  const seen = new Set<string>();
  for (const ref of parsed) {
    if (ref.form === "unparsed_url" || ref.number === undefined) {
      const key = `unparsed:${ref.raw}`;
      if (!seen.has(key)) { seen.add(key); out.push({ key, form: "unparsed_url", raw: ref.raw }); }
      continue;
    }
    let repo = ref.repo;
    if (repo === undefined) {
      // Take a repository only if it is the single candidate of the strongest evidence. Picking one of several could
      // read a closed issue elsewhere and report an open blocker as cleared.
      const evidence = ref.form === "short_repo_hash"
        ? [owned.length === 1 ? owned : [], [...owned, ...possible]].map((repos) => repos.filter((hint) => hint.split("/")[1] === ref.raw.split("#")[0]!.toLowerCase()))
        : [owned, validRepos([...cited, ...parsed].flatMap((named) => named.number === ref.number ? [named.repo] : [])), possible];
      const candidates = new Set(evidence.find((repos) => repos.length > 0));
      if (candidates.size === 1) [repo] = candidates;
      // Nothing is left open if each candidate is the item itself or is named in full, and so checked on its own.
      else if (candidates.size > 1 && [...candidates].every((candidate) => own.has(`${candidate}#${ref.number}`)
        || parsed.some((named) => named.number === ref.number && named.repo?.toLowerCase() === candidate))) continue;
    }
    const key = repo === undefined
      ? (ref.form === "short_repo_hash" ? `unresolved:${ref.raw.toLowerCase()}` : `unresolved:#${ref.number}`)
      : `${repo}#${ref.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, ...(repo === undefined ? {} : { repo }), number: ref.number, form: ref.form, raw: ref.raw });
  }
  return out.sort((a, b) => `${a.repo ?? ""}#${a.number}`.localeCompare(`${b.repo ?? ""}#${b.number}`));
}

/**
 * Collect and resolve every GitHub reference named by one item's blocker text.
 *
 * Sources scanned, in order: external `blocked_by` dependency targets, the
 * item-level `blocked_by` field, `blocked_reason`, `description`, and every
 * stored comment. A `blocked_reason` is a static string that nothing re-reads —
 * that is exactly the staleness this command exists to surface — so comments
 * (including the latest ones) are scanned too. Only authoritative import identity
 * is excluded as self; shareable reference tags never hide a blocker.
 *
 * @param item - One complete item from {@link decodeBlockerPmItems}.
 * @param fallbackRepo - The `--repo` hint, when given.
 * @returns Deduplicated resolved references for the item.
 */
export function collectBlockerReferences(item: BlockerPmItem, fallbackRepo: string | undefined, peers: readonly PmItem[] = [item]): BlockerReference[] {
  const texts: string[] = [];
  for (const dep of item.dependencies) {
    if (dep.kind === "blocked_by" && isGithubBlockerDependency(dep.id)) texts.push(dep.id);
  }
  if (item.blockedBy !== undefined) texts.push(item.blockedBy);
  if (item.blockedReason !== undefined) texts.push(item.blockedReason);
  // The importer writes "GH issue #9: <url>". The link names the issue in full, so the number before it adds nothing.
  texts.push(item.description.replace(/^GH (?:issue|PR) #(\d+): (?=https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/\1(?!\d))/i, ""));
  for (const comment of item.comments) texts.push(comment.text);
  const tagged = (item.tags ?? []).flatMap((tag) => {
    const provenance = parseProvenanceTag(tag);
    return provenance && GITHUB_REPO_SHAPE.test(provenance.repo) ? [{ repo: provenance.repo.toLowerCase(), number: provenance.number }] : [];
  });
  const parsed = texts.flatMap((text) => parseBlockerReferences(text));
  const ownership = buildGithubOwnershipIndex(peers);
  const own = ownershipStateOf(ownership, item);
  // This is a read-only self filter, not an authorization to mutate an owner.
  // An item disputing its own identity must not stop other blockers from being checked.
  const ownKeys = new Set(own.claims.length > 1 ? own.owners : githubOwnedIdentityKeys(item, ownership));
  // A tag alone may only cite an issue elsewhere. It names the item's repository when the item also owns an issue there.
  const owned = [...own.owners, ...own.claims].map((key) => key.slice(0, key.lastIndexOf("#")));
  return resolveBlockerReferences(parsed, owned, fallbackRepo, tagged, ownKeys).filter((ref) => !ownKeys.has(ref.key));
}

/** Classify external dependency targets that explicitly name GitHub issues or PRs. */
function isGithubBlockerDependency(target: string): boolean {
  return isExternalDependencyReference(target) && /^(?:github:|https?:\/\/(?:www\.)?github\.com\/)/i.test(target)
    && parseBlockerReferences(target).length > 0;
}

/**
 * Select the items `pm github blockers` revalidates.
 *
 * Every item whose status is `blocked`, plus every non-terminal item carrying a
 * `blocked_by` dependency (or `blocked_by` field) whose target is an explicit
 * external reference — the tracker's own cross-system locator classification
 * plus an explicit GitHub locator or URL decides what counts as
 * a GitHub target, so a foreign tracker or local `blocked_by` edge to another pm item never selects the
 * item here. Terminal items are excluded: a closed item cannot be blocked.
 *
 * @param items - The complete runtime-validated item corpus.
 * @returns The candidate items, in corpus order.
 */
export function selectBlockerCandidates(items: readonly BlockerPmItem[], statuses?: GithubStatusRegistry): BlockerPmItem[] {
  return items.filter((item) => {
    if (githubStatusKind(item.status, statuses) === "blocked") return true;
    if (githubStatusIsTerminal(item.status, statuses)) return false;
    return (
      item.dependencies.some((dep) => dep.kind === "blocked_by" && isGithubBlockerDependency(dep.id))
      || (item.blockedBy !== undefined && isGithubBlockerDependency(item.blockedBy))
    );
  });
}

/** One `pm list --all` dependency row, as consumed by blocker revalidation. */
export interface BlockerPmDependency {
  /** Dependency target: a local item id or an external locator string. */
  id: string;
  /** Dependency kind, e.g. `blocked_by`, `blocks`, `parent`. */
  kind: string;
}

/** One `pm list --all` comment row, as consumed by blocker revalidation. */
export interface BlockerPmComment {
  /** The comment text. */
  text: string;
}

/** A complete pm item plus the blocker fields the complete list output carries. */
export interface BlockerPmItem extends PmItem {
  /** Stable item id (required: the complete reader refuses id-less rows). */
  id: string;
  /** Item title at read time (validated by the complete reader). */
  title: string;
  /** Lifecycle status at read time (validated by the complete reader). */
  status: string;
  /** Short summary shown in listings (validated by the complete reader). */
  description: string;
  /** The static blocked-reason text, when the item carries one. */
  blockedReason?: string;
  /** The item-level `blocked_by` field (an item id, external locator, or reason text). */
  blockedBy?: string;
  /** Dependency rows (id + kind only; dates and authors are not consumed). */
  dependencies: BlockerPmDependency[];
  /** Stored comment texts, oldest first. */
  comments: BlockerPmComment[];
}

/**
 * Read an optional string field from one decoded `pm list --all` row.
 *
 * Fail closed on a present-but-wrong-type value: a number or object where a
 * string belongs means the row cannot be trusted, and an unverifiable read is
 * not a whole-workspace read.
 *
 * @param value - The raw row field.
 * @param field - Field description for the refusal message.
 * @returns The string, or `undefined` when the field is absent.
 * @throws {@link CommandError} When the field is present but not a string.
 */
function optionalCompletePmString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new CommandError(
      `Refusing unverifiable pm list --all output: ${field} must be a string when present.`,
    );
  }
  return value;
}

/**
 * Decode the complete `pm list --all` envelope into blocker-revalidation items.
 *
 * The envelope and every base field are validated by {@link decodeCompletePmItems}
 * first (the same complete-read contract import uses), then the extra rows this
 * command consumes — `blocked_reason`, `blocked_by`, dependency rows, and
 * comment texts — are validated on top. A wrong-type extra fails closed with
 * the same refusal wording, because blocker revalidation reading a partial or
 * untrustworthy corpus would silently miss items.
 *
 * @param parsed - JSON decoded from the installed pm CLI.
 * @returns Fresh runtime-validated blocker items.
 * @throws {@link CommandError} When a receipt, count, identity, or consumed row
 * field is absent, incomplete, or contradictory.
 */
export function decodeBlockerPmItems(parsed: unknown): BlockerPmItem[] {
  const base = decodeCompletePmItems(parsed);
  // No re-validation branch here: decodeCompletePmItems has already thrown unless
  // `parsed` is a record whose `items` is an array exactly as long as `base`.
  const rows = (parsed as { items: unknown[] }).items;
  return base.map((item, index): BlockerPmItem => {
    // Downcast, not a runtime claim: the complete reader has already proven
    // id/title/status/description are strings on every row it emitted, so the
    // required-field view of BlockerPmItem holds for this object.
    const validated = item as PmItem & { id: string; title: string; status: string; description: string };
    const row = rows[index] as Record<string, unknown>;
    const blockedReason = optionalCompletePmString(row.blocked_reason, `item ${item.id} blocked_reason`);
    const blockedBy = optionalCompletePmString(row.blocked_by, `item ${item.id} blocked_by`);
    const dependencies: BlockerPmDependency[] = [];
    if (row.dependencies !== undefined) {
      if (!Array.isArray(row.dependencies)) {
        throw new CommandError(
          `Refusing unverifiable pm list --all output: item ${item.id} dependencies must be an array.`,
        );
      }
      for (const dep of row.dependencies) {
        if (!isJsonRecord(dep) || typeof dep.id !== "string" || typeof dep.kind !== "string") {
          throw new CommandError(
            `Refusing unverifiable pm list --all output: item ${item.id} dependency rows must carry string id and kind.`,
          );
        }
        dependencies.push({ id: dep.id, kind: dep.kind });
      }
    }
    const comments: BlockerPmComment[] = [];
    if (row.comments !== undefined) {
      if (!Array.isArray(row.comments)) {
        throw new CommandError(
          `Refusing unverifiable pm list --all output: item ${item.id} comments must be an array.`,
        );
      }
      for (const comment of row.comments) {
        if (!isJsonRecord(comment) || typeof comment.text !== "string") {
          throw new CommandError(
            `Refusing unverifiable pm list --all output: item ${item.id} comment rows must carry string text.`,
          );
        }
        comments.push({ text: comment.text });
      }
    }
    return {
      ...validated,
      dependencies,
      comments,
      ...(blockedReason === undefined ? {} : { blockedReason }),
      ...(blockedBy === undefined ? {} : { blockedBy }),
    };
  });
}

/**
 * Read every item through the complete SDK path and check its completeness certificate.
 *
 * The SDK disables extensions for the observational read. The shared item
 * decoder also validates every blocker field consumed by this command.
 *
 * @param pmRoot - Workspace or tracker root accepted by the SDK.
 * @returns The complete runtime-validated blocker item corpus.
 * @throws On unreadable, incomplete, omitted, or invalid tracker data.
 */
export async function readBlockerPmItems(pmRoot: string): Promise<BlockerPmItem[]> {
  const result = await readGithubItemCorpus(pmRoot);
  return decodeBlockerPmItems(result);
}

// --- GraphQL state query ----------------------------------------------------

/** Issue node fields selected by the blocker states query. */
interface GraphqlBlockerIssue {
  state?: string;
  stateReason?: string | null;
  closedAt?: string | null;
  url?: string;
}

/** Pull-request node fields selected by the blocker states query. */
interface GraphqlBlockerPullRequest {
  state?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  url?: string;
}

/** Response of one blocker states query: alias `rN` → aliased issue/PR nodes (or null for an inaccessible repo). */
type GraphqlBlockerStatesData = Record<string, Record<string, GraphqlBlockerIssue | GraphqlBlockerPullRequest | null> | null>;

/** One reference's aliases inside a blocker states query, for reading its response back. */
export interface BlockerStatesQueryPlanEntry {
  /** The reference the aliases answer. */
  ref: ResolvedBlockerReference;
  /** Alias of the reference's `repository(…)` block. */
  repoAlias: string;
  /** Alias of the reference's `issue(number:…)` field. */
  issueAlias: string;
  /** Alias of the reference's `pullRequest(number:…)` field. */
  pullAlias: string;
}

/** The query plus the alias map needed to read its response back. */
export interface BlockerStatesQueryPlan {
  /** The literal GraphQL document to send. */
  query: string;
  /** Repos in alias order: `repos[i]` answers under alias `r${i}`. */
  repos: string[];
  /** Per-reference aliases, aligned with the document's fields. */
  entries: BlockerStatesQueryPlanEntry[];
}

/** A reference whose repo hint resolved — the only kind GraphQL can query. */
export interface ResolvedBlockerReference {
  /** Stable dedupe/lookup key: `owner/repo#N`. */
  key: string;
  /** `owner/repo` (lowercase). */
  repo: string;
  /** Issue or pull-request number. */
  number: number;
  /** The syntactic form the reference was recognized in. */
  form: BlockerReferenceForm;
  /** The literal matched text (for report provenance). */
  raw: string;
}

/**
 * Build the batched GraphQL document resolving many references' live state.
 *
 * One query aliases each distinct repo (`r0: repository(owner:…, name:…)`), and
 * within it each reference twice (`iN: issue(number:…)` plus `pN:
 * pullRequest(number:…)`) — a number is either an issue or a PR and GraphQL
 * resolves the wrong one to null, so one round-trip classifies every reference
 * without guessing its kind. Repos are deduplicated and sorted, and each repo's
 * references are sorted by number, so the document is a pure function of the
 * reference SET, keeping recorded fixtures stable. The returned entries carry
 * every reference's aliases so the response can be read back without
 * re-deriving that ordering.
 *
 * @param refs - One batch's resolved references.
 * @returns The query, its repo alias order, and the per-reference alias entries.
 */
export function buildBlockerStatesQueryPlan(refs: readonly ResolvedBlockerReference[]): BlockerStatesQueryPlan {
  const byRepo = new Map<string, ResolvedBlockerReference[]>();
  for (const ref of refs) {
    const bucket = byRepo.get(ref.repo);
    if (bucket) bucket.push(ref);
    else byRepo.set(ref.repo, [ref]);
  }
  const repos = [...byRepo.keys()].sort();
  const entries: BlockerStatesQueryPlanEntry[] = [];
  const blocks = repos.map((repo, repoIndex) => {
    const bucket = byRepo.get(repo)!.slice().sort((a, b) => a.number - b.number);
    const fields = bucket.map((ref, refIndex) => {
      entries.push({ ref, repoAlias: `r${repoIndex}`, issueAlias: `i${repoIndex}_${refIndex}`, pullAlias: `p${repoIndex}_${refIndex}` });
      return `    i${repoIndex}_${refIndex}: issue(number: ${ref.number}) { state stateReason closedAt url }\n` +
        `    p${repoIndex}_${refIndex}: pullRequest(number: ${ref.number}) { state mergedAt closedAt url }`;
    });
    const [owner, name] = repo.split("/");
    return `  r${repoIndex}: repository(owner: "${owner}", name: "${name}") {\n${fields.join("\n")}\n  }`;
  });
  return { query: `query {\n${blocks.join("\n")}\n}`, repos, entries };
}

/**
 * Split references into fixed-size batches.
 *
 * @param refs - References to batch.
 * @param size - Maximum references per batch (at least 1).
 * @returns Consecutive slices of the input, in order.
 */
export function chunkBlockerReferences(refs: readonly ResolvedBlockerReference[], size: number): ResolvedBlockerReference[][] {
  if (!Number.isInteger(size) || size < 1) throw new CommandError("Blocker batch size must be a positive integer.");
  const batches: ResolvedBlockerReference[][] = [];
  for (let i = 0; i < refs.length; i += size) batches.push(refs.slice(i, i + size));
  return batches;
}

/** Injectable GraphQL transport for the blocker states query (token closed over). */
export type BlockerGraphQLTransport = (query: string) => Promise<GraphQLResponse<GraphqlBlockerStatesData>>;

/**
 * Map one reference's aliased issue/pull-request nodes to its live state.
 *
 * Null nodes for both the issue and the PR field mean GitHub would not resolve
 * the reference — nonexistent, or present but invisible to the token; GitHub
 * answers both identically, so both are reported `not_found`. An issue node
 * wins over a PR node (only one of the two can exist for a number); an
 * unrecognized state string is reported as an error rather than guessed.
 *
 * @param ref - The reference the nodes answer.
 * @param issue - The aliased issue node, when GitHub resolved one.
 * @param pullRequest - The aliased pull-request node, when GitHub resolved one.
 * @returns The reference's live state.
 */
function mapBlockerReferenceNode(
  ref: ResolvedBlockerReference,
  issue: GraphqlBlockerIssue | null | undefined,
  pullRequest: GraphqlBlockerPullRequest | null | undefined,
): BlockerReferenceState {
  const base = { repo: ref.repo, number: ref.number, form: ref.form, raw: ref.raw };
  if (issue) {
    if (issue.state === "OPEN") return { ...base, state: "open" };
    if (issue.state === "CLOSED") {
      return {
        ...base,
        state: "closed",
        ...(issue.stateReason ? { state_reason: issue.stateReason } : {}),
        ...(issue.closedAt ? { closed_at: issue.closedAt } : {}),
        ...(issue.url ? { url: issue.url } : {}),
      };
    }
    return { ...base, state: "error", error: "Unexpected GitHub issue state." };
  }
  if (pullRequest) {
    if (pullRequest.state === "OPEN") return { ...base, state: "open" };
    if (pullRequest.state === "MERGED") {
      return {
        ...base,
        state: "merged",
        ...(pullRequest.mergedAt ? { merged_at: pullRequest.mergedAt } : {}),
        ...(pullRequest.closedAt ? { closed_at: pullRequest.closedAt } : {}),
        ...(pullRequest.url ? { url: pullRequest.url } : {}),
      };
    }
    if (pullRequest.state === "CLOSED") {
      return {
        ...base,
        state: "closed",
        ...(pullRequest.closedAt ? { closed_at: pullRequest.closedAt } : {}),
        ...(pullRequest.url ? { url: pullRequest.url } : {}),
      };
    }
    return { ...base, state: "error", error: "Unexpected GitHub pull request state." };
  }
  return { ...base, state: "not_found" };
}

/**
 * Query the live state of every resolved reference, batched.
 *
 * References are batched ({@link BLOCKER_STATES_BATCH_SIZE} per request) through
 * the shared client, auth, and rate-limit handling. A batch whose transport
 * fails (no usable data — e.g. an invalid token or a total GraphQL error) marks
 * every reference in it `error` and the run continues, so one inaccessible repo
 * cannot blind the report on the others.
 *
 * @param refs - Every resolved reference across all items.
 * @param transport - GraphQL transport (the production one closes over the token).
 * @returns Live state by {@link BlockerReference.key}.
 */
export async function fetchBlockerReferenceStates(
  refs: readonly ResolvedBlockerReference[],
  transport: BlockerGraphQLTransport,
): Promise<Map<string, BlockerReferenceState>> {
  const states = new Map<string, BlockerReferenceState>();
  for (const batch of chunkBlockerReferences(refs, BLOCKER_STATES_BATCH_SIZE)) {
    const plan = buildBlockerStatesQueryPlan(batch);
    let response: GraphQLResponse<GraphqlBlockerStatesData>;
    try {
      response = await transport(plan.query);
    } catch {
      for (const ref of batch) states.set(ref.key, { repo: ref.repo, number: ref.number, form: ref.form, raw: ref.raw, state: "error", error: "GitHub blocker state request failed." });
      continue;
    }
    for (const entry of plan.entries) {
      const failure = response.errors?.find((error) => error.type !== "NOT_FOUND" &&
        (!error.path || (error.path[0] === entry.repoAlias &&
          (error.path.length === 1 || error.path[1] === entry.issueAlias || error.path[1] === entry.pullAlias))));
      if (failure) {
        states.set(entry.ref.key, { ...entry.ref, state: "error", error: "GitHub rejected blocker state access." });
        continue;
      }
      const repoBlock = ownValue(response.data, entry.repoAlias);
      if (repoBlock === undefined || (repoBlock !== null && (ownValue(repoBlock, entry.issueAlias) === undefined || ownValue(repoBlock, entry.pullAlias) === undefined))) {
        states.set(entry.ref.key, { ...entry.ref, state: "error", error: "Incomplete GitHub blocker state response." });
        continue;
      }
      states.set(entry.ref.key, mapBlockerReferenceNode(entry.ref, ownValue(repoBlock, entry.issueAlias), ownValue(repoBlock, entry.pullAlias)));
    }
  }
  return states;
}

/**
 * The revalidation verdict over one item's reference states.
 *
 * `cleared` requires every reference closed or merged; a partially cleared item
 * (some blocker closed, some still open or unreadable) is reported as such
 * rather than cleared, because an unreadable reference can always be open. An
 * item with no references at all — a blocked_reason naming no GitHub reference —
 * is `unresolvable`: its static text can never be revalidated automatically.
 *
 * @param states - The item's reference states.
 * @returns The item's verdict.
 */
export function blockerItemVerdict(states: readonly BlockerReferenceState[]): BlockerVerdict {
  if (states.length === 0) return "unresolvable";
  let cleared = 0;
  let open = 0;
  for (const state of states) {
    if (state.state === "closed" || state.state === "merged") cleared++;
    else if (state.state === "open") open++;
  }
  if (cleared === states.length) return "cleared";
  if (cleared > 0) return "partially_cleared";
  if (open > 0) return "still_blocked";
  return "unresolvable";
}

/** Marker a blockers comment carries so re-runs can skip it (`pm-github:blockers:…`). */
export const BLOCKERS_COMMENT_MARKER_REGEX = /<!--\s*pm-github:blockers:([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+)#(\d+):(closed|merged):([^\s<>]+)\s*-->/g;

/**
 * Build the idempotency marker for one cleared blocker reference.
 *
 * Identity is the reference PLUS its observed state (repo, number, closed or
 * merged, and the exact timestamp): if the blocker later reopens and closes
 * again, the changed timestamp makes the marker a new one and a fresh comment
 * is appended, while an unchanged state never repeats.
 *
 * @param repo - The blocker's `owner/repo`.
 * @param number - The blocker's number.
 * @param disposition - `closed` or `merged`.
 * @param at - The close/merge ISO timestamp.
 * @returns The marker string embedded in the comment.
 */
export function blockerCommentMarker(repo: string, number: number, disposition: "closed" | "merged", at: string): string {
  return `<!-- pm-github:blockers:${repo}#${number}:${disposition}:${at} -->`;
}

/**
 * The disposition and timestamp one cleared reference is reported under.
 *
 * Shared by the comment builder and its idempotency marker so both always
 * agree on whether a reference closed or merged, and on which date.
 *
 * @param state - The cleared reference's live state.
 * @returns `closed`/`merged` plus the close or merge ISO timestamp (empty when GitHub sent none).
 */
function blockerDispositionAndDate(state: BlockerReferenceState): { disposition: "closed" | "merged"; at: string } {
  const disposition = state.state === "merged" ? "merged" : "closed";
  const at = (state.state === "merged" ? state.merged_at : state.closed_at) ?? "";
  return { disposition, at };
}

/**
 * Build the comment appended for one cleared blocker reference.
 *
 * Human text first (what the blocker was and when it closed, then the ask —
 * revalidate), marker last, mirroring the GitHub comment sync's layout so stored
 * comments stay scannable and machine-skippable.
 *
 * @param state - The cleared reference's live state.
 * @returns The comment text.
 */
export function buildBlockerClearedComment(state: BlockerReferenceState): string {
  const repo = state.repo ?? "";
  const { disposition, at } = blockerDispositionAndDate(state);
  const human = at === "" ? "an unknown date" : at.slice(0, 10);
  if (state.number === undefined) throw new CommandError("An unparsed blocker reference cannot be announced as cleared.");
  const marker = blockerCommentMarker(repo, state.number, disposition, at === "" ? "unknown" : at);
  return `Blocker ${repo}#${state.number} ${disposition} on ${human}; revalidate.\n\n${marker}`;
}

/**
 * Collect the blocker markers already present in an item's comments.
 *
 * Mirrors {@link extractSyncedCommentIds}: each stored comment's text is scanned
 * for the marker; hand-written comments simply contribute nothing.
 *
 * @param stored - The item's existing native comments.
 * @returns The set of marker strings already present.
 */
export function extractBlockerCommentMarkers(stored: { text?: string }[]): Set<string> {
  const markers = new Set<string>();
  for (const entry of stored) {
    if (!entry?.text) continue;
    for (const m of entry.text.matchAll(BLOCKERS_COMMENT_MARKER_REGEX)) {
      markers.add(blockerCommentMarker(m[1]!.toLowerCase(), Number(m[2]), m[3] as "closed" | "merged", m[4]!));
    }
  }
  return markers;
}

/**
 * Append one idempotent comment per cleared item reference on its item.
 *
 * Never unblocks, reopens, or edits anything — a cleared blocker does not
 * always mean the work is unblocked, so the comment only names the closed
 * blocker and asks a human to revalidate. Idempotent across re-runs and safe
 * across concurrent runs: the per-item comment lock serializes the read-markers-then-append
 * window, and a comment whose marker is already present is skipped, so the
 * same reference state is never announced twice.
 *
 * @param pmRoot - Workspace root or pm data dir.
 * @param cleared - Cleared reference states grouped by their item id.
 * @param dryRun - Preview the comments without writing anything.
 * @returns How many comments were added, skipped as already present, and not written.
 * @internal Exported so the lock-contention and write-failure paths are directly
 * testable without racing a real process; stripped from the published declaration.
 */
export async function appendBlockerComments(
  pmRoot: string,
  cleared: ReadonlyArray<{ itemId: string; states: readonly BlockerReferenceState[] }>,
  dryRun: boolean,
): Promise<{ added: number; skipped: number; failed: number }> {
  let added = 0;
  let skipped = 0;
  let failed = 0;
  for (const entry of cleared) {
    const acquisition = await acquireImportLock(pmRoot, entry.itemId);
    if (acquisition.status !== "acquired") {
      console.error(
        `${entry.itemId}: blocker comment skipped — comment-sync lock unavailable; re-run to record it`,
      );
      failed++;
      continue;
    }
    const release = () => acquisition.lock.release();
    try {
      let existing: { text?: string }[];
      try {
        // The output projection can omit trailing markers on long grouped comments.
        existing = await readStoredComments(entry.itemId, pmRoot);
      } catch (err: unknown) {
        console.error(`${entry.itemId}: could not read existing comments — ${errorMessage(err)}`);
        failed++;
        continue;
      }
      const markers = extractBlockerCommentMarkers(existing);
      const pending = entry.states.filter((state) => {
        const { disposition, at } = blockerDispositionAndDate(state);
        if (state.number === undefined) throw new CommandError("An unparsed blocker reference cannot be announced as cleared.");
        return !markers.has(blockerCommentMarker(state.repo ?? "", state.number, disposition, at === "" ? "unknown" : at));
      });
      if (pending.length === 0) { skipped++; continue; }
      const text = pending.map(buildBlockerClearedComment).join("\n\n");
      if (dryRun) { added++; continue; }
      try {
        await pmCommentsFn(entry.itemId, { add: text, author: "pm-github" }, { pmRoot });
        added++;
      } catch (err: unknown) {
        console.error(`${entry.itemId}: blocker comment failed — ${errorMessage(err)}`);
        failed++;
      }
    } finally {
      release();
    }
  }
  return { added, skipped, failed };
}

/**
 * Run `pm github blockers`: revalidate blocked items against the live state of their GitHub blockers.
 *
 * Reads the complete corpus through the SDK with a completeness certificate, selects blocked items plus non-terminal items with an external GitHub
 * `blocked_by` dependency, parses their blocker text, queries each reference's
 * live state in batched GraphQL, and reports a verdict per item. REPORT-ONLY:
 * nothing is unblocked or edited; `--comment` only appends idempotent comments.
 * Exit codes: 0 when nothing cleared, {@link EXIT_CODE.BLOCKERS_CLEARED} when
 * something cleared or partially cleared, {@link EXIT_CODE.USAGE} for usage or a
 * missing token, {@link EXIT_CODE.GENERIC_FAILURE} when any reference state query
 * or any requested comment failed (takes precedence over 4).
 *
 * @param ctx - The host command-handler context.
 * @returns The full report for the host renderer (JSON/TOON).
 * @throws {@link CommandError} For usage or requested-item selection errors.
 */
async function runBlockers(ctx: CommandHandlerContext) {
  const options = ctx.options;
  const fallbackRepo = optionString(options, "repo");
  if (fallbackRepo !== undefined && !GITHUB_REPO_SHAPE.test(fallbackRepo)) {
    throw new CommandError(
      "Usage: pm github blockers [--repo owner/repo] [--ids pm-1,pm-2] [--comment] [--dry-run]  " +
        "(--repo must be owner/repo)",
      EXIT_CODE.USAGE,
    );
  }
  const scopedIds = optionCsv(options, "ids");
  if (optionProvided(options, "ids") && scopedIds.length === 0) {
    throw new CommandError(
      "--ids requires at least one pm item id (comma-separated), e.g. --ids pm-123,pm-456.",
      EXIT_CODE.USAGE,
    );
  }
  const withComments = optionEnabled(options, "comment");
  const dryRun = optionEnabled(options, "dry-run", "dryRun");
  const token = resolveGitHubToken();
  if (!token) {
    throw new CommandError(
      "pm github blockers reads blocker state from GitHub and needs a token " +
        "(set GITHUB_TOKEN/GH_TOKEN or run `gh auth login`).",
      EXIT_CODE.USAGE,
    );
  }

  const corpus = await readBlockerPmItems(ctx.pm_root);
  const selected = requireRequestedItems(corpus, scopedIds);
  const workspace = await readGithubWorkspace(ctx.pm_root);
  const candidates = selectBlockerCandidates(selected, workspace.statuses);
  const perItem = candidates.map((item) => ({ item, references: collectBlockerReferences(item, fallbackRepo, corpus) }));

  const unique = new Map<string, ResolvedBlockerReference>();
  for (const entry of perItem) {
    for (const ref of entry.references) {
      if (ref.repo !== undefined && ref.number !== undefined && ref.form !== "unparsed_url" && !unique.has(ref.key)) {
        unique.set(ref.key, { key: ref.key, repo: ref.repo, number: ref.number, form: ref.form, raw: ref.raw });
      }
    }
  }
  const stateByKey = await fetchBlockerReferenceStates([...unique.values()], (query) =>
    githubGraphQLResponse<GraphqlBlockerStatesData>(token, query, {}));
  const queried = [...stateByKey.values()];


  const items: BlockerItemReport[] = perItem.map(({ item, references }) => {
    const refStates: BlockerReferenceState[] = references.map((ref) =>
      stateByKey.get(ref.key)
      ?? { repo: ref.repo, number: ref.number, form: ref.form, raw: ref.raw, state: ref.form === "unparsed_url" ? "unparsed" as const : "unresolved" as const });
    return {
      id: item.id,
      status: item.status,
      verdict: blockerItemVerdict(refStates),
      references: refStates,
    };
  });
  const counts = {
    cleared: items.filter((entry) => entry.verdict === "cleared").length,
    partially_cleared: items.filter((entry) => entry.verdict === "partially_cleared").length,
    still_blocked: items.filter((entry) => entry.verdict === "still_blocked").length,
    unresolvable: items.filter((entry) => entry.verdict === "unresolvable").length,
  };

  let comment: BlockersReport["comment"];
  if (withComments) {
    const cleared = items
      .filter((entry) => entry.verdict === "cleared")
      .map((entry) => ({
        itemId: entry.id,
        states: entry.references,
      }));
    const receipt = await appendBlockerComments(ctx.pm_root, cleared, dryRun);
    comment = { requested: true, dry_run: dryRun, ...receipt };
  }

  const report: BlockersReport = {
    command: "github blockers",
    generated_at: new Date().toISOString(),
    items_read: selected.length,
    candidates: candidates.length,
    items,
    counts,
    ...(comment === undefined ? {} : { comment }),
  };
  const failed = queried.some((state) => state.state === "error") || (comment?.failed ?? 0) > 0;
  if (failed) return { ...report, exit_code: EXIT_CODE.GENERIC_FAILURE };
  if (counts.cleared > 0 || counts.partially_cleared > 0) return { ...report, exit_code: EXIT_CODE.BLOCKERS_CLEARED };
  return report;
}

// ---------------------------------------------------------------------------
// Search provider — reach GitHub from `pm search` for imported items
// ---------------------------------------------------------------------------
//
// The pm search runtime maps a provider's hits back to LOCAL item documents by
// id and DROPS any hit whose id is not a local item (see
// normalizeExtensionProviderHits in @unbrained/pm-cli). So this provider cannot
// surface arbitrary remote issues; instead it asks GitHub which issues in the
// repo match the query, then returns hits for the pm items that are already
// imported from those issues (matched by the `gh:repo#N` provenance tag).
// Semantics: "find my imported pm items whose upstream GitHub issue matches Q".

/**
 * Build the GitHub Search-API URL for issues in one repo matching a free-text query.
 *
 * Restricted to `type:issue repo:<repo>` so a search never leaks across repos.
 *
 * @param repo - The `owner/repo` to search within.
 * @param query - Free-text query string.
 * @returns The encoded search URL.
 */
export function buildSearchUrl(repo: string, query: string): string {
  const q = `${query} repo:${repo} type:issue`;
  return `${githubApiBase()}/search/issues?q=${encodeURIComponent(q)}&per_page=100`;
}

/**
 * Map GitHub search result numbers to local pm-item hits.
 *
 * For every returned issue number, looks up the pm item carrying the matching
 * `gh:repo#N` provenance tag; only locally-present items become hits (the
 * runtime would drop the rest anyway). Score preserves GitHub's ranking,
 * normalized into `(0, 1]` so hits clear pm's default threshold.
 *
 * @param matchedNumbers - Issue numbers GitHub returned, best-first.
 * @param repo - The repo the search ran against.
 * @param itemsByProvenance - Local items keyed `owner/repo#N`.
 * @returns One hit per locally-present matching item.
 */
export function mapSearchHits(
  matchedNumbers: number[],
  repo: string,
  itemsByProvenance: Map<string, PmItem>,
): Array<{ id: string; score: number; matched_fields: string[] }> {
  const repoLc = repo.toLowerCase();
  const hits: Array<{ id: string; score: number; matched_fields: string[] }> = [];
  const seen = new Set<string>();
  let rank = matchedNumbers.length;
  for (const number of matchedNumbers) {
    const item = itemsByProvenance.get(`${repoLc}#${number}`);
    if (!item?.id || seen.has(item.id)) {
      rank--;
      continue;
    }
    seen.add(item.id);
    // Preserve GitHub's ranking: earlier results score higher. Normalize to
    // (0, 1] so hits clear pm's default score threshold.
    hits.push({
      id: item.id,
      score: rank / matchedNumbers.length,
      matched_fields: [`github:${repoLc}#${number}`],
    });
    rank--;
  }
  return hits;
}

interface GhSearchResponse {
  items?: Array<{ number?: number }>;
}

/**
 * Resolve the search target repo for the GitHub search provider.
 *
 * An explicit option wins, then the `PM_GITHUB_REPO` env var so a workspace can
 * pin its upstream. Returns `undefined` when neither yields an `owner/repo`.
 *
 * @param options - The raw option object from the search context.
 * @returns The resolved `owner/repo`, or `undefined`.
 */
export function resolveSearchRepo(options: Record<string, unknown>): string | undefined {
  const opt = optionString(options, "repo", "github-repo", "githubRepo");
  if (opt && opt.includes("/")) return opt;
  const env = process.env.PM_GITHUB_REPO;
  if (env && env.includes("/")) return env.trim();
  return undefined;
}

// ---------------------------------------------------------------------------
// Validate — diagnose gh/token availability + repo accessibility
// ---------------------------------------------------------------------------

/**
 * Structured result of `pm github validate`.
 *
 * Reports the resolved token source, whether the `gh` CLI is installed, the
 * current rate-limit snapshot, and (when a repo is given) its reachability.
 * `ok` is the overall pass/fail; `messages` carries the human-readable detail.
 */
export interface ValidateReport {
  /** Overall pass/fail for the validation. */
  ok: boolean;
  /** Whether the `gh` CLI was found on PATH. */
  gh_cli: boolean;
  /** Whether any GitHub token was resolvable. */
  token: boolean;
  /** Where the token came from: `env`, `gh`, or `none`. */
  token_source: "env" | "gh" | "none";
  /** The repo examined, when one was supplied. */
  repo?: string;
  /** Whether the repo responded 2xx. */
  repo_accessible?: boolean;
  /** Raw HTTP status the repo check returned. */
  repo_status?: number;
  /** Remaining requests in the current rate-limit window. */
  rate_limit_remaining?: number;
  /** Total requests permitted per window. */
  rate_limit_limit?: number;
  /** Epoch seconds at which the window resets. */
  rate_limit_reset?: number;
  /** Whether the remaining quota is at/under the low-water mark. */
  rate_limit_low?: boolean;
  /** Human-readable diagnostic lines. */
  messages: string[];
}

// Detect whether the `gh` CLI is installed and runnable on PATH.
function detectGhCli(): boolean {
  const r = spawnSync("gh", ["--version"], { encoding: "utf-8", env: { ...process.env } });
  return r.status === 0;
}

// Report which token source is active: `env` (GITHUB_TOKEN/GH_TOKEN), `gh` (gh
// auth), or `none`.
function detectTokenSource(): "env" | "gh" | "none" {
  if ((process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim()) return "env";
  const token = resolveGitHubToken();
  return token ? "gh" : "none";
}

/** Command handler for `pm github validate`: checks token source, gh CLI, rate
 * limit, and the reachable issue counts for the configured repo. A missing token
 * or CLI is reported in the result rather than thrown, so the report shows
 * every finding from one run. */
async function runValidate(ctx: CommandHandlerContext): Promise<ValidateReport & { httpRefusal?: PmCliExpectedError }> {
  const options = ctx.options;
  const repo = optionString(options, "repo") || (ctx.args[0] as string | undefined);
  const gh_cli = detectGhCli();
  const token_source = detectTokenSource();
  const token = resolveGitHubToken();
  const report: ValidateReport & { httpRefusal?: PmCliExpectedError } = {
    ok: true,
    gh_cli,
    token: Boolean(token),
    token_source,
    messages: [],
  };

  if (!token) {
    report.messages.push(
      "No GitHub token resolvable (GITHUB_TOKEN/GH_TOKEN or `gh auth login`); " +
        "reads are capped at 60 req/hr and private repos are unreachable.",
    );
  } else {
    report.messages.push(`GitHub token resolved via ${token_source === "env" ? "environment" : "gh CLI"}.`);
  }
  if (!gh_cli) report.messages.push("`gh` CLI not found on PATH (optional; only used to borrow a token).");

  if (repo) {
    if (!repo.includes("/")) {
      report.ok = false;
      report.messages.push(`Invalid --repo "${repo}" (expected owner/repo).`);
    } else {
      report.repo = repo;
      try {
        const res = await fetchJSON(`${githubApiBase()}/repos/${repo}`, token);
        report.repo_accessible = true;
        report.repo_status = res.status;
        const rate = parseRateLimit(res.headers);
        if (rate.remaining !== undefined) report.rate_limit_remaining = rate.remaining;
        if (rate.limit !== undefined) report.rate_limit_limit = rate.limit;
        if (rate.reset !== undefined) report.rate_limit_reset = rate.reset;
        report.rate_limit_low = rate.low;
        const rateLine = formatRateLimit(rate);
        if (rateLine) report.messages.push(rateLine);
        if (rate.low) {
          report.messages.push(
            `WARNING: GitHub API quota is low (${rate.remaining} left)` +
              (token ? "" : " — set GITHUB_TOKEN/GH_TOKEN or run `gh auth login` to raise it (60→5000/hr)") +
              ".",
          );
        }
        report.messages.push(`Repo ${repo} is accessible (HTTP ${res.status}).`);
      } catch (err: unknown) {
        // Retain the provider refusal alongside the validation report for the command to render.
        if (isGithubHttpRefusal(err)) report.httpRefusal = err;
        report.ok = false;
        report.repo_accessible = false;
        report.messages.push(`Repo ${repo} check failed: ${errorMessage(err)}`);
      }
    }
  } else {
    report.messages.push("No --repo given; skipped repo accessibility check.");
  }

  return report;
}

// ---------------------------------------------------------------------------
// Preflight — local guard for mutating github commands (no network in-hook)
// ---------------------------------------------------------------------------

// Returns true if the command/args describe a github operation that will MUTATE
// state (a write import, an export --push, or a non-dry-run sync).
// ===========================================================================
// GitHub Projects v2 — GraphQL client, operations, and command handlers.
// Projects v2 is a GraphQL-only API; this section speaks it via the shared
// `request` infrastructure (retry/backoff/rate-limit) already defined above.
// The pure plan/mapping logic lives in ./projects.ts for unit-testability.
// ===========================================================================

// GraphQL endpoint. Composed from the overridable API base so the HTTP
// boundary tests can point the whole stack (REST + GraphQL) at one local
// server; production always resolves to https://api.github.com/graphql.
function graphqlUrl(): string {
  return `${githubApiBase()}/graphql`;
}

interface GraphQLResponse<T> {
  data?: T | null;
  errors?: Array<{ message: string; type?: string; path?: Array<string | number> }>;
}

// --- GraphQL response shapes (derived from the actual query strings below) ---

/** The Status single-select field on a Project v2 board, as selected by
 * `STATUS_FIELD_GQL`. The fragment spreads onto `ProjectV2SingleSelectField`,
 * so every field is optional in the response (GitHub omits the fragment for
 * projects whose Status field is a different type). */
interface GraphqlStatusField {
  id?: string;
  name: string;
  options?: Array<{ id: string; name: string }>;
}

/** A Project v2 node as returned by the `resolveProject` query (user or org).
 * `title`/`url` are requested but may be null for redacted projects. */
interface GraphqlProjectNode {
  id: string;
  title?: string;
  url?: string;
  statusField?: GraphqlStatusField | null;
}

/** Response shape of the `resolveProject` query — one of user/organization
 * resolves, the other is null. */
interface GraphqlResolveProjectData {
  user?: { projectV2?: GraphqlProjectNode | null } | null;
  organization?: { projectV2?: GraphqlProjectNode | null } | null;
}

/** The content polymorph of one project-item node: `DraftIssue`, `Issue`,
 * `PullRequest`, or a redacted/unknown type. Only the fields the query selects
 * are typed; everything is optional because GitHub may return null for
 * redacted items. */
interface GraphqlProjectItemContent {
  id?: string;
  __typename: "DraftIssue" | "Issue" | "PullRequest" | string;
  title?: string;
  body?: string;
  number?: number;
  url?: string;
  state?: string;
  stateReason?: string | null;
  repository?: { nameWithOwner?: string } | null;
}

/** The `fieldValueByName("Status")` single-select value on a project item
 * node. Both fields are optional (an item may have no Status set). */
interface GraphqlFieldValueByName {
  name?: string | null;
  optionId?: string | null;
}

/** One node in the project-items connection. The id is the stable idempotency
 * key; `content` and `fieldValueByName` are null when the item is redacted. */
interface GraphqlProjectItemNode {
  id?: string;
  updatedAt?: string;
  project?: { id: string };
  fieldValueByName?: GraphqlFieldValueByName | null;
  content?: GraphqlProjectItemContent | null;
}

/** The items connection on a Project v2, as returned by `fetchProjectItems`.
 * `nodes` is `(T | null)[]` because GraphQL connections may include nulls for
 * redacted/inaccessible items; the caller `.filter(Boolean)`s them. */
interface GraphqlProjectItemsConnection {
  pageInfo?: { hasNextPage?: boolean; endCursor?: string };
  nodes?: Array<GraphqlProjectItemNode | null>;
}

/** Response shape of the `fetchProjectItems` query. The node may be null when
 * the project id is invalid or inaccessible. */
interface GraphqlFetchProjectItemsData {
  node?: { items?: GraphqlProjectItemsConnection } | null;
}

/** Response shape of the `addProjectV2DraftIssue` mutation. */
interface GraphqlAddDraftData {
  addProjectV2DraftIssue?: { projectItem?: { id?: string } } | null;
}

/** Response shape of the `addProjectV2ItemById` mutation. */
interface GraphqlAddIssueData {
  addProjectV2ItemById?: { item?: { id?: string } } | null;
}

/** Response shape of the `updateProjectV2ItemFieldValue` mutation. */
interface GraphqlSetStatusData {
  updateProjectV2ItemFieldValue?: { projectV2Item?: { id?: string } } | null;
}

/** Response shape of the `gqlResolveIssueNodeId` query. */
interface GraphqlResolveIssueNodeIdData {
  repository?: { issueOrPullRequest?: { id?: string } | null } | null;
}

/** One project-summary node in a `projectsV2` connection. */
interface GraphqlProjectsV2Node {
  number: number;
  title?: string;
  url?: string;
  closed?: boolean;
  shortDescription?: string | null;
}

/** A `projectsV2` connection (user or organization), as returned by the listing
 * query. */
interface GraphqlProjectsV2Connection {
  pageInfo?: { hasNextPage?: boolean; endCursor?: string };
  nodes?: Array<GraphqlProjectsV2Node | null>;
}

/** Response shape of the `listOwnerProjectsV2Nodes` query — one of
 * user/organization resolves, the other is null. */
interface GraphqlListOwnerProjectsData {
  user?: { projectsV2?: GraphqlProjectsV2Connection | null } | null;
  organization?: { projectsV2?: GraphqlProjectsV2Connection | null } | null;
}

/** One field node in the project-fields query. `__typename` distinguishes
 * `ProjectV2FieldCommon` from `ProjectV2SingleSelectField`; `options` is only
 * present on single-select fields. */
interface GraphqlFieldNode {
  __typename: string;
  name?: string;
  dataType?: string;
  options?: Array<{ name: string }> | null;
}

/** Response shape of the `runProjectFields` query. */
interface GraphqlProjectFieldsData {
  node?: { fields?: { nodes?: Array<GraphqlFieldNode | null> } | null } | null;
}

// One GraphQL round-trip. GraphQL reports business errors as HTTP 200 with an
// `errors` array, so we surface those explicitly. The combined user+org queries
// below intentionally return a partial error for the wrong owner type while the
// right one still resolves; we only throw when there is NO usable data.
/** Execute a typed GraphQL request for internal import closure evidence. @internal */
export async function githubGraphQL<T>(token: string | undefined, query: string, variables: Record<string, unknown>): Promise<T> {
  return (await githubGraphQLResponse<T>(token, query, variables)).data!;
}

/** Shared GraphQL client retaining partial errors for reference-level classification. */
export async function githubGraphQLResponse<T>(
  token: string | undefined,
  query: string,
  variables: Record<string, unknown>,
  maxRetries?: number,
): Promise<GraphQLResponse<T>> {
  const { parsed, status } = await readProjectGraphQL<T>(token, query, variables, maxRetries);
  if (parsed.data === undefined || parsed.data === null) {
    const messages = (parsed.errors ?? []).map(e => e.message).join("; ");
    throw new CommandError(`GitHub GraphQL error${messages ? `: ${messages}` : ` (HTTP ${status})`}.`);
  }
  return parsed;
}

/** Preserve the raw response envelope so mutation refusals are not conflated with execution errors. */
async function readProjectGraphQL<T>(token: string | undefined, query: string, variables: Record<string, unknown>, maxRetries?: number) {
  if (!token) {
    throw new CommandError(
      "GitHub GraphQL requires a token (set GITHUB_TOKEN/GH_TOKEN or run `gh auth login`).",
      EXIT_CODE.USAGE,
    );
  }
  const payload = JSON.stringify({ query, variables });
  const res = await request("POST", graphqlUrl(), token, payload, maxRetries);
  let parsed: GraphQLResponse<T>;
  try {
    parsed = JSON.parse(res.body) as GraphQLResponse<T>;
  } catch {
    throw new CommandError(`GitHub GraphQL returned an unparseable response (HTTP ${res.status}).`);
  }
  return { parsed, status: res.status };
}

const PROJECT_ITEM_STATUS_GQL = `
  id updatedAt
  fieldValueByName(name:"Status"){ ... on ProjectV2ItemFieldSingleSelectValue{ name optionId } }
`;

const STATUS_FIELD_GQL = `
  statusField: field(name: "Status") {
    ... on ProjectV2SingleSelectField { id name options { id name } }
  }`;

/**
 * Resolve a project reference into its GraphQL id and Status field.
 *
 * The owner may be a user or an org, and GraphQL requires us to pick which
 * owner-type field to query, so this asks both in one request and keeps
 * whichever connection resolves. Throws {@link CommandError} (NOT_FOUND) when
 * neither resolves (wrong owner, wrong number, or missing project scope).
 *
 * @param ref - The `owner/number` board reference.
 * @param token - GitHub token (the GraphQL call requires one).
 * @returns The board metadata including its Status field, if any.
 */
async function resolveProject(ref: ProjectRef, token: string | undefined): Promise<ProjectMeta> {
  const query = `
    query($owner:String!,$number:Int!){
      user(login:$owner){ projectV2(number:$number){ id title url ${STATUS_FIELD_GQL} } }
      organization(login:$owner){ projectV2(number:$number){ id title url ${STATUS_FIELD_GQL} } }
    }`;
  const data = await githubGraphQL<GraphqlResolveProjectData>(token, query, { owner: ref.owner, number: ref.number });
  const userNode = data.user?.projectV2;
  const orgNode = data.organization?.projectV2;
  const node = userNode ?? orgNode;
  if (!node) {
    throw new CommandError(
      `Project ${ref.owner}/${ref.number} not found or not accessible with the resolved token ` +
        "(need `project`/`read:project` scope; set GITHUB_TOKEN/GH_TOKEN or `gh auth login`).",
      EXIT_CODE.NOT_FOUND,
    );
  }
  const ownerType: ProjectMeta["ownerType"] = userNode ? "user" : "organization";
  const sf = node.statusField;
  const statusField: ProjectStatusField | undefined =
    sf && sf.id ? { id: sf.id, name: sf.name, options: sf.options ?? [] } : undefined;
  return { id: node.id, title: node.title ?? "", url: node.url ?? "", ownerType, statusField };
}

/**
 * Normalize a raw GraphQL project-item node into the {@link ProjectItem} model.
 *
 * Tolerates null/undefined nodes and missing content, returning a placeholder
 * `Unknown` content for redacted or unmodeled item types so they are counted but
 * never mutated.
 *
 * @param n - The raw GraphQL node (may be null).
 * @returns The normalized project item.
 */
function normalizeProjectItemNode(n: GraphqlProjectItemNode): ProjectItem {
  const c: GraphqlProjectItemContent = n?.content ?? { __typename: "Unknown" };
  const tn = c.__typename;
  let content: ProjectItemContent;
  if (tn === "DraftIssue") {
    content = { typename: "DraftIssue", ...(c.id ? { nodeId: c.id } : {}), title: c.title ?? "", body: c.body ?? undefined };
  } else if (tn === "Issue") {
    content = {
      typename: "Issue",
      title: c.title ?? "",
      number: c.number,
      url: c.url,
      state: typeof c.state === "string" ? c.state.toLowerCase() : undefined,
      stateReason: typeof c.stateReason === "string" ? c.stateReason.toLowerCase() : null,
      repo: c.repository?.nameWithOwner,
    };
  } else if (tn === "PullRequest") {
    content = {
      typename: "PullRequest",
      title: c.title ?? "",
      number: c.number,
      url: c.url,
      state: typeof c.state === "string" ? c.state.toLowerCase() : undefined,
      repo: c.repository?.nameWithOwner,
    };
  } else {
    // Redacted or an item type we do not model — carry a placeholder so it is
    // counted but never mutated.
    content = { typename: "Unknown", title: "" };
  }
  return { id: n?.id ?? "", ...normalizeBoardStatus(n), content };
}

/** GitHub can omit nullable Status fields or return them as null. */
function normalizeBoardStatus({ fieldValueByName, updatedAt }: GraphqlProjectItemNode): BoardStatus {
  return { statusOptionId: fieldValueByName?.optionId ?? undefined, statusName: fieldValueByName?.name ?? undefined, updatedAt };
}

/**
 * Fetch every item on a board, paging through the connection at 100/page.
 *
 * Walks the GraphQL cursor until `hasNextPage` is false, normalizing each node
 * via {@link normalizeProjectItemNode}. Stops cleanly when a page reports no
 * connection so the loop never truncates silently nor spins on a missing cursor.
 *
 * @param projectId - GraphQL node id of the board.
 * @param token - GitHub token.
 * @returns Every item on the board, in page order.
 */
async function fetchProjectItems(projectId: string, token: string | undefined, complete = false): Promise<ProjectItem[]> {
  const query = `
    query($id:ID!,$cursor:String){
      node(id:$id){ ... on ProjectV2 {
        items(first:100, after:$cursor){
          pageInfo{ hasNextPage endCursor }
          nodes{
            ${PROJECT_ITEM_STATUS_GQL}
            content{
              __typename
              ... on DraftIssue { id title body }
              ... on Issue { number title url state stateReason repository{ nameWithOwner } }
              ... on PullRequest { number title url state repository{ nameWithOwner } }
            }
          }
        }
      }}
    }`;
  const items: ProjectItem[] = [];
  let cursor: string | undefined;
  const cursors = new Set<string>();
  const ids = new Set<string>();
  for (;;) {
    const { data, errors } = await githubGraphQLResponse<GraphqlFetchProjectItemsData>(token, query, { id: projectId, cursor: cursor ?? null });
    const conn = data?.node?.items;
    if (complete && (errors?.length || !Array.isArray(conn?.nodes) || typeof conn.pageInfo?.hasNextPage !== "boolean")) {
      throw new CommandError("Could not verify the complete Projects board inventory.");
    }
    if (!conn) break;
    for (const n of conn.nodes ?? []) {
      if (complete && (!isProjectNodeId(n?.id) || ids.has(n!.id))) throw new CommandError("Projects board inventory contains a missing or duplicate card ID.");
      if (n) {
        if (n.id) ids.add(n.id);
        items.push(normalizeProjectItemNode(n));
      }
    }
    if (!conn.pageInfo?.hasNextPage) break;
    const next = conn.pageInfo.endCursor;
    if (!next || cursors.has(next)) {
      if (complete) throw new CommandError("Projects board inventory pagination did not complete.");
      break;
    }
    cursors.add(next);
    cursor = next;
  }
  return items;
}

/** Reject empty IDs and IDs that would change on a UTF-8 round trip. */
function isProjectNodeId(id: unknown): id is string {
  return typeof id === "string" && id.trim().length > 0 && Buffer.from(id, "utf8").toString("utf8") === id;
}

/**
 * Add a draft issue to a Projects v2 board and return the new project-item id.
 *
 * @param projectId - GraphQL node id of the board.
 * @param title - Draft issue title.
 * @param body - Draft issue body (empty string when absent).
 * @param token - GitHub token.
 * @returns The newly created project-item id.
 */
async function gqlAddDraft(
  projectId: string,
  title: string,
  body: string | undefined,
  token: string | undefined,
): Promise<string> {
  const q = `mutation($p:ID!,$t:String!,$b:String){ addProjectV2DraftIssue(input:{projectId:$p,title:$t,body:$b}){ projectItem{ id } } }`;
  // An ambiguous creation may have committed. Recover by marker on the next run.
  return readProjectMutation<GraphqlAddDraftData>(token, q, { p: projectId, t: title, b: body },
    data => data.addProjectV2DraftIssue?.projectItem?.id, "addProjectV2DraftIssue returned no item id.");
}

/**
 * Attach an issue/PR once. A fresh push plan checks the board before sending again.
 *
 * @param projectId - GraphQL node id of the board.
 * @param contentId - GraphQL node id of the issue/PR to attach.
 * @param token - GitHub token.
 * @returns The project item ID, which GitHub may have created or reused.
 */
async function gqlAddIssue(projectId: string, contentId: string, token: string | undefined): Promise<string> {
  const q = `mutation($p:ID!,$c:ID!){ addProjectV2ItemById(input:{projectId:$p,contentId:$c}){ item{ id } } }`;
  return readProjectMutation<GraphqlAddIssueData>(token, q, { p: projectId, c: contentId },
    data => data.addProjectV2ItemById?.item?.id, "addProjectV2ItemById returned no item id.");
}

type ProjectRefusalCode = "conflict_newer_native_edit" | "project_status_option_changed";

class ProjectWriteRefusal extends PmCliError {
  readonly outcome: ProjectRefusalCode;

  /** Preserve the reason through the SDK's locked mutation callback. */
  constructor(outcome: ProjectRefusalCode, message: string) {
    super(message, EXIT_CODE.GENERIC_FAILURE, { code: outcome });
    this.outcome = outcome;
  }
}

interface ProjectStatusObservation {
  value: unknown;
  updatedAt?: string;
}

/** Compare Status itself. An unrelated edit may advance updatedAt. */
function assertProjectStatusUnchanged(side: "Tracker item" | "Board item", planned: ProjectStatusObservation, current: ProjectStatusObservation | undefined): void {
  if (!current) throw new ProjectWriteRefusal("conflict_newer_native_edit", `${side} is missing after planning.`);
  if (!isDeepStrictEqual(planned.value, current.value)) {
    const revision = current.updatedAt ? ` (updatedAt ${planned.updatedAt ?? "unknown"} → ${current.updatedAt})` : "";
    throw new ProjectWriteRefusal("conflict_newer_native_edit", `${side} Status changed after planning${revision}. Build a fresh plan.`);
  }
}

interface ProjectStatusBatch {
  field: GraphqlStatusField | null | undefined;
  items: Map<string, GraphqlProjectItemNode>;
}
type ReadProjectStatus = (itemId: string) => Promise<ProjectStatusBatch>;

/** Re-read one bounded group of cards and their Status configuration in a single request. */
async function readProjectStatusBatch(meta: ProjectMeta, token: string | undefined, ids: string[]): Promise<ProjectStatusBatch> {
  const query = `query($id:ID!,$ids:[ID!]!){
    node(id:$id){ ... on ProjectV2 { id ${STATUS_FIELD_GQL} } }
    nodes(ids:$ids){ ... on ProjectV2Item { ${PROJECT_ITEM_STATUS_GQL} project{ id } } }
  }`;
  const { data, errors } = await githubGraphQLResponse<{
    node?: Pick<GraphqlProjectNode, "id" | "statusField"> | null;
    nodes?: Array<GraphqlProjectItemNode | null>;
  }>(token, query, { id: meta.id, ids });
  const errorsOtherThanMissingCards = errors?.filter(error => error.type !== "NOT_FOUND" || error.path?.[0] !== "nodes");
  if (data?.node?.id !== meta.id || data.nodes?.length !== ids.length || errorsOtherThanMissingCards?.length) {
    throw new CommandError("Could not verify the current Projects board Status. Build a fresh plan after restoring board access.");
  }
  const items = new Map<string, GraphqlProjectItemNode>();
  for (const node of data.nodes) {
    if (node?.id && node.project?.id === meta.id) items.set(node.id, node);
  }
  return { field: data.node.statusField, items };
}

/** Each serial write gets its own observation of the card and field options. */
function projectStatusReader(meta: ProjectMeta, token: string | undefined): ReadProjectStatus {
  return id => readProjectStatusBatch(meta, token, [id]);
}

/** Check that the selected option and field definition retained their planning-time meaning. */
function assertProjectOption(meta: ProjectMeta, live: ProjectStatusBatch, option: ProjectStatusOption): void {
  if (live.field?.id !== meta.statusField?.id || live.field?.name !== meta.statusField?.name ||
      !live.field?.options?.some(candidate => candidate.id === option.id && candidate.name === option.name)) {
    throw new ProjectWriteRefusal("project_status_option_changed", `Board Status option "${option.name}" was renamed or removed, or its field changed. Build a fresh plan.`);
  }
}

/** Check the board side of a Status plan before either a GitHub or native write. */
async function checkProjectBoardStatus(meta: ProjectMeta, read: ReadProjectStatus, id: string, planned: BoardStatus, target?: ProjectStatusOption): Promise<void> {
  const live = await read(id);
  const node = live.items.get(id);
  const current = node && normalizeBoardStatus(node);
  if (current) {
    const source = meta.statusField?.options.find(option => option.id === planned.statusOptionId);
    if (source) assertProjectOption(meta, live, source);
    if (target) assertProjectOption(meta, live, target);
  }
  const observation = ({ statusOptionId, statusName, updatedAt }: BoardStatus) => ({ value: [statusOptionId, statusName], updatedAt });
  assertProjectStatusUnchanged("Board item", observation(planned), current && observation(current));
}

/** Apply a single-select change using a fresh board observation and send the mutation at most once. */
async function guardedProjectFieldWrite(meta: ProjectMeta, read: ReadProjectStatus, itemId: string, planned: BoardStatus, target: ProjectStatusOption, token: string | undefined, verifySource: () => Promise<void>): Promise<void> {
  await checkProjectBoardStatus(meta, read, itemId, planned, target);
  await verifySource();
  const q = `mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){ updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$o}}){ projectV2Item{ id } } }`;
  await confirmProjectMutation("Status write", () => readProjectMutation<GraphqlSetStatusData>(token, q,
    { p: meta.id, i: itemId, f: meta.statusField!.id, o: target.id },
    data => data.updateProjectV2ItemFieldValue?.projectV2Item?.id, "GitHub did not confirm the Projects Status write.", itemId));
}

interface ProjectRefusalReceipt {
  outcome: ProjectRefusalCode;
  itemId: string;
  pmId?: string;
  message: string;
  priorWrite?: "tracker_content_updated" | "tracker_item_created" | "board_item_added" | "board_item_existing";
}

type ProjectWriteOutcome = "confirmed" | "unconfirmed" | "not_attempted";

interface ProjectWriteResult {
  outcome: ProjectWriteOutcome;
  changed: boolean;
  error?: string;
  itemId?: string;
  priorWrite?: ProjectRefusalReceipt["priorWrite"];
  refusal?: ProjectRefusalReceipt;
}

type ProjectSyncWriteFailure = {
  direction: "push" | "pull";
  pmId: string;
  itemId?: string;
  outcome: ProjectWriteOutcome;
  confirmedEffects: boolean;
  message: string;
  priorWrite?: ProjectRefusalReceipt["priorWrite"];
  refusalCode?: ProjectRefusalCode;
};

class ProjectWriteUnconfirmed extends PmCliError {
  /** Preserve uncertain delivery or binding evidence through SDK mutation hooks. */
  constructor(message: string) { super(message, EXIT_CODE.GENERIC_FAILURE); }
}
class ProjectMutationRefused extends Error {}

const projectMutationRefusals = new Set([
  "FORBIDDEN", "UNAUTHORIZED", "NOT_FOUND", "UNPROCESSABLE", "GRAPHQL_VALIDATION_FAILED", "RATE_LIMIT", "RATE_LIMITED",
]);

/** Require a lossless acknowledgement or classify request-level refusal separately from execution. */
async function readProjectMutation<T>(
  token: string | undefined, query: string, variables: Record<string, unknown>,
  acknowledgedId: (data: T) => unknown, missingId: string, expectedId?: string,
): Promise<string> {
  const { parsed } = await readProjectGraphQL<T>(token, query, variables, 0);
  const id = parsed.data ? acknowledgedId(parsed.data) : undefined;
  const errors = parsed.errors ?? [];
  if (isProjectNodeId(id) && (expectedId === undefined || (id === expectedId && errors.length === 0))) return id;
  const message = errors.map(error => error.message).filter(detail => detail.trim()).join("; ");
  if ((parsed.data === undefined || parsed.data === null) && errors.length && errors.every(error => error.path === undefined && projectMutationRefusals.has(error.type ?? ""))) {
    throw new ProjectMutationRefused(message || missingId);
  }
  throw new CommandError(message || missingId);
}

/** A sent mutation without a usable receipt may have reached GitHub. */
async function confirmProjectMutation<T>(operation: string, send: () => Promise<T>): Promise<T> {
  try { return await send(); }
  catch (error) {
    if (error instanceof ProjectMutationRefused || isGithubHttpRefusal(error) && [
      "github_api_http_400", "github_api_http_401", "github_api_http_403",
      "github_api_http_404", "github_api_http_422", "github_api_http_429",
    ].includes(String(error.code))) throw error;
    throw new ProjectWriteUnconfirmed(`Projects ${operation} is unconfirmed: ${errorMessage(error)} Verify the board and build a fresh plan.`);
  }
}

/** Keep confirmation of earlier effects independent of the overall row outcome. */
function projectWriteResult(outcome: ProjectWriteOutcome, details: Omit<Partial<ProjectWriteResult>, "outcome" | "changed"> = {}, changed = outcome === "confirmed"): ProjectWriteResult {
  return { ...details, outcome, changed };
}

/** Preserve known side effects even when a later failure is not a guard refusal. */
function projectWriteFailure(error: unknown, itemId: string, pmId?: string, priorWrite?: ProjectRefusalReceipt["priorWrite"], confirmed = false): ProjectWriteResult {
  const message = errorMessage(error);
  const confirmedEffects = confirmed || priorWrite === "board_item_added";
  const outcome = error instanceof ProjectWriteUnconfirmed ? "unconfirmed" : confirmedEffects ? "confirmed" : "not_attempted";
  const prior = priorWrite ? { priorWrite } : {};
  if (!(error instanceof ProjectWriteRefusal)) return projectWriteResult(outcome, { error: message, itemId, ...prior }, confirmedEffects);
  return projectWriteResult(outcome, { error: `${error.outcome}: ${message}`, itemId, ...prior, refusal: { outcome: error.outcome, itemId, pmId, message, ...prior } }, confirmedEffects);
}

/** Preserve every failed row when a batch exits nonzero, including on older hosts. */
function projectApplyFailure(message: string, refusals: ProjectRefusalReceipt[], failures: ProjectSyncWriteFailure[] = [],
  pushReceipts: ProjectPushReceipt[] = [],
): PmCliError {
  const describe = ({ outcome, itemId, pmId, message, priorWrite }: ProjectRefusalReceipt | ProjectSyncWriteFailure) =>
    `${outcome} (${[itemId, pmId, priorWrite].filter(Boolean).join(", ")}): ${message}`;
  const context = {
    code: "project_apply_failed",
    verification_errors: [...refusals.map(describe), ...failures.filter(row => !row.refusalCode).map(describe)],
    ...(failures.length ? { details: { writeFailures: failures, ...(pushReceipts.length ? { pushReceipts } : {}) } } : {}),
  };
  return new PmCliError(message, EXIT_CODE.GENERIC_FAILURE, context);
}

/** Include typed counts in the human-readable summary. */
function projectRefusalSummary(refusals: ProjectRefusalReceipt[]): string {
  const counts = new Map<ProjectRefusalCode, number>();
  for (const { outcome } of refusals) counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  return [...counts].map(([outcome, count]) => ` ${outcome}: ${count}.`).join("");
}

/**
 * Resolve the GraphQL node id of a repo's issue or PR by number.
 *
 * @param repo - `owner/repo` to look up in.
 * @param number - The issue/PR number.
 * @param token - GitHub token.
 * @returns The node id, or `undefined` when not found or the repo ref is malformed.
 */
export async function gqlResolveIssueNodeId(
  repo: string,
  number: number,
  token: string | undefined,
): Promise<string | undefined> {
  const [owner, name] = repo.split("/");
  if (!owner || !name) return undefined;
  const q = `query($o:String!,$n:String!,$num:Int!){ repository(owner:$o,name:$n){ issueOrPullRequest(number:$num){ ... on Issue { id } ... on PullRequest { id } } } }`;
  const d = await githubGraphQL<GraphqlResolveIssueNodeIdData>(token, q, { o: owner, n: name, num: number });
  return d.repository?.issueOrPullRequest?.id ?? undefined;
}

/** Build a factual close reason for a project-import item entering `closed`. */
function projectImportCloseReason(ref: ProjectRef, c: ProjectItemContent): string {
  if (c.repo && typeof c.number === "number") {
    return `GitHub ${c.repo}#${c.number} closed (project ${ref.owner}/${ref.number})`;
  }
  return `GitHub project ${ref.owner}/${ref.number} item closed`;
}

/**
 * Compose a human-readable, provenance-bearing description for an imported
 * project item.
 *
 * Parallels the issue-import description: joins the board ref, item kind, issue
 * link, URL, and state into one summary string written to the pm item.
 *
 * @param ref - The board the item came from.
 * @param c - The item's resolved content.
 * @returns The composed description line.
 */
function projectItemDescription(ref: ProjectRef, c: ProjectItemContent): string {
  const parts = [`GH project item ${ref.owner}/${ref.number}`];
  if (c.typename === "DraftIssue") parts.push("· draft issue");
  if (c.repo && typeof c.number === "number") parts.push(`· ${c.repo}#${c.number}`);
  if (c.url) parts.push(`· ${c.url}`);
  if (c.state) parts.push(`· state ${c.state}`);
  return parts.join(" ");
}

// --- project list ----------------------------------------------------------

/**
 * One page of a `projectsV2` connection as returned by GitHub GraphQL.
 *
 * Carries the page's nodes and the cursor threading needed to fetch the rest.
 */
export interface ProjectsV2Page {
  /** Project-summary nodes on this page (null entries are redacted/inaccessible). */
  nodes?: Array<GraphqlProjectsV2Node | null>;
  /** Relay pagination info for the next page. */
  pageInfo?: { hasNextPage?: boolean; endCursor?: string };
}

/** Paginate a GitHub Projects v2 connection until pageInfo.hasNextPage is false.
 * `fetchPage` returns the connection object (nodes + pageInfo) for the given
 * cursor and may return null/undefined to stop early. Pure over the injected
 * fetcher so the multi-page contract (no silent truncation, cursor threading)
 * is unit-testable without network I/O. Mirrors the fetchProjectItems loop. Paging
 * stops when GitHub reports a next page but gives no cursor, rather than looping. */
export async function collectProjectsV2Pages(
  fetchPage: (cursor: string | undefined) => Promise<ProjectsV2Page | null | undefined>,
): Promise<GraphqlProjectsV2Node[]> {
  const out: GraphqlProjectsV2Node[] = [];
  let cursor: string | undefined;
  for (;;) {
    const conn = await fetchPage(cursor);
    if (!conn) break;
    for (const n of conn.nodes ?? []) if (n) out.push(n);
    // Continue only when GitHub explicitly reports more pages AND gives us a
    // cursor; otherwise stop so we never silently truncate by paging past the
    // end, nor loop forever on a missing endCursor.
    if (conn.pageInfo?.hasNextPage && conn.pageInfo?.endCursor) {
      cursor = conn.pageInfo.endCursor;
    } else {
      break;
    }
  }
  return out;
}

/** Injectable GraphQL transport shape (matches githubGraphQL minus the token,
 * which the caller closes over). Exported so the listing pagination path can be
 * runtime-tested without network by passing a fake transport. */
export type GraphQLTransport = (
  query: string,
  variables: Record<string, unknown>,
) => Promise<GraphqlListOwnerProjectsData>;

/**
 * Resolve and paginate the `projectsV2` connection for a user-or-org owner.
 *
 * A login is either a user or an organization, never both; querying both in one
 * request resolves the owner type without an extra round-trip, then this keeps
 * paginating the connection that actually exists so owners with more than 100
 * projects are fully listed instead of silently truncated.
 *
 * @param owner - The user or org login.
 * @param graphQL - Injectable transport (query + variables → data), for tests.
 * @returns Every project-summary node for the owner.
 */
export async function listOwnerProjectsV2Nodes(
  owner: string,
  graphQL: GraphQLTransport,
): Promise<GraphqlProjectsV2Node[]> {
  let ownerType: "user" | "organization" | null = null;
  return collectProjectsV2Pages(async (cursor) => {
    const q = `
      query($owner:String!,$cursor:String){
        user(login:$owner){ projectsV2(first:100, after:$cursor, orderBy:{field:UPDATED_AT, direction:DESC}){ pageInfo{ hasNextPage endCursor } nodes{ number title url closed shortDescription } } }
        organization(login:$owner){ projectsV2(first:100, after:$cursor, orderBy:{field:UPDATED_AT, direction:DESC}){ pageInfo{ hasNextPage endCursor } nodes{ number title url closed shortDescription } } }
      }`;
    const d = await graphQL(q, { owner, cursor: cursor ?? null });
    if (ownerType === null) {
      if (d.user?.projectsV2) ownerType = "user";
      else if (d.organization?.projectsV2) ownerType = "organization";
    }
    return ownerType === "organization" ? d.organization?.projectsV2 : d.user?.projectsV2;
  });
}

/**
 * Command handler for `pm github project list`: list a user/org's Projects v2.
 *
 * @param ctx - The command-handler context.
 */
async function runProjectList(ctx: CommandHandlerContext) {
  const options = ctx.options;
  const owner = optionString(options, "owner") || (ctx.args[0] as string | undefined);
  if (!owner) {
    throw new CommandError(
      "Usage: pm github project list <owner>  (a GitHub user or org login)",
      EXIT_CODE.USAGE,
    );
  }
  const token = resolveGitHubToken();
  const nodes = await listOwnerProjectsV2Nodes(owner, (q, vars) => githubGraphQL<GraphqlListOwnerProjectsData>(token, q, vars));
  const projects = nodes.map((n) => ({
    number: n.number,
    title: n.title ?? "",
    url: n.url ?? "",
    closed: !!n.closed,
    description: n.shortDescription ?? undefined,
  }));
  if (ctx.global.json !== true) {
    if (projects.length === 0) {
      console.error(`No Projects v2 found for ${owner} (or none accessible with the resolved token).`);
    } else {
      console.error(`Projects for ${owner}:`);
      for (const p of projects) {
        console.error(`  #${p.number}  ${p.closed ? "[closed] " : ""}${p.title}  ${p.url}`);
      }
    }
  }
  return { owner, projects };
}

/**
 * Require a valid owner/number board reference before a project command can run.
 *
 * Resolves positional and --project forms identically for fields, import, and
 * sync; a malformed reference exits before any GraphQL request or mutation.
 *
 * @param ctx - The host command context.
 * @param usage - Command-specific recovery instruction.
 * @returns The parsed project identity.
 */
function requireProjectRef(ctx: CommandHandlerContext, usage: string): ProjectRef {
  const ref = parseProjectRef(optionString(ctx.options, "project") || ctx.args[0]);
  if (!ref) throw new CommandError(usage, EXIT_CODE.USAGE);
  return ref;
}

// --- project fields --------------------------------------------------------

/**
 * Command handler for `pm github project fields`: show a board's fields.
 *
 * Resolves the board, then lists its fields and (for the Status single-select)
 * its option names so the caller can build a `--status-map`.
 *
 * @param ctx - The command-handler context.
 */
async function runProjectFields(ctx: CommandHandlerContext) {
  const options = ctx.options;
  const ref = requireProjectRef(ctx, "Usage: pm github project fields <owner/number>  (e.g. pm github project fields unbraind/5)");
  const token = resolveGitHubToken();
  const meta = await resolveProject(ref, token);
  const q = `
    query($id:ID!){ node(id:$id){ ... on ProjectV2 {
      fields(first:50){ nodes{
        __typename
        ... on ProjectV2FieldCommon { name dataType }
        ... on ProjectV2SingleSelectField { name options{ name } }
      } }
    }}}`;
  const d = await githubGraphQL<GraphqlProjectFieldsData>(token, q, { id: meta.id });
  const fields = (d.node?.fields?.nodes ?? []).filter((f): f is GraphqlFieldNode => f !== null).map((f) => ({
    name: f.name,
    type: f.dataType ?? f.__typename,
    options: Array.isArray(f.options) ? f.options.map((o) => o.name) : undefined,
  }));
  if (ctx.global.json !== true) {
    console.error(`Project ${ref.owner}/${ref.number} — ${meta.title} (${meta.ownerType})`);
    console.error(`  ${meta.url}`);
    console.error(`  Status field: ${meta.statusField ? meta.statusField.options.map((o) => o.name).join(" | ") : "(none — pushes cannot set status)"}`);
    console.error("  Fields:");
    for (const f of fields) {
      console.error(`    ${f.name} (${f.type})${f.options ? `: ${f.options.join(", ")}` : ""}`);
    }
  }
  return { project: meta, fields };
}

// --- project import --------------------------------------------------------

interface ProjectHistoryBaseline {
  pmRoot: string;
  streams: ReadonlyMap<string, fs.BigIntStats>;
}
const PROJECT_MAX_HISTORY_APPEND_BYTES = 16n * 1024n * 1024n;

/** Capture native stream positions before reading the tracker items used by the plan. @internal */
export function captureProjectHistory(pmRoot: string, ids?: string[]): ProjectHistoryBaseline {
  const directory = path.dirname(sdkGetHistoryPath(pmRoot, "item"));
  let names: string[];
  try { names = fs.readdirSync(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { pmRoot, streams: new Map() };
    throw error;
  }
  const scope = new Set(ids);
  const baseline = new Map<string, fs.BigIntStats>();
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(0, -6);
    if (scope.size && !scope.has(id)) continue;
    const stat = fs.statSync(path.join(directory, name), { bigint: true, throwIfNoEntry: false });
    if (stat) baseline.set(id, stat);
  }
  return { pmRoot, streams: baseline };
}

/** Plan against one corpus read, checking history positions only for selected targets when supplied. */
async function observeProjectTracker<T>(pmRoot: string, historyRoot: string | undefined,
  prepare: (items: PmItem[]) => { data: T; targets?: ReadonlySet<string> }, ids?: string[]) {
  const plan = async () => prepare(await readGithubItems(pmRoot));
  if (!historyRoot) return { data: (await plan()).data };
  let before = captureProjectHistory(historyRoot, ids);
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, targets } = await plan();
    const after = captureProjectHistory(historyRoot, ids);
    const revision = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
    const stamps = (baseline: ProjectHistoryBaseline) => new Map([...baseline.streams]
      .filter(([id]) => !targets || targets.has(id)).map(([id, stat]) => [id, revision(stat)]));
    if (isDeepStrictEqual(stamps(before), stamps(after))) return { data, history: after };
    before = after;
  }
  throw new CommandError("Tracker history changed while observing Projects Status. Build a fresh plan when the tracker is stable.");
}

/** A root or metadata replacement can change Status even without an explicit Status path. */
function projectStatusHistoryLine(line: string, ownCreate: boolean): boolean {
  const event: unknown = JSON.parse(line);
  if (!isJsonRecord(event) || !Array.isArray(event.patch)) return true;
  if (ownCreate) return event.op !== "create";
  return event.patch.some(operation => {
    const path = isJsonRecord(operation) ? operation.path : undefined;
    return typeof path !== "string" || path === "" || path === "/metadata" ||
      path === "/metadata/status" || path.startsWith("/metadata/status/");
  });
}

/** Read only appends since planning, refusing missing, replaced, truncated or unreadable evidence. @internal */
export function projectStatusEditedSince(file: string, baseline: fs.BigIntStats | undefined, ownCreate: boolean): boolean {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const current = fs.fstatSync(fd, { bigint: true });
      const offset = baseline?.size ?? 0n;
      if (baseline && (current.dev !== baseline.dev || current.ino !== baseline.ino || current.size < offset)) return true;
      if (current.size === offset) {
        return ownCreate || Boolean(baseline && (current.mtimeNs !== baseline.mtimeNs || current.ctimeNs !== baseline.ctimeNs));
      }
      const appendedBytes = current.size - offset;
      if (appendedBytes > PROJECT_MAX_HISTORY_APPEND_BYTES) return true;
      const buffer = Buffer.alloc(Number(appendedBytes));
      if (fs.readSync(fd, buffer, 0, buffer.length, offset) !== buffer.length) return true;
      return buffer.toString("utf8").trimEnd().split("\n").some((line, index) => projectStatusHistoryLine(line, ownCreate && index === 0));
    } finally { fs.closeSync(fd); }
  } catch (error) {
    return ownCreate || baseline !== undefined || (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

interface ProjectNativeGuard {
  verifyBoard: () => Promise<unknown>;
  verifyContent?: (item: PmItem) => void;
  statuses?: GithubStatusRegistry;
  planned?: NativeProjectStatus;
  history?: ProjectHistoryBaseline;
  createdByImport?: boolean;
}

/** Run the native ownership, Status and intervening history checks under the SDK item lock. */
async function guardedProjectNativeWrite<T extends { item: PmItem }>(
  pmRoot: string, entry: { itemId: string }, id: string | undefined, run: () => Promise<T>,
  guard: ProjectNativeGuard,
): Promise<T> {
  const binding = getProjectWriteBinding(entry)!;
  let verified = false;
  const verifyTracker = (item: PmItem) => {
    guard.verifyContent?.(item);
    if (!guard.planned) return;
    assertProjectStatusUnchanged("Tracker item", guard.planned, nativeProjectStatus(item, guard.statuses));
    if (id && guard.history && projectStatusEditedSince(
      sdkGetHistoryPath(guard.history.pmRoot, id), guard.history.streams.get(id), guard.createdByImport === true,
    )) {
      throw new ProjectWriteRefusal("conflict_newer_native_edit", "Tracker item Status history changed after planning or could not be verified. Build a fresh plan.");
    }
  };
  let result: T;
  try {
    result = await withGithubItemConsistency(pmRoot, id, binding.owners, run,
      (item, peers) => assertProjectWriteBinding(binding.scope, entry.itemId, item, peers), async item => {
        if (item) verifyTracker(item);
        await guard.verifyBoard();
        verified = true;
      });
  } catch (error) {
    // Deletion and an already-terminal close can stop in the SDK before its mutation hook.
    if (id && error instanceof PmCliError && error.exitCode === EXIT_CODE.NOT_FOUND) {
      throw new ProjectWriteRefusal("conflict_newer_native_edit", "Tracker item is missing after planning.");
    }
    if (id && guard.planned && error instanceof PmCliError && /^Item .* is already terminal;/.test(error.message)) {
      const current = await locateItem(pmRoot, id);
      if (current) verifyTracker((await readLocatedItem(current)).document.metadata);
      else assertProjectStatusUnchanged("Tracker item", guard.planned, undefined);
    }
    throw error;
  }
  // An SDK no-op can skip the hook when a peer already applied the target Status.
  if (!verified) verifyTracker(result.item);
  return result;
}

/** Derive actual import writes once, both for the history scope and for execution. */
function planProjectImportUpdate(entry: ImportPlanEntry, current: PmItem, description: string, closeReason: string, statuses: GithubStatusRegistry) {
  const binding = getProjectWriteBinding(entry)!;
  const declaration = legacyGithubDescriptionIdentity(current);
  // A native legacy declaration can be the only issue ownership or issue/PR
  // kind evidence. Keep it and use the Projects tag for board provenance.
  const replacesDescription = !(declaration && binding.owners.includes(declaration.key));
  const addedTags = nativeTagAdditions(current.tags, entry.tags);
  const mappedStatus = entry.mappedStatus;
  const mapsToClose = mappedStatus === statuses.close_status;
  const statusChanged = mappedStatus !== undefined && mappedStatus !== binding.status!.value;
  const closeAfterUpdate = mapsToClose && statusChanged;
  const writesCloseReason = mappedStatus !== undefined && !mapsToClose && githubStatusIsTerminal(mappedStatus, statuses);
  const updatesContent = current.title !== entry.title || (replacesDescription && current.description !== description) ||
    addedTags.length !== 0 || Boolean(entry.body && normalizeImportValue("body", current.body) !== normalizeImportValue("body", entry.body));
  // Native create can omit the reason on a custom terminal status even when
  // given one. Preserve that omission on repeat and repair recorded reasons.
  const changesCloseReason = writesCloseReason && typeof current.close_reason === "string" && current.close_reason !== closeReason;
  const needsUpdate = updatesContent || (!mapsToClose && statusChanged) || changesCloseReason;
  if (!needsUpdate && !closeAfterUpdate) return undefined;
  const expectedContent = new Map<string, readonly [unknown, unknown]>([["title", [current.title, entry.title]]]);
  if (replacesDescription) expectedContent.set("description", [current.description, description]);
  if (entry.body) expectedContent.set("body", [current.body, entry.body]);
  if (writesCloseReason) expectedContent.set("close_reason", [current.close_reason, closeReason]);
  return { replacesDescription, addedTags, mappedStatus, mapsToClose, statusChanged, closeAfterUpdate, writesCloseReason, needsUpdate, expectedContent };
}

interface ProjectImportRow {
  entry: ImportPlanEntry;
  description: string;
  closeReason: string;
  update?: ReturnType<typeof planProjectImportUpdate>;
  createId?: string;
}

/** The attempted phase and any earlier effects of a single board-import row. */
interface ProjectImportStepFailure {
  readonly message: "create failed" | "update failed" | "close failed";
  readonly cause: unknown;
  readonly id?: string;
  readonly prior?: ProjectRefusalReceipt["priorWrite"];
}

/** Share the ordered native lifecycle mutations between sandbox policy admission and the live writer. */
async function writeProjectImportRow(pmRoot: string, row: ProjectImportRow, ref: ProjectRef, itemType: string,
  statuses: GithubStatusRegistry, guard: Pick<ProjectNativeGuard, "verifyBoard" | "history">): Promise<ProjectImportStepFailure | undefined> {
  const { entry, description, closeReason, update } = row;
  const binding = getProjectWriteBinding(entry)!;
  const client = PmClient.forActiveExtensionHost({ pmRoot, noExtensions: true });
  if (update) {
    const { replacesDescription, addedTags, mappedStatus, mapsToClose, statusChanged, closeAfterUpdate, writesCloseReason, needsUpdate, expectedContent } = update;
    const trackerGuard = { ...guard, statuses, planned: mappedStatus === undefined ? undefined : binding.status };
    const id = entry.pmId!;
    if (needsUpdate) {
      try {
        await guardedProjectNativeWrite(pmRoot, entry, id, () => client.update(id, {
          title: entry.title, message: `Re-imported from GitHub project ${ref.owner}/${ref.number}`,
          ...(replacesDescription ? { description } : {}),
          ...(addedTags.length ? { addTags: addedTags } : {}),
          ...(entry.body ? { body: entry.body } : {}),
          ...(statusChanged && !mapsToClose ? { status: mappedStatus } : {}),
          ...(writesCloseReason ? { closeReason } : {}),
        }), { ...trackerGuard, verifyContent(item) {
          for (const [field, [planned, desired]] of expectedContent) {
            const observed = normalizeImportValue(field, ownValue(item, field));
            if (!isDeepStrictEqual(observed, normalizeImportValue(field, planned)) && !isDeepStrictEqual(observed, normalizeImportValue(field, desired))) {
              throw new ProjectWriteRefusal("conflict_newer_native_edit", `Tracker item ${field} changed after planning. Build a fresh plan.`);
            }
          }
        } });
      } catch (cause) { return { message: "update failed", cause, id }; }
    }
    if (closeAfterUpdate) {
      try { await guardedProjectNativeWrite(pmRoot, entry, id, () => client.close(id, closeReason), trackerGuard); }
      catch (cause) { return { message: "close failed", cause, id, prior: needsUpdate ? "tracker_content_updated" : undefined }; }
    }
    return;
  }
  // Canonical closed goes through native close (including its workflow gates).
  // Other terminal states use native create/update with a factual close reason.
  const mustClose = canonicalGithubStatus(entry.status, statuses) === statuses.close_status;
  const createStatus = mustClose ? statuses.open_status : entry.status;
  let created: { item: PmItem & { id: string } };
  try {
    created = await guardedProjectNativeWrite(pmRoot, entry, undefined, () => client.create({
      id: row.createId, title: entry.title, type: itemType, status: createStatus, description, tags: serializeImportTags(entry.tags),
      message: `Imported from GitHub project ${ref.owner}/${ref.number}`,
      ...(entry.body ? { body: entry.body } : {}),
      ...(!mustClose && githubStatusIsTerminal(entry.status, statuses) ? { closeReason } : {}),
    }), { verifyBoard: guard.verifyBoard });
  } catch (cause) { return { message: "create failed", cause }; }
  if (mustClose) {
    const id = created.item.id;
    try {
      await guardedProjectNativeWrite(pmRoot, entry, id, () => client.close(id, closeReason), {
        ...guard, statuses, createdByImport: true, planned: nativeProjectStatus(created.item, statuses),
      });
    } catch (cause) { return { message: "close failed", cause, id, prior: "tracker_item_created" }; }
  }
}

/**
 * Command handler for `pm github project import`: import board items as pm items.
 *
 * Idempotent: items already linked (by project tag or wrapped issue) are updated,
 * the rest are created. Status is refreshed only from an explicit, resolvable
 * board mapping (never a guess), honoring the no-data-loss invariant.
 *
 * @param ctx - The command-handler context.
 */
async function runProjectImport(ctx: CommandHandlerContext) {
  const options = ctx.options;
  const ref = requireProjectRef(ctx, "Usage: pm github project import <owner/number> [--dry-run] [--status-map pm=Option,...] [--type <type>]");
  const dryRun = optionEnabled(options, "dry-run", "dryRun");
  const itemType = optionString(options, "type") || "Task";
  const statusMap = parseStatusMap(optionCsv(options, "status-map", "statusMap"));
  const token = resolveGitHubToken();

  const meta = await resolveProject(ref, token);
  const projectItems = await fetchProjectItems(meta.id, token);
  console.error(`Found ${projectItems.length} item(s) on ${ref.owner}/${ref.number} — ${meta.title}.`);

  // Reading the local store is non-mutating and keeps dry-run faithful: linked
  // project items must preview as updates, not misleading duplicate creates.
  const workspace = await readGithubWorkspace(ctx.pm_root);
  const { data: plan, history } = await observeProjectTracker(ctx.pm_root, dryRun ? undefined : workspace.pmRoot, items => {
    const currentItems = new Map(items.map(item => [item.id, item]));
    const targets = new Set<string>();
    const data = buildProjectImportPlan(projectItems, ref, items, statusMap, workspace.statuses).map((entry): ProjectImportRow => {
      const description = projectItemDescription(ref, entry.content);
      const closeReason = projectImportCloseReason(ref, entry.content);
      const update = entry.pmId ? planProjectImportUpdate(entry, currentItems.get(entry.pmId)!, description, closeReason, workspace.statuses) : undefined;
      if (update) targets.add(entry.pmId!);
      return { entry, description, closeReason, update };
    });
    return { data, targets };
  });
  const readStatus = projectStatusReader(meta, token);
  const refusals: ProjectRefusalReceipt[] = [];
  const refuse = (entry: ImportPlanEntry, error: unknown, detail: string, pmId?: string, priorWrite?: ProjectRefusalReceipt["priorWrite"]) => {
    const result = projectWriteFailure(error, entry.itemId, pmId, priorWrite);
    if (result.refusal) refusals.push(result.refusal);
    console.error(`  ${entry.title}: ${detail} — ${result.error}`);
  };

  const actions = plan.filter(({ entry, update }) => entry.action === "create" || update);
  if (actions.length) {
    const refused = await withIsolatedGithubTracker(workspace.pmRoot, async root => {
      for (const row of actions) {
        if (row.entry.action === "create") {
          // Use one native identity in the staged and live creates so policy
          // sees the same target, including in the subsequent native close.
          row.createId = await generateItemId(root, workspace.settings.id_prefix, {
            tokenLength: workspace.settings.ids.token_length, typeToFolder: workspace.types.type_to_folder,
          });
        }
        const failure = await writeProjectImportRow(root, row, ref, itemType, workspace.statuses, { verifyBoard: async () => {} });
        if (failure) return { cardId: row.entry.itemId, failure };
      }
    });
    if (refused) throwImportError(refused.failure.cause, { preview: true,
      diagnostic: `Projects import policy preview for card ${refused.cardId}: ${refused.failure.message}. No tracker items were written.` });
  }

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  for (const row of actions) {
    const { entry } = row;
    if (dryRun) console.error(`  [dry-run] ${entry.action} "${entry.title}" (${entry.status})`);
    else {
      const verifyBoard = () => checkProjectBoardStatus(meta, readStatus, entry.itemId, getProjectWriteBinding(entry)!.board);
      const failure = await writeProjectImportRow(ctx.pm_root, row, ref, itemType, workspace.statuses, { history, verifyBoard });
      if (failure) {
        const detail = failure.prior === "tracker_content_updated" ? "close failed after tracker update" :
          failure.prior === "tracker_item_created" ? `close failed after creating tracker item ${failure.id}` : failure.message;
        refuse(entry, failure.cause, detail, failure.id, failure.prior);
        skipped++;
        continue;
      }
    }
    if (entry.action === "update") updated++;
    else imported++;
  }

  if (dryRun) {
    console.error(`[dry-run] Would import ${imported}, update ${updated}.`);
    return { dryRun: true, project: `${ref.owner}/${ref.number}`, wouldImport: imported, wouldUpdate: updated, planned: plan.length };
  }
  console.error(`Imported ${imported} new, updated ${updated}, skipped ${skipped}.${projectRefusalSummary(refusals)}`);
  if (imported === 0 && updated === 0 && skipped > refusals.length) {
    throw projectApplyFailure(`Imported 0 project item(s); ${skipped} failed.`, refusals);
  }
  return { imported, updated, skipped, project: `${ref.owner}/${ref.number}`, planned: plan.length,
    ...(refusals.length ? { refusals } : {}) };
}

// --- project sync (bidirectional) ------------------------------------------

type ProjectPushEntry = ReturnType<typeof buildProjectPushPlan>["entries"][number];
type ProjectStep = { outcome: string; error?: string };
type ProjectPushReceipt = {
  pmId: string;
  cardId?: string;
  outcome: "applied" | "partial" | "unchanged" | "failed";
  attachment: ProjectStep;
  status: ProjectStep;
  trackerTag: ProjectStep;
  cleanupError?: string;
};
type ProjectPushSteps = Omit<ProjectPushReceipt, "pmId" | "outcome">;
type ProjectPushResult = ProjectWriteResult & { steps: ProjectPushSteps };

function projectPushSteps(): ProjectPushSteps {
  return { attachment: { outcome: "not_attempted" }, status: { outcome: "not_attempted" }, trackerTag: { outcome: "not_attempted" } };
}

/** Keep the reservation lookup stable across casing, retries and different planned actions. */
function projectDraftJournal(pmRoot: string, ref: ProjectRef, id: string): string {
  const key = crypto.createHash("sha256").update(JSON.stringify([ref.owner.toLowerCase(), ref.number, id])).digest("hex");
  return path.join(pmRoot, "runtime", "github-project-push", `${key}.json`);
}

/** Treat a malformed acknowledgement as unconfirmed, never as permission to create. */
async function readProjectDraftJournal(file: string): Promise<{ boardId: string; cardId?: string; proof?: string; refused?: true } | undefined> {
  const raw = await fs.promises.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (raw === undefined) return undefined;
  const record = JSON.parse(raw) as { boardId?: unknown; cardId?: unknown; proof?: unknown; refused?: unknown } | null;
  if (!isProjectNodeId(record?.boardId)) throw new CommandError("The Projects draft journal is invalid. Verify it before retrying.");
  return { boardId: record.boardId, cardId: isProjectNodeId(record.cardId) ? record.cardId : undefined,
    proof: typeof record.proof === "string" && /^[a-f0-9]{64}$/.test(record.proof) ? record.proof : undefined,
    ...(record.refused === true ? { refused: true as const } : {}) };
}

/** Confirm an acknowledged card against the live board and its wrapped issue or PR. */
async function observeProjectIssueAttachment(meta: ProjectMeta, token: string | undefined, id: string, repo: string, number: number): Promise<ProjectItem[]> {
  const cards = await fetchProjectItems(meta.id, token, true).catch(error => {
    throw new ProjectWriteUnconfirmed(`Could not verify the acknowledged Projects issue attachment: ${errorMessage(error)}`);
  });
  const matches = cards.filter(card => card.content.repo?.toLowerCase() === repo && card.content.number === number);
  if (matches.length !== 1 || matches[0]!.id !== id) {
    throw new ProjectWriteUnconfirmed("The live Projects board did not confirm the acknowledged card and its issue. Verify the board and build a fresh plan.");
  }
  return cards;
}

/** Re-read exactly one card on the intended board and compare its content identity. */
async function observeProjectPushCard(meta: ProjectMeta, token: string | undefined, expected: ProjectItem): Promise<void> {
  const query = `query VerifyProjectBinding($card:ID!) {
    node(id:$card) { ... on ProjectV2Item { id project { id } content {
      __typename
      ... on DraftIssue { id body }
      ... on Issue { number repository { nameWithOwner } }
      ... on PullRequest { number repository { nameWithOwner } }
    } } }
  }`;
  try {
    const { data, errors } = await githubGraphQLResponse<{ node?: GraphqlProjectItemNode | null }>(token, query, { card: expected.id });
    const node = data?.node;
    if (!errors?.length && node?.id === expected.id && node.project?.id === meta.id) {
      const current = normalizeProjectItemNode(node);
      const content = expected.content;
      const proof = projectDraftProof(expected);
      if (current.content.typename === content.typename &&
        (content.typename === "DraftIssue"
          ? proof ? proof === projectDraftProof(current) : Boolean(content.nodeId) && content.nodeId === current.content.nodeId
          : Boolean(content.repo && content.number) && current.content.repo?.toLowerCase() === content.repo!.toLowerCase() &&
            current.content.number === content.number)) return;
    }
  } catch (error) {
    throw new ProjectWriteUnconfirmed(`Could not verify the Projects card binding: ${errorMessage(error)}`);
  }
  throw new ProjectWriteUnconfirmed("The Projects card is missing, inaccessible, or wraps different content. Verify the board and build a fresh plan.");
}

/** Recheck the intended card against the whole board ownership namespace. */
function assertProjectPushBinding(ref: ProjectRef, id: string, cards: ProjectItem[], item: PmItem, peers: readonly PmItem[],
  knownMissing?: ReadonlySet<string>): PmItem {
  const missing = knownMissing ?? new Set(missingProjectItemTags(item, ref, new Set(cards.map(card => card.id))));
  const tags = new Set(item.tags);
  for (const tag of missing) tags.delete(tag);
  tags.add(projectItemTag(ref, id));
  const bound = { ...item, tags: [...tags] };
  for (const tag of bound.tags) {
    const link = parseProjectItemTag(tag);
    if (link?.owner === ref.owner.toLowerCase() && link.number === ref.number && link.itemId !== id) {
      throw new CommandError("The tracker item's board tag points to another card. Verify the binding before pushing.");
    }
  }
  assertProjectWriteBinding({ ref, cards }, id, bound, peers);
  return bound;
}

/** Settle only while the confirmed native tag remains uniquely owned. */
async function settleConfirmedProjectDraft(pmRoot: string, ref: ProjectRef, pmId: string, card: ProjectItem, cards: ProjectItem[], file: string): Promise<void> {
  const settings = await sdkReadSettings(pmRoot);
  const lease = await acquireLockLease(pmRoot, pmId, settings.locks.ttl_seconds, "pm-github:project-draft",
    false, settings.governance.force_required_for_stale_lock, settings.locks.wait_ms);
  try {
    await lease.fence(async () => {
      const corpus = await readGithubItems(pmRoot);
      const item = corpus.find(row => row.id === pmId);
      if (!item?.tags?.includes(projectItemTag(ref, card.id))) throw new CommandError("The confirmed Projects draft is missing its tracker tag.");
      const ownership = buildGithubOwnershipIndex(corpus);
      if (githubOwnedIdentityKeys(item, ownership).length) throw new CommandError("The confirmed Projects draft now has a different tracker owner.");
      assertProjectPushBinding(ref, card.id, cards, item, corpus, new Set());
      await fs.promises.rm(file, { force: true });
    });
  } finally { await lease.release(); }
}

/** Revalidate Projects attachment and retain each acknowledged step independently. */
async function performProjectPush(
  entry: ProjectPushEntry, meta: ProjectMeta, ref: ProjectRef, pmRoot: string, token: string | undefined,
  cards: ProjectItem[], opts: PushPlanOptions, steps: ProjectPushSteps,
): Promise<ProjectWriteResult> {
  let itemId = entry.itemId;
  let priorWrite: ProjectRefusalReceipt["priorWrite"];
  let changed = false;
  let stage: "attachment" | "status" | "trackerTag" = "attachment";
  let boardCard: ProjectItem | undefined;
  let bindingCards: ProjectItem[] = cards;
  let draftBody: string | undefined;
  let statusGuardFailed = false;
  const journal = projectDraftJournal(pmRoot, ref, entry.pmId);
  let settle = false;
  let failure: ProjectWriteResult | undefined;
  let pendingStatusFailure: unknown;
  try {
    const original = getProjectPushStatus(entry);
    const observedIntent = await readProjectDraftJournal(journal);
    if (entry.action === "noop" && !observedIntent) return projectWriteResult("confirmed", {}, false);
    if (observedIntent && observedIntent.boardId !== meta.id) throw new CommandError("The Projects board changed while a draft attachment was pending.");
    if (observedIntent?.refused) await fs.promises.rm(journal, { force: true });
    const recovery = { intent: observedIntent?.refused ? undefined : observedIntent };
    const attachmentPlan = ["add-draft", "add-issue", "verify-draft", "link-card", "blocked"].includes(entry.action) || recovery.intent !== undefined;
    const projectTag = (id: string, item: PmItem) => item.tags?.includes(projectItemTag(ref, id)) === true;
    const replan = async (recheckBoard: boolean) => {
      if (recheckBoard) cards = await fetchProjectItems(meta.id, token, true);
      const corpus = await readGithubItems(pmRoot);
      const current = corpus.find(item => item.id === entry.pmId);
      if (!current) throw new CommandError("Projects push is missing tracker item.");
      let selected = current;
      const saved = recovery.intent;
      if (saved?.cardId) {
        const card = cards.find(row => row.id === saved.cardId && row.content.typename === "DraftIssue");
        if (!card) {
          if (cards.some(row => row.id === saved.cardId) || !projectTag(saved.cardId, current)) {
            throw new CommandError("The confirmed draft card is missing from the live board.");
          }
          // The recorded tagged card is now absent from the complete inventory.
          // Only a new plan for an unbound item may authorize a replacement.
          if (entry.itemId) throw new ProjectWriteUnconfirmed("The tagged Projects draft disappeared after planning. Build a fresh plan.");
          await fs.promises.rm(journal, { force: true });
          Object.assign(recovery, { intent: undefined });
        } else {
          if (saved.proof && saved.proof !== projectDraftProof(card)) {
            throw new ProjectWriteUnconfirmed("The card no longer wraps the draft from the retained attachment attempt.");
          }
          selected = assertProjectPushBinding(ref, card.id, cards, current, corpus);
        }
      }
      const fresh = buildProjectPushPlan([selected], ref, cards, meta.statusField, { ...opts, corpus, quietOwnership: true }).entries[0]!;
      const { intent } = recovery;
      if (intent && fresh.issueRepo) throw new CommandError("The pending Projects draft no longer belongs to an unowned tracker item.");
      if (fresh.issueRepo !== entry.issueRepo || fresh.issueNumber !== entry.issueNumber) throw new CommandError(`Projects push current owner changed to ${fresh.issueRepo ? `${fresh.issueRepo}#${fresh.issueNumber}` : "curated/unowned"} after planning.`);
      if (fresh.action === "blocked") throw new CommandError(fresh.reason!);
      if (entry.itemId && entry.itemId !== fresh.itemId) throw new CommandError("Projects push is missing current board tag or issue binding for the planned card.");
      if (intent && !intent.cardId && !fresh.itemId) {
        throw new ProjectWriteUnconfirmed("An earlier draft attachment has no confirmed card ID. Verify its marker on the board before retrying.");
      }
      if (!intent?.cardId && (fresh.action === "verify-draft" || intent)) {
        const card = findProjectDraftMarker(ref, current, cards);
        if (!intent?.proof || card?.id !== fresh.itemId || intent.proof !== projectDraftProof(card)) {
          throw new ProjectWriteUnconfirmed("Projects draft marker does not match a trusted local attempt. Verify the card and explicitly confirm its binding before retrying.");
        }
      }
      return { fresh, current, corpus };
    };
    let attachmentCards: ProjectItem[] | undefined;
    let first = await replan(attachmentPlan);
    if (!attachmentPlan && entry.action === "set-status" &&
      (!projectTag(entry.itemId!, first.current) || missingProjectItemTags(first.current, ref, new Set(cards.map(card => card.id))).length)) {
      // Do not write a tag or disregard an absent competing tag on a partial inventory.
      first = await replan(true);
    }
    const resolveIssue = first.fresh.action === "add-issue";
    const node = resolveIssue ? await gqlResolveIssueNodeId(first.fresh.issueRepo!, first.fresh.issueNumber!, token) : undefined;
    if (resolveIssue && !isProjectNodeId(node)) throw new CommandError(`could not resolve node id for ${first.fresh.issueRepo}#${first.fresh.issueNumber}`);
    const { fresh, current, corpus } = resolveIssue ? await replan(true) : first;
    const { intent } = recovery;
    itemId = fresh.itemId;
    if (fresh.action === "add-draft") {
      const proof = crypto.randomBytes(32).toString("hex");
      await reserveGithubState(journal, JSON.stringify({ boardId: meta.id, proof }), {
        onCleanupError(error, cleanup) {
          throw new CommandError(`Could not reserve the Projects draft before dispatch: ${errorMessage(error)}. Reservation cleanup failed: ${errorMessage(cleanup)}.`);
        },
      });
      try {
        draftBody = projectDraftBody(ref, current, proof);
        itemId = await confirmProjectMutation("draft creation", () => gqlAddDraft(meta.id, fresh.title, draftBody, token));
      } catch (error) {
        if (!(error instanceof ProjectWriteUnconfirmed)) {
          await writeGithubStateAtomic(journal, JSON.stringify({ boardId: meta.id, refused: true }));
          await fs.promises.rm(journal, { force: true });
        }
        throw error;
      }
      priorWrite = "board_item_added";
      changed = true;
      settle = true;
      steps.cardId = itemId;
      steps.attachment = { outcome: "attached" };
      try { await writeGithubStateAtomic(journal, JSON.stringify({ boardId: meta.id, cardId: itemId, proof })); }
      catch (error) {
        Object.assign(steps, { cleanupError: `Could not record the confirmed Projects draft — ${errorMessage(error)}` });
        return projectWriteFailure(new Error(steps.cleanupError), itemId, entry.pmId, priorWrite, true);
      }
    } else if (fresh.action === "add-issue") {
      itemId = await confirmProjectMutation("issue attachment", () => gqlAddIssue(meta.id, node!, token));
      steps.cardId = itemId;
      attachmentCards = await observeProjectIssueAttachment(meta, token, itemId, fresh.issueRepo!, fresh.issueNumber!);
      priorWrite = "board_item_existing";
      changed = true;
      steps.attachment = { outcome: "confirmed" };
    } else if (itemId) {
      steps.attachment = { outcome: "reused" };
      if (fresh.action === "verify-draft" || intent) priorWrite = "board_item_existing";
      if (intent) {
        settle = true;
        await writeGithubStateAtomic(journal, JSON.stringify({ boardId: meta.id, cardId: itemId, proof: intent.proof }));
      }
    }
    if (!itemId) return projectWriteResult("confirmed", {}, false);
    const id = itemId;
    steps.cardId = id;
    const liveCards = attachmentCards ?? cards;
    const actual = liveCards.find(card => card.id === id);
    boardCard = actual ?? { id, content: { typename: "DraftIssue", title: fresh.title, body: draftBody } };
    bindingCards = actual ? liveCards : [...liveCards, boardCard];
    const intendedCard = boardCard;
    const expected = original?.native;
    const writeStatus = async (needsTag: boolean) => {
      // A card found only during attachment replanning never grants new Status authority.
      if (actual && !entry.itemId && fresh.action !== "add-issue") {
        steps.status = { outcome: "skipped" };
        return;
      }
      if (!entry.targetOptionId || !meta.statusField) {
        steps.status = { outcome: fresh.targetOptionName && !fresh.targetOptionId ? "unchanged" : "skipped" };
        return;
      }
      if (!original || !expected) throw new CommandError("Missing Projects push Status observation. Build a fresh push plan before applying.");
      await guardedProjectFieldWrite(meta, projectStatusReader(meta, token), id, original.board,
        { id: entry.targetOptionId, name: entry.targetOptionName! }, token, async () => {
          const ownership = await readGithubOwnershipSnapshot(pmRoot, fresh.issueRepo ? [fresh.issueRepo] : []);
          const live = ownership.items.find(item => item.id === entry.pmId);
          if (!live) throw new ProjectWriteRefusal("conflict_newer_native_edit", "Tracker item is missing after planning.");
          assertProjectStatusUnchanged("Tracker item", expected, nativeProjectStatus(live, opts.statuses));
          if (needsTag && !projectTag(id, live)) throw new CommandError("The tracker tag for the Projects card is missing.");
          const expectedOwner = fresh.issueRepo ? [`${fresh.issueRepo}#${fresh.issueNumber}`] : [];
          if (!isDeepStrictEqual(githubOwnedIdentityKeys(live, ownership), expectedOwner)) throw new CommandError("Projects push current owner changed after planning.");
          assertProjectPushBinding(ref, id, bindingCards, live, ownership.items);
        });
      steps.status = { outcome: "updated" };
    };

    // An owned issue already has authoritative provenance. Retain the main
    // path's post-Status tag write for an issue whose attachment was confirmed.
    const issueConfirmed = steps.attachment.outcome === "confirmed";
    if (issueConfirmed) {
      stage = "status";
      try {
        await writeStatus(false);
        if (steps.status.outcome === "updated") changed = true;
      } catch (error) {
        pendingStatusFailure = error;
        steps.status = { outcome: error instanceof ProjectWriteUnconfirmed ? "unknown" : "failed", error: errorMessage(error) };
      }
    }

    stage = "trackerTag";
    try {
      const obsoleteTags = missingProjectItemTags(current, ref, new Set(bindingCards.map(card => card.id)));
      const knownMissing = new Set(obsoleteTags);
      assertProjectPushBinding(ref, id, bindingCards, current, corpus, knownMissing);
      if (!projectTag(id, current)) {
        const client = PmClient.forActiveExtensionHost({ pmRoot, noExtensions: true });
        const owners = fresh.issueRepo ? [`${fresh.issueRepo}#${fresh.issueNumber}`] : [];
        const verifyCard = () => observeProjectPushCard(meta, token, intendedCard);
        const update = await withGithubItemConsistency(pmRoot, entry.pmId, owners, () => client.update(entry.pmId, {
          addTags: [projectItemTag(ref, id)], removeTags: obsoleteTags, message: `Linked to GitHub project ${ref.owner}/${ref.number}`,
        }), (item, peers) => assertProjectPushBinding(ref, id, bindingCards, item, peers, knownMissing), async (item, peers) => {
          if (knownMissing.size || intendedCard.content.typename !== "DraftIssue") {
            const live = await fetchProjectItems(meta.id, token, true).catch(error => {
              throw new ProjectWriteUnconfirmed(`Could not verify the Projects tag's board inventory: ${errorMessage(error)}`);
            });
            const liveIds = new Set(live.map(card => card.id));
            if (!liveIds.has(id)) throw new ProjectWriteUnconfirmed("The Projects card is missing from the complete live board.");
            const stillMissing = new Set(missingProjectItemTags(item!, ref, liveIds));
            if (obsoleteTags.some(tag => !stillMissing.has(tag) && item!.tags?.includes(tag))) {
              throw new CommandError("A Projects card previously missing is now live. Build a fresh plan before replacing its tracker tag.");
            }
            assertProjectPushBinding(ref, id, live, item!, peers, knownMissing);
          }
          await verifyCard();
        });
        const written = update.changed_fields.includes("tags");
        changed ||= written;
        // The card can change after the write, and a native no-op can skip its hook.
        await verifyCard();
        Object.assign(steps, { trackerTag: { outcome: written ? "written" : "present" } });
      } else {
        if (settle) await observeProjectPushCard(meta, token, intendedCard);
        Object.assign(steps, { trackerTag: { outcome: "present" } });
      }
    } catch (error) {
      const message = `linked but tag write failed — ${errorMessage(error)}`;
      if (error instanceof ProjectWriteUnconfirmed) throw error;
      if (meta.statusField && error instanceof PmCliError && error.exitCode === EXIT_CODE.NOT_FOUND) {
        throw new ProjectWriteRefusal("conflict_newer_native_edit", message);
      }
      throw new CommandError(message);
    }

    stage = "status";
    if (pendingStatusFailure) throw pendingStatusFailure;
    if (!issueConfirmed) {
      await writeStatus(true);
      if (steps.status.outcome === "updated") changed = true;
    }
  } catch (error) {
    statusGuardFailed = stage === "status" && !(error instanceof ProjectWriteRefusal) && !(error instanceof ProjectWriteUnconfirmed) && !(error instanceof ProjectMutationRefused) && !isGithubHttpRefusal(error);
    const outcome = error instanceof ProjectWriteUnconfirmed ? "unknown" : "failed";
    Object.assign(steps, { [stage]: { outcome, error: errorMessage(error) } });
    const failedCardId = itemId ?? "";
    failure = projectWriteFailure(error, failedCardId, entry.pmId, priorWrite, changed);
    if (pendingStatusFailure && stage === "trackerTag") {
      const status = projectWriteFailure(pendingStatusFailure, failedCardId, entry.pmId, priorWrite, changed);
      failure = { ...status, error: `${status.error}. ${failure.error}` };
    }
  }
  if (settle && boardCard && !statusGuardFailed && steps.status.outcome !== "unknown" && ["written", "present"].includes(steps.trackerTag.outcome)) {
    try { await settleConfirmedProjectDraft(pmRoot, ref, entry.pmId, boardCard, bindingCards, journal); }
    catch (error) {
      const cleanupError = `draft recovery cleanup deferred — ${errorMessage(error)}`;
      Object.assign(steps, { cleanupError });
      failure ??= projectWriteFailure(new Error(cleanupError), itemId!, entry.pmId, priorWrite, changed);
    }
  }
  return failure ?? projectWriteResult("confirmed", {}, changed);
}

/** Fence application with the same workspace lease used by native ownership writes. @internal */
export async function applyPushEntry(
  entry: ProjectPushEntry, meta: ProjectMeta, ref: ProjectRef, _pmById: Map<string, PmItem>,
  pmRoot: string, token: string | undefined, projectItems: ProjectItem[], statuses?: GithubStatusRegistry,
  planOptions: PushPlanOptions = {},
): Promise<ProjectPushResult> {
  const steps = projectPushSteps();
  let completed: ProjectWriteResult | undefined;
  try {
    await withGithubOwnershipLock(pmRoot, async root => {
      completed = await performProjectPush(entry, meta, ref, root, token, projectItems, { ...planOptions, statuses }, steps);
    });
  } catch (error) {
    const result = projectWriteFailure(error, steps.cardId ?? "", entry.pmId, completed?.priorWrite, completed?.changed);
    if (completed) steps.cleanupError = `Projects push workspace lease release failed — ${result.error}`;
    else steps.attachment = { outcome: "failed", error: result.error };
    completed = completed?.error ? { ...completed, error: `${completed.error} — ${result.error}` } : result;
  }
  return { ...completed!, steps };
}

/** Render a receipt without conflating confirmed writes with later failures. */
function projectPushReceipt(pmId: string, result: ProjectPushResult): ProjectPushReceipt {
  return { ...result.steps, pmId, outcome: result.error ? result.changed ? "partial" : "failed" : result.changed ? "applied" : "unchanged" };
}

// Build the pm CLI argv that applies one pull (project → pm) status transition.
// Pure so the lifecycle contract is unit-testable without spawning `pm`.
//
// pm CLI contracts (verified against pm 2026.7.11):
//   - `pm close` records `closed_at` + `close_reason` and moves the item to the
//     terminal `closed` state, but REFUSES on already-terminal items ("use
//     --force to close again"). It only ever produces `closed`, never `canceled`.
//   - `canceled` is a DISTINCT terminal state set via `pm update --status
//     canceled`; `pm update --status canceled` is permitted on both active and
//     terminal items, and `--close-reason` records the lifecycle rationale.
//     `pm list-canceled` projects `close_reason` (not `closed_at`), so the close
//     reason is the lifecycle metadata that must be recorded for `canceled`.
//
// Routing `canceled` through `pm close` (as one review suggestion proposed)
// would conflate `canceled` with `closed`, lose the distinct terminal state,
// and fail for terminal→canceled transitions. Recording `--close-reason` on the
// `pm update` keeps the distinction AND the lifecycle metadata, and works for
// active→canceled and terminal→canceled alike.
/**
 * Build the `pm` CLI argv that applies one pull (project → pm) status transition.
 *
 * Pure so the pm lifecycle contract is unit-testable without spawning `pm`:
 * `closed` goes through `pm close`; `canceled` keeps its distinct terminal state
 * via `pm update --status canceled` with `--close-reason`; everything else is a
 * plain `pm update --status`. See the long note above for the pm CLI contracts.
 *
 * @param entry - The pull-plan entry to render argv for.
 * @param pmRoot - Workspace root for the `pm` invocation.
 * @returns The argv array.
 */
export function buildPullEntryArgs(entry: PullPlanEntryLike, pmRoot: string, statuses?: GithubStatusRegistry): string[] {
  const reason = `GitHub project status → ${entry.toStatus}`;
  if (canonicalGithubStatus(entry.toStatus, statuses) === (statuses?.close_status ?? "closed")) {
    return ["--path", pmRoot, "close", entry.pmId, "--reason", reason];
  }
  if (githubStatusIsTerminal(entry.toStatus, statuses)) {
    return [
      "--path", pmRoot, "update", entry.pmId,
      "--status", canonicalGithubStatus(entry.toStatus, statuses),
      "--close-reason", reason,
      "--message", reason,
    ];
  }
  return [
    "--path", pmRoot, "update", entry.pmId,
    "--status", canonicalGithubStatus(entry.toStatus, statuses),
    "--message", reason,
  ];
}

// Pull a board status onto its pm item. `closed` goes through `pm close`
// (records closed_at + close_reason); `canceled` keeps its distinct terminal
// state via `pm update` while recording `--close-reason`; everything else is a
// plain `pm update --status`.
/** Apply a project status only after its original ownership decision passes the native locked guard. @internal */
export async function applyPullEntry(
  entry: PullPlanEntryLike, pmRoot: string,
  { statuses, verifyBoard, history }: { statuses?: GithubStatusRegistry; verifyBoard: () => Promise<unknown>; history?: ProjectHistoryBaseline },
): Promise<ProjectWriteResult> {
  try {
    const binding = getProjectWriteBinding(entry);
    if (!binding) return projectWriteResult("not_attempted", { error: "Missing Projects pull authority. Build a fresh pull plan before applying." });
    const reason = `GitHub project status → ${entry.toStatus}`;
    const status = canonicalGithubStatus(entry.toStatus, statuses);
    const client = PmClient.forActiveExtensionHost({ pmRoot, noExtensions: true });
    const close = status === (statuses?.close_status ?? "closed");
    await guardedProjectNativeWrite(pmRoot, entry, entry.pmId, () => close
      ? client.close(entry.pmId, reason)
      : client.update(entry.pmId, { status, message: reason,
        ...(githubStatusIsTerminal(status, statuses) ? { closeReason: reason } : {}),
      }), { statuses, planned: binding.status, history, verifyBoard });
    return projectWriteResult("confirmed");
  } catch (error) { return projectWriteFailure(error, entry.itemId, entry.pmId); }
}

interface PullPlanEntryLike {
  itemId: string;
  pmId: string;
  title: string;
  fromStatus: string;
  toStatus: string;
}

/**
 * Command handler for `pm github project sync`: preview or apply the
 * bidirectional Projects v2 sync plan.
 *
 * Honors `--push`/`--pull` (default previews both), `--apply`, `--ids`, and the
 * `--prefer` conflict winner when both directions touch the same linked item.
 *
 * @param ctx - The command-handler context.
 */
async function runProjectSync(ctx: CommandHandlerContext) {
  const options = ctx.options;
  const ref = requireProjectRef(ctx, "Usage: pm github project sync <owner/number> [--push|--pull] [--apply] [--ids pm-1,..] [--status-map pm=Option,..] [--no-add-missing] [--prefer pm|github]");

  const wantPush = optionEnabled(options, "push");
  const wantPull = optionEnabled(options, "pull");
  const dryRunFlag = optionEnabled(options, "dry-run", "dryRun");
  const apply = optionEnabled(options, "apply") && !dryRunFlag;
  const addMissing = !optionEnabled(options, "no-add-missing", "noAddMissing");
  const prefer = (optionString(options, "prefer") || "pm").toLowerCase() === "github" ? "github" : "pm";
  const statusMap = parseStatusMap(optionCsv(options, "status-map", "statusMap"));

  const idsProvided = optionProvided(options, "ids");
  const scopedIds = optionCsv(options, "ids");
  if (idsProvided && scopedIds.length === 0) {
    throw new CommandError("--ids requires at least one pm item id (comma-separated).", EXIT_CODE.USAGE);
  }

  // Direction resolution. Preview (no --apply) shows BOTH plans unless one is
  // explicitly requested. --apply defaults to push (never mutates pm silently).
  const previewBoth = !wantPush && !wantPull;
  const doPush = previewBoth || wantPush;
  const doPull = previewBoth || wantPull;
  const applyPush = apply && (wantPush || (!wantPush && !wantPull));
  const applyPull = apply && wantPull;

  const token = resolveGitHubToken();
  if (!token) {
    throw new CommandError(
      "pm github project sync needs a GitHub token (set GITHUB_TOKEN/GH_TOKEN or run `gh auth login`).",
      EXIT_CODE.USAGE,
    );
  }

  const meta = await resolveProject(ref, token);
  let projectItems = await fetchProjectItems(meta.id, token);
  const workspace = await readGithubWorkspace(ctx.pm_root);
  const { data: allPm, history } = await observeProjectTracker(ctx.pm_root, applyPull ? workspace.pmRoot : undefined, data => ({ data }), scopedIds);
  const scoped = scopeItemsByIds(allPm, scopedIds.length > 0 ? scopedIds : undefined);
  if (scoped.missing.length > 0) {
    throw new CommandError(`--ids included unknown pm item id(s): ${scoped.missing.join(", ")}`, EXIT_CODE.NOT_FOUND);
  }
  // An absent card is unbound only after a complete inventory establishes
  // absence. Otherwise an omitted second card could hide a live conflict.
  const observedCardIds = new Set(projectItems.map(card => card.id));
  if (doPush && scoped.selected.some(item => missingProjectItemTags(item, ref, observedCardIds).length)) {
    projectItems = await fetchProjectItems(meta.id, token, true);
  }
  const pmById = new Map<string, PmItem>();
  for (const it of scoped.selected) if (it.id) pmById.set(it.id, it);

  const pushPlan = doPush
    ? buildProjectPushPlan(scoped.selected, ref, projectItems, meta.statusField, { addMissing, statusMap, statuses: workspace.statuses, corpus: allPm })
    : undefined;
  const pushBlocked = (pushPlan?.entries ?? []).filter(e => e.action === "blocked" || e.action === "verify-draft");
  const blockedPmIds = new Set(pushBlocked.filter(e => e.action === "blocked").map(e => e.pmId));
  // Exclude blocked rows as pull targets, not as ownership claimants.
  const pullPlan = doPull
    ? buildProjectPullPlan(scoped.selected.filter(item => !blockedPmIds.has(item.id!)), ref, projectItems, statusMap, workspace.statuses, allPm)
    : undefined;

  // Conflict resolution when applying BOTH directions: a linked item can appear
  // in both plans. `--prefer pm` (default) lets push win (skip its pull entry);
  // `--prefer github` lets pull win (skip its push set-status entry). Adds are
  // always safe (new items are never in the pull plan).
  const pushItemIds = new Set((pushPlan?.entries ?? []).filter((e) => e.action === "set-status").map((e) => e.itemId));
  const pullItemIds = new Set((pullPlan?.entries ?? []).map((e) => e.itemId));

  const pushActionable = (pushPlan?.entries ?? []).filter(e => e.action !== "noop" && e.action !== "blocked" && e.action !== "verify-draft");
  const pullActionable = pullPlan?.entries ?? [];

  if (!apply) {
    if (pushPlan) {
      console.error(`[dry-run] push (pm → project ${ref.owner}/${ref.number}):`);
      for (const e of pushBlocked) console.error(`  [blocked] ${e.pmId}: ${e.reason}`);
      for (const e of pushActionable) {
        const detail =
          e.action === "set-status" ? `${e.currentOptionName ?? "(none)"} → ${e.targetOptionName}`
          : e.action === "link-card" ? `link card ${e.itemId}`
          : e.action === "add-draft" ? `add draft${e.targetOptionName ? ` @ ${e.targetOptionName}` : ""}`
          : `add issue ${e.issueRepo}#${e.issueNumber}${e.targetOptionName ? ` @ ${e.targetOptionName}` : ""}`;
        console.error(`  ${e.pmId} "${e.title}": ${detail}`);
      }
      for (const s of pushPlan.statusSkipped) {
        console.error(`  [skip] ${s.pmId} "${s.title}": pm status "${s.status}" maps to no board option`);
      }
      if (pushActionable.length === 0) console.error("  (nothing to push)");
    }
    if (pullPlan) {
      console.error(`[dry-run] pull (project ${ref.owner}/${ref.number} → pm):`);
      for (const e of pullActionable) console.error(`  ${e.pmId} "${e.title}": ${e.fromStatus} → ${e.toStatus}`);
      for (const s of pullPlan.statusSkipped) {
        console.error(`  [skip] item ${s.itemId}: board status "${s.optionName}" maps to no pm status`);
      }
      if (pullActionable.length === 0) console.error("  (nothing to pull)");
    }
    console.error("Preview only — pass --apply with --push and/or --pull to write.");
    return {
      dryRun: true,
      project: `${ref.owner}/${ref.number}`,
      push: pushPlan ? { actionable: pushActionable.length, statusSkipped: pushPlan.statusSkipped.length,
        ...(pushBlocked.length ? { blocked: pushBlocked.map(e => ({ pmId: e.pmId, cardId: e.itemId, reason: e.reason })) } : {}) } : undefined,
      pull: pullPlan ? { actionable: pullActionable.length, statusSkipped: pullPlan.statusSkipped.length } : undefined,
    };
  }

  const readStatus = projectStatusReader(meta, token);
  const refusals: ProjectRefusalReceipt[] = [];
  const writeFailures: ProjectSyncWriteFailure[] = [];
  const recordWrite = (direction: "push" | "pull", entry: { pmId: string; title: string }, result: ProjectWriteResult) => {
    if (result.refusal) refusals.push(result.refusal);
    if (!result.error) return 0;
    const { outcome, priorWrite, itemId, error: message } = result;
    writeFailures.push({ direction, pmId: entry.pmId, outcome, confirmedEffects: result.changed, message,
      ...(itemId ? { itemId } : {}), ...(priorWrite ? { priorWrite } : {}),
      ...(result.refusal ? { refusalCode: result.refusal.outcome } : {}) });
    console.error(`  ${direction} ${entry.pmId} "${entry.title}": ${message}${priorWrite ? ` (${priorWrite})` : ""}`);
    return 1;
  };
  let pushed = 0;
  let pushFailed = 0;
  let pushPartial = 0;
  const pushReceipts: ProjectPushReceipt[] = [];
  if (applyPush && pushPlan) {
    const journalNames = new Set(await fs.promises.readdir(path.dirname(projectDraftJournal(workspace.pmRoot, ref, "")))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw new CommandError("Could not read Projects draft recovery directory. Verify the tracker runtime before pushing.");
        return [];
      }));
    for (const entry of pushPlan.entries) {
      if (entry.action === "noop" && !journalNames.has(path.basename(projectDraftJournal(workspace.pmRoot, ref, entry.pmId)))) continue;
      if (prefer === "github" && entry.action === "set-status" && pullItemIds.has(entry.itemId!)) continue;
      const r: ProjectPushResult = applyPull && blockedPmIds.has(entry.pmId)
        ? {
          ...projectWriteResult("not_attempted", { error: entry.reason, itemId: entry.itemId }),
          steps: { ...projectPushSteps(), attachment: { outcome: "blocked", error: entry.reason } },
        }
        : await applyPushEntry(entry, meta, ref, pmById, ctx.pm_root, token, projectItems, workspace.statuses, { addMissing, statusMap });
      if (r.error) blockedPmIds.add(entry.pmId);
      if (entry.action !== "noop" || r.changed || r.error) pushReceipts.push(projectPushReceipt(entry.pmId, r));
      if (r.changed) pushed++;
      if (r.changed && r.error) pushPartial++;
      pushFailed += recordWrite("push", entry, r);
    }
  }

  let pulled = 0;
  let pullFailed = 0;
  if (applyPull && pullPlan) {
    const entries = pullActionable.filter(e => !blockedPmIds.has(e.pmId) && !(prefer === "pm" && pushItemIds.has(e.itemId)));
    for (const e of entries) {
      const r = await applyPullEntry(e, ctx.pm_root, {
        statuses: workspace.statuses, history,
        verifyBoard: () => checkProjectBoardStatus(meta, readStatus, e.itemId, getProjectWriteBinding(e)!.board),
      });
      if (r.changed) pulled++;
      pullFailed += recordWrite("pull", e, r);
    }
  }

  const unconfirmed = writeFailures.filter(row => row.outcome === "unconfirmed");
  const notAttempted = writeFailures.filter(row => row.outcome === "not_attempted").length;
  const uncertain = unconfirmed.length ? ` ${unconfirmed.length} unconfirmed. Verify the board and build a fresh plan.` : "";
  console.error(
    `Sync complete on ${ref.owner}/${ref.number}: pushed ${pushed}${pushFailed ? ` (${pushFailed} failed)` : ""}, ` +
      `pulled ${pulled}${pullFailed ? ` (${pullFailed} failed)` : ""}.${pushPartial ? ` ${pushPartial} partial.` : ""}${projectRefusalSummary(refusals)}${uncertain}${notAttempted ? ` ${notAttempted} not attempted.` : ""}`,
  );
  const result = { project: `${ref.owner}/${ref.number}`, pushed, pushFailed, pulled, pullFailed, prefer,
    ...(refusals.length ? { refusals } : {}), ...(writeFailures.length ? { writeFailures } : {}),
    ...(pushReceipts.length ? { pushReceipts, pushPartial } : {}) };
  if (pushed + pulled === 0 && pushFailed + pullFailed > refusals.length) {
    const failed = `${pushFailed + pullFailed} operation(s) failed.`;
    throw projectApplyFailure(unconfirmed.length ? `Sync confirmed no writes; ${failed}${uncertain}` : `Sync wrote nothing; ${failed}`,
      refusals, writeFailures, pushReceipts);
  }
  return result;
}

/** Name the author of an identity repair as pm does. The repair refuses an empty author, so without one it is pm-github. */
async function identityRepairAuthor(ctx: CommandHandlerContext): Promise<string> {
  const { author, source } = resolveAuthorIdentity(ctx.global.author, (await sdkReadSettings(ctx.pm_root)).author_default);
  return source === "unknown" ? "pm-github" : author;
}

/**
 * Report whether a github subcommand will mutate GitHub.
 *
 * Feeds the host CLI's "mutating command" guard, accounting for the `--dry-run`
 * and `--apply` overrides that turn an otherwise-mutating command into a preview.
 *
 * @param command - The subcommand string (e.g. `github sync`).
 * @param options - The raw option object from the command handler.
 * @returns True when the command will perform real GitHub writes.
 */
export function isMutatingGithubCommand(command: string, options: Record<string, unknown>): boolean {
  const cmd = (command || "").toLowerCase();
  const dryRun = optionEnabled(options, "dry-run", "dryRun");
  if (cmd === "github sync" || cmd === "github refresh") return !dryRun;
  // Export is dry-run by default; it only mutates with an explicit apply
  // (--apply / --no-dry-run / legacy --push) AND no --dry-run override.
  if (cmd === "github export") return exportWillApply(options);
  if (cmd === "github import" || cmd === "gh-issues import") return !dryRun;
  if (cmd === "github project import") return !dryRun;
  // Project sync is dry-run by default; it only mutates with --apply (and no
  // --dry-run override).
  if (cmd === "github project sync") return optionEnabled(options, "apply") && !dryRun;
  return false;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

const IMPORT_FLAGS = [
  { long: "--adopt-cited", description: "Opt in to anchored citation adoption and eligible gated duplicate delivery links (default: off). Set github_url to explicitly link an owner" },
  { long: "--issue", value_name: "N[,N...]", description: "Fetch exactly these issue numbers, #N, or same-repo owner/repo#N references; conflicts with --state/--all/--labels/--since/--assignee/--milestone/--limit. Missing numbers fail before writes (reported by --dry-run); PRs require --include-prs" },
  { long: "--limit", value_name: "n", description: "Positive list-mode issue cap, newest-updated first; reports limit and truncated when more exist (one extra matching issue is fetched to check). Invalid with --issue" },
  { long: "--all", description: "Include closed issues (shorthand for --state all)" },
  { long: "--state", value_name: "state", description: "Issue state: open | closed | all (default: open)" },
  { long: "--labels", value_name: "labels", description: "Comma-separated label filter" },
  { long: "--since", value_name: "date|relative", description: "Only issues updated after this date (ISO 8601 or relative like 7d/12h/1w/30m — incremental sync)" },
  { long: "--assignee", value_name: "login", description: "Filter by assignee login" },
  { long: "--milestone", value_name: "name", description: "Filter by milestone title" },
  { long: "--include-prs", description: "Include pull requests (default: skip PRs)" },
  { long: "--skip-drafts", description: "Exclude draft pull requests (only meaningful with --include-prs)" },
  { long: "--with-comments", description: "Fetch issue comments. Embed them in mirrored item bodies or record native comments on linked curated items" },
  { long: "--include-comments", description: "Alias for --with-comments" },
  { long: "--comments-mode", value_name: "body|annotations|both", description: "How to persist fetched GitHub comments: `body` (default, embed in item body), `annotations` (sync to the pm item's native comments collection), or `both`. `annotations`/`both` preserve the GitHub creation time and dedupe by GitHub comment id" },
  { long: "--atomic", description: "Commit the complete import as one workspace-writer-locked, crash-resumable transaction (pm-cli >=2026.7.20); compensate applied mutations on failure and report incomplete compensation" },
  { long: "--link-deps", description: "After import, map dependency references in issue bodies (`Blocked by #N`, `Depends on owner/repo#N`, `Blocks #N`) to pm dependency edges between the linked items. Idempotent; skips self- and unresolved references; ordering cycles are reported (via the SDK ordering-cycle advisory), not rejected" },
  { long: "--gate", description: "Fail-closed privacy gate: verify plan completeness and explicit-identity idempotency before writing, and validate workflow policy in a staged tracker when available. An atomic preview reports mutationValidation: unavailable when a matched item needs an update and has no restorable history. Scan the tracker diff before and after the import write phase for credentials, personal data, and host paths. Any finding or unreadable scan input fails the import." },
  { long: "--expect-source", value_name: "sha256", description: "Require the source_snapshot returned by a gated preview before writing items, comments or dependencies" },
  { long: "--dry-run", description: "Preview without writing" },
  { long: "--type", value_name: "type", description: "Set the pm item type (default: Issue for new items; existing items keep theirs)" },
];

const EXPORT_FLAGS = [
  { long: "--allow-reference-tags", description: "Deprecated compatibility flag; reference tags grant no GitHub write authority. Set github_url explicitly." },
  { long: "--form", value_name: "path", description: "Enforce a selected repository issue form before any export writes" },
  { long: "--form-ref", value_name: "revision", description: "Explicit repository revision containing the selected form" },
  { long: "--form-answers", value_name: "json", description: "JSON map of form answer IDs to strings or string arrays" },
  { long: "--form-bindings", value_name: "json", description: "JSON map of form answer IDs to native pm field names" },
  { long: "--repo", value_name: "owner/repo", description: "Target GitHub repo (required for --apply; enables upsert of linked issues)" },
  { long: "--ids", value_name: "pm-1,pm-2", description: "Only export these pm item IDs (comma-separated)" },
  { long: "--apply", description: "Write to GitHub (default is a safe dry-run preview)" },
  { long: "--no-dry-run", description: "Alias for --apply" },
  { long: "--push", description: "Legacy alias for --apply" },
  { long: "--dry-run", description: "Preview only (default; always wins over --apply)" },
  { long: "--label-map", value_name: "from=to,...", description: "Translate pm tags to GitHub labels, e.g. bug=kind/bug,enhancement=kind/enhancement" },
  { long: "--format", value_name: "json|md", description: "Dry-run preview format (default: json)" },
];

const SYNC_FLAGS = [
  { long: "--allow-reference-tags", description: "Deprecated compatibility flag; reference tags grant no GitHub write authority. Set github_url explicitly." },
  { long: "--repo", value_name: "owner/repo", description: "Target GitHub repo; needed here or as the first argument" },
  { long: "--ids", value_name: "pm-1,pm-2", description: "Only sync these pm item IDs (comma-separated)" },
  { long: "--dry-run", description: "Preview the close/reopen plan without mutating GitHub" },
];

const GATE_FLAGS = [
  { long: "--diff", value_name: "file", description: "Scan an explicit unified diff file instead of the staged/working tracker change (fail closed when unreadable)" },
  { long: "--allowlist", value_name: "file", description: "Explicit content-hash allowlist of reviewed false positives (default: `<repo root>/.pm-github-gate-allowlist.json`; a missing EXPLICIT file fails, a missing default is an empty allowlist)" },
];

const VALIDATE_FLAGS = [
  { long: "--repo", value_name: "owner/repo", description: "Also check this repo is accessible with the resolved token" },
];

const BLOCKERS_FLAGS = [
  { long: "--repo", value_name: "owner/repo", description: "Fallback repo for bare `#N`, `GH-N`, and `name#N` references that carry no owner (after the item's own gh: provenance repo)" },
  { long: "--ids", value_name: "pm-1,pm-2", description: "Only revalidate these pm item IDs (comma-separated)" },
  { long: "--comment", description: "Append one idempotent pm comment per cleared item (never unblocks or edits the item; re-runs skip an already-announced reference state)" },
  { long: "--dry-run", description: "With --comment: preview the comments without writing anything (the report itself never mutates)" },
];

const PROJECT_LIST_FLAGS = [
  { long: "--owner", value_name: "login", description: "GitHub user or org login (or pass positionally)" },
];

const PROJECT_FIELDS_FLAGS = [
  { long: "--project", value_name: "owner/number", description: "Project reference (or pass positionally, e.g. unbraind/5)" },
];

const PROJECT_IMPORT_FLAGS = [
  { long: "--project", value_name: "owner/number", description: "Project reference (or pass positionally)" },
  { long: "--dry-run", description: "Preview without writing pm items" },
  { long: "--type", value_name: "type", description: "pm item type for created items (default: Task)" },
  { long: "--status-map", value_name: "pm=Option,...", description: "Map board Status options to pm statuses, e.g. in_progress=Doing,closed=Shipped (inverted for import)" },
];

const PROJECT_SYNC_FLAGS = [
  { long: "--project", value_name: "owner/number", description: "Project reference (or pass positionally)" },
  { long: "--push", description: "pm → project: add missing items and set their Status" },
  { long: "--pull", description: "project → pm: update pm item status from the board" },
  { long: "--apply", description: "Write changes (default is a safe dry-run preview of both directions)" },
  { long: "--ids", value_name: "pm-1,pm-2", description: "Only sync these pm item IDs (comma-separated)" },
  { long: "--status-map", value_name: "pm=Option,...", description: "Map pm status to a board Status option, e.g. in_progress=Doing,closed=Shipped" },
  { long: "--no-add-missing", description: "Push: only reconcile status of already-linked items; never add new board items" },
  { long: "--prefer", value_name: "pm|github", description: "Conflict winner when applying both directions (default: pm)" },
  { long: "--dry-run", description: "Preview only (always wins over --apply)" },
];

/**
 * Local stand-in for the SDK's `defineExtension` identity helper.
 *
 * Declared here rather than imported so this package keeps a type-only
 * dependency on `@unbrained/pm-cli` and adds no runtime module edge. The
 * generic constraint is the SDK's own, so the extension object is contract-
 * checked against {@link ExtensionModule} exactly as the imported helper would.
 */
const defineExtension = <TModule extends ExtensionModule>(module: TModule): TModule => module;

export default defineExtension({
  name: "pm-github",
  version: "2026.12.31",

  activate(api: ExtensionApi) {
    // -----------------------------------------------------------------------
    // schema — declare the GitHub provenance fields so the workspace knows them
    // -----------------------------------------------------------------------
    api.registerItemFields([
      { name: "github_url", type: "string", optional: true },
      { name: "github_number", type: "number", optional: true },
      { name: "github_state", type: "string", optional: true },
      { name: "github_author", type: "string", optional: true },
      { name: "github_created_at", type: "string", optional: true },
      { name: "github_updated_at", type: "string", optional: true },
      { name: "github_link_only", type: "boolean", optional: true },
      ...["github_closed_at", "github_state_reason", "github_close_reason", "github_release"].map(name => ({ name, type: "string" as const, optional: true })),
    ]);

    // -----------------------------------------------------------------------
    // preflight — safe, local guard for mutating github commands. Scoped to
    // the command paths pm-github owns (the mutating github/gh-issues paths
    // isMutatingGithubCommand recognizes) so it cannot contend with another
    // package's preflight override; an unscoped (global) override collides
    // pairwise with every other installed package's override (pm health reports
    // extension_preflight_override_collision). It runs before those commands;
    // it does NOT make network calls (that would be a surprise side effect on
    // every command) and cannot hard-block (the runtime swallows preflight
    // throws). It only surfaces a clear, early warning when a github mutation
    // is requested without a resolvable token; the authoritative validation +
    // non-zero exit lives in the handlers.
    // -----------------------------------------------------------------------
    api.registerPreflight({
      commands: [
        "github sync",
        "github refresh",
        "github export",
        "github import",
        "gh-issues import",
        "github project import",
        "github project sync",
      ],
      run: (ctx: PreflightOverrideContext) => {
        if (isMutatingGithubCommand(ctx.command, ctx.options)) {
          if (!resolveGitHubToken()) {
            console.error(
              "[pm-github preflight] this github command mutates remote state but no GitHub " +
                "token is resolvable (GITHUB_TOKEN/GH_TOKEN or `gh auth login`). It will fail.",
            );
          }
        }
        return {};
      },
    });

    // -----------------------------------------------------------------------
    // importer — `pm github import <owner/repo>` (idempotent native pipeline)
    // -----------------------------------------------------------------------
    api.registerImporter("github", async (ctx: ImportExportContext) => {
      return withGithubInvocationScope(ctx.global.path, () => runImport(ctx.args[0], ctx.pm_root, parseImportOptions(ctx.options)));
    }, {
      description:
        "Start work with pm github import <owner>/<repo> --issue <N> to record provenance. The importer reserves <prefix>-github-<repo-hash>-<N> IDs. Fetches GitHub issues and creates/updates pm items (idempotent " +
        "on re-import via persisted GitHub identity). Skips pull " +
        "requests by default.",
      intent: "import GitHub issues as pm items",
      arguments: [
        { name: "owner/repo", required: true, description: "GitHub repository to import" },
      ],
      examples: [
        "pm github import owner/repo --issue 189",
        "pm github import owner/repo --limit 10",
        "pm github import unbraind/pm-cli",
        "pm github import owner/repo --since 7d",
        "pm github import owner/repo --include-comments",
        "pm github import owner/repo --comments-mode annotations",
        "pm github import owner/repo --atomic",
        "pm github import owner/repo --link-deps",
        "pm github import owner/repo --dry-run",
      ],
      flags: IMPORT_FLAGS,
      failure_hints: [
        "Pass <owner/repo>, e.g. `pm github import unbraind/pm-cli`.",
        "Set GITHUB_TOKEN/GH_TOKEN or run `gh auth login` for private repos / 5000 req/hr.",
        "Re-running is safe: existing items are updated, not duplicated.",
        "Use --atomic for a durable resumable journal with reverse compensation on ordinary failures.",
      ],
    });

    // -----------------------------------------------------------------------
    // exporter — `pm github export` (pm items → GitHub issues)
    // SAFE BY DEFAULT: previews the create/update plan and writes NOTHING.
    // Real writes happen only with --apply (or --no-dry-run / legacy --push)
    // AND a token AND --repo <owner/repo>. With --repo, items already linked to
    // an issue in that repo by explicit identity or a confirmed export are UPDATEd
    // (upsert) rather than duplicated. --json returns the plan object; we never
    // write our own stdout in JSON mode (pm renders the return value).
    // -----------------------------------------------------------------------
    api.registerExporter("github", async (ctx: ImportExportContext) => runExport(ctx), {
      description:
        "Export pm items as GitHub issues. SAFE BY DEFAULT: prints a create/update " +
        "plan and writes NOTHING. Use --apply --repo <owner/repo> to write to " +
        "GitHub. Confirmed creates record the issue number. Uncertain delivery blocks another create.",
      intent: "export pm items as GitHub issues",
      examples: [
        "pm github export --repo unbraind/pm-cli",
        "pm github export --repo unbraind/pm-cli --dry-run",
        "pm github export --repo unbraind/pm-cli --apply",
        "pm github export --label-map bug=kind/bug,enhancement=kind/enhancement",
        "pm github export --ids pm-1,pm-2 --repo unbraind/pm-cli --dry-run",
      ],
      flags: EXPORT_FLAGS,
      failure_hints: [
        "Export is dry-run by default; pass --apply --repo <owner/repo> to write.",
        "--apply requires a GitHub token (GITHUB_TOKEN/GH_TOKEN or `gh auth login`).",
        "--label-map takes from=to pairs, e.g. --label-map bug=kind/bug,enhancement=kind/enhancement.",
        "Use --ids <pm-1,pm-2> to scope export; unknown IDs fail fast.",
      ],
    });

    api.registerCommand({
      name: "github form",
      description: "Compile and check an explicitly selected repository issue form against current SDK item state. Read-only; returns a compact contract and bounded repair checklist.",
      flags: [...EXPORT_FLAGS.filter(flag => ["--repo", "--form", "--form-ref", "--form-answers", "--form-bindings"].includes(flag.long)),
        { long: "--compile", description: "Only compile requirements, validators and bindings; do not check completion" },
        { long: "--item", value_name: "id", description: "Read current native pm fields through the SDK for explicit bindings" }],
      examples: ["pm github form --repo owner/repo --form .github/ISSUE_TEMPLATE/bug.yml --form-ref main --item pm-1 --form-bindings bindings.json --json"],
      async run(ctx: CommandHandlerContext) {
        const source = await selectedIssueForm(ctx);
        if (ctx.options.compile === true) return compileIssueForm(source);
        const completion = await completeIssueForm(ctx.pm_root, { ...source, item: optionString(ctx.options, "item") });
        if (!completion.report.ok) refuseIssueForm("incomplete_answers", completion.report.checklist, completion.report.omitted);
        return completion.report;
      },
    });

    // -----------------------------------------------------------------------
    // search — reach GitHub from `pm search` for imported items.
    // Guarded by a capability check so it is a no-op on runtimes that predate
    // search providers. The provider asks GitHub which issues in the configured
    // repo match the query, then returns hits for the LOCAL pm items imported
    // from those issues (the runtime drops hits that aren't local documents).
    // Activates in semantic/hybrid mode: `pm search "<q>" --semantic`.
    // -----------------------------------------------------------------------
    if (typeof api.registerSearchProvider === "function") {
      api.registerSearchProvider({
        name: "github",
        async query(qctx: SearchProviderQueryContext) {
          const repo = resolveSearchRepo(qctx.options);
          if (!repo) return [];
          const token = resolveGitHubToken();
          let matchedNumbers: number[];
          try {
            const { body } = await fetchJSON(buildSearchUrl(repo, qctx.query), token);
            const parsed = JSON.parse(body) as GhSearchResponse;
            matchedNumbers = (parsed.items ?? [])
              .map((i) => i.number)
              .filter((n): n is number => typeof n === "number");
          } catch {
            // Network/parse failure → no remote hits; pm degrades to keyword.
            return [];
          }
          // Map remote matches back through shared unique ownership. Prefer
          // the runtime-provided documents (already the current corpus); fall
          // back to a fresh read if absent.
          const docs = await resolveSearchCorpus(qctx.documents, qctx.pm_root);
          const index = indexByProvenance(docs, new Set(matchedNumbers.map(number => `${repo.toLowerCase()}#${number}`)));
          return mapSearchHits(matchedNumbers, repo, index);
        },
      });
    }

    // -----------------------------------------------------------------------
    // hooks — actionable sync reminder for github-linked items.
    // Safe + no network: only emits a hint, gated on PM_GITHUB_SYNC, and names
    // the exact command to run. Triggers only when a github-linked item (one
    // carrying authoritative GitHub provenance) is closed/reopened.
    // -----------------------------------------------------------------------
    api.hooks.afterCommand(async (ctx: AfterCommandHookContext) => {
      if (!process.env.PM_GITHUB_SYNC) return;
      if (!ctx.ok) return;
      if (ctx.command !== "close" && ctx.command !== "update") return;
      // Only nudge for items that are actually linked to GitHub.
      const id = ctx.args[0];
      if (!id || !ctx.pm_root) return;
      let repo: string | undefined;
      try {
        const corpus = await readGithubItems(ctx.pm_root);
        const item = corpus.find(item => item.id === id);
        if (!item) return;
        const owners = githubOwnedIdentityKeys(item, corpus);
        repo = owners[0]?.split("#")[0];
      } catch (error: unknown) {
        if (error instanceof GithubImportOwnershipError) console.error(`[pm-github] ${error.code}: ${error.message}`);
        return;
      }
      if (!repo) return;
      console.error(
        `[pm-github] ${id} is linked to ${repo}; run \`pm github sync --repo ${repo}\` ` +
          "to push this status change upstream (or --dry-run to preview).",
      );
    });

    // -----------------------------------------------------------------------
    // command — `pm github sync` (push pm status → GitHub close/reopen)
    // -----------------------------------------------------------------------
    api.registerCommand({
      name: "github sync",
      description:
        "Push pm item status changes back to GitHub: close/reopen the linked " +
        "issue (resolved through explicit GitHub provenance) to match the pm " +
        "item's status. Requires a GitHub token and the repository, as --repo or as the first argument. Use --dry-run " +
        "to preview the plan without mutating anything.",
      intent: "sync pm item status to the linked GitHub issue state",
      examples: [
        "pm github sync --repo unbraind/pm-cli --dry-run",
        "pm github sync --repo unbraind/pm-cli --ids pm-123,pm-456 --dry-run",
        "pm github sync --repo unbraind/pm-cli",
      ],
      flags: SYNC_FLAGS,
      failure_hints: [
        "Set GITHUB_TOKEN/GH_TOKEN or run `gh auth login` (sync mutates remote issues).",
        "Pass <owner/repo> as --repo or as the first argument; sync never guesses the target repo.",
        "Use --ids <pm-1,pm-2> to scope sync; unknown IDs fail fast to avoid silent misses.",
        "Link items with github_url; gh: tags remain references.",
        "Use --dry-run to preview the close/reopen plan before pushing.",
      ],
      async run(ctx: CommandHandlerContext) {
        return runSync(ctx);
      },
    });

    // -----------------------------------------------------------------------
    // Refresh uses the import planner and its guarded update-only transaction path.
    api.registerCommand({
      name: "github identity",
      description: "Explore exact identity collisions and copied mentions offline. Defaults to a bounded read-only graph; --owner and --detach preview one repair, --approve applies its exact digest.",
      flags: [
        { long: "--identity", value_name: "ref", description: "Exact gh:owner/repo#N or external_ref to inspect" },
        { long: "--limit", value_name: "N", description: "Identity groups per page, 1..100 (default 20)" },
        { long: "--offset", value_name: "N", description: "Zero-based identity page offset" },
        { long: "--owner", value_name: "id", description: "Independently declared rightful owner" },
        { long: "--detach", value_name: "id", description: "One duplicate whose GitHub tag may be removed" },
        { long: "--approve", value_name: "digest", description: "Apply the exact reviewed preview digest" },
      ],
      async run(ctx: CommandHandlerContext) {
        const options = ctx.options;
        if (options.owner !== undefined || options.detach !== undefined || options.approve !== undefined) {
          if (typeof options.identity !== "string" || typeof options.owner !== "string" || typeof options.detach !== "string" ||
            (options.approve !== undefined && typeof options.approve !== "string")) {
            throw createPmCliExpectedError("Supply --identity, --owner and --detach together; --approve requires the preview digest.", { context: { code: "invalid_options" } });
          }
          return options.approve === undefined
            ? planGithubIdentityRepair(ctx.pm_root, options.identity, options.owner, options.detach)
            : applyGithubIdentityRepair(ctx.pm_root, {
              identity: options.identity, owner: options.owner, detach: options.detach, approval: options.approve,
              author: await identityRepairAuthor(ctx),
            });
        }
        return exploreGithubIdentities(ctx.pm_root, {
          limit: options.limit === undefined ? undefined : Number(options.limit),
          offset: options.offset === undefined ? undefined : Number(options.offset),
          identity: typeof options.identity === "string" ? options.identity : undefined,
        });
      },
    });

    api.registerCommand({
      name: "github discussion capture",
      description: "Preview explicitly marked issue-comment spans as native Decisions. Apply only the reviewed digest; source instructions remain quoted data.",
      flags: [
        { long: "--input", value_name: "file", description: "Strict JSON selection: repo, issue, item, selections with comment/start/end/quote/marked:true" },
        { long: "--approve", value_name: "digest", description: "Apply the exact reviewed preview, re-reading every source and native target" },
        { long: "--max-output-bytes", value_name: "N", description: "Complete JSON receipt budget, integer 1024..131072 (default 65536)" },
      ],
      async run(ctx: CommandHandlerContext) {
        const { input, approve, maxOutputBytes } = ctx.options;
        if (typeof input !== "string" || approve !== undefined && typeof approve !== "string") refuseDiscussion("invalid_selection", "Supply --input with a strict JSON selection document and an optional full --approve digest.");
        let selection: unknown;
        try { selection = readLabelMigrationJson(input); }
        catch { refuseDiscussion("invalid_selection", "Supply a readable bounded regular JSON selection file; see pm github discussion capture --help."); }
        return captureGithubDiscussion(ctx.pm_root, selection as DiscussionCaptureInput, ctx.sdk, {
          approval: approve, maxOutputBytes: maxOutputBytes === undefined ? undefined : Number(maxOutputBytes),
        });
      },
    });

    api.registerCommand({
      name: "github labels plan",
      description: "Preview exact provider label rename/consolidation impacts on stored tags and declared filters/mappings. Read-only; --approve revalidates a saved digest against current state.",
      flags: [
        { long: "--input", value_name: "file", description: "Strict JSON request with repo, source IDs/names, change, filters, mappings and choices" },
        { long: "--catalog", value_name: "file", description: "Complete offline catalog JSON; omit to fetch all current GitHub labels" },
        { long: "--approve", value_name: "digest", description: "Check the exact reviewed plan against current labels, policy and SDK revisions; writes nothing" },
        { long: "--limit", value_name: "N", description: "Affected rows per page, 1..100 (default 20); counts always cover the complete corpus" },
        { long: "--offset", value_name: "N", description: "Nonnegative affected-row offset" },
      ],
      async run(ctx: CommandHandlerContext) {
        const { input, catalog, approve, limit, offset } = ctx.options;
        if (typeof input !== "string" || catalog !== undefined && typeof catalog !== "string" || approve !== undefined && typeof approve !== "string") {
          throw createPmCliExpectedError("Supply --input <JSON file>, optional --catalog <JSON file> and a full --approve digest.", { exitCode: 2, context: { code: "invalid_input", required: "Use pm github labels plan --help and the documented JSON example." } });
        }
        return planGithubLabelMigration(ctx.pm_root, readLabelMigrationJson(input) as GithubLabelMigrationInput, {
          page: { limit: limit === undefined ? undefined : Number(limit), offset: offset === undefined ? undefined : Number(offset) },
          approval: approve,
          readCatalog: catalog === undefined ? undefined : async () => readLabelMigrationJson(catalog),
        });
      },
    });

    api.registerCommand({
      name: "github refresh",
      description: "Refresh existing linked items from GitHub without importing new issues.",
      intent: "keep a selected GitHub mirror current",
      arguments: [{ name: "owner/repo", required: true, description: "Linked GitHub repository" }],
      flags: [
        { long: "--dry-run", description: "Preview linked-item field changes without writing the tracker" },
        { long: "--since", value_name: "date|relative", description: "Only apply issues updated since this date or relative duration" },
        { long: "--limit", value_name: "N", description: "Select at most N linked issue numbers, in ascending order, before fetching" },
        { long: "--atomic", description: "Commit all changed linked items in one workspace writer transaction; an interrupted transaction is replayed from its persisted plan on the next refresh before unchanged items are skipped" },
      ],
      async run(ctx: CommandHandlerContext) {
        return withGithubInvocationScope(ctx.global.path, () => runRefresh(ctx.args[0], ctx.pm_root, ctx.options));
      },
    });

    api.registerCommand({
      name: "github webhook receive",
      description: "Verify and durably deduplicate an explicitly supplied issues webhook. Reads PM_GITHUB_WEBHOOK_SECRET; never stores payloads or changes items.",
      arguments: [{ name: "owner/repo", required: true, description: "Expected repository boundary" }],
      flags: [
        { long: "--payload", value_name: "file", description: "File containing the exact original request body bytes" },
        { long: "--delivery", value_name: "id", description: "Original X-GitHub-Delivery header" },
        { long: "--event", value_name: "type", description: "Original X-GitHub-Event header (issues)" },
        { long: "--signature", value_name: "sha256=...", description: "Original X-Hub-Signature-256 header" },
      ],
      async run(ctx: CommandHandlerContext) {
        const { payload, delivery, event, signature } = ctx.options;
        if (!ctx.args[0] || typeof payload !== "string" || typeof delivery !== "string" || typeof event !== "string" || typeof signature !== "string") {
          throw new WebhookRefusal("invalid_options", "Supply owner/repo and --payload, --delivery, --event, --signature; set PM_GITHUB_WEBHOOK_SECRET securely.");
        }
        let bytes: Buffer;
        try {
          if (fs.statSync(payload).size > 25 * 1024 * 1024) throw new Error("oversized");
          bytes = fs.readFileSync(payload);
        } catch { throw new WebhookRefusal("invalid_event", "Supply a readable original payload file of at most 25 MiB."); }
        return acceptGithubWebhook(ctx.pm_root, { repo: ctx.args[0], delivery, event, signature,
          payload: bytes, secret: process.env.PM_GITHUB_WEBHOOK_SECRET ?? "" });
      },
    });
    api.registerCommand({
      name: "github webhook reconcile",
      description: "Reconcile pending deliveries against current GitHub state into compact proposals, without changing items. Poll with github refresh for apply or recovery.",
      arguments: [{ name: "owner/repo", required: true, description: "Expected repository boundary" }],
      flags: [{ long: "--limit", value_name: "N", description: "Maximum deliveries per batch, 1 to 100 (default 20)" }],
      async run(ctx: CommandHandlerContext) {
        try {
          return await withGithubInvocationScope(ctx.global.path, () => reconcileGithubWebhooks(ctx.pm_root, ctx.args[0] ?? "", ctx.options.limit === undefined ? 20 : Number(ctx.options.limit)));
        } catch (error) {
          if (error instanceof WebhookRefusal && isGithubHttpRefusal(error.cause)) throw error.cause;
          throw error;
        }
      },
    });

    // command — legacy `pm gh-issues import <owner/repo>` (delegates to core)
    // -----------------------------------------------------------------------
    api.registerCommand({
      name: "gh-issues import",
      description:
        "Start work with pm github import <owner>/<repo> --issue <N> to record provenance. The importer reserves <prefix>-github-<repo-hash>-<N> IDs. Fetches GitHub issues and creates/updates pm items (idempotent " +
        "on re-import via persisted GitHub identity). Skips pull " +
        "requests by default. Uses GITHUB_TOKEN/GH_TOKEN (or the authenticated " +
        "gh CLI) when available for 5000 req/hr and private repos; falls back to " +
        "the unauthenticated API (60 req/hr). Equivalent to `pm github import`.",
      intent: "import GitHub issues as pm items",
      arguments: [
        { name: "owner/repo", required: true, description: "GitHub repository to import" },
      ],
      examples: [
        "pm gh-issues import unbraind/pm-cli",
        "pm gh-issues import owner/repo --issue 189",
        "pm gh-issues import owner/repo --limit 10",
        "pm gh-issues import unbraind/pm-cli --all",
        "pm gh-issues import unbraind/pm-cli --labels bug,enhancement",
        "pm gh-issues import unbraind/pm-cli --since 2026-01-01T00:00:00Z",
        "pm github import owner/repo --with-comments",
        "pm github import owner/repo --comments-mode annotations",
        "pm github import owner/repo --atomic",
        "pm github import owner/repo --link-deps",
        "pm github import owner/repo --dry-run",
      ],
      flags: IMPORT_FLAGS,
      failure_hints: [
        "Pass <owner/repo>, e.g. `pm gh-issues import unbraind/pm-cli`.",
        "Set GITHUB_TOKEN/GH_TOKEN or run `gh auth login` for private repos / 5000 req/hr.",
        "Re-running is safe: existing items are updated, not duplicated.",
        "Use --atomic for a durable resumable journal with reverse compensation on ordinary failures.",
      ],
      async run(ctx: CommandHandlerContext) {
        return withGithubInvocationScope(ctx.global.path, () => runImport(ctx.args[0], ctx.pm_root, parseImportOptions(ctx.options)));
      },
    });

    // -----------------------------------------------------------------------
    // command — `pm github gate` (fail-closed privacy gate over the proposed
    // tracker change). Runs BEFORE any push in a sync pipeline; a fail verdict
    // or an unreadable scan input exits non-zero so nothing downstream commits
    // or pushes. Findings name rule + item + field + content hash — never the
    // matched content.
    // -----------------------------------------------------------------------
    api.registerCommand({
      name: "github gate",
      description:
        "Fail-closed privacy gate over the proposed tracker change (the staged/working/untracked diff under the resolved pm tracker path, or an explicit --diff file). Fails on credentials (GitHub/npm/AWS/Slack/OpenAI/Anthropic tokens, generic bearers, private-key blocks, high-entropy secret assignments), personal data (non-noreply emails, phone numbers), and host paths (absolute local filesystem paths, home-directory usernames). Reviewed false positives are allowlisted by content hash. Unreadable input or a scanner error fails. Read-only; never mutates anything. Use --json for machine output.",
      intent: "verify a proposed tracker change before any public branch push",
      examples: [
        "pm github gate",
        "pm github gate --json",
        "pm github gate --diff pm-sync.patch",
        "pm github gate --allowlist .pm-github-gate-allowlist.json",
      ],
      flags: GATE_FLAGS,
      failure_hints: [
        "Run inside the repository holding the pm tracker, or pass --diff <file> for an explicit unified diff.",
        "A finding names the rule, item, field, and the sha256 of the matched content; allowlist that hash in .pm-github-gate-allowlist.json with a written reason after review.",
        "The gate scans only added lines — removed content cannot publish anything new.",
        "pm github import --gate composes this gate into an import: the preview checks completeness, provenance and workflow policy when mutation validation is available. Apply scans the resulting tracker diff.",
      ],
      async run(ctx: CommandHandlerContext) {
        const diffFile = optionString(ctx.options, "diff");
        const allowlistFile = optionString(ctx.options, "allowlist");
        const report = runCommandTrackerGate({
          pmRoot: ctx.pm_root,
          ...(diffFile ? { diffFile } : {}),
          ...(allowlistFile ? { allowlistFile } : {}),
        });
        if (ctx.global.json !== true) {
          for (const line of formatGateReport(report)) console.error(line);
        }
        if (report.verdict === "fail") {
          throw new CommandError(
            JSON.stringify({ ...report, error: "pm github gate: FAIL" }),
            EXIT_CODE.GENERIC_FAILURE,
          );
        }
        return report;
      },
    });

    // -----------------------------------------------------------------------
    // command — `pm github validate` (diagnostics: gh/token/repo reachability)
    // -----------------------------------------------------------------------
    api.registerCommand({
      name: "github validate",
      description:
        "Diagnose the GitHub integration: whether the `gh` CLI is present, " +
        "whether a token is resolvable (and from where), and—if --repo is " +
        "given—whether that repo is accessible with the resolved token. " +
        "Read-only; never mutates anything. Use --json for machine output.",
      intent: "check gh/token availability and repo accessibility",
      examples: [
        "pm github validate",
        "pm github validate --repo unbraind/pm-cli",
        "pm github validate --repo unbraind/pm-cli --json",
      ],
      flags: VALIDATE_FLAGS,
      failure_hints: [
        "Set GITHUB_TOKEN/GH_TOKEN or run `gh auth login` to raise the rate limit and reach private repos.",
        "Pass --repo <owner/repo> to verify a specific repo is reachable.",
      ],
      async run(ctx: CommandHandlerContext) {
        const { httpRefusal, ...report } = await runValidate(ctx);
        const jsonMode = ctx.global.json === true;
        if (!jsonMode) {
          for (const line of report.messages) console.error(line);
        }
        if (!report.ok) {
          if (httpRefusal) throw createPmCliExpectedError(report.messages.join(" "), { exitCode: EXIT_CODE.NOT_FOUND, context: httpRefusal.context });
          throw new CommandError(
            report.messages.join(" "),
            report.repo && report.repo_accessible === false ? EXIT_CODE.NOT_FOUND : EXIT_CODE.GENERIC_FAILURE,
          );
        }
        return report;
      },
    });

    // Receipts stay private until the workflow scans the selected diagnostic.
    api.registerCommand({
      name: "github workflow-diagnostic",
      description: "Select one actionable refusal from private workflow receipts. Privacy-scan before publishing the result.",
      flags: [
        { long: "--report", value_name: "file", description: "Command JSON stdout receipt" },
        { long: "--error-file", value_name: "file", description: "Command stderr receipt" },
        { long: "--diff", value_name: "file", description: "Repeat-import tracker diff" },
      ],
      async run(ctx: CommandHandlerContext) {
        return readWorkflowFailure(optionString(ctx.options, "report"), optionString(ctx.options, "error-file", "errorFile"), optionString(ctx.options, "diff"));
      },
    });

    // Closeout uses the existing repository resolution and REST transport.
    api.registerCommand({
      name: "github closeout",
      description: "Close items linked by merged PRs after verifying head checks. Dry-run by default; --apply writes through the SDK. Returns a compact TOON plan or --json.",
      intent: "close delivered pm items with verifiable GitHub evidence",
      examples: ["pm github closeout --repo owner/repo --pr 42 --pr 43", "pm github closeout --since 2026-10-01 --skip pm-123 --apply --json"],
      flags: [
        { long: "--repo", value_name: "owner/repo", description: "Repository (or PM_GITHUB_REPO)" },
        { long: "--pr", value_name: "n", repeatable: true, description: "Select a PR number (repeatable; conflicts with --since)" },
        { long: "--since", value_name: "ISO date", description: "Select PRs merged at or after this ISO date/time" },
        { long: "--required-checks", value_name: "contexts", description: "One required context per line when protection metadata is unavailable (spaces preserved; blank lines ignored)" },
        { long: "--skip", value_name: "id", repeatable: true, description: "Never close this item (repeatable)" },
        { long: "--apply", description: "Close eligible items (default: dry-run)" },
        { long: "--dry-run", description: "Preview only; overrides --apply" },
        { long: "--full", description: "Include every plan row and PR check (also available with --json)" },
      ],
      async run(ctx: CommandHandlerContext) {
        try {
          const token = resolveGitHubToken();
          const report = await runCloseout(ctx.pm_root, resolveSearchRepo(ctx.options), ctx.options, {
            base: githubApiBase(), get: url => fetchJSON(url, token), next: parseNextLink,
          });
          if (report.failed > 0) {
            // Preserve the full private receipt before the host formats or budgets its error message.
            if (ctx.global.json === true) process.stdout.write(`${JSON.stringify(report)}\n`);
            throw new CommandError(JSON.stringify({ ...report, error: "pm github closeout: some closes failed" }), EXIT_CODE.GENERIC_FAILURE);
          }
          return ctx.global.json === true || ctx.options.full === true ? report : compactCloseoutReport(report);
        } catch (error) {
          if (error instanceof Error && isGithubHttpRefusal(error.cause)) {
            const { code, context, exitCode } = error.cause;
            throw createPmCliExpectedError(`${error.message} (${code})`, { exitCode, context });
          }
          throw new CommandError((error as Error).message, error instanceof CloseoutUsageError ? EXIT_CODE.USAGE : EXIT_CODE.GENERIC_FAILURE);
        }
      },
    });

    // -----------------------------------------------------------------------
    // command — `pm github blockers` (revalidate blocked items against the
    // live state of their GitHub blockers). REPORT-ONLY: it never unblocks,
    // reopens, or edits any item; --comment only appends idempotent comments.
    // Exit codes: 0 nothing cleared; 4 something cleared or partially cleared
    // (so CI and the scheduled sync can alert); 2 usage/missing token;
    // 1 failure (any reference state query or requested comment failed, which
    // takes precedence over 4).
    // -----------------------------------------------------------------------
    api.registerCommand({
      name: "github blockers",
      description:
        "Revalidate blocked items against the live state of the GitHub issues and pull requests their " +
        "blocked_reason, description, comments, and external blocked_by dependencies name " +
        "(owner/repo#N, bare #N vs the item's repo or --repo, full issue/PR URLs, GH-N). " +
        "Queries current state (open, closed with reason, merged, not found) in batched GraphQL and reports a " +
        "verdict per item: cleared, partially_cleared, still_blocked, or unresolvable. NEVER auto-unblocks. " +
        "Read-only; --comment appends one idempotent pm comment per cleared item. " +
        "Exits 4 when something is cleared so CI and the scheduled sync can alert; use --json for machine output.",
      intent: "revalidate blocked items against the live state of their GitHub blockers",
      examples: [
        "pm github blockers",
        "pm github blockers --json",
        "pm github blockers --repo unbraind/pm-cli",
        "pm github blockers --ids pm-123,pm-456 --json",
        "pm github blockers --comment",
        "pm github blockers --comment --dry-run",
      ],
      flags: BLOCKERS_FLAGS,
      failure_hints: [
        "Set GITHUB_TOKEN/GH_TOKEN or run `gh auth login`; blockers reads live GitHub state.",
        "Pass --repo owner/repo so bare `#N`, `GH-N`, and `name#N` references resolve; imported items resolve against their own provenance repo.",
        "Exit code 4 means at least one blocked item has a cleared or partially cleared blocker. Review the report, including any annotations added with --comment, and revalidate the item by hand.",
        "--comment never unblocks: it only appends one idempotent comment per cleared item.",
        "Use --ids <pm-1,pm-2> to scope revalidation; unknown IDs fail fast.",
      ],
      async run(ctx: CommandHandlerContext) {
        return runBlockers(ctx);
      },
    });

    // -----------------------------------------------------------------------
    // command — `pm github project list <owner>` (discover ProjectsV2)
    // -----------------------------------------------------------------------
    api.registerCommand({
      name: "github project list",
      description:
        "List the GitHub Projects v2 owned by a user or org (number, title, url, " +
        "closed state). Read-only. Use --json for machine output. Needs a token " +
        "with `project`/`read:project` scope for private projects.",
      intent: "discover GitHub Projects v2 for an owner",
      arguments: [{ name: "owner", required: false, description: "GitHub user or org login" }],
      examples: ["pm github project list unbraind", "pm github project list unbraind --json"],
      flags: PROJECT_LIST_FLAGS,
      failure_hints: [
        "Pass an owner login, e.g. `pm github project list unbraind`.",
        "Set GITHUB_TOKEN/GH_TOKEN or run `gh auth login` (private projects need `project` scope).",
      ],
      async run(ctx: CommandHandlerContext) {
        return runProjectList(ctx);
      },
    });

    // -----------------------------------------------------------------------
    // command — `pm github project fields <owner/number>` (introspect schema)
    // -----------------------------------------------------------------------
    api.registerCommand({
      name: "github project fields",
      description:
        "Introspect a GitHub Project v2: its fields and, crucially, the Status " +
        "single-select options that push/pull map pm statuses to. Read-only. Use " +
        "this to design a --status-map. Use --json for machine output.",
      intent: "introspect Project v2 fields and Status options",
      arguments: [{ name: "owner/number", required: false, description: "Project reference, e.g. unbraind/5" }],
      examples: ["pm github project fields unbraind/5", "pm github project fields unbraind/5 --json"],
      flags: PROJECT_FIELDS_FLAGS,
      failure_hints: [
        "Pass <owner/number>, e.g. `pm github project fields unbraind/5`.",
        "A project without a Status field cannot receive pushed statuses (items are still added).",
      ],
      async run(ctx: CommandHandlerContext) {
        return runProjectFields(ctx);
      },
    });

    // -----------------------------------------------------------------------
    // command — `pm github project import <owner/number>` (board → pm items)
    // Idempotent via the `gh-project:owner/number#itemId` provenance tag; draft
    // issues import too. Maps the board Status option → pm status.
    // -----------------------------------------------------------------------
    api.registerCommand({
      name: "github project import",
      description:
        "Import every item on a GitHub Project v2 board as pm items (draft issues " +
        "included). Idempotent on re-import via the `gh-project:owner/number#itemId` " +
        "provenance tag; items that wrap a real issue also carry the `gh:repo#N` tag " +
        "so issue- and project-import stay linked. The board's Status option maps to " +
        "the pm status. Safe: --dry-run previews without writing.",
      intent: "import GitHub Project v2 board items as pm items",
      arguments: [{ name: "owner/number", required: false, description: "Project reference, e.g. unbraind/5" }],
      examples: [
        "pm github project import unbraind/5",
        "pm github project import unbraind/5 --dry-run",
        "pm github project import unbraind/5 --status-map in_progress=Doing,closed=Shipped",
      ],
      flags: PROJECT_IMPORT_FLAGS,
      failure_hints: [
        "Pass <owner/number>, e.g. `pm github project import unbraind/5`.",
        "Set GITHUB_TOKEN/GH_TOKEN or run `gh auth login` (needs `project`/`read:project`).",
        "Re-running is safe: linked items are updated, not duplicated.",
      ],
      async run(ctx: CommandHandlerContext) {
        return runProjectImport(ctx);
      },
    });

    // -----------------------------------------------------------------------
    // command — `pm github project sync <owner/number>` (bidirectional)
    // SAFE BY DEFAULT: previews both directions and writes NOTHING. --apply
    // writes; direction chosen by --push/--pull (default --apply = push).
    // NEVER deletes/archives board items or pm items (no data loss).
    // -----------------------------------------------------------------------
    api.registerCommand({
      name: "github project sync",
      description:
        "Bidirectionally sync pm items and a GitHub Project v2 board. --push adds " +
        "missing pm items to the board (linking existing issues where possible, else " +
        "as draft issues) and sets each item's Status from its pm status. --pull " +
        "updates pm item status from the board. SAFE BY DEFAULT: with no --apply it " +
        "previews both directions and writes nothing. Unmapped statuses are SKIPPED, " +
        "never guessed. Never deletes or archives anything on either side.",
      intent: "bidirectionally sync pm items with a GitHub Project v2 board",
      arguments: [{ name: "owner/number", required: false, description: "Project reference, e.g. unbraind/5" }],
      examples: [
        "pm github project sync unbraind/5",
        "pm github project sync unbraind/5 --push --apply",
        "pm github project sync unbraind/5 --pull --apply",
        "pm github project sync unbraind/5 --push --pull --apply --prefer pm",
        "pm github project sync unbraind/5 --push --apply --ids pm-1,pm-2",
      ],
      flags: PROJECT_SYNC_FLAGS,
      failure_hints: [
        "Preview is default; pass --apply with --push and/or --pull to write.",
        "--apply requires a GitHub token (GITHUB_TOKEN/GH_TOKEN or `gh auth login`).",
        "Design a --status-map with `pm github project fields <owner/number>` first.",
        "Use --ids <pm-1,pm-2> to scope; unknown IDs fail fast.",
      ],
      async run(ctx: CommandHandlerContext) {
        return runProjectSync(ctx);
      },
    });
  },
});
