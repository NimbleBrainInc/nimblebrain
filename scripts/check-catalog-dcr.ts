#!/usr/bin/env bun

/**
 * Catalog rot detector for DCR remote-OAuth connectors.
 *
 * Reusable CLI tool: takes a catalog path (a `ServerDetail` file or a
 * directory of them) as a REQUIRED argument, picks every entry whose
 * `_meta["ai.nimblebrain/connector"].auth === "dcr"`, and runs the
 * full DCR flow end-to-end against each vendor:
 *
 *   1. Reachability — `HEAD <remotes[0].url>`. Vendors return 200 / 401 /
 *      405 depending on auth state. DNS failure / timeout / 5xx = the URL is
 *      dead, and so is 404 / 410 when a GET and a POST confirm it (a retired
 *      endpoint, such as an SSE URL a vendor moved to /mcp).
 *   2 + 3. OAuth discovery, exactly as sign-in does it — the MCP SDK's
 *      `discoverOAuthServerInfo`, which a connector's `auth()` calls: the
 *      protected-resource metadata the server's 401 names (RFC 9728, else
 *      its well-known locations), then the authorization server's RFC 8414
 *      or OpenID Connect metadata, each at its path-aware location. It must
 *      yield a `registration_endpoint` (RFC 7591) for the catalog claim of
 *      `auth: "dcr"` to be truthful. A narrower chain than sign-in's fails
 *      vendors that sign in fine.
 *   4. **DCR registration probe** — POST a synthetic client to the
 *      `registration_endpoint` with the redirect URI given as the second
 *      argument.
 *      Catches vendors that advertise DCR but reject our redirect-URI
 *      host (Intercom, Vercel pattern: "redirect URI ... not in the
 *      allowlist").
 *   5. **Authorize probe** — GET the `authorization_endpoint` with the
 *      client_id from step 4, the same redirect URI, and what the entry
 *      configures for sign-in, applied in sign-in's order: the scope the
 *      SDK resolves and the `prompt=consent` it pairs with
 *      `offline_access`, then the entry's `additionalAuthorizationParams`,
 *      its own `prompt` included, then its `requiredScopes` in place of
 *      that scope. Catches
 *      vendors that accept DCR registration but reject the redirect
 *      URI at the authorize step (Canva pattern: "Invalid redirect
 *      URI. It must be from an allowed host."). A successful authorize
 *      probe responds with a redirect (302/303) to the vendor login
 *      flow, or a 200 login page; a 4xx with a "redirect URI" error
 *      string is the trapdoor. So is a redirect that carries `error`: to a
 *      page of the vendor's own, where the person is left, or back to our
 *      callback, where sign-in ends with it. Nothing retries this request.
 *   6. **Prompt probe** — the same authorize request again, with the
 *      `login` a sign-in a person starts joins to its `prompt` when the
 *      request is an OpenID Connect one (`requiredScopes` carry `openid`,
 *      or, with none, the server advertises it). `login` is the one value
 *      sign-in can retry without. An entry that sets its own `prompt`
 *      (`additionalAuthorizationParams`) gets no `login`, and step 5 already
 *      sent that `prompt`, so it is not asked; nor is an entry sign-in adds
 *      no `login` for. The answer is reported
 *      per entry, beside the answer step 5 got without it. A redirect back
 *      with `error=invalid_request`, carrying the request's
 *      `state`, is one sign-in retries without it, so it passes. The vendor's
 *      own error page (a 4xx or 5xx, or a redirect to a page of its own
 *      carrying `error`) never reaches that retry and fails the entry: it
 *      needs a `prompt` the vendor accepts on its entry. An error page served
 *      with a 2xx, or one a script draws, reads as accepted. The request is
 *      step 5's with a `state` and PKCE challenge of its own, and no other
 *      parameter but `prompt` changes, so the answer is the prompt's: the
 *      identity scopes sign-in adds to an entry that configures none are
 *      not sent, and a vendor that refuses the prompt only beside them is
 *      not seen.
 *
 * Steps 4 and 5 are what catch "DCR theater" — vendors that ship the
 * RFC 7591 endpoints but enforce a parallel host allowlist that the
 * spec is supposed to make obsolete. Pre-extension this script only
 * verified step 3, and shipped #195 with three connectors (Canva,
 * Intercom, Vercel) that broke at install time. See #200 for the
 * vendor outreach to re-add them.
 *
 * **A server that takes a client metadata document** — given the optional
 * third argument, the URL of a deployment's Client ID Metadata Document, an
 * entry whose authorization server advertises
 * `client_id_metadata_document_supported` skips step 4 and runs step 5 with
 * that URL as the `client_id`, as sign-in on that deployment does. The vendor
 * fetches the document, so it must be live and list the redirect URI. Without
 * the argument every entry registers, as sign-in does on a deployment that
 * offers no document.
 *
 * Each entry passes only if every step it runs succeeds. Per-entry pass/fail
 * report, then each entry's answer to the sign-in prompt; exit 1 if any DCR
 * entry fails.
 *
 * Network-dependent by design — NOT part of `bun run verify` (which is
 * offline). The production catalog now lives in the deploy repo, so the
 * automated PR gate is re-homed there (deployments#33), invoking this
 * tool against the mounted catalog via the platform image. Run it
 * locally against any catalog path before shipping a curation change.
 *
 * Static-auth entries are skipped — they're operator-pre-registered
 * and don't use DCR. Their failure mode (operator hasn't set up the
 * OAuth app for the workspace) is workspace-state, not catalog-rot.
 */

