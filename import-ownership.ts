import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
/** Positive ownership checks at planning and the SDK's locked mutation boundary. */
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import type { BeforeMutationHookContext, OnWriteHook } from "@unbrained/pm-cli/sdk/authoring";
import {
  PmClient, acquireLockLease, listAllComplete, certifyCompleteListResult, locateItem, readLocatedItem, hashDocument, EXIT_CODE, PmCliError, getActiveExtensionRegistrations, runWithActiveExtensions, setActiveExtensionHooks,
  setActiveExtensionRegistrations, runActiveBeforeMutationHooks, runActiveOnReadHooks,
  runActiveOnWriteHooks, runActiveOnIndexHooks, writeStderr,
} from "@unbrained/pm-cli/sdk";
import { normalizeGithubClaim, normalizeGithubRepository, parseGithubIssueUrl } from "./github-url.ts";
import { importIdentityKeys, parseLegacyGithubDescription, legacyGithubLinkIdentities, explicitGithubIdentities, importerCreatedItem, GithubIdentityConflictError } from "./import-fidelity.ts";
import { readGithubWorkspace } from "./workspace.ts";
import { syncGithubImportPlanDirectory } from "./durable-state.ts";
import { listUnfinishedGithubImports, type PmItem } from "./index.ts";

const OWNER_REMEDY = "Restore the intended GitHub provenance only if this item belongs to that issue; otherwise use a different configured ID prefix or tracker. Keep the existing item and history. Reference tags do not grant ownership.";

/** Refuse an occupied target instead of treating an external-key ID as permission. */
export class GithubImportOwnershipError extends PmCliError {
  /** Stable category for automation and live collision refusals. */
  readonly code = "github_import_owner_conflict";
  /** Treat an occupied target as a resolvable usage conflict. */
  readonly exitCode = 2;
  /** Existing item whose destination cannot be reused. */
  readonly itemId: string;
  /** Normalized source identity requested by this operation. */
  readonly expected: string;
  /** Authoritative identities currently attached to the target. */
  readonly owners: readonly string[];
  /**
   * Metadata of the item the guard refused, when the refusal read one. Kept
   * non-enumerable so serialized diagnostics never quote item content; only
   * in-process repair decisions may inspect it.
   */
  declare readonly refusedItem?: PmItem;
  /** Explicit recovery instruction; never silently reassign a colliding ID. */
  readonly remedy = OWNER_REMEDY;
  /** Name the requested identity and every current owner without quoting item content. */
  constructor(itemId: string, expected: string, owners: readonly string[], refusedItem?: PmItem) {
    super(`GitHub import target ${itemId} is reserved for ${expected}, but its current owner is ${owners.join(" versus ") || "curated/unowned"}. ${owners.some(owner => owner.includes("claimed by")) ? "multiple existing owners; import plan is not idempotent. " : ""}${OWNER_REMEDY}`, 2, { code: "github_import_owner_conflict", required: OWNER_REMEDY });
    this.itemId = itemId; this.expected = expected; this.owners = owners;
    if (refusedItem !== undefined) Object.defineProperty(this, "refusedItem", { value: refusedItem });
  }
}

/** One planned target; an explicit first-link decision may establish its initial provenance. */
export interface GithubOwnedTarget {
  id: string;
  repo: string;
  number: number;
  allowCreate?: boolean;
  /** Full content updates require durable creation provenance, even on replay. */
  mirrorContent?: boolean;
  /** A source update may fill a missing completion but must preserve local completion. */
  preserveContent?: boolean;
  /** Minimum-SDK revision fencing is evaluated inside the native item lock. */
  expectedHash?: string;
  initialLink?: (item: PmItem) => boolean;
  /** Dependency endpoints must retain their unique ownership inside the source lock. */
  related?: readonly GithubOwnedTarget[];
  /** Validate non-owning relationship endpoints against the locked native corpus. */
  verifyPeers?: (peers: GithubOwnershipIndex, before?: PmItem, after?: PmItem) => void;
}

