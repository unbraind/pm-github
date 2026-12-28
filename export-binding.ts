/** Durable, repository-scoped issue identities for outbound REST export. */
import { createPmCliExpectedError } from "@unbrained/pm-cli/sdk";
import { createHash, randomUUID } from "node:crypto";
import fs, { lstatSync, readFileSync, statSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { reserveGithubState, syncGithubStatePath, writeGithubStateAtomic } from "./durable-state.ts";
import { ownValue } from "./own-record.ts";
import { githubHttpRefusal, isGithubHttpRefusal } from "./github-http-error.ts";

/** Repository slug accepted by GitHub REST exports and reference lookups. */
export const GITHUB_REPO_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

/** Validate a repository before using it as a REST target or a binding key. */
export function validExportRepository(repo: unknown): repo is string {
  return typeof repo === "string" && GITHUB_REPO_SHAPE.test(repo) && ![".", ".."].includes(repo.split("/")[1]!);
}

/** A null issue number reserves the item until delivery is reconciled. */
export type ExportBinding = { repo: string; id: string; number: number | null };
/** Per-item evidence shared by programmatic, JSON and TOON export receipts. */
export type CreateReceipt = { id: string; outcome: "created" | "already_bound" | "ambiguous" | "binding_failed"; number?: number; url?: string; cleanupError?: string; closeError?: string };

/** Hash both identifiers so even legacy native IDs cannot affect the path. */
export function exportBindingFile(root: string, repo: string, id: string): string {
  const key = createHash("sha256").update(JSON.stringify([repo.toLowerCase(), id])).digest("hex");
  return join(root, "github-exports", key + ".json");
}

/** Read an atomic record. A missing or malformed number must never authorize a second POST. */
export function readExportBinding(root: string, repo: string, id: string): ExportBinding | undefined {
  const file = exportBindingFile(root, repo, id);
  const directory = dirname(file);
  let bytes: string;
  try { bytes = readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && lstatSync(file, { throwIfNoEntry: false }) === undefined &&
        (lstatSync(directory, { throwIfNoEntry: false }) === undefined || statSync(directory, { throwIfNoEntry: false }) !== undefined)) return undefined;
    throw new Error("Could not read the GitHub export binding for " + id + ".");
  }
  const value = JSON.parse(bytes) as ExportBinding | null;
  if (value?.repo !== repo.toLowerCase() || value.id !== id || !(value.number === null || validNumber(value.number))) {
    throw new Error("Invalid GitHub export binding for " + id + ". Restore the verified export record before retrying.");
  }
  return value;
}

/** Scan one repository's confirmed bindings once per import snapshot; a pending reservation never links. */
export function readExportBindings(root: string, repo: string): Array<ExportBinding & { number: number }> {
  const directory = join(root, "github-exports");
  let files: string[];
  try { files = fs.readdirSync(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && lstatSync(directory, { throwIfNoEntry: false }) === undefined) return [];
    throw new Error("Could not read the GitHub export bindings for " + repo + ".");
  }
  const lc = repo.toLowerCase();
  const result: Array<ExportBinding & { number: number }> = [];
  for (const file of files.sort()) {
    if (!file.endsWith(".json")) continue;
    const record = join(directory, file);
    let bytes: string;
    try { bytes = readFileSync(record, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && lstatSync(record, { throwIfNoEntry: false }) === undefined) continue;
      throw new Error("Could not read the GitHub export binding record " + file + ".");
    }
    const value = JSON.parse(bytes) as Partial<ExportBinding> | null;
    const { repo: storedRepo, id, number } = value ?? {};
    if (!validExportRepository(storedRepo) || storedRepo !== storedRepo.toLowerCase() ||
        typeof id !== "string" || !id || id.includes("/") || id.includes("\\") || id.includes("\0") ||
        !(number === null || validNumber(number)) || file !== basename(exportBindingFile(root, storedRepo, id))) {
      throw new Error("Invalid GitHub export binding record " + file + ". Restore the verified export record before retrying.");
    }
    // Only a confirmed number links: a pending reservation requires reconciliation first.
    if (storedRepo === lc && number !== null) result.push({ repo: lc, id, number });
  }
  return result;
}

/** GitHub issue numbers must survive JSON round trips without loss. */
function validNumber(number: unknown): number is number {
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0;
}

/** Throw for an error status, because a supplied fetch transport resolves with it instead of rejecting. */
export function refuseGithubFailure(response: unknown, method: "POST" | "PATCH", path: string): void {
  if (response && typeof response === "object" && "status" in response && typeof response.status === "number" &&
      (response.status < 200 || response.status >= 300)) {
    throw githubHttpRefusal(response.status, method, path, undefined);
  }
}

/** Recover an issue number from either the REST adapter or a supplied fetch transport. */
export async function createdIssueNumber(response: unknown, repo: string): Promise<number> {
  refuseGithubFailure(response, "POST", `/repos/${repo}/issues`);
  const body: unknown = response instanceof Response ? await response.json()
    : response && typeof response === "object" && "body" in response && typeof response.body === "string" ? JSON.parse(response.body) : response;
  const number = body && typeof body === "object" ? ownValue(body as Record<string, unknown>, "number") : undefined;
  if (!validNumber(number)) throw new Error("Missing GitHub issue number.");
  return number;
}

/** Build identity from the requested endpoint and returned number. */
export function confirmedExport(id: string, repo: string, number: number, outcome: CreateReceipt["outcome"]): CreateReceipt {
  return { id, outcome, number, url: `https://github.com/${repo.toLowerCase()}/issues/${number}` };
}

/** Reserve before sending. A crash, lost response or unreadable reply leaves the reservation in place. */
export async function createExportIssue(root: string, repo: string, id: string, send: () => Promise<unknown>): Promise<CreateReceipt> {
  const file = exportBindingFile(root, repo, id);
  const record: ExportBinding = { repo: repo.toLowerCase(), id, number: null };
  const candidate = JSON.stringify({ ...record, proof: randomUUID() });
  try { await reserveGithubState(file, candidate, { syncParent: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const previous = readExportBinding(root, repo, id);
    return previous?.number ? confirmedExport(id, repo, previous.number, "already_bound") : { id, outcome: "ambiguous" };
  }

  let number: number;
  try { number = await createdIssueNumber(await send(), repo); }
  catch (error) {
    // A definitive client refusal is safe to retry after its cause is corrected.
    if (isGithubHttpRefusal(error) && /^github_api_http_4\d\d$/.test(String(error.code)) && error.code !== "github_api_http_408") {
      let cleanup = "remove";
      try {
        await unlink(file);
        cleanup = "flush removal of";
        await syncGithubStatePath(dirname(file), true);
      } catch (cleanupError) {
        const code = (cleanupError as NodeJS.ErrnoException).code;
        throw createPmCliExpectedError(`${error.message} Could not ${cleanup} the GitHub export reservation${code ? ` (${code})` : ""}.`, {
          exitCode: error.exitCode, context: error.context, cause: error,
        });
      }
      throw error;
    }
    return { id, outcome: "ambiguous" };
  }
  try { await writeGithubStateAtomic(file, JSON.stringify({ ...record, number })); }
  catch { return confirmedExport(id, repo, number, "binding_failed"); }
  return confirmedExport(id, repo, number, "created");
}