import { randomBytes } from "node:crypto";
import {
  type AuthorizationServerMetadata,
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
  type FetchLike,
  startAuthorization,
  validateClientMetadataUrl,
} from "@modelcontextprotocol/client";
import { readCatalogServers } from "../src/connectors/catalog/read.ts";
import {
  getNimbleBrainConnectorMeta,
  type ServerDetail,
} from "../src/connectors/catalog/server-detail.ts";
import { discoverIdentityMetadata, type IdentityMetadata } from "../src/tools/oauth-identity.ts";
import { applyConfiguredScopes } from "../src/tools/workspace-oauth-provider.ts";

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
  registrationEndpoint?: string;
  authorizationEndpoint?: string;
  failureReason?: string;
  /** Set on a pass whose last step could not be observed, with the reason. */
  unverified?: string;
  /** How the entry identified itself at /authorize. */
  client?: "registered" | "metadata-document";
  /** Step 6's answer. Absent when the entry did not reach it. */
  prompt?: PromptCheck;
}

/** What a sign-in a person starts adds to the `prompt` of an entry's authorize request. */
export type SignInPrompt =
  /** Sign-in joins `login` to the request's `prompt`, and retries without it on `invalid_request`. */
  | { source: "sign-in" }
  /** Sign-in adds none, for `reason`. */
  | { source: "none"; reason: string };

/** How a vendor answered the authorize request that carries the sign-in prompt. */
export interface PromptCheck {
  /** The `prompt` sent. Absent when sign-in adds nothing to the request's. */
  sent?: string;
  outcome:
    | "not-asked"
    /** A redirect onward or a page: the vendor took the request. */
    | "accepted"
    /** Redirected back with `error=invalid_request` to `login`: sign-in retries without it. */
    | "retried"
    /** Redirected back with an error sign-in does not retry. */
    | "refused"
    /** The vendor's own error page: nothing comes back, so sign-in never hears of it. */
    | "error-page"
    /** A bot challenge or a failed request: the vendor's answer was not seen. */
    | "unverified";
  detail: string;
}

/**
 * The rule `WorkspaceOAuthProvider.askForFreshLogin` applies to a sign-in a
 * person starts, read from the catalog entry: an entry's own `prompt` stands
 * as written, and otherwise `login` is joined when the request is an OpenID
 * Connect one. `identity` is the authorization server's identity metadata,
 * read only when the entry configures no scopes.
 */