/** Use the same repository hash for import destinations and legacy identity verification. */
export function githubRepositoryHash(repo: string): string {
  return createHash("sha256").update(repo.toLowerCase()).digest("hex").slice(0, 12);
}

/** Reverse only a proven importer ID. Tags provide repository candidates, never claims or issue numbers. */
export function githubImporterIdentity(item: PmItem, repositories: readonly string[] = []): string | undefined {
  const id = typeof item.id === "string" && /(?:^|-)github-([a-f0-9]{12})-([1-9]\d*)$/.exec(item.id);
  if (!id || !Number.isSafeInteger(Number(id[2])) || !importerCreatedItem(item, "", Number(id[2]))) return undefined;
  const candidates = new Set(repositories.map(repo => repo.toLowerCase()));
  const repo = normalizeGithubRepository(item.github_repo); if (repo) candidates.add(repo);
  for (const target of [...explicitGithubIdentities(item), ...legacyGithubLinkIdentities(item)]) candidates.add(target.repo);
  const external = normalizeGithubClaim(item.external_ref); if (external) candidates.add(external.split("#")[0]!);
  const generated = typeof item.description === "string" && /^GH (?:issue|PR) #[1-9]\d*: (https?:\/\/\S+)(?: ·|$)/i.exec(item.description);
  const source = generated && parseGithubIssueUrl(generated[1]); if (source) candidates.add(source.repo);
  for (const tag of item.tags ?? []) {
    const candidate = /^gh:([^/\s]+\/[^#\s]+)#/i.exec(tag)?.[1];
    if (candidate) candidates.add(candidate.toLowerCase());
  }
  for (const candidate of candidates) if (githubRepositoryHash(candidate) === id[1]) return `${candidate}#${id[2]}`;
  return undefined;
}

/** One parsed corpus snapshot, shared by every selected target in a batch. */
export interface GithubOwnershipIndex {
  items: readonly PmItem[];
  repositories: string[];
  states: WeakMap<PmItem, ReturnType<typeof githubOwnershipClaims>>;
  byId: Map<string, PmItem>;
  claimants: Map<string, Map<string, string[]>>;
  urlReferences: Map<string, string>;
}

/** Optional deterministic work counters; production callers need no observer. */
export interface GithubOwnershipWork { corpusReads?: number; claimParses?: number }

const ownershipWork = new AsyncLocalStorage<GithubOwnershipWork>();
// Nested fidelity writes inside one SDK transaction inherit its already installed guard.
// Each store carries a mutable `active` flag that is cleared when its scope ends. AsyncLocalStorage also
// propagates the store into detached work that outlives the scope, and that work must not reuse a released
// lease or the closed owner hooks.
const ownershipScope = new AsyncLocalStorage<{ root: string; targets: readonly GithubOwnedTarget[]; active: boolean }>();

/** Count actual claim parses and corpus reads without substituting SDK persistence. */
export function withGithubOwnershipWork<T>(work: GithubOwnershipWork, run: () => T): T {
  return ownershipWork.run(work, run);
}

/** Certify the complete native corpus before any owner index can authorize a write. */
async function readGithubOwnerItems(pmRoot: string): Promise<PmItem[]> {
  const listed = await listAllComplete({ includeBody: true }, { pmRoot, noExtensions: true });
  certifyCompleteListResult(listed);
  return listed.items;
}

/** Read one complete native metadata snapshot for a batch or a fresh write check. */
export async function readGithubOwnershipSnapshot(pmRoot: string, repositories: readonly string[] = []): Promise<GithubOwnershipIndex> {
  const { pmRoot: root } = await readGithubWorkspace(pmRoot);
  const work = ownershipWork.getStore(); if (work) work.corpusReads = (work.corpusReads ?? 0) + 1;
  return buildGithubOwnershipIndex(await readGithubOwnerItems(root), repositories);
}

/** A plain URL can serve as a citation beside a verified mirror of the same source. */
function bareGithubUrlKey(item: PmItem): string | undefined {
  if (importerCreatedItem(item, "", 0) || item.github_link_only !== undefined ||
      item.github_repo !== undefined || item.github_number !== undefined ||
      normalizeGithubClaim(item.external_ref) || parseLegacyGithubDescription(item)) return undefined;
  const [url, extra] = explicitGithubIdentities(item);
  return url?.field === "github_url" && !extra ? `${url.kind}:${url.key}` : undefined;
}

/** Parse each item once and index peer claims in linear snapshot work. */
export function buildGithubOwnershipIndex(items: readonly PmItem[], repositories: readonly string[] = []): GithubOwnershipIndex {
  const index: GithubOwnershipIndex = { items, repositories: [...repositories], states: new WeakMap(), byId: new Map(), claimants: new Map(), urlReferences: new Map() };
  const mirrors = new Map<string, string | null>();
  for (const item of items) {
    const state = githubOwnershipClaims(item, false, false, repositories);
    index.states.set(item, state);
    const identity = state.owners[0];
    if (identity && state.claims.length === 1 && importerCreatedItem(item, "", 0) && item.github_link_only !== true) {
      const kind = state.kinds[0] ?? "issues";
      mirrors.set(identity, mirrors.has(identity) || state.kinds.length > 1 ? null : kind);
    }
  }
  for (const item of items) {
    const urlKey = bareGithubUrlKey(item);
    if (item.id && urlKey) {
      const [kind, identity] = urlKey.split(":");
      if (mirrors.get(identity!) === kind) {
        index.urlReferences.set(item.id, urlKey);
        index.states.set(item, citationOwnershipState());
      }
    }
    const state = ownershipStateOf(index, item);
    if (item.id) index.byId.set(item.id, item);
    for (const key of state.claims) {
      const peers = index.claimants.get(key) ?? new Map<string, string[]>();
      if (item.id) peers.set(item.id, state.claims);
      index.claimants.set(key, peers);
    }
  }
  return index;
}

/** Preserve array-based callers while letting batch paths share one already parsed index. */
function ownershipIndex(peers: readonly PmItem[] | GithubOwnershipIndex, repositories: readonly string[] = []): GithubOwnershipIndex {
  return Array.isArray(peers) ? buildGithubOwnershipIndex(peers, repositories) : peers as GithubOwnershipIndex;
}

/** Diagnose malformed native numbers and conflicts outside the operation without selecting those items. */
export function warnGithubOwnershipScope(index: GithubOwnershipIndex, selected: readonly PmItem[]): void {
  const scope = new Set(selected.map(item => item.id));
  for (const item of index.items) {
    const declaration = parseLegacyGithubDescription(item);
    const source = declaration?.target;
    const external = typeof item.external_ref === "string" ? /^gh:[^/\s]+\/[^#\s]+#(\d+)$/i.exec(item.external_ref) : null;
    const suffix = typeof item.id === "string" ? /(?:^|-)github-[a-f0-9]{12}-(\d+)$/.exec(item.id) : null;
    if (declaration?.invalidNumber || suffix && (!Number.isSafeInteger(Number(suffix[1])) || Number(suffix[1]) < 1) || external && (!Number.isSafeInteger(Number(external[1])) || Number(external[1]) < 1)) {
      console.error(JSON.stringify({ code: "invalid_github_identity_number", item: item.id, declared: declaration?.declared, url: source ? source.key : undefined, suffix: suffix?.[1], external_number: external?.[1], remedy: "Make every declared issue number a matching positive safe integer; invalid declarations do not establish ownership." }));
    }
    const state = ownershipStateOf(index, item);
    if (!scope.has(item.id) && state.claims.length > 1) console.error(JSON.stringify({ code: "out_of_scope_github_owner_conflict", items: [item.id], claims: state.claims }));
  }
  for (const [key, claimants] of index.claimants) {
    const ids = [...claimants.keys()].sort();
    if (ids.length > 1 && ids.every(id => !scope.has(id))) console.error(JSON.stringify({ code: "out_of_scope_github_owner_conflict", items: ids, identity: key }));
  }
}

/** Give an indexed citation the same claim-free state as other local references. */
function citationOwnershipState(): ReturnType<typeof githubOwnershipClaims> {
  return { owners: [], claims: [], evidence: false, kinds: [], direct: false };
}

/**
 * Read an item's ownership state from the index, deriving it for a separately allocated copy.
 * The states map is keyed by object identity, so a caller that passes a copy of a corpus record would otherwise read
 * it as unowned and skip every guard that depends on its claims.
 */
export function ownershipStateOf(index: Pick<GithubOwnershipIndex, "states" | "repositories" | "urlReferences">, item: PmItem): ReturnType<typeof githubOwnershipClaims> {
  const cached = index.states.get(item);
  if (cached) return cached;
  const state = githubOwnershipClaims(item, false, false, index.repositories);
  const reference = item.id && index.urlReferences.get(item.id);
  return reference && bareGithubUrlKey(item) === reference
    ? citationOwnershipState()
    : state;
}
/** Every asserted identity constrains a provenance-bearing item; references alone do not create an owner. */
export function githubOwnershipClaims(item: PmItem, provisional = false, _allowReferenceTags = false, repositories: readonly string[] = []): { owners: string[]; claims: string[]; evidence: boolean; kinds: string[]; direct: boolean } {
  const work = ownershipWork.getStore(); if (work) work.claimParses = (work.claimParses ?? 0) + 1;
  const direct = importIdentityKeys(item, { allowConflicts: true });
  const external = normalizeGithubClaim(item.external_ref);
  const imported = githubImporterIdentity(item, repositories);
  // Explicit/link-only ownership and verified imports retain precedence over copied description markers.
  const hasDirect = direct.length > 0 || Boolean(external) || Boolean(imported);
  const legacy = legacyGithubLinkIdentities(item).filter(target => !target.declaration || item.github_link_only === true || !hasDirect);
  const owners = new Set([...direct, ...legacy.map(target => target.key)]);
  const kinds = new Set<string>([...explicitGithubIdentities(item), ...legacy].map(target => target.kind!));
  const externalTarget = parseGithubIssueUrl(item.external_ref);
  if (externalTarget && !externalTarget.api) kinds.add(externalTarget.kind!);
  if (external) owners.add(external);
  if (imported) {
    owners.add(imported);
    const generated = typeof item.description === "string" && /^GH (?:issue|PR) #[1-9]\d*: (https?:\/\/\S+)(?: ·|$)/i.exec(item.description);
    const source = generated && parseGithubIssueUrl(generated[1]);
    if (source && !source.api && source.key === imported) kinds.add(source.kind!);
  }
  const repository = normalizeGithubRepository(item.github_repo);
  const number = Number.isSafeInteger(item.github_number) && Number(item.github_number) > 0 ? Number(item.github_number) : undefined;
  const evidence = provisional || owners.size > 0;
  const claims = new Set(owners);
  if (evidence) {
    const keys = [...claims];
    for (const key of keys) {
      const [repo, n] = key.split("#");
      if (repository) claims.add(`${repository}#${n}`);
      if (number !== undefined) claims.add(`${repo}#${number}`);
    }
  }
  return { owners: [...owners].sort(), claims: [...claims].sort(), evidence, kinds: [...kinds].sort(), direct: direct.length > 0 || Boolean(external) || Boolean(imported) };
}

/** Refuse contradictory claims and competing owners from the same current metadata snapshot. */
export function assertGithubOwnershipConsistency(item: PmItem, target?: GithubOwnedTarget, peers: readonly PmItem[] | GithubOwnershipIndex = [], _allowReferenceTags = false): string[] {
  const index = ownershipIndex(peers, target ? [target.repo] : []);
  const state = ownershipStateOf(index, item);
  const expected = target ? `${target.repo.toLowerCase()}#${target.number}` : state.owners[0] ?? state.claims[0] ?? "one consistent GitHub issue";
  if (state.claims.length > 1 || state.evidence && state.claims.some(key => key !== expected)) {
    throw new GithubImportOwnershipError(item.id ?? target?.id ?? "<unknown>", expected, state.claims);
  }
  const competitors = [...(index.claimants.get(expected) ?? [])].flatMap(([id, claims]) => id !== item.id ? claims.map(key => `${key} claimed by ${id}`) : []);
  if (competitors.length) throw new GithubImportOwnershipError(item.id ?? target?.id ?? "<unknown>", expected, [expected, ...competitors]);
  return state.owners;
}

/** Select targets only after checking every claim and every peer; repository scoping never hides a contradiction. */
export function githubOwnedIdentityKeys(item: PmItem, peers: readonly PmItem[] | GithubOwnershipIndex = [], repo?: string, _allowReferenceTags = false): string[] {
  const index = ownershipIndex(peers, repo ? [repo] : []);
  const state = ownershipStateOf(index, item);
  if (repo && !state.claims.some(key => key.slice(0, key.lastIndexOf("#")) === repo.toLowerCase())) return [];
  return assertGithubOwnershipConsistency(item, undefined, index);
}

/** Require one matching owner, consistent claims and unique current authority before every write. */
export function assertGithubImportOwner(item: PmItem, target: GithubOwnedTarget, peers: readonly PmItem[] | GithubOwnershipIndex = []): void {
  const expected = `${target.repo.toLowerCase()}#${target.number}`;
  const owners = assertGithubOwnershipConsistency(item, target, peers);
  if (target.mirrorContent && !importerCreatedItem(item, target.repo, target.number)) {
    throw new GithubImportOwnershipError(target.id, expected, [...owners, "curated/unowned for content mirroring; importer creation provenance missing"], item);
  }
  if (owners.length === 1 && owners[0] === expected) return;
  if (owners.length === 0 && target.initialLink?.(item)) return;
  throw new GithubImportOwnershipError(target.id, expected, owners);
}

/** Read ownership and the revision used to fence a following native write from the same snapshot. */
export async function readGithubImportOwner(pmRoot: string, target: GithubOwnedTarget, snapshot?: GithubOwnershipIndex): Promise<string | undefined> {
  const { pmRoot: root, settings, types } = await readGithubWorkspace(pmRoot);
  const peers = snapshot ?? buildGithubOwnershipIndex(await readGithubOwnerItems(root), [target.repo]);
  const located = await locateItem(root, target.id, settings.id_prefix, settings.item_format, types.type_to_folder);
  if (!located) {
    if (!target.allowCreate) throw new PmCliError(`Item ${target.id} not found. GitHub import requires its intended item and history; restore them before retrying.`, EXIT_CODE.NOT_FOUND, { code: "item_not_found" });
    assertGithubOwnershipConsistency({ id: target.id }, target, peers);
    return undefined;
  }
  const { document } = await readLocatedItem(located, { schema: settings.schema });
  assertGithubImportOwner({ ...document.metadata, body: document.body }, target,
    peers);
  return hashDocument(document);
}

const ownershipLeaseScope = new AsyncLocalStorage<ReadonlyMap<string, { active: boolean }>>();

/** Serialize the tracker ownership namespace before SDK workspace/item locks; nested writes reuse the lease while it is held. */
export async function withGithubOwnershipLock<T>(pmRoot: string, run: (root: string) => Promise<T>): Promise<T> {
  const { pmRoot: root, settings } = await readGithubWorkspace(pmRoot);
  const active = ownershipLeaseScope.getStore();
  if (active?.get(root)?.active) return run(root);
  const lease = await acquireLockLease(root, "github-ownership", settings.locks.ttl_seconds, "pm-github:ownership", false, false, settings.locks.wait_ms);
  const held = { active: true };
  const scope = new Map([...(active ?? [])].filter(([, marker]) => marker.active));
  scope.set(root, held);
  try { return await lease.fence(() => ownershipLeaseScope.run(scope, () => run(root))); }
  finally { held.active = false; await lease.release(); }
}

/** Confirm that the native cleanup already preserves every visible plan in this namespace. */
async function allVisiblePlansHavePendingJournals(root: string): Promise<boolean> {
  const names = await readdir(join(root, "transactions", "pm-github")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const journals = await listUnfinishedGithubImports(root);
  const pending = new Set(journals.map(journal => `${journal.transactionId}.json`));
  return names.filter(name => name.endsWith(".json")).every(name => pending.has(name));
}

/** Coordinate ownership changes and preserve retained plans when the SDK write has not started. */
export async function withGithubImportOwners<T>(pmRoot: string, targets: readonly GithubOwnedTarget[], run: () => Promise<T>, work?: GithubOwnershipWork): Promise<T> {
  let tracker = pmRoot;
  let enteredWrite = false;
  let syncingPlan = false;
  try {
    return await withGithubOwnershipLock(pmRoot, async root => {
      tracker = root;
      // A peer may have linked a complete plan without flushing its directory.
      // Finish that persistence before any guarded SDK journal can start.
      syncingPlan = true;
      await syncGithubImportPlanDirectory(root);
      syncingPlan = false;
      return withGithubImportOwnersUnderLease(root, targets, () => {
        enteredWrite = true;
        return run();
      }, work);
    });
  } catch (error: unknown) {
    // Definitive ownership refusals and errors from the SDK write keep their
    // existing compensation and reporting contract.
    if (enteredWrite || error instanceof GithubImportOwnershipError || error instanceof GithubIdentityConflictError) throw error;
    if (await allVisiblePlansHavePendingJournals(tracker).catch(() => false)) throw error;
    const boundary = syncingPlan ? "could not sync the plan directory" : "could not start the guarded tracker write";
    const message = `GitHub import ${boundary}. Keep the original plan and retry when this step can succeed.`;
    writeStderr(`${message}\n`);
    // This refusal is the transaction adapter's preserve-plan outcome. The
    // separate diagnostic above distinguishes a transient pre-write failure.
    throw new PmCliError(message, EXIT_CODE.CONFLICT, { code: "transaction_plan_mismatch" });
  }
}

/** Infer the mutation callback from the public SDK so the declared minimum remains supported. */
type GithubOwnershipMutationHook = NonNullable<NonNullable<Parameters<typeof setActiveExtensionHooks>[0]>["beforeMutation"]>[number]["run"];

/** Preserve a guard's thrown detail across the SDK boundary, which only forwards native CLI errors. @internal */
export class GithubMutationGuardError extends PmCliError {
  /** Keep the name and operation while exposing the guard's actual failure. */
  constructor(name: string, operation: string, error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    super(`Extension mutation guard ${name} failed before ${operation}: ${detail}`, EXIT_CODE.CONFLICT,
      { code: "extension_mutation_guard_failed", reason: `project:${name}` });
  }
}

/** Forward the native guard decision and preserve errors the SDK would otherwise replace. @internal */
export function preserveGithubMutationGuardFailure(name: string, run: GithubOwnershipMutationHook): GithubOwnershipMutationHook {
  return async context => {
    try { return await run(context); }
    catch (error: unknown) {
      if (error instanceof PmCliError) throw error;
      throw new GithubMutationGuardError(name, context.operation, error);
    }
  };
}

/** Emit the host's structured hook warnings through its diagnostic stream. */
async function forwardGithubHookWarnings(result: Promise<string[]>): Promise<void> {
  for (const warning of await result) writeStderr(`Warning: ${warning}\n`);
}

/** Preserve ambient delegates and registrations while installing one native ownership check. */
async function withGithubOwnershipHooks<T>(pmRoot: string, name: string, delegateName: string,
  check: GithubOwnershipMutationHook, run: () => Promise<T>, committed?: OnWriteHook,
): Promise<T> {
  const prior = AsyncResource.bind(runActiveBeforeMutationHooks);
  const onRead = AsyncResource.bind(runActiveOnReadHooks), onWrite = AsyncResource.bind(runActiveOnWriteHooks), onIndex = AsyncResource.bind(runActiveOnIndexHooks);
  const registrations = getActiveExtensionRegistrations();
  return runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionRegistrations(registrations);
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [],
      onRead: [{ layer: "project", name: delegateName, run: context => forwardGithubHookWarnings(onRead(context)) }],
      onWrite: [{ layer: "project", name: delegateName, run: async context => {
        try { await committed?.(context); }
        finally { await forwardGithubHookWarnings(onWrite(context)); }
      } }],
      onIndex: [{ layer: "project", name: delegateName, run: context => forwardGithubHookWarnings(onIndex(context)) }],
      beforeMutation: [{ layer: "project", name, run: preserveGithubMutationGuardFailure(name, async context => {
        // The current SDK derives the actor from the history author and the
        // caller's identity scope. The original scope is bound above.
        const actor = "actor" in context ? context.actor as { author: string } : undefined;
        const input = { ...context, author: actor?.author ?? "unknown" };
        await prior(input);
        return check(context);
      }) }],
    });
    return run();
  });
}

