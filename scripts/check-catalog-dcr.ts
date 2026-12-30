#!/usr/bin/env bun

/**
 * Catalog rot detector for DCR remote-OAuth connectors.
 *
 * Reusable CLI tool: takes a catalog path (a `ServerDetail` file or a
 * directory of them) as a REQUIRED argument, picks every entry whose
 * `_meta["ai.nimblebrain/connector"].auth === "dcr"`, and for each one starts
 * the sign-in a person would start and reads how the vendor answers it.
 *
 * The probe builds no request of its own. It installs the entry as install
 * does (`buildRemoteConnectorRef`), and starts its sign-in as Connect does
 * (`ConnectorLifecycleManager.startAuth`), in a throwaway work directory, as
 * the client its arguments name: that client's callback, and its client
 * metadata document when it has one. Discovery, registration, the scope,
 * the `prompt` and the identity scopes are the runtime's, so the link the
 * probe sends is the link a person's browser would be sent to, and a change
 * to sign-in changes what the probe sends with nothing to keep in step.
 *
 *   1. Reachability — `HEAD <remotes[0].url>`. Vendors return 200 / 401 /
 *      405 depending on auth state. DNS failure / timeout / 5xx = the URL is
 *      dead, and so is 404 / 410 when a GET and a POST confirm it (a retired
 *      endpoint, such as an SSE URL a vendor moved to /mcp).
 *   2. Sign-in starts — the runtime discovers the authorization server and
 *      registers a client, or presents the deployment's client metadata
 *      document where the vendor takes one. A vendor that advertises DCR and
 *      rejects our redirect-URI host fails here, with what it said (Intercom,
 *      Vercel pattern: "redirect URI ... not in the allowlist").
 *   3. The link is sent — a signed-out GET of the authorize URL sign-in hands
 *      out, not following its redirect. A redirect to the vendor's login, or a
 *      login page, passes. A 4xx fails (Canva pattern: "Invalid redirect URI.
 *      It must be from an allowed host."), and so does a redirect that carries
 *      `error`: to a page of the vendor's own, where the person is left, or
 *      back to our callback, where sign-in ends with it.
 *      A redirect back that sign-in goes on from is followed as the callback
 *      follows it: the flow's own fallback (`takeFallback`) gives the next
 *      link, without the identity scopes on `invalid_scope` or without the
 *      fresh login on `invalid_request`, and the probe sends that.
 *      When the answer is a failure and the link still asks for the fresh
 *      login sign-in adds, the probe sends the flow's link without it. If the
 *      vendor takes that one, the failure is the `prompt`'s, and the entry
 *      needs a `prompt` the vendor accepts in its
 *      `additionalAuthorizationParams`.
 *
 * Each entry passes only if every step succeeds. Per-entry pass/fail report,
 * then each entry's answer to the sign-in prompt; exit 1 if any DCR entry
 * fails. A bot challenge (Cloudflare's `cf-mitigated: challenge`) at step 3
 * passes marked unverified: a script cannot pass it, a person's browser can.
 * An error page served with a 2xx, or one a script draws, reads as accepted;
 * the prompt report shows the answer without the fresh login beside it when
 * the two differ.
 *
 * A vendor sign-in registers with is left holding that client, as it is after
 * any sign-in that is not finished. One that takes the client metadata
 * document holds nothing.
 *
 * Network-dependent by design — NOT part of `bun run verify` (which is
 * offline). The production catalog lives in the deploy repo, so the automated
 * PR gate runs there, invoking this tool against the mounted catalog via the
 * platform image. Run it locally against any catalog path before shipping a
 * curation change.
 *
 * Static-auth entries are skipped — they're operator-pre-registered
 * and don't use DCR. Their failure mode (operator hasn't set up the
 * OAuth app for the workspace) is workspace-state, not catalog-rot.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateClientMetadataUrl } from "@modelcontextprotocol/client";
import { NoopEventSink } from "../src/adapters/noop-events.ts";
import {
  projectServerDetailToCatalogListing,
  serverDetailToCatalogEntry,
} from "../src/connectors/catalog/projection.ts";
import { readCatalogServers } from "../src/connectors/catalog/read.ts";
import {
  getNimbleBrainConnectorMeta,
  type ServerDetail,
} from "../src/connectors/catalog/server-detail.ts";
import type { ConnectorCatalogEntry } from "../src/connectors/catalog/types.ts";
import { WORKSPACE_PRINCIPAL_ID } from "../src/connectors/runtime/connection.ts";
import { setInBandAuthErrorsCatalog } from "../src/connectors/runtime/in-band-auth-errors.ts";
import { ConnectorLifecycleManager } from "../src/connectors/runtime/lifecycle.ts";
import { slugifyServerName } from "../src/connectors/runtime/paths.ts";
import {
  buildRemoteConnectorRef,
  validateRemoteOAuthInstall,
} from "../src/tools/connector-tools.ts";
import { getCredentialStore, setCredentialStore } from "../src/tools/credential-store.ts";
import {
  createCredentialStore,
  registerBuiltinCredentialStoreBackends,
} from "../src/tools/credential-store-backend.ts";
import { abandonFlow, takeFallback } from "../src/tools/oauth-flow-registry.ts";

/** The deadline on each request the probe itself sends. Sign-in's requests keep sign-in's own. */
const REQUEST_TIMEOUT_MS = 10_000;