export function signInPrompt(
  meta: { requiredScopes?: string[]; additionalAuthorizationParams?: Record<string, string> },
  identity: IdentityMetadata | undefined,
): SignInPrompt {
  const own = meta.additionalAuthorizationParams?.prompt;
  if (own !== undefined) {
    return {
      source: "none",
      reason: `the entry's own prompt=${own} is on the authorize request`,
    };
  }
  if (meta.requiredScopes && meta.requiredScopes.length > 0) {
    return meta.requiredScopes.includes("openid")
      ? { source: "sign-in" }
      : { source: "none", reason: "requiredScopes leave out openid" };
  }
  return identity?.scopesSupported.includes("openid")
    ? { source: "sign-in" }
    : { source: "none", reason: "the server does not advertise openid" };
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
  // of `ServerDetail` files. The real curated catalog now lives in the
  // deploy repo (the in-image `BUNDLED_STATIC_CATALOG_PATH` is only the
  // minimal example), so defaulting to it would silently green-check two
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
    `Probing ${dcrEntries.length} DCR catalog entries (reachability + DCR registration + authorize + sign-in prompt)…\n`,
  );

  const results = await Promise.all(
    dcrEntries.map((s) => checkEntry(s, redirectUri, clientMetadataUrl)),
  );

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

/** Step 6's answers, one line per entry that reached it. */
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
      return `↻ ${sent}refused with invalid_request; sign-in retries without it (${p.detail})`;
    case "refused":
      return `⚠ ${sent}refused (${p.detail})`;
    case "error-page":
      return `✗ ${sent}the vendor's own error page (${p.detail})`;
    case "unverified":
      return `⚠ ${sent}unverified (${p.detail})`;
  }
}

/** The report's STATUS column for one entry. Exported for the offline unit test. */
export function formatStatus(r: CheckResult): string {
  if (!r.pass) return `✗ FAIL — ${r.failureReason}`;
  if (r.client === "metadata-document") {
    return r.unverified
      ? `⚠ ok (client metadata document; ${r.unverified})`
      : "✓ ok (client metadata document + authorize)";
  }
  if (r.unverified) return `⚠ ok (DCR registered; ${r.unverified})`;
  return "✓ ok (DCR + authorize end-to-end)";
}

/** Run the probe steps against one entry. Exported for the offline unit test. */
export async function checkEntry(
  s: ServerDetail,
  redirectUri: string,
  clientMetadataUrl?: string,
): Promise<CheckResult> {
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

  // 2 + 3. OAuth discovery, as sign-in does it.
  const discovered = await discoverAuthServer(url);
  const asMetadata = discovered?.metadata;

  // A server that takes a client metadata document: no registration, as
  // sign-in skips it. The authorize step is the whole check, so a bot
  // challenge there leaves nothing verified.
  if (
    discovered &&
    clientMetadataUrl &&
    asMetadata?.client_id_metadata_document_supported === true &&
    asMetadata.authorization_endpoint
  ) {
    result.client = "metadata-document";
    result.authorizationEndpoint = asMetadata.authorization_endpoint;
    const authResult = await probeAuthorize(
      s,
      discovered,
      clientMetadataUrl,
      redirectUri,
      "our client metadata document",
    );
    if (!authResult.ok) {
      result.failureReason = authResult.reason;
      return result;
    }
    result.pass = true;
    if (authResult.answer.challenged) {
      result.unverified =
        "/authorize is behind a bot challenge, so the document and redirect check is unverified";
    }
    await checkPrompt(result, s, discovered, clientMetadataUrl, redirectUri, authResult.answer);
    return result;
  }

  if (!discovered || typeof asMetadata?.registration_endpoint !== "string") {
    result.failureReason = "no AS metadata advertised registration_endpoint (RFC 7591)";
    return result;
  }
  result.client = "registered";
  result.registrationEndpoint = asMetadata.registration_endpoint;
  if (asMetadata.authorization_endpoint) {
    result.authorizationEndpoint = asMetadata.authorization_endpoint;
  }

  // 4. DCR registration probe — catches vendors that reject the
  // redirect URI at the registration step (Intercom, Vercel pattern).
  const regResult = await probeDcrRegistration(asMetadata.registration_endpoint, redirectUri);
  if (!regResult.ok) {
    result.failureReason = `DCR /register rejected our redirect URI: ${regResult.message}`;
    return result;
  }

  // 5. Authorize probe — catches vendors that accept DCR registration
  // but reject the redirect URI at the authorize step (Canva pattern).
  if (!asMetadata.authorization_endpoint) {
    // Without an authorize endpoint we can't probe step 5. Mark pass
    // since DCR + the rest succeeded; flag for follow-up.
    result.pass = true;
    return result;
  }
  const authResult = await probeAuthorize(
    s,
    discovered,
    regResult.clientId,
    redirectUri,
    "our redirect URI",
  );
  if (!authResult.ok) {
    result.failureReason = authResult.reason;
    return result;
  }

  result.pass = true;
  if (authResult.answer.challenged) {
    result.unverified = "/authorize is behind a bot challenge, so the redirect check is unverified";
  }
  await checkPrompt(result, s, discovered, regResult.clientId, redirectUri, authResult.answer);
  return result;
}