/** Preserve ambient hooks while adding positive ownership checks inside every target item lock. */
async function withGithubImportOwnersUnderLease<T>(pmRoot: string, targets: readonly GithubOwnedTarget[], run: () => Promise<T>, work?: GithubOwnershipWork): Promise<T> {
  const active = ownershipScope.getStore();
  if (active?.active && active.root === pmRoot && targets.every(target => active.targets.some(outer => outer.id === target.id &&
    outer.repo.toLowerCase() === target.repo.toLowerCase() && outer.number === target.number &&
    (!target.mirrorContent || outer.mirrorContent) && (!target.preserveContent || outer.preserveContent) && (!target.expectedHash || target.expectedHash === outer.expectedHash) && !target.related?.length && !target.verifyPeers))) return run();
  const { pmRoot: root } = await readGithubWorkspace(pmRoot);
  const corpus = await readGithubOwnerItems(root);
  const observed = ownershipWork.getStore(); if (observed && observed !== work) observed.corpusReads = (observed.corpusReads ?? 0) + 1;
  if (work) work.corpusReads = (work.corpusReads ?? 0) + 1;
  const snapshot = buildGithubOwnershipIndex(corpus, targets.map(target => target.repo));
  // Fail the whole selected batch before even creating an SDK journal.
  for (const target of targets) await readGithubImportOwner(pmRoot, target, snapshot);
  const byId = new Map(targets.map(target => [target.id, target]));
  const scope = { root, targets, active: true };
  return withGithubOwnershipHooks(pmRoot, "github-import-owner", "github-owner-delegate", async context => {
    const id = (context.before ?? context.after)?.metadata.id;
    const target = id && byId.get(id);
    if (target) {
      try {
        if (target.expectedHash && context.before && hashDocument(context.before) !== target.expectedHash) {
          return { allow: false, code: "item_revision_conflict", message: `GitHub import target ${target.id} changed after its ownership read (expected revision ${target.expectedHash}, current ${hashDocument(context.before)}).`, remediation: "Read the current item and retry against its intended ownership and revision." };
        }
        // Exact finalize rows are planned before the transaction starts. Check
        // their effective lifecycle against the live document under its lock.
        const before = context.before?.metadata, after = context.after?.metadata;
        if (context.operation === "import" && after && (
          (after.closed_at && Date.parse(after.closed_at) < Date.parse(after.created_at)) ||
          (target.preserveContent && before?.completed_at && before.completed_at !== after.completed_at)
        )) {
          return { allow: false, code: "item_revision_conflict", message: `Source lifecycle for ${target.id} conflicts with its current native dates.`,
            remediation: "Read the current ownership and lifecycle, then retry with a fresh GitHub import plan." };
        }
        if (context.after && context.after.metadata.id !== target.id) throw new GithubImportOwnershipError(target.id, `${target.repo.toLowerCase()}#${target.number}`, ["mutation changed or removed the target id"]);
        const peers = await readGithubOwnerItems(root).then(items => {
          if (work) work.corpusReads = (work.corpusReads ?? 0) + 1;
          if (observed && observed !== work) observed.corpusReads = (observed.corpusReads ?? 0) + 1;
          return buildGithubOwnershipIndex(items, targets.map(target => target.repo));
        });
        target.verifyPeers?.(peers, context.before ? { ...context.before.metadata, body: context.before.body } : undefined, after);
        for (const related of target.related ?? []) {
          const item = peers.byId.get(related.id);
          if (!item) throw new GithubImportOwnershipError(related.id, `${related.repo.toLowerCase()}#${related.number}`, ["missing dependency endpoint"]);
          assertGithubImportOwner(item, related, peers);
        }
        for (const document of [context.before, context.after]) if (document) {
          assertGithubImportOwner({ ...document.metadata, body: document.body }, target, peers);
        }
      } catch (error: unknown) {
        if (!(error instanceof GithubImportOwnershipError)) throw error;
        return { allow: false, code: error.code, message: error.message, remediation: error.remedy };
      }
    }
  }, () => ownershipScope.run(scope, async () => { try { return await run(); } finally { scope.active = false; } }));
}

