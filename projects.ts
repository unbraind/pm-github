import { createHash } from "node:crypto";
import { type GithubOwnershipIndex, buildGithubOwnershipIndex, warnGithubOwnershipScope, githubOwnedIdentityKeys, githubOwnershipClaims, assertGithubOwnershipConsistency, ownershipStateOf } from "./import-ownership.ts";
import { parseGithubUrl } from "./github-url.ts";
import { canonicalGithubStatus, githubStatusIsTerminal, githubStatusKind, type GithubStatusRegistry } from "./workspace.ts";
import { ownValue } from "./own-record.ts";
import { EXIT_CODE, PmCliError } from "@unbrained/pm-cli/sdk";
// pm-github — GitHub Projects v2 support (pure logic layer).
//
// GitHub Projects v2 is a GraphQL-only API, structurally different from the REST
// Issues API the rest of pm-github speaks. This module holds the *pure*,
// side-effect-free half of the integration — reference parsing, provenance-tag
// helpers, status mapping, and plan builders — so it can be unit-tested without
// any network I/O. The GraphQL client and command handlers live in index.ts
// where the shared request/backoff infrastructure already exists.
//
// Design invariant — NO DATA LOSS:
//   * plans NEVER delete or archive project items, and NEVER delete pm items;
//   * an unmapped status is SKIPPED (with a reason) rather than guessed, so we
//     never overwrite a real state with a wrong one in either direction;
//   * every action is idempotent via the `gh-project:owner/number#itemId` tag.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Identifies one GitHub Projects v2 board by its owner and project number.
 *
 * This is the human-facing handle used across the CLI (`--project owner/number`)
 * and parsed from board URLs by {@link parseProjectRef}; the board's stable
 * GraphQL node id lives separately in {@link ProjectMeta}.
 */
export interface ProjectRef {
  /** Login of the user or organization that owns the board. */
  owner: string;
  /** The board's project number, as it appears in the URL path after `/projects/` (not a database id). */
  number: number;
}

/** One choice of the board's Status field. Status writes need `id`; `name` is what
 * the candidate lists and a `--status-map` are matched against, case-insensitively. */
export interface ProjectStatusOption {
  id: string;
  name: string;
}

/** The board's single-select Status field and its choices. A board without one
 * yields `undefined`, and status is then neither pushed nor pulled. */
export interface ProjectStatusField {
  id: string;
  name: string;
  options: ProjectStatusOption[];
}

/** Which kind of account owns a board. The list query asks for the user and the
 * organization side of a login in one request and reports the side that exists. */
export type ProjectOwnerType = "user" | "organization";

/**
 * Lightweight metadata describing one Projects v2 board.
 *
 * Fetched up front (before any item-level work) so `project list` can render a
 * chooser and the command handlers can decide whether a Status field exists.
 */
export interface ProjectMeta {
  /** GraphQL node id of the project (`PVT_…`), used as a stable key. */
  id: string;
  /** Human-readable board title shown by `project list`. */
  title: string;
  /** Browser URL of the board, surfaced in command output. */
  url: string;
  /** Whether the board is owned by a user account or an organization. */
  ownerType: ProjectOwnerType;
  /** The single-select "Status" field, if the project has one. */
  statusField?: ProjectStatusField;
}

/** What a project card points at: an issue, a pull request, a draft note or content
 * this package does not recognize. Draft notes have no repo or number; cards with
 * `Unknown` content are left alone by import. */
export interface ProjectItemContent {
  typename: "DraftIssue" | "Issue" | "PullRequest" | "Unknown";
  title: string;
  body?: string;
  /** Draft content node ID, distinct from the project card ID. */
  nodeId?: string;
  /** Issue/PR number (absent for draft issues). */
  number?: number;
  url?: string;
  /** GitHub issue/PR state, lowercased ("open" | "closed" | "merged"). */
  state?: string;
  stateReason?: string | null;
  /** owner/repo the issue/PR lives in (absent for draft issues). */
  repo?: string;
}

/** Board-side state of one card, as observed when a plan is built. It is kept with
 * each planned entry and compared with the live card before the write, so a
 * status changed on the board in the meantime is not overwritten blindly. */
export interface BoardStatus {
  /** Board item modification time, when available. */
  updatedAt?: string;
  /** Selected Status option id, if any. */
  statusOptionId?: string;
  /** Selected Status option name, if any. */
  statusName?: string;
}

/** One card of a Projects v2 board. `id` is the stable key that re-syncs on: it is
 * stored hex-encoded in the item's `gh-project:` provenance tag. */
export interface ProjectItem extends BoardStatus {
  /** ProjectV2Item node id — the stable idempotency key. */
  id: string;
  content: ProjectItemContent;
}

/** A minimal pm item shape (mirrors the one in index.ts; duplicated to keep this
 * module independent of command handlers). */
export interface PmItemLike {
  [key: string]: unknown;
  id?: string;
  title?: string;
  status?: string;
  body?: string;
  description?: string;
  tags?: string[];
}

// ---------------------------------------------------------------------------
// Reference parsing
// ---------------------------------------------------------------------------

/** Accept the human shorthand `owner/number` (and the tolerant `owner#number`),
 * or a full Projects v2 URL:
 *   https://github.com/orgs/<owner>/projects/<n>
 *   https://github.com/users/<owner>/projects/<n>
 * Returns undefined for anything unparseable so callers can fail fast. The
 * owner is taken from the URL path, so a board URL never depends on its title. */