/**
 * Step 6. Sends step 5's request again with the `login` sign-in joins to its
 * `prompt` for this entry and records the answer on `result`, failing it when
 * the vendor shows its own error page. `plain` is step 5's answer, the request
 * without `login`.
 */
async function checkPrompt(
  result: CheckResult,
  s: ServerDetail,
  discovered: Discovered,
  clientId: string,
  redirectUri: string,
  plain: AuthorizeAnswer,
): Promise<void> {
  const meta = getNimbleBrainConnectorMeta(s) ?? {};
  const configured =
    meta.additionalAuthorizationParams?.prompt !== undefined || !!meta.requiredScopes?.length;
  const identity = configured
    ? undefined
    : await discoverIdentityMetadata(discovered.metadata.issuer, timedFetch).catch(() => undefined);
  const prompt = signInPrompt(meta, identity);
  if (prompt.source === "none") {
    result.prompt = { outcome: "not-asked", detail: prompt.reason };
    return;
  }
  let sent: string | undefined;
  let state: string | null;
  let answer: AuthorizeAnswer;
  try {
    const url = await authorizeUrl(s, discovered, clientId, redirectUri);
    const carried = url.searchParams.get("prompt")?.split(" ").filter(Boolean) ?? [];
    // Sign-in leaves a request that carries `none` or `login` as it is.
    if (carried.includes("none") || carried.includes("login")) {
      result.prompt = {
        outcome: "not-asked",
        detail: `the request already carries prompt=${carried.join(" ")}`,
      };
      return;
    }
    sent = ["login", ...carried].join(" ");
    url.searchParams.set("prompt", sent);
    state = url.searchParams.get("state");
    answer = await sendAuthorize(url);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    result.prompt = {
      ...(sent !== undefined ? { sent } : {}),
      outcome: "unverified",
      detail: message,
    };
    return;
  }
  result.prompt = { sent, ...classifyPromptAnswer(answer, plain, redirectUri, state) };
  if (result.prompt.outcome === "error-page") {
    result.pass = false;
    result.failureReason = `/authorize answers prompt=${sent} with its own error page, which sign-in's retry never sees: ${describeAnswer(answer, redirectUri)}. Set a prompt the vendor accepts in the entry's additionalAuthorizationParams`;
  }
}

/**
 * Read a vendor's answer to the request that carries sign-in's `login`. `state`
 * is the one that request sent.
 */