/** Run plain owned writes through native SDK locks, revisions and the same ownership hook as replay. */
export async function mutateGithubOwnedItem(pmRoot: string, target: GithubOwnedTarget, action: "create" | "update" | "close", options: Record<string, unknown>, expectedHash?: string): Promise<unknown> {
  const hash = expectedHash ?? await readGithubImportOwner(pmRoot, target);
  return withGithubImportOwners(pmRoot, [{ ...target, expectedHash: hash }], async () => {
    const client = PmClient.forActiveExtensionHost({ pmRoot, noExtensions: true });
    return client.run(action, action === "create"
      ? { options: { ...options, id: target.id } } : { id: target.id, options });
  });
}


type GithubBoardDocumentCheck = (item: PmItem, peers: readonly PmItem[], persisted: boolean) => void;

/** Preserve the native write outcome when releasing its related resources fails. @internal */
export async function reportGithubBoardCleanup(cleanup: () => Promise<unknown>): Promise<void> {
  try { await cleanup(); }
  catch (error: unknown) { console.error(`  Projects cleanup failed: ${String(error)}`); }
}

/** Match ownership taken from the plan to the current native board target. @internal */
export function assertGithubBoardOwners(item: PmItem, expected: readonly string[], peers: GithubOwnershipIndex): void {
  const keys = assertGithubOwnershipConsistency(item, undefined, peers);
  if (JSON.stringify(keys) !== JSON.stringify(expected)) {
    throw new GithubImportOwnershipError(item.id!, expected.join(" versus ") || "original unowned project item", keys);
  }
}