export function parseProjectRef(input: string | undefined): ProjectRef | undefined {
  if (!input) return undefined;
  const raw = input.trim();
  if (!raw) return undefined;

  const url = parseGithubUrl(raw);
  if (url && !url.api && ["orgs", "users"].includes(url.owner.toLowerCase()) && url.kind === "projects" && /^[1-9]\d*$/.test(url.value ?? "") && Number.isSafeInteger(Number(url.value))) {
    return { owner: url.name, number: Number(url.value) };
  }

  const shortMatch = /^([^/#\s]+)[/#](\d+)$/.exec(raw);
  if (shortMatch) {
    const number = Number(shortMatch[2]);
    if (Number.isInteger(number) && number > 0) {
      return { owner: shortMatch[1], number };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Provenance tags (idempotency keys)
// ---------------------------------------------------------------------------

/** A ProjectV2Item node id (e.g. `PVTI_lAHOABGZtc4BdHj8zGYf8pU`) is CASE
 * SENSITIVE, but pm normalizes tag values to lowercase — storing the raw id in a
 * tag corrupts it, breaking idempotency (a re-sync would duplicate the item) and
 * pull (a linked item would look unlinked). To survive that round-trip losslessly
 * we hex-encode the id inside the tag; hex is `[0-9a-f]` so lowercasing is a
 * no-op. This is the difference between "no data loss" and silent double-adds. */
export function encodeItemId(id: string): string {
  return Buffer.from(id, "utf8").toString("hex");
}

/** Decode a hex-encoded project item id back to its original GraphQL id;
 * returns undefined for malformed (empty, odd-length, non-hex) input. */
export function decodeItemId(encoded: string): string | undefined {
  if (encoded.length === 0 || encoded.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(encoded)) {
    return undefined;
  }
  // Validated even-length hex is accepted by Buffer without a parse exception.
  return Buffer.from(encoded, "hex").toString("utf8");
}

/** The project link rides on a machine-parseable tag, like the issue provenance
 * tag (`gh:owner/repo#N`). The node id is hex-encoded (see above) so it survives
 * pm's lowercasing; a re-import/re-sync then finds the existing pm item and the
 * existing project item instead of duplicating either side. */
export function projectItemTag(ref: ProjectRef, itemId: string): string {
  return `gh-project:${ref.owner.toLowerCase()}/${ref.number}#${encodeItemId(itemId)}`;
}

/** Parse a `gh-project:owner/number#hexItemId` provenance tag into its parts,
 * rejecting non-string tags and malformed encodings. Returns undefined when the
 * tag is not a project-item provenance tag. */
export function parseProjectItemTag(
  tag: string,
): { owner: string; number: number; itemId: string } | undefined {
  if (typeof tag !== "string") return undefined;
  const m = /^gh-project:([^/\s]+)\/(\d+)#([0-9a-f]+)$/i.exec(tag.trim());
  if (!m) return undefined;
  const itemId = decodeItemId(m[3]);
  if (!itemId) return undefined;
  return { owner: m[1].toLowerCase(), number: Number(m[2]), itemId };
}

/** Reuse of the issue provenance format so a project item that wraps a real
 * GitHub issue can also carry a `gh:owner/repo#N` tag (dual linkage). */
export function issueProvenanceTag(repo: string, number: number): string {
  return `gh:${repo.toLowerCase()}#${number}`;
}

// ---------------------------------------------------------------------------
// Status mapping (pm status  <->  Project "Status" single-select option)
// ---------------------------------------------------------------------------

/** Canonical pm statuses we know how to place on a board, mapped to an ordered
 * list of candidate Status-option names (matched case-insensitively against the
 * project's ACTUAL options). First match wins; if none match we skip the write,
 * because a guessed option would put the item in the wrong column. */
export const DEFAULT_STATUS_CANDIDATES: Record<string, string[]> = {
  draft: ["Draft", "Backlog", "Todo", "To Do"],
  open: ["Todo", "To Do", "Backlog", "New", "Open", "Triage", "Ready"],
  in_progress: ["In Progress", "In-Progress", "Doing", "Started", "Active"],
  blocked: ["Blocked", "On Hold", "Waiting"],
  closed: ["Done", "Closed", "Complete", "Completed", "Shipped", "Resolved"],
  canceled: ["Cancelled", "Canceled", "Won't Do", "Wont Do", "Not Planned", "Dropped"],
};

/**
 * Parse a `--status-map` option into a forward table (pm status → exact Status
 * option name).
 *
 * Accepts `pm=OptionName` pairs, comma-separated or repeated. Entries without a
 * `=` or with an empty side are skipped. Returns `undefined` when no usable
 * mapping was supplied so callers keep the default candidate-list behavior.
 *
 * @param raw - The raw string array handed to the `--status-map` CLI option.
 * @returns The parsed forward mapping, or `undefined` if nothing usable was supplied.
 */
export function parseStatusMap(
  raw: string[],
): Map<string, string> | undefined {
  return parseAssignmentMap(raw, true);
}

/**
 * Parse nonempty key=value pairs without expanding malformed entries.
 *
 * Shared by label translation and project status mapping; status keys normalize
 * case while label keys preserve the spelling GitHub supplied.
 *
 * @param raw - Assignment entries collected from a CLI option.
 * @param normalizeKeys - Whether the left-hand keys are case-insensitive.
 * @returns The usable mappings, or undefined for an empty effective map.
 */
export function parseAssignmentMap(raw: readonly string[], normalizeKeys = false): Map<string, string> | undefined {
  if (!raw || raw.length === 0) return undefined;
  const map = new Map<string, string>();
  for (const entry of raw) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    const from = normalizeKeys ? key.toLowerCase() : key;
    const to = entry.slice(eq + 1).trim();
    if (!from || !to) continue;
    map.set(from, to);
  }
  return map.size > 0 ? map : undefined;
}

const normalizeName = (s: string): string => s.trim().toLowerCase();

/** The board column that `--status-map` names for a canonical status, whichever alias the map uses. */
function mappedOption(status: string, override: Map<string, string> | undefined, statuses?: GithubStatusRegistry): string | undefined {
  return override && [...override].find(([key]) => normalizeName(canonicalGithubStatus(key, statuses)) === normalizeName(status))?.[1];
}

/**
 * Resolve which board Status option a given pm status should be written to,
 * measured against the project's real single-select options.
 *
 * An explicit `--status-map` override wins; otherwise the default candidate
 * list is tried in order. Returns `undefined` when nothing matches — the caller
 * must SKIP the write rather than guess, so a real state is never overwritten
 * with a wrong one (the module's no-data-loss invariant).
 *
 * @param pmStatus - The pm status to place on the board (defaults to "open").
 * @param options - The board's actual Status options to match against.
 * @param override - Optional forward map from `--status-map`; takes precedence.
 * @returns The matching option, or `undefined` on a hard miss.
 */
export function resolveOptionForStatus(
  pmStatus: string | undefined,
  options: Array<ProjectStatusOption | null | undefined>,
  override?: Map<string, string>,
  statuses?: GithubStatusRegistry,
): ProjectStatusOption | undefined {
  const status = canonicalGithubStatus(pmStatus || "open", statuses);
  const byName = new Map<string, ProjectStatusOption>();
  for (const o of options) {
    if (o && typeof o.name === "string") byName.set(normalizeName(o.name), o);
  }

  const overrideName = mappedOption(status, override, statuses);
  if (overrideName) {
    const hit = byName.get(normalizeName(overrideName));
    if (hit) return hit;
    // An explicit override that does not exist on the board is a hard miss:
    // we do NOT silently fall through to a default guess.
    return undefined;
  }

  const candidates = ownValue(DEFAULT_STATUS_CANDIDATES, githubStatusKind(status, statuses)) ?? DEFAULT_STATUS_CANDIDATES.open;
  for (const cand of candidates) {
    const hit = byName.get(normalizeName(cand));
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Reverse-map a board Status option name back to a pm status (used by pull).
 *
 * An explicit forward `--status-map` is inverted first (option name → pm
 * status); otherwise a keyword heuristic classifies the name. Returns
 * `undefined` for names that match no bucket so pull SKIPS them instead of
 * forcing a wrong pm status onto the item.
 *
 * @param optionName - The Status option name read from the board.
 * @param override - Optional forward map from `--status-map`; inverted first.
 * @returns The pm status, or `undefined` when the name is unrecognized.
 */
export function mapOptionNameToPmStatus(
  optionName: string | undefined,
  override?: Map<string, string>,
  statuses?: GithubStatusRegistry,
): string | undefined {
  if (!optionName) return undefined;
  const name = normalizeName(optionName);

  if (override) {
    for (const [pmStatus, optName] of override) {
      if (normalizeName(optName) === name) return canonicalGithubStatus(pmStatus, statuses);
    }
  }

  // Order matters: check the more specific buckets (cancel/blocked/draft) before
  // the generic done/open ones so "Won't do" is canceled and "Draft" is draft,
  // not open. Keeping "draft" ahead of the open/todo bucket makes the push↔pull
  // roundtrip symmetric (a pm "draft" pushes to a "Draft" option and pulls back
  // to "draft", not "open").
  if (/(cancel|won'?t|not\s*planned|drop|abandon)/.test(name)) return canonicalGithubStatus("canceled", statuses);
  if (/(block|on\s*hold|waiting)/.test(name)) return canonicalGithubStatus("blocked", statuses);
  if (/draft/.test(name)) return canonicalGithubStatus("draft", statuses);
  if (/\bnot\s+started\b|\bunstarted\b/.test(name)) return canonicalGithubStatus("open", statuses);
  if (/(progress|doing|started|active|review)/.test(name)) return canonicalGithubStatus("in_progress", statuses);
  if (/(done|closed|complete|shipped|resolved|merged)/.test(name)) return canonicalGithubStatus("closed", statuses);
  if (/(todo|to\s*do|backlog|new|open|triage|ready)/.test(name)) return canonicalGithubStatus("open", statuses);
  return undefined;
}

/**
 * Whether a board column already says what the status of an item says. A board can have several columns for one pm status,
 * such as "In Review" beside "In Progress", and a tracker several statuses with the role of one column. Only people know
 * which of them is right. A status or a column that `--status-map` names belongs to its partner alone.
 */
function meansStatus(optionName: string | undefined, status: string, { statusMap, statuses }: PushPlanOptions): boolean {
  const own = canonicalGithubStatus(status, statuses), shown = mapOptionNameToPmStatus(optionName, statusMap, statuses);
  const mapped = mappedOption(own, statusMap, statuses) !== undefined || [...statusMap?.values() ?? []].some(name => normalizeName(name) === normalizeName(optionName ?? ""));
  return shown !== undefined && !mapped && githubStatusKind(shown, statuses) === githubStatusKind(own, statuses);
}

// ---------------------------------------------------------------------------
// Indexing helpers
// ---------------------------------------------------------------------------

/** Describe the association conflict without inferring effects of earlier mutations. */
function projectLinkConflict(reason: string): PmCliError {
  return new PmCliError(`${reason} Resolve the conflicting GitHub Projects links and retry.`,
    EXIT_CODE.USAGE, { code: "github_project_link_conflict" });
}

/** Use the same repository key for matching wrapped issues in every planner. */
function projectIssueKey(content: ProjectItemContent): string | undefined {
  return content.repo && typeof content.number === "number" ? `${content.repo.toLowerCase()}#${content.number}` : undefined;
}

/**
 * Index pm items by the project-item id they are linked to, scoped to one board.
 *
 * Scans each item's tags for a {@link projectItemTag} whose owner/number match
 * `ref`, so a sync can find the existing pm item behind a given board item in
 * O(1) rather than re-scanning the whole list.
 *
 * @param items - The pm items to index (nullish entries are ignored).
 * @param ref - The board whose project-item linkage is wanted.
 * @returns A map from decoded project-item id to the linked pm item.
 */
export function indexPmByProjectItem(
  items: Array<PmItemLike | null | undefined>,
  ref: ProjectRef,
): Map<string, PmItemLike> {
  const index = new Map<string, PmItemLike>();
  const ownerLc = ref.owner.toLowerCase();
  for (const item of items) {
    if (!item?.id) continue;
    for (const tag of item.tags ?? []) {
      const p = parseProjectItemTag(tag);
      if (p && p.owner === ownerLc && p.number === ref.number) {
        index.set(p.itemId, item);
      }
    }
  }
  return index;
}

/** Return board tag atoms whose cards are absent from this inventory. */
export function missingProjectItemTags(item: PmItemLike, ref: ProjectRef, liveIds: ReadonlySet<string>): string[] {
  return (item.tags ?? []).filter(tag => {
    const link = parseProjectItemTag(tag);
    return link?.owner === ref.owner.toLowerCase() && link.number === ref.number && !liveIds.has(link.itemId);
  });
}

/**
 * Index pm items by consistent unique GitHub issue ownership.
 *
 * Lets a push attach an already-imported pm item to the existing issue's project
 * item (via {@link indexProjectItemsByIssue}) rather than creating a duplicate
 * draft on the board.
 *
 * @param items - The pm items to index (nullish entries are ignored).
 * @returns A map keyed `owner/repo#number` (lowercased owner) to the pm item.
 */
export function indexPmByIssue(items: Array<PmItemLike | null | undefined>, snapshot?: GithubOwnershipIndex): Map<string, PmItemLike> {
  const index = new Map<string, PmItemLike>();
  const peers = items.filter((item): item is PmItemLike => Boolean(item));
  const ownership = snapshot ?? buildGithubOwnershipIndex(peers);
  for (const item of peers) if (item.id) for (const key of githubOwnedIdentityKeys(item, ownership)) index.set(key, item);
  return index;
}

/**
 * Index board items by the issue they wrap (`owner/repo#number`).
 *
 * Pairs with {@link indexPmByIssue} so a push can locate the existing board item
 * for a pm item that is issue-linked but not yet carrying a project-item tag.
 *
 * @param projectItems - The board items to index (nullish entries are ignored).
 * @returns A map keyed `owner/repo#number` (lowercased owner) to the board item.
 */
export function indexProjectItemsByIssue(
  projectItems: Array<ProjectItem | null | undefined>,
): Map<string, ProjectItem> {
  const index = new Map<string, ProjectItem>();
  for (const pi of projectItems) {
    if (!pi?.id || !pi.content) continue;
    const c = pi.content;
    if (c.repo && typeof c.number === "number") {
      index.set(`${c.repo.toLowerCase()}#${c.number}`, pi);
    }
  }
  return index;
}

// ---------------------------------------------------------------------------
// Push plan (pm items -> project)
// ---------------------------------------------------------------------------

/**
 * The write operation one push-plan entry asks the executor to perform.
 *
 * - `add-draft` — create a new draft issue on the board for a pm item with no
 *   existing issue link.
 * - `verify-draft` — a matching body marker needs local recovery evidence before linking.
 * - `add-issue` — attach an already-linked GitHub issue to the board instead of
 *   duplicating it as a draft.
 * - `set-status` — change the Status single-select of an item already on the
 *   board.
 * - `link-card` — add the missing tracker tag to a known card when its Status already matches,
 *   there is no Status field, or there is no mapped option.
 * - `blocked` — multiple live cards claim the item, or an
 *   opaque card prevents proving that an owned issue is absent.
 * - `noop` — no write needed; carried so dry-run output can show why.
 */
export type PushAction = "add-draft" | "verify-draft" | "add-issue" | "set-status" | "link-card" | "blocked" | "noop";

/**
 * One pm item's resolved fate under the push plan, produced by
 * {@link buildProjectPushPlan}.
 *
 * Exactly one entry exists per pm item processed; the optional fields carry the
 * context each {@link PushAction} variant needs to execute or to explain itself
 * in `--dry-run` output.
 */
export interface PushPlanEntry {
  action: PushAction;
  pmId: string;
  title: string;
  /** Existing project-item id (present for set-status / already-linked). */
  itemId?: string;
  /** The Status option we intend to set (absent when unmapped). */
  targetOptionId?: string;
  targetOptionName?: string;
  /** The item's current Status option name (for divergence display). */
  currentOptionName?: string;
  /** For add-issue: the existing issue to attach, as owner/repo#number. */
  issueRepo?: string;
  issueNumber?: number;
  /** Why an entry is a noop / skipped-status (human readable). */
  reason?: string;
}

const PROJECT_DRAFT_MARKER = /(?:^|\n\n)<!-- pm-github-project-draft:v1:([a-f0-9]{64})(?::([a-f0-9]{64}))? -->\s*$/;

/** Stable draft recovery key, scoped to a board and a tracker item's creation. */
function projectDraftKey(ref: ProjectRef, item: PmItemLike): string {
  return createHash("sha256").update(JSON.stringify([ref.owner.toLowerCase(), ref.number, item.id, item.created_at])).digest("hex");
}

/** Put durable provenance inside the same GitHub mutation that creates the card. */
export function projectDraftBody(ref: ProjectRef, item: PmItemLike, proof?: string): string {
  const marker = [projectDraftKey(ref, item), proof].filter(Boolean).join(":");
  return [item.body || item.description, `<!-- pm-github-project-draft:v1:${marker} -->`].filter(Boolean).join("\n\n");
}

/** Extract the attempt proof from a draft; a legacy marker has no proof. */
export function projectDraftProof(item: ProjectItem | undefined): string | undefined {
  return item?.content.typename === "DraftIssue" ? item.content.body?.match(PROJECT_DRAFT_MARKER)?.[2] : undefined;
}

/** Index draft markers once, preserving ambiguity rather than selecting a duplicate. */
function indexProjectDraftMarkers(cards: ProjectItem[]): Map<string, ProjectItem | null> {
  const drafts = new Map<string, ProjectItem | null>();
  for (const card of cards) {
    if (!card.id || card.content.typename !== "DraftIssue") continue;
    const key = card.content.body?.match(PROJECT_DRAFT_MARKER)?.[1];
    if (key) drafts.set(key, drafts.has(key) ? null : card);
  }
  return drafts;
}

/** Find the single marked draft for the tracker item, even if it is already tagged. */
export function findProjectDraftMarker(ref: ProjectRef, item: PmItemLike, cards: ProjectItem[]): ProjectItem | undefined {
  const candidate = indexProjectDraftMarkers(cards).get(projectDraftKey(ref, item));
  if (candidate === null) throw projectLinkConflict("Multiple drafts carry the same tracker provenance.");
  return candidate;
}

const pushStatusObservations = new WeakMap<PushPlanEntry, {
  board: BoardStatus;
  native: NativeProjectStatus;
}>();

/** Read both Status values observed when planning a push. */
export function getProjectPushStatus(entry: PushPlanEntry) {
  return pushStatusObservations.get(entry);
}

/** Planned board changes and the tracker rows with unmapped Status values. */
export interface PushPlan {
  entries: PushPlanEntry[];
  /** pm items whose status could not be mapped to any board option. */
  statusSkipped: Array<{ pmId: string; title: string; status: string }>;
}

/** Switches and extra inputs of the push plan. `corpus` supplies the unselected
 * peers when a command plans only some items, so ownership conflicts with items
 * outside the selection are still caught; `quietOwnership` suppresses the
 * diagnostics a caller has already printed for the same items. */
export interface PushPlanOptions {
  /** When false, never add missing pm items to the board (only set status of
   * already-linked ones). Default true. */
  addMissing?: boolean;
  statusMap?: Map<string, string>;
  statuses?: GithubStatusRegistry;
  /** Complete peer corpus when the command scopes selected items. */
  corpus?: PmItemLike[];
  /** Avoid repeating diagnostics already emitted for the original plan. */
  quietOwnership?: boolean;
}

/** Build the pm → project plan. Pure and side-effect free so it is unit-testable
 * and printable verbatim in --dry-run. Every selected item with an id gets
 * exactly one entry; an item whose status matches no board option is listed
 * as skipped and left in its current column rather than moved to a guessed one. */
export function buildProjectPushPlan(
  pmItems: Array<PmItemLike | null | undefined>,
  ref: ProjectRef,
  projectItems: ProjectItem[],
  statusField: ProjectStatusField | undefined,
  opts: PushPlanOptions = {},
): PushPlan {
  const addMissing = opts.addMissing !== false;
  const options = statusField?.options ?? [];
  const selected = pmItems.filter((item): item is PmItemLike => Boolean(item));
  const corpus = (opts.corpus ?? selected).filter((item): item is PmItemLike => Boolean(item));
  const ownership = buildGithubOwnershipIndex(corpus, projectItems.flatMap(item => item.content.repo ? [item.content.repo] : []));
  if (!opts.quietOwnership) warnGithubOwnershipScope(ownership, selected);
  const linkedItems: PmItemLike[] = [];
  const byProjectItem = indexProjectItemMap(projectItems);
  const liveIds = new Set(byProjectItem.keys());
  const byIssue = indexProjectItemsByIssue(projectItems);
  const draftsByKey = indexProjectDraftMarkers(projectItems);

  const entries: PushPlanEntry[] = [];
  const statusSkipped: PushPlan["statusSkipped"] = [];

  for (const item of pmItems) {
    if (!item?.id) continue;
    const title = item.title ?? "(untitled)";
    const status = item.status ?? "open";

    // Find the existing project item this pm item maps to: first by project
    // provenance tag, then by the issue it wraps (if issue-linked).
    const missing = new Set(missingProjectItemTags(item, ref, liveIds));
    const tags = indexPmByProjectItem([{ ...item, tags: (item.tags ?? []).filter(tag => !missing.has(tag)) }], ref);
    const keys = githubOwnedIdentityKeys(item, ownership);
    const [repository, number] = keys[0]?.split("#") ?? [];
    const issueKey = repository && number ? { repo: repository, number: Number(number) } : undefined;
    const identity = { pmId: item.id, title, ...(issueKey ? { issueRepo: issueKey.repo, issueNumber: issueKey.number } : {}) };
    const taggedId = tags.keys().next().value;
    if (tags.size > 1) {
      entries.push({ ...identity, action: "blocked", itemId: taggedId,
        reason: "Multiple project cards claim the same tracker item." });
      continue;
    }
    const linked = taggedId ? byProjectItem.get(taggedId) : issueKey && byIssue.get(`${issueKey.repo}#${issueKey.number}`);
    if (linked?.content.repo && linked.content.number && ownershipStateOf(ownership, item).evidence) {
      assertGithubOwnershipConsistency(item, { id: item.id, repo: linked.content.repo, number: linked.content.number }, ownership);
    }

    const targetOption = statusField ? resolveOptionForStatus(status, options, opts.statusMap, opts.statuses) : undefined;
    if (statusField && !targetOption) statusSkipped.push({ pmId: item.id, title, status });
    if (linked) {
      linkedItems.push(item);
      const needsStatus = targetOption && linked.statusOptionId !== targetOption.id && !meansStatus(linked.statusName, status, opts);
      const entry: PushPlanEntry = {
        ...identity, action: needsStatus ? "set-status" : taggedId ? "noop" : "link-card",
        itemId: linked.id, currentOptionName: linked.statusName,
        ...(targetOption ? { targetOptionName: targetOption.name } : {}),
        ...(needsStatus ? { targetOptionId: targetOption.id } : {}),
        ...(!needsStatus && taggedId ? { reason: targetOption ? "already in sync"
          : statusField ? `pm status "${status}" has no matching board option` : "project has no Status field" } : {}),
      };
      pushStatusObservations.set(entry, { board: { ...linked }, native: nativeProjectStatus(item, opts.statuses) });
      entries.push(entry);
      continue;
    }

    if (!addMissing) {
      entries.push({ ...identity, action: "noop", reason: "not on board (--no-add-missing)" });
      continue;
    }
    if (issueKey && projectItems.some(card => !projectIssueKey(card.content) && card.content.typename !== "DraftIssue")) {
      entries.push({ ...identity, action: "blocked", reason: "GitHub returned an incomplete Projects board inventory for issue attachment." });
      continue;
    }
    const candidate = issueKey ? undefined : draftsByKey.get(projectDraftKey(ref, item));
    if (candidate === null) throw projectLinkConflict("Multiple drafts carry the same tracker provenance.");
    const needsStatus = candidate?.statusOptionId !== targetOption?.id && !meansStatus(candidate?.statusName, status, opts);
    const entry: PushPlanEntry = {
      action: candidate ? "verify-draft" : issueKey ? "add-issue" : "add-draft",
      ...(candidate ? { itemId: candidate.id, reason: "Verify the draft marker against a trusted local attempt before linking." } : {}),
      pmId: item.id,
      title,
      ...(issueKey ? { issueRepo: issueKey.repo, issueNumber: issueKey.number } : {}),
      targetOptionId: needsStatus ? targetOption?.id : undefined,
      targetOptionName: needsStatus ? targetOption?.name : undefined,
    };
    pushStatusObservations.set(entry, { board: candidate ?? {}, native: nativeProjectStatus(item, opts.statuses) });
    entries.push(entry);
  }

  // Check that the selected tags or issue claims resolve one-to-one against
  // the complete peer corpus before returning any linked push entry.
  if (linkedItems.length) indexSelectedByIssue(linkedItems, corpus, projectItems, ref, { ownership, quietOwnership: true });
  return { entries, statusSkipped };
}

// Index project items by their own id for O(1) lookup during sync planning.
function indexProjectItemMap(projectItems: ProjectItem[]): Map<string, ProjectItem> {
  const m = new Map<string, ProjectItem>();
  for (const pi of projectItems) m.set(pi.id, pi);
  return m;
}

/** Collect each distinct tracker claimant for a board or issue key. */
function addProjectClaim(claims: Map<string, Set<PmItemLike>>, key: string, item: PmItemLike): void {
  const owners = claims.get(key) ?? new Set<PmItemLike>();
  owners.add(item);
  claims.set(key, owners);
}

// ---------------------------------------------------------------------------
// Pull plan (project -> pm status)
// ---------------------------------------------------------------------------

/** One status change proposed for a linked pm item: the pm status that the card's
 * Status option maps to replaces the item's current status. Nothing else of the
 * item is pulled from the board. */
export interface PullPlanEntry {
  itemId: string;
  pmId: string;
  title: string;
  fromStatus: string;
  toStatus: string;
}

/**
 * Resolve one-to-one links using project tags and issue ownership together.
 * Include unselected peers in claims, but refuse their local conflicts only
 * when a selected item also claims the card.
 */
function indexSelectedByIssue(
  selected: PmItemLike[], corpus: PmItemLike[], projectItems: ProjectItem[], ref: ProjectRef,
  options: { writeTargets?: Set<string>; ownership?: GithubOwnershipIndex; quietOwnership?: boolean } = {},
): {
  ownership: GithubOwnershipIndex;
  pmByItemId: Map<string, PmItemLike>;
  projectByPmId: Map<string, ProjectItem>;
} {
  const writeTargets = options.writeTargets ?? new Set(projectItems.map(item => item.id));
  const cards = projectItems.filter(card => card.id);
  const nodes = indexProjectItemMap(cards);
  if (nodes.size !== cards.length) throw projectLinkConflict("The board returned a duplicate project card.");
  const wrapped = cards.filter(card => writeTargets.has(card.id) && projectIssueKey(card.content));
  const issues = indexProjectItemsByIssue(wrapped);
  if (issues.size !== wrapped.length) throw projectLinkConflict("Multiple project cards wrap the same GitHub issue.");
  const ownership = options.ownership ?? buildGithubOwnershipIndex(corpus.filter((item): item is PmItemLike => Boolean(item)), projectItems.flatMap(item => item.content.repo ? [item.content.repo] : []));
  const selectedIds = new Set(selected.map(item => item.id));
  const peers = new Map<string, PmItemLike>(ownership.byId);
  for (const item of selected) if (item.id) peers.set(item.id, item);
  const byIssue = new Map<string, Set<PmItemLike>>();
  const byCard = new Map<string, Set<PmItemLike>>();
  const boardCandidates: PmItemLike[] = [];
  const issueCandidates: PmItemLike[] = [];
  for (const item of peers.values()) {
    const state = ownershipStateOf(ownership, item);
    const links = [...indexPmByProjectItem([item], ref).keys()].filter(id => nodes.has(id));
    if (selectedIds.has(item.id)) {
      const claimsIssue = state.claims.some(key => issues.has(key));
      if (claimsIssue) issueCandidates.push(item);
      if (claimsIssue || links.length) boardCandidates.push(item);
    }
    for (const key of state.claims) addProjectClaim(byIssue, key, item);
    for (const id of links) addProjectClaim(byCard, id, item);
  }
  if (!options.quietOwnership) warnGithubOwnershipScope(ownership, boardCandidates);
  for (const item of issueCandidates) githubOwnedIdentityKeys(item, ownership);
  const pmByItemId = new Map<string, PmItemLike>();
  const projectByPmId = new Map<string, ProjectItem>();
  for (const card of nodes.values()) {
    const key = projectIssueKey(card.content);
    const owners = new Set([...(byCard.get(card.id) ?? []), ...(byIssue.get(key ?? "") ?? [])]);
    const target = [...owners].find(item => selectedIds.has(item.id));
    if (!target) continue;
    pmByItemId.set(card.id, target);
    if (!writeTargets.has(card.id)) continue;
    if (owners.size !== 1) throw projectLinkConflict("Multiple tracker items claim the same project card.");
    if (projectByPmId.has(target.id!)) throw projectLinkConflict("Multiple project cards claim the same tracker item.");
    projectByPmId.set(target.id!, card);
  }
  return { ownership, pmByItemId, projectByPmId };
}

/** The board identity and eligible cards used to authorize a local mutation. */
export interface ProjectWriteScope {
  ref: ProjectRef;
  cards: ProjectItem[];
  writeTargets?: Set<string>;
}

/** A Status value captured from a tracker item at planning time. */
export interface NativeProjectStatus {
  value: string;
  updatedAt?: string;
}

/** Record a native Status using the workspace's canonical spelling. */
export function nativeProjectStatus(item: PmItemLike, statuses?: GithubStatusRegistry): NativeProjectStatus {
  return {
    value: canonicalGithubStatus(item.status ?? "open", statuses),
    updatedAt: typeof item.updated_at === "string" ? item.updated_at : undefined,
  };
}

interface ProjectWriteBinding {
  scope: ProjectWriteScope;
  board: BoardStatus;
  owners: readonly string[];
  status?: NativeProjectStatus;
}

const projectWriteBindings = new WeakMap<object, ProjectWriteBinding>();

/** Copy the provider identities so later edits to caller-owned objects cannot change a plan's authority. */
function projectWriteScope(ref: ProjectRef, cards: ProjectItem[], writeTargets?: Set<string>): ProjectWriteScope {
  return { ref: { ...ref }, cards: cards.map(card => ({ ...card, content: { ...card.content } })), writeTargets };
}

/** Retain private mutation authority without adding fields to public plan receipts. */
export function getProjectWriteBinding(entry: object): ProjectWriteBinding | undefined {
  return projectWriteBindings.get(entry);
}

/** Resolve the planned board association again using the writer's current peer corpus. */
export function assertProjectWriteBinding(scope: ProjectWriteScope, cardId: string | undefined, item: PmItemLike, peers: readonly PmItemLike[]): void {
  const { projectByPmId } = indexSelectedByIssue([item], [...peers], scope.cards, scope.ref, { writeTargets: scope.writeTargets });
  if (projectByPmId.get(item.id!)?.id !== cardId) throw projectLinkConflict("The tracker item's project card link changed after planning.");
}

/** Board-to-tracker status changes and board options that require an explicit mapping. */
export interface PullPlan {
  entries: PullPlanEntry[];
  /** project items whose Status option name maps to no known pm status. */
  statusSkipped: Array<{ itemId: string; optionName?: string }>;
}

/** Build the project → pm plan: for each project item linked to a pm item, if the
 * board's Status maps to a pm status that differs from the pm item's current
 * status, propose an update. Only status changes; never touches title/body/tags.
 * Unlinked cards are left to import, and a card whose option maps to no pm status
 * is reported as skipped. */
export function buildProjectPullPlan(
  pmItems: PmItemLike[],
  ref: ProjectRef,
  projectItems: ProjectItem[],
  statusMap?: Map<string, string>,
  statuses?: GithubStatusRegistry,
  corpus: PmItemLike[] = pmItems,
): PullPlan {
  const mapped = new Map(projectItems.map(card => [card.id, mapOptionNameToPmStatus(card.statusName, statusMap, statuses)]));
  const writeTargets = new Set([...mapped].filter(([, status]) => status !== undefined).map(([id]) => id));
  const { ownership, pmByItemId } = indexSelectedByIssue(pmItems, corpus, projectItems, ref, { writeTargets });
  const scope = projectWriteScope(ref, projectItems, writeTargets);
  const entries: PullPlanEntry[] = [];
  const statusSkipped: PullPlan["statusSkipped"] = [];

  for (const pi of projectItems) {
    const pm = pmByItemId.get(pi.id);
    if (!pm?.id) continue; // unlinked project items are handled by import
    const toStatus = mapped.get(pi.id);
    if (!toStatus) {
      if (pi.statusName) statusSkipped.push({ itemId: pi.id, optionName: pi.statusName });
      continue;
    }
    if (pi.content.repo && pi.content.number && ownershipStateOf(ownership, pm).evidence) {
      assertGithubOwnershipConsistency(pm, { id: pm.id, repo: pi.content.repo, number: pi.content.number }, ownership);
    }
    const status = nativeProjectStatus(pm, statuses);
    if (status.value === toStatus || meansStatus(pi.statusName, status.value, { statusMap, statuses })) continue;
    // Finished work cannot be closed once more, whichever column the map names for it. It can still get another finished status.
    const role = githubStatusKind(toStatus, statuses);
    if (githubStatusIsTerminal(status.value, statuses) && githubStatusKind(status.value, statuses) === role && canonicalGithubStatus(role, statuses) === toStatus) continue;
    const entry = { itemId: pi.id, pmId: pm.id, title: pm.title ?? "(untitled)", fromStatus: status.value, toStatus };
    projectWriteBindings.set(entry, { scope, board: { ...pi }, owners: githubOwnedIdentityKeys(pm, ownership), status });
    entries.push(entry);
  }

  return { entries, statusSkipped };
}

// ---------------------------------------------------------------------------
// Import plan (project items -> pm items)
// ---------------------------------------------------------------------------

/** One project item planned to become a pm item or to refresh the one it is linked
 * to. `status` is the value a new item gets; an update writes the status only when
 * `mappedStatus` is present, so an unmapped board option never overwrites the
 * existing pm state. */
export interface ImportPlanEntry {
  action: "create" | "update";
  itemId: string;
  title: string;
  status: string;
  /**
   * The pm status explicitly mapped from the board's Status option, when the
   * option name resolved to a known pm status. Undefined when the board status
   * did NOT map (unknown option / no Status field) — the re-import update path
   * must then SKIP the status refresh (no --status) so a real pm state is never
   * overwritten with a guess (no-data-loss invariant, Greptile 2006f478). The
   * create path still falls back to `status` (issue state or "open").
   */
  mappedStatus?: string;
  body?: string;
  /** Tags to attach (project tag + optional issue tag). */
  tags: string[];
  /** Existing pm item id when action==="update". */
  pmId?: string;
  content: ProjectItemContent;
}

/** Build the plan to import project items as pm items. Idempotent: a project item
 * already linked (by project tag, or by the issue it wraps) UPDATEs the existing
 * pm item; everything else CREATEs. Draft issues import as pm items too. Cards
 * with unrecognized content are skipped, and a new item's status prefers the
 * board's Status over the wrapped issue's own state. */
export function buildProjectImportPlan(
  projectItems: ProjectItem[],
  ref: ProjectRef,
  pmItems: PmItemLike[],
  statusMap?: Map<string, string>,
  statuses?: GithubStatusRegistry,
): ImportPlanEntry[] {
  const candidates = projectItems.filter(item => item.id && item.content.typename !== "Unknown");
  const { ownership, pmByItemId } = indexSelectedByIssue(pmItems, pmItems, candidates, ref);
  const scope = projectWriteScope(ref, candidates);
  const plan: ImportPlanEntry[] = [];

  for (const pi of candidates) {
    const c = pi.content;
    const title = (c.title || "").trim() || `(project item ${pi.id})`;

    // Prefer the board's Status; fall back to the wrapped issue's own state.
    // `mappedStatus` records only an EXPLICIT mapping (undefined when the board
    // status is unknown) so the re-import update path can skip the status write
    // instead of clobbering an existing pm state (no data loss).
    const mappedStatus = mapOptionNameToPmStatus(pi.statusName, statusMap, statuses);
    let status = mappedStatus;
    if (!status) {
      if (c.state === "closed" || c.state === "merged") {
        status = c.stateReason === "not_planned" ? "canceled" : "closed";
      } else {
        status = "open";
      }
    }

    const existing = pmByItemId.get(pi.id);

    if (existing?.id && c.repo && c.number && ownershipStateOf(ownership, existing).evidence) {
      assertGithubOwnershipConsistency(existing, { id: existing.id, repo: c.repo, number: c.number }, ownership);
    }

    // Provenance tags this import adds, MERGED with any tags the existing pm item
    // already carries (labels from a prior `pm github import`, user-added tags).
    // Preserve native atoms in the preview. The writer adds only missing
    // provenance: serializing existing tags as CSV would split literal comma
    // atoms and invent additional tags. Existing-first Set order also keeps
    // this persisted plan representation compatible with previous producers.
    const provenance = [projectItemTag(ref, pi.id)];
    if (c.repo && typeof c.number === "number") {
      provenance.push(issueProvenanceTag(c.repo, c.number));
    }
    const tags = [...new Set([...(existing?.tags ?? []), ...provenance])];

    const entry: ImportPlanEntry = {
      action: existing?.id ? "update" : "create",
      itemId: pi.id,
      title,
      status: canonicalGithubStatus(status, statuses),
      mappedStatus,
      body: c.typename === "DraftIssue" ? c.body?.replace(PROJECT_DRAFT_MARKER, "") : c.body,
      tags,
      pmId: existing?.id,
      content: c,
    };
    projectWriteBindings.set(entry, {
      scope,
      board: { ...pi },
      owners: existing ? githubOwnedIdentityKeys(existing, ownership) : [],
      status: existing ? nativeProjectStatus(existing, statuses) : undefined,
    });
    plan.push(entry);
  }
  return plan;
}