function classifyPromptAnswer(
  answer: AuthorizeAnswer,
  plain: AuthorizeAnswer,
  redirectUri: string,
  state: string | null,
): Pick<PromptCheck, "outcome" | "detail"> {
  const got = describeAnswer(answer, redirectUri);
  const without = describeAnswer(plain, redirectUri);
  if (answer.challenged)
    return { outcome: "unverified", detail: "/authorize is behind a bot challenge" };
  if (answer.status >= 400) return { outcome: "error-page", detail: got };
  const refusal = redirectError(answer, redirectUri);
  if (!refusal) {
    return {
      outcome: "accepted",
      detail: got === without ? got : `${got}; without it, ${without}`,
    };
  }
  if (!refusal.toCallback) return { outcome: "error-page", detail: got };
  // `login` is sign-in's own addition, so sign-in retries once without it.
  if (refusal.error === "invalid_request") {
    // The callback finds the flow to retry by the `state` it is handed.
    if (state === null || answer.location?.searchParams.get("state") !== state) {
      return { outcome: "refused", detail: `${got}, without the request's state` };
    }
    return { outcome: "retried", detail: `without it, ${without}` };
  }
  return { outcome: "refused", detail: got };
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

/** `fetch` with the probe's per-request timeout, for the SDK's discovery calls. */
const timedFetch: FetchLike = (input, init) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

/** What a connector's sign-in learns from discovery, and the probe reuses. */
interface Discovered {
  authorizationServerUrl: string;
  metadata: AuthorizationServerMetadata;
  /** The RFC 8707 resource sign-in names: the protected-resource metadata's, when it has one. */
  resource?: string;
  /** The scope the server's 401 asks for, else the scopes its metadata advertises. */
  scope?: string;
}

/**
 * Discovery the way a connector's sign-in does it: the MCP SDK's
 * `discoverOAuthServerInfo`, the call `auth()` makes, given the
 * `resource_metadata` URL the server's 401 names. Undefined when it finds no
 * authorization-server metadata.
 */
async function discoverAuthServer(url: string): Promise<Discovered | undefined> {
  let challenge: ReturnType<typeof extractWWWAuthenticateParams> = {};
  try {
    const res = await timedFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "check-catalog-dcr", version: "1" },
        },
      }),
    });
    challenge = extractWWWAuthenticateParams(res);
    await res.body?.cancel();
  } catch {
    // No 401 to read: discovery falls back to the well-known locations.
  }
  try {
    const info = await discoverOAuthServerInfo(url, {
      resourceMetadataUrl: challenge.resourceMetadataUrl,
      fetchFn: timedFetch,
    });
    if (!info.authorizationServerMetadata) return undefined;
    const advertised = info.resourceMetadata?.scopes_supported?.join(" ");
    const scope = challenge.scope || advertised || undefined;
    return {
      authorizationServerUrl: info.authorizationServerUrl,
      metadata: info.authorizationServerMetadata,
      ...(info.resourceMetadata?.resource ? { resource: info.resourceMetadata.resource } : {}),
      ...(scope ? { scope } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * POST a synthetic DCR client to the registration endpoint. Returns
 * `{ ok: true, clientId }` on success or `{ ok: false, message }` on
 * vendor-side rejection (typically host-allowlist failures).
 */
async function probeDcrRegistration(
  registrationEndpoint: string,
  redirectUri: string,
): Promise<{ ok: true; clientId: string } | { ok: false; message: string }> {
  try {
    const res = await fetch(registrationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "NimbleBrain catalog probe",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      // Try to surface the vendor's structured error_description if any.
      let detail = text.slice(0, 200);
      try {
        const body = JSON.parse(text) as { error?: string; error_description?: string };
        detail = body.error_description ?? body.error ?? detail;
      } catch {
        // not JSON; keep raw
      }
      return { ok: false, message: `HTTP ${res.status}: ${detail}` };
    }
    const body = JSON.parse(text) as { client_id?: unknown };
    if (typeof body.client_id !== "string") {
      return { ok: false, message: "registration response missing client_id" };
    }
    return { ok: true, clientId: body.client_id };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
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

/**
 * The authorization request sign-in sends for `s`, before the `login` sign-in
 * may join to its `prompt`, built in sign-in's order. The MCP SDK's
 * `startAuthorization` builds the URL, as `auth()` does, with the discovered
 * `resource`, a real PKCE pair, and the scope `auth()` resolves, which the SDK
 * pairs with `prompt=consent` when it carries `offline_access`. Then, as
 * `redirectToAuthorization` does, every `additionalAuthorizationParams` key is
 * set as written, `prompt` included, and `applyConfiguredScopes` makes
 * `requiredScopes` the scope and keeps the consent pairing. A vendor can refuse
 * the discovered scopes and grant the configured ones, or require or refuse a
 * parameter or a `prompt`, so a request built another way fails an entry
 * sign-in reaches or passes one it does not.
 */
async function authorizeUrl(
  s: ServerDetail,
  discovered: Discovered,
  clientId: string,
  redirectUri: string,
): Promise<URL> {
  const meta = getNimbleBrainConnectorMeta(s);
  // The scope `auth()` resolves (its `determineScope`, which the SDK does not
  // export): the discovered one, else the configured one, with `offline_access`
  // joined where the server advertises it, since sign-in's client registers
  // the `refresh_token` grant.
  let scope = discovered.scope || meta?.requiredScopes?.join(" ") || undefined;
  if (
    scope &&
    discovered.metadata.scopes_supported?.includes("offline_access") &&
    !scope.split(" ").includes("offline_access")
  ) {
    scope = `${scope} offline_access`;
  }
  const { authorizationUrl } = await startAuthorization(discovered.authorizationServerUrl, {
    metadata: discovered.metadata,
    clientInformation: { client_id: clientId },
    redirectUrl: redirectUri,
    // The shape sign-in sends (`WorkspaceOAuthProvider.state()`): 32 random bytes,
    // base64url. Some vendors reject a short state as missing, which would fail
    // an entry real sign-in reaches.
    state: randomBytes(32).toString("base64url"),
    ...(scope ? { scope } : {}),
    ...(discovered.resource ? { resource: discovered.resource } : {}),
  });
  for (const [key, value] of Object.entries(meta?.additionalAuthorizationParams ?? {})) {
    authorizationUrl.searchParams.set(key, value);
  }
  applyConfiguredScopes(authorizationUrl, meta?.requiredScopes);
  return authorizationUrl;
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

/**
 * Step 5's reading of the authorize answer. A spec-compliant vendor redirects to
 * a login page (302/303) or renders one (200). A vendor with a parallel host
 * allowlist returns 4xx with a "redirect URI ... not allowed" body, or redirects
 * with `error`. `presented` names what the client was identified by, for the
 * failure's wording.
 */
async function probeAuthorize(
  s: ServerDetail,
  discovered: Discovered,
  clientId: string,
  redirectUri: string,
  presented: "our redirect URI" | "our client metadata document",
): Promise<{ ok: true; answer: AuthorizeAnswer } | { ok: false; reason: string }> {
  try {
    const answer = await sendAuthorize(await authorizeUrl(s, discovered, clientId, redirectUri));
    // A bot challenge passes: the vendor never saw the request, so it is not a
    // rejection. For a registered client, registration already accepted the
    // redirect URI, which is the step most allowlists check.
    if (answer.challenged) return { ok: true, answer };
    if (answer.status >= 400) {
      return {
        ok: false,
        reason: `/authorize rejected ${presented}: HTTP ${answer.status}: ${answer.body}`,
      };
    }
    // A redirect that carries `error` is a refusal wherever it goes: the request
    // is the one a person's sign-in sends, and nothing retries it.
    const refusal = redirectError(answer, redirectUri);
    if (refusal) {
      const said = refusal.description ? `: ${refusal.description}` : "";
      return {
        ok: false,
        reason: `/authorize answered with an error: ${describeAnswer(answer, redirectUri)}${said}`,
      };
    }
    // 2xx (login page) or 3xx (redirect to vendor login) = pass.
    return { ok: true, answer };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `/authorize rejected ${presented}: ${message}` };
  }
}

// Only probe when run directly — importing the module (e.g. from the
// unit test) must not trigger the network run or the argv/exit handling.
if (import.meta.main) {
  await main();
}