const USAGE =
  "Usage: bun run scripts/check-catalog-dcr.ts <catalog-file-or-dir> <redirect-uri> [client-metadata-url]\n" +
  "Probe DCR connector entries in the given catalog for install-time rot.\n\n" +
  "  <redirect-uri>         the https callback the deployment registers with vendors,\n" +
  "                         e.g. https://nb.example.com/v1/mcp-auth/callback\n" +
  "  [client-metadata-url]  the deployment's live client metadata document,\n" +
  "                         e.g. https://nb.example.com/v1/mcp-auth/client-metadata.json;\n" +
  "                         used in place of registration where a vendor takes one";

/**
 * Parse the probe's redirect URI. It is a REQUIRED argument, not a default:
 * vendors judge the registration and authorize steps against their own
 * redirect-host allowlists, so the probe is only truthful when it presents
 * the callback a real deployment registers (`mcpAuthCallbackUrl()` on that
 * deployment). A made-up host would fail every vendor that allowlists.
 */
function parseRedirectUri(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Parse the optional client metadata document URL by the rule sign-in applies
 * (`validateClientMetadataUrl`): https with a path. `null` means it was given
 * and is unusable, which is a usage error, not a silent fall back to
 * registration.
 */
function parseClientMetadataUrl(raw: string | undefined): string | undefined | null {
  if (!raw) return undefined;
  try {
    validateClientMetadataUrl(raw);
    return raw;
  } catch {
    return null;
  }
}

export interface CheckResult {
  name: string;
  url: string;
  pass: boolean;
  reachability: { ok: boolean; status?: number; error?: string };
  failureReason?: string;
  /** Set on a pass whose answer could not be observed, with the reason. */
  unverified?: string;
  /** How sign-in identified itself at /authorize. */
  client?: "registered" | "metadata-document";
  /**
   * The server refused the identity scopes, so sign-in went on without them
   * and the connection may name no account.
   */
  identityScopesRefused?: true;
  /** How the vendor answered the `prompt` on sign-in's link. Absent when the entry did not reach it. */
  prompt?: PromptCheck;
}

/** How a vendor answered the `prompt` a person's sign-in sends. */
export interface PromptCheck {
  /** The `prompt` on the link sign-in handed out. Absent when it carries none. */
  sent?: string;
  outcome:
    | "not-asked"
    /** A redirect onward or a page: the vendor took the request. */
    | "accepted"
    /** Redirected back with `error=invalid_request`: sign-in went on without `login`, and the vendor took that. */
    | "retried"
    /** Redirected back with an error sign-in does not go on from, which the link without `login` does not get. */
    | "refused"
    /** The vendor's own error page, which the link without `login` does not get. */
    | "error-page"
    /** A bot challenge: the vendor's answer was not seen. */
    | "unverified";
  detail: string;
}

/**
 * Pick the entries this probe checks: ONLY `auth: "dcr"`, with at least one
 * remote to reach. Every other auth kind is skipped — their failure modes
 * aren't catalog DCR rot. Exported + pure so an offline
 * unit test exercises the selection — and the script's imports against
 * the platform source — without the network probe or process exit.
 */
export function selectDcrEntries(servers: ServerDetail[]): ServerDetail[] {
  return servers.filter((s) => {
    const meta = getNimbleBrainConnectorMeta(s);
    return meta?.auth === "dcr" && !!s.remotes && s.remotes.length > 0;
  });
}

async function main(): Promise<void> {
  // Both arguments are REQUIRED. The catalog path is a file or a directory
  // of `ServerDetail` files. The real curated catalog lives in the deploy
  // repo (the in-image `BUNDLED_STATIC_CATALOG_PATH` is only the minimal
  // example), so defaulting to it would silently green-check two
  // illustrative entries instead of the production set. Point this at
  // the mounted/checked-out catalog you actually want to probe.
  const catalogPath = process.argv[2];
  const redirectUri = parseRedirectUri(process.argv[3]);
  const clientMetadataUrl = parseClientMetadataUrl(process.argv[4]);
  if (!catalogPath || !redirectUri || clientMetadataUrl === null) {
    console.error(USAGE);
    process.exit(2);
  }
  const dcrEntries = selectDcrEntries(readCatalogServers(catalogPath));

  if (dcrEntries.length === 0) {
    console.log("No DCR entries found in catalog. Nothing to check.");
    return;
  }

  console.log(
    `Probing ${dcrEntries.length} DCR catalog entries (reachability + sign-in start + the link a person is sent to)…\n`,
  );

  // The runtime logs each connection's state as sign-in starts and ends; the
  // report below is this tool's output.
  process.env.NB_LOG_LEVEL ??= "error";
  const probe = openProbe(dcrEntries, redirectUri, clientMetadataUrl);
  let results: CheckResult[];
  try {
    results = await Promise.all(dcrEntries.map((s) => probe.check(s)));
  } finally {
    probe.close();
  }

  // Tabular report. Sort fails first so the eye lands on them.
  results.sort((a, b) => Number(a.pass) - Number(b.pass));
  const pad = (s: string, n: number) => s.padEnd(n);
  const colName = Math.max(20, ...results.map((r) => r.name.length));
  const colUrl = Math.max(30, ...results.map((r) => r.url.length));
  console.log(`${pad("ENTRY", colName)}  ${pad("URL", colUrl)}  STATUS`);
  console.log("─".repeat(colName + colUrl + 18));
  for (const r of results) {
    console.log(`${pad(r.name, colName)}  ${pad(r.url, colUrl)}  ${formatStatus(r)}`);
  }

  printPromptReport(results, colName);

  const failed = results.filter((r) => !r.pass);
  console.log("");
  if (failed.length > 0) {
    console.log(`✗ ${failed.length}/${results.length} DCR entries failed.\n`);
    for (const r of failed) {
      console.log(`  ${r.name} (${r.url}):`);
      console.log(`    ${r.failureReason}`);
    }
    process.exit(1);
  }
  console.log(`✓ All ${results.length} DCR entries pass.`);
  // Each sign-in the probe started and left is a source the runtime still holds.
  process.exit(0);
}

/** Worst first, so the entries that need a catalog change lead the prompt report. */
const PROMPT_OUTCOME_ORDER: PromptCheck["outcome"][] = [
  "error-page",
  "refused",
  "retried",
  "unverified",
  "accepted",
  "not-asked",
];

/** Each entry's answer to sign-in's prompt, one line per entry that reached /authorize. */
function printPromptReport(results: CheckResult[], colName: number): void {
  const asked = results.filter((r): r is CheckResult & { prompt: PromptCheck } => !!r.prompt);
  if (asked.length === 0) return;
  const rank = (r: { prompt: PromptCheck }) => PROMPT_OUTCOME_ORDER.indexOf(r.prompt.outcome);
  asked.sort((a, b) => rank(a) - rank(b));
  console.log(
    "\nSign-in prompt: how each /authorize answers the `prompt` a person's sign-in sends\n",
  );
  console.log(`${"ENTRY".padEnd(colName)}  ANSWER`);
  console.log("─".repeat(colName + 48));
  for (const r of asked) {
    console.log(`${r.name.padEnd(colName)}  ${formatPromptCheck(r.prompt)}`);
  }
}

/** The prompt report's ANSWER column for one entry. Exported for the offline unit test. */
export function formatPromptCheck(p: PromptCheck): string {
  const sent = p.sent === undefined ? "" : `prompt=${p.sent}: `;
  switch (p.outcome) {
    case "not-asked":
      return `· not asked (${p.detail})`;
    case "accepted":
      return `✓ ${sent}accepted (${p.detail})`;
    case "retried":
      return `↻ ${sent}refused with invalid_request; sign-in goes on without it (${p.detail})`;
    case "refused":
      return `✗ ${sent}refused, and sign-in ends there (${p.detail})`;
    case "error-page":
      return `✗ ${sent}the vendor's own error page (${p.detail})`;
    case "unverified":
      return `⚠ ${sent}unverified (${p.detail})`;
  }
}

/** The report's STATUS column for one entry. Exported for the offline unit test. */
export function formatStatus(r: CheckResult): string {
  if (!r.pass) return `✗ FAIL — ${r.failureReason}`;
  const identity = r.identityScopesRefused
    ? "; identity scopes refused, sign-in goes on without"
    : "";
  if (r.client === "metadata-document") {
    return r.unverified
      ? `⚠ ok (client metadata document; ${r.unverified}${identity})`
      : `✓ ok (client metadata document + authorize${identity})`;
  }
  if (r.unverified) return `⚠ ok (DCR registered; ${r.unverified}${identity})`;
  return `✓ ok (DCR + authorize end-to-end${identity})`;
}

/** A work directory and runtime wiring in which entries' sign-ins are started. */
export interface Probe {
  /** Run the probe steps against one of the entries the probe was opened with. */
  check(s: ServerDetail): Promise<CheckResult>;
  /**
   * Remove the work directory and the catalog the runtime read from, and put
   * back the credential store that was installed before, when one was.
   */
  close(): void;
}

/** The workspace the probe installs every entry into. */
const PROBE_WORKSPACE = "ws_00000000000ca7a1";

/**
 * Stand up what a connector's sign-in needs and nothing else: a work directory
 * with one workspace, a credential store in it, and the catalog `entries` come
 * from. Each sign-in is started as the client the arguments name: its
 * `redirectUri`, and its `clientMetadataUrl` where a vendor takes a document.
 * With no `clientMetadataUrl` that client offers no document, so every sign-in
 * registers.
 */
export function openProbe(
  entries: ServerDetail[],
  redirectUri: string,
  clientMetadataUrl?: string,
): Probe {
  const workDir = mkdtempSync(join(tmpdir(), "nb-catalog-probe-"));
  mkdirSync(join(workDir, "workspaces", PROBE_WORKSPACE), { recursive: true });
  const storeBefore = getCredentialStore();
  registerBuiltinCredentialStoreBackends();
  setCredentialStore(createCredentialStore({ workDir }));

  const catalog = entries
    .map(serverDetailToCatalogEntry)
    .filter((e): e is ConnectorCatalogEntry => e !== null);
  setInBandAuthErrorsCatalog(async () => catalog);
  const lifecycle = new ConnectorLifecycleManager(new NoopEventSink());
  lifecycle.setCatalogReader(async () => catalog);

  return {
    check: (s) => checkEntryIn({ lifecycle, workDir, redirectUri, clientMetadataUrl }, s),
    close: () => {
      setInBandAuthErrorsCatalog(null);
      if (storeBefore) setCredentialStore(storeBefore);
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/** Probe one entry on its own. Exported for the offline unit test. */
export async function checkEntry(
  s: ServerDetail,
  redirectUri: string,
  clientMetadataUrl?: string,
): Promise<CheckResult> {
  const probe = openProbe([s], redirectUri, clientMetadataUrl);
  try {
    return await probe.check(s);
  } finally {
    probe.close();
  }
}

interface ProbeContext {
  lifecycle: ConnectorLifecycleManager;
  workDir: string;
  redirectUri: string;
  clientMetadataUrl: string | undefined;
}

async function checkEntryIn(ctx: ProbeContext, s: ServerDetail): Promise<CheckResult> {
  const url = s.remotes![0]!.url;
  const result: CheckResult = {
    name: s.name,
    url,
    pass: false,
    reachability: { ok: false },
  };

  // 1. Reachability.
  result.reachability = await probeReachable(url);
  if (!result.reachability.ok) {
    result.failureReason = `unreachable (${result.reachability.error ?? `HTTP ${result.reachability.status}`})`;
    return result;
  }

  // 2. Sign-in starts, as Connect starts it.
  const started = await startSignIn(ctx, s);
  if ("error" in started) {
    result.failureReason = started.error;
    return result;
  }
  const { link } = started;
  const state = link.searchParams.get("state") ?? "";
  result.client =
    link.searchParams.get("client_id") === ctx.clientMetadataUrl
      ? "metadata-document"
      : "registered";

  // 3. The link is sent.
  try {
    await checkLink(result, s, link, ctx.redirectUri);
  } finally {
    abandonFlow(state);
  }
  return result;
}

/**
 * Install `s` as a fresh install does and start its sign-in as Connect does.
 * Returns the link a person's browser is sent to, or why sign-in gave none: a
 * discovery or registration the vendor refused, in the runtime's own words.
 */
async function startSignIn(
  ctx: ProbeContext,
  s: ServerDetail,
): Promise<{ link: URL } | { error: string }> {
  const listing = projectServerDetailToCatalogListing(s);
  if (listing?.install.kind !== "remote-oauth") {
    return { error: "the entry is not one install can add" };
  }
  const validated = validateRemoteOAuthInstall(listing, listing.install);
  if ("error" in validated) return validated;
  const serverName = slugifyServerName(listing.id);
  const ref = buildRemoteConnectorRef(
    validated.action,
    serverName,
    undefined,
    undefined,
    undefined,
  );
  try {
    await ctx.lifecycle.seedInstance(
      serverName,
      validated.action.url,
      ref,
      undefined,
      PROBE_WORKSPACE,
    );
    const { authorizationUrl } = await ctx.lifecycle.startAuth(
      serverName,
      PROBE_WORKSPACE,
      WORKSPACE_PRINCIPAL_ID,
      {
        workDir: ctx.workDir,
        callbackUrl: ctx.redirectUri,
        // The client the probe signs in as offers this document, or none.
        clientMetadataUrl: ctx.clientMetadataUrl ?? null,
      },
    );
    if (authorizationUrl === null) {
      return {
        error: "the server connected without asking for sign-in, so auth: dcr is not what it does",
      };
    }
    return { link: new URL(authorizationUrl) };
  } catch (err) {
    return {
      error: `sign-in could not start: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** A link's last answer, and what sign-in left out of it on the way there. */
interface Walked {
  answer: AuthorizeAnswer;
  leftOut: ("identity-scopes" | "fresh-login")[];
}

/** Whether a vendor took a request: an answer that is neither an error status nor a redirect carrying one. */
function took(answer: AuthorizeAnswer, redirectUri: string): boolean {
  return !answer.challenged && answer.status < 400 && !redirectError(answer, redirectUri);
}

/** What step 3 reads an answer against: the entry, its link, and the flow that link belongs to. */
interface LinkCheck {
  s: ServerDetail;
  redirectUri: string;
  /** The `prompt` on the link sign-in handed out. */
  sent: string | undefined;
  /** What the client was identified by, for a failure's wording. */
  presented: "our redirect URI" | "our client metadata document";
  /**
   * The flow's link without the fresh login, when sign-in added one and it is
   * still on the link. Asking the flow is how the probe knows, and the flow
   * gives it once.
   */
  withoutLogin: () => URL | undefined;
}

function promptCheck(
  check: LinkCheck,
  outcome: PromptCheck["outcome"],
  detail: string,
): PromptCheck {
  return { ...(check.sent !== undefined ? { sent: check.sent } : {}), outcome, detail };
}

/**
 * Step 3. Sends sign-in's link and records the vendor's answer on `result`:
 * pass or fail, whether the identity scopes were refused, and how the vendor
 * answered the `prompt`.
 */
async function checkLink(
  result: CheckResult,
  s: ServerDetail,
  link: URL,
  redirectUri: string,
): Promise<void> {
  const state = link.searchParams.get("state") ?? "";
  const presented =
    result.client === "metadata-document" ? "our client metadata document" : "our redirect URI";
  let walked: Walked;
  try {
    walked = await sendAsSignIn(link, redirectUri);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    result.failureReason = `/authorize rejected ${presented}: ${message}`;
    return;
  }
  const { answer, leftOut } = walked;
  if (leftOut.includes("identity-scopes")) result.identityScopesRefused = true;
  const check: LinkCheck = {
    s,
    redirectUri,
    sent: link.searchParams.get("prompt") ?? undefined,
    presented,
    withoutLogin: () => {
      const next = leftOut.includes("fresh-login") ? null : takeFallback(state, "invalid_request");
      return next === null ? undefined : new URL(next);
    },
  };
  if (answer.challenged) readChallenged(result, check, walked);
  else if (took(answer, redirectUri)) await readTaken(result, check, walked);
  else await readRefused(result, check, answer);
}

/**
 * A bot challenge: the vendor never saw the request, so it is not a rejection.
 * For a registered client, registration already accepted the redirect URI,
 * which is the step most allowlists check.
 */
function readChallenged(result: CheckResult, check: LinkCheck, walked: Walked): void {
  result.pass = true;
  result.unverified =
    check.presented === "our redirect URI"
      ? "/authorize is behind a bot challenge, so the redirect check is unverified"
      : "/authorize is behind a bot challenge, so the document and redirect check is unverified";
  if (walked.leftOut.includes("fresh-login")) {
    // The vendor refused `login` and the challenge met the link without it.
    result.prompt = promptCheck(
      check,
      "unverified",
      "refused with invalid_request, and the link without it is behind a bot challenge",
    );
    return;
  }
  result.prompt = check.withoutLogin()
    ? promptCheck(check, "unverified", "/authorize is behind a bot challenge")
    : notAsked(check.s, check.sent);
}

/** The vendor took sign-in's link, as it was or after sign-in left something out. */
async function readTaken(result: CheckResult, check: LinkCheck, walked: Walked): Promise<void> {
  const got = describeAnswer(walked.answer, check.redirectUri);
  result.pass = true;
  if (walked.leftOut.includes("fresh-login")) {
    result.prompt = promptCheck(check, "retried", `without it, ${got}`);
    return;
  }
  const plain = check.withoutLogin();
  if (!plain) {
    result.prompt = notAsked(check.s, check.sent);
    return;
  }
  // A vendor can serve an error page with a 200, so the answer without the
  // fresh login is shown beside this one when the two differ.
  const without = await sendAuthorize(plain)
    .then((a) => describeAnswer(a, check.redirectUri))
    .catch(() => undefined);
  const detail = without === undefined || without === got ? got : `${got}; without it, ${without}`;
  result.prompt = promptCheck(check, "accepted", detail);
}

/**
 * Sign-in ends at this answer: an error status, or a redirect carrying an
 * error it has no link left for. Whether the fresh login ended it is what the
 * flow's link without it says. A vendor that takes that one needs a `prompt`
 * on its entry; one that refuses both refuses the sign-in itself.
 */
async function readRefused(
  result: CheckResult,
  check: LinkCheck,
  answer: AuthorizeAnswer,
): Promise<void> {
  const { redirectUri, presented, sent } = check;
  const got = describeAnswer(answer, redirectUri);
  const refusal = redirectError(answer, redirectUri);
  const plain = check.withoutLogin();
  const without = plain ? await sendAsSignIn(plain, redirectUri).catch(() => undefined) : undefined;
  if (without && took(without.answer, redirectUri)) {
    const toCallback = refusal?.toCallback === true;
    result.prompt = promptCheck(check, toCallback ? "refused" : "error-page", got);
    const how = toCallback
      ? "with an error sign-in does not go on from"
      : "with its own error page, which sign-in never hears of";
    result.failureReason = `/authorize answers prompt=${sent} ${how}: ${got}. The link without login gets ${describeAnswer(without.answer, redirectUri)}. Set a prompt the vendor accepts in the entry's additionalAuthorizationParams`;
    return;
  }
  const said = refusal?.description ? `: ${refusal.description}` : "";
  result.failureReason = refusal
    ? `/authorize answered with an error: ${got}${said}`
    : `/authorize rejected ${presented}: ${got}`;
}

/** Why sign-in's link asks for no fresh login, in the report's words. */
function notAsked(s: ServerDetail, sent: string | undefined): PromptCheck {
  const meta = getNimbleBrainConnectorMeta(s);
  const own = meta?.additionalAuthorizationParams?.prompt;
  const carried = sent?.split(" ") ?? [];
  const scopes = meta?.requiredScopes ?? [];
  let detail: string;
  if (own !== undefined) detail = `the entry's own prompt=${own} is on the link`;
  else if (carried.includes("none") || carried.includes("login")) {
    detail = `the link already carries prompt=${sent}`;
  } else if (scopes.length > 0) {
    detail = scopes.includes("openid")
      ? "sign-in added no login"
      : "requiredScopes leave out openid";
  } else detail = "the server does not advertise openid";
  return { ...(sent !== undefined ? { sent } : {}), outcome: "not-asked", detail };
}

/**
 * Send `link` and go on as sign-in does. A redirect back to our callback that
 * carries an error is handed to the link's flow, as the callback hands it
 * (`takeFallback`): the flow answers with its next link, without what the
 * vendor refused, or with none. The probe sends that link too, and returns the
 * last answer with what was left out.
 *
 * The probe is the browser that started this one sign-in, so only a redirect
 * that names this link's `state` reaches the flow. The callback refuses one
 * from a browser its flow is not bound to, and every entry's flow is pending
 * here at once: a vendor that hands back another's `state` must not move it.
 */
async function sendAsSignIn(link: URL, redirectUri: string): Promise<Walked> {
  const leftOut: Walked["leftOut"] = [];
  let request = link;
  for (;;) {
    const answer = await sendAuthorize(request);
    const refusal = redirectError(answer, redirectUri);
    const state = request.searchParams.get("state");
    const named = state !== null && answer.location?.searchParams.get("state") === state;
    const next = refusal?.toCallback && named ? takeFallback(state, refusal.error) : null;
    if (next === null) return { answer, leftOut };
    const retry = new URL(next);
    const hadLogin = (request.searchParams.get("prompt") ?? "").split(" ").includes("login");
    const hasLogin = (retry.searchParams.get("prompt") ?? "").split(" ").includes("login");
    leftOut.push(hadLogin && !hasLogin ? "fresh-login" : "identity-scopes");
    request = retry;
  }
}

/**
 * The `error` a redirect carries, and whether it goes back to our callback, where
 * sign-in reads it, or to a page of the vendor's own, where only the person does.
 */
function redirectError(
  answer: AuthorizeAnswer,
  redirectUri: string,
): { error: string; description?: string; toCallback: boolean } | undefined {
  const error = answer.location?.searchParams.get("error");
  if (!answer.location || !error) return undefined;
  const callback = new URL(redirectUri);
  const toCallback =
    answer.location.origin === callback.origin && answer.location.pathname === callback.pathname;
  // One line, long enough for a generic preamble and the sentence after it that
  // names the cause.
  const description = answer.location.searchParams
    .get("error_description")
    ?.replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  return { error, toCallback, ...(description ? { description } : {}) };
}

/** One answer in a line: the status, and where it redirects or what it says. */
function describeAnswer(answer: AuthorizeAnswer, redirectUri: string): string {
  if (answer.challenged) return `HTTP ${answer.status} bot challenge`;
  if (answer.status >= 400) return `HTTP ${answer.status}: ${answer.body}`;
  if (answer.location) {
    const refusal = redirectError(answer, redirectUri);
    const target = refusal?.toCallback
      ? "our callback"
      : `${answer.location.origin}${answer.location.pathname}`;
    return `HTTP ${answer.status} → ${target}${refusal ? ` with error=${refusal.error}` : ""}`;
  }
  return answer.title ? `HTTP ${answer.status} "${answer.title}"` : `HTTP ${answer.status}`;
}

/**
 * Whether a response is a bot-management challenge rather than the vendor's own
 * answer. Cloudflare marks every challenge it serves with `cf-mitigated: challenge`.
 * A challenge says nothing about our redirect URI: a person's browser passes it and
 * reaches the vendor's page, while a script never can.
 */
export function isBotChallenge(res: Response): boolean {
  return res.headers.get("cf-mitigated")?.toLowerCase() === "challenge";
}

/**
 * Statuses that say the endpoint no longer exists. A HEAD alone is not trusted for
 * them: a server that routes only the methods MCP uses can answer HEAD with 404 at a
 * live endpoint, so a GET confirms before the entry fails. Neither is a GET: it opens
 * the optional event stream, and a server without one can answer it 404 while serving
 * the POST every MCP message uses, so an `initialize` POST has the last word.
 */
const GONE_STATUSES = new Set([404, 410]);

/** An `initialize` request, what a client's first POST carries. */
const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "nimblebrain-catalog-probe", version: "1.0.0" },
  },
});

async function probeReachable(
  url: string,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const statusOf = async (method: "HEAD" | "GET" | "POST"): Promise<number> => {
    const res = await fetch(url, {
      method,
      ...(method === "POST" && {
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: INITIALIZE_BODY,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "manual",
    });
    // Only the status matters; an SSE endpoint's body would stream until the timeout.
    await res.body?.cancel();
    return res.status;
  };
  let status: number | undefined;
  try {
    status = await statusOf("HEAD");
  } catch {
    status = undefined;
  }
  if (status === undefined || GONE_STATUSES.has(status)) {
    try {
      status = await statusOf("GET");
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (GONE_STATUSES.has(status)) {
    try {
      status = await statusOf("POST");
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: status < 500 && !GONE_STATUSES.has(status), status };
}

/** A vendor's answer to one authorize request. */
interface AuthorizeAnswer {
  status: number;
  /** A bot-management challenge, not the vendor's own answer. */
  challenged: boolean;
  /** Where a 3xx redirects, resolved against the authorize URL. */
  location?: URL;
  /** The start of a 4xx or 5xx body, whitespace collapsed. */
  body: string;
  /** A 2xx page's `<title>`, which tells a sign-in page from an error page. */
  title?: string;
}

/** GET an authorize URL without following its redirect. Throws when the request fails. */
async function sendAuthorize(url: URL): Promise<AuthorizeAnswer> {
  const res = await fetch(url.toString(), {
    method: "GET",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: "manual",
  });
  const answer: AuthorizeAnswer = { status: res.status, challenged: isBotChallenge(res), body: "" };
  const location = res.headers.get("location");
  if (res.status >= 300 && res.status < 400 && location && URL.canParse(location, url.href)) {
    answer.location = new URL(location, url);
  }
  if (answer.challenged || answer.location) {
    // The headers are the whole answer; a body that already failed rejects its
    // own cancellation, which must not replace them.
    await res.body?.cancel().catch(() => {});
    return answer;
  }
  // The status is the answer and the text only describes it, so a body that
  // fails or stalls reads as empty.
  const text = await res.text().catch(() => "");
  if (res.status >= 400) {
    answer.body = text.slice(0, 200).replace(/\s+/g, " ").trim();
  } else {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1]?.replace(/\s+/g, " ").trim();
    if (title) answer.title = title.slice(0, 80);
  }
  return answer;
}

// Only probe when run directly — importing the module (e.g. from the
// unit test) must not trigger the network run or the argv/exit handling.
if (import.meta.main) {
  await main();
}