/** Judge native writes initiated by the operation and observe commits before calling ambient hooks. */
export interface GithubBoardMutationEffects {
  related(context: BeforeMutationHookContext): Promise<{
    owners: readonly string[];
    check: GithubBoardDocumentCheck;
    peers: Awaited<ReturnType<BeforeMutationHookContext["sdk"]["list"]>>;
  } | undefined>;
  committed: OnWriteHook;
  release(): Promise<void>;
}

/** Guard a board write against the current native document and peer corpus under each item lock. */
export async function withGithubItemConsistency<T>(
  pmRoot: string, id: string | undefined, expected: readonly string[], run: () => Promise<T>,
  check?: GithubBoardDocumentCheck, effects?: GithubBoardMutationEffects,
): Promise<T> {
  return withGithubOwnershipLock(pmRoot, async () => {
    try {
      return await withGithubOwnershipHooks(pmRoot, "github-board-owner", "github-board-owner-delegate", async context => {
        const direct = id === undefined ? context.operation === "create" : (context.before ?? context.after)?.metadata.id === id;
        const target = direct ? { owners: expected, check, peers: await context.sdk.list() } : await effects?.related(context);
        if (!target) return;
        const peers = buildGithubOwnershipIndex(target.peers, target.owners.map(key => key.split("#")[0]!));
        for (const document of [context.before, context.after]) if (document) {
          const item = { ...document.metadata, body: document.body };
          assertGithubBoardOwners(item, target.owners, peers);
          target.check?.(item, peers.items, document === context.before);
        }
      }, run, effects?.committed);
    } finally {
      if (effects) await reportGithubBoardCleanup(() => effects.release());
    }
  });
}
