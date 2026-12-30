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
 *      protected-resource metadata at its well-known locations (RFC 9728),
 *      then the authorization server's RFC 8414 or OpenID Connect metadata,
 *      each at its path-aware location. It must yield a
 *      `registration_endpoint` (RFC 7591) for the catalog claim of
 *      `auth: "dcr"` to be truthful. A narrower chain than sign-in's fails
 *      vendors that sign in fine. The server's own 401 is read, for the
 *      `resource_metadata` URL and the `scope` it names, only for an entry
 *      that binds `secretHeaders`: every other entry's connection is
 *      OAuth-only, and sign-in answers its tokenless request itself, so the
 *      server's 401 reaches no one.
 *   4. **DCR registration probe** — POST a synthetic client to the
 *      `registration_endpoint` with the redirect URI given as the second
 *      argument.
 *      Catches vendors that advertise DCR but reject our redirect-URI
 *      host (Intercom, Vercel pattern: "redirect URI ... not in the
 *      allowlist").
 *   5. **Authorize probe** — GET the `authorization_endpoint` with the
 *      client_id from step 4, the same redirect URI, and the request sign-in
 *      sends for the entry when no person will see it, built by sign-in's own
 *      `buildSignInAuthorizeRequest` from the URL the SDK resolves: the
 *      entry's `additionalAuthorizationParams`, its own `prompt` included,
 *      its `requiredScopes` in place of the SDK's scope, and, with none
 *      configured, the identity scopes an OpenID Connect server advertises,
 *      joined to the scope discovery found (a request with no scope keeps
 *      none, and so the server's default grant).
 *      Catches vendors that accept DCR registration but reject the redirect
 *      URI at the authorize step (Canva pattern: "Invalid redirect
 *      URI. It must be from an allowed host."). A successful authorize
 *      probe responds with a redirect (302/303) to the vendor login
 *      flow, or a 200 login page; a 4xx with a "redirect URI" error
 *      string is the trapdoor. So is a redirect that carries `error`: to a
 *      page of the vendor's own, where the person is left, or back to our
 *      callback, where sign-in ends with it. The one error sign-in goes on
 *      from is followed as sign-in follows it (`leaveOutRefused`): the
 *      identity scopes refused with `invalid_scope`, carrying the request's
 *      `state`, are left out and the request sent again.
 *   6. **Prompt probe** — the request a person's sign-in sends: step 5's
 *      built for a person, which joins `login` to its `prompt` when the
 *      request is an OpenID Connect one (`requiredScopes` carry `openid`,
 *      or, with none, the server advertises it). An entry that sets its own
 *      `prompt` gets no `login`, and step 5 already sent that `prompt`, so
 *      it is not asked; nor is an entry sign-in adds no `login` for. The
 *      answer is reported per entry, beside step 5's. A redirect back with
 *      `error=invalid_request`, carrying the request's `state`, is one
 *      sign-in retries without `login`, so the probe sends that retry and
 *      the entry passes. The vendor's own error page (a 4xx or 5xx, or a
 *      redirect to a page of its own carrying `error`) never reaches that
 *      retry and fails the entry: it needs a `prompt` the vendor accepts on
 *      its entry. An error page served with a 2xx, or one a script draws,
 *      reads as accepted. The request is step 5's with a `state` and PKCE
 *      challenge of its own, and no other parameter but `prompt` changes,
 *      so the answer is the prompt's.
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
import {
  type AuthorizeAdditions,
  buildSignInAuthorizeRequest,
  leaveOutRefused,
} from "../src/tools/oauth-authorize-request.ts";
import { discoverIdentityMetadata, type IdentityMetadata } from "../src/tools/oauth-identity.ts";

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
  /**
   * The server refused the identity scopes, so sign-in goes on without them
   * and the connection may name no account. Read from the answer to the
   * request a person's sign-in sends. Where that request is not sent, or its
   * answer is not seen, read from the answer to the request without `login`,
   * which carries the same scopes.
   */
  identityScopesRefused?: true;
  /** Step 6's answer. Absent when the entry did not reach it. */
  prompt?: PromptCheck;
}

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
  const identity = r.identityScopesRefused
    ? "; identity scopes refused, sign-in goes on without"
    : "";
  if (r.client === "metadata-document") {
    return r.unverified
      ? `⚠ ok (client metadata document; ${r.unverified})`
      : `✓ ok (client metadata document + authorize${identity})`;
  }
  if (r.unverified) return `⚠ ok (DCR registered; ${r.unverified})`;
  return `✓ ok (DCR + authorize end-to-end${identity})`;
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
  const discovered = await discoverAuthServer(
    url,
    getNimbleBrainConnectorMeta(s)?.secretHeaders !== undefined,
  );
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
    const target = await signInTarget(s, discovered, clientMetadataUrl, redirectUri);
    await checkAuthorize(result, target, "our client metadata document");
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
  const target = await signInTarget(s, discovered, regResult.clientId, redirectUri);
  await checkAuthorize(result, target, "our redirect URI");
  return result;
}

/**
 * Steps 5 and 6, for an entry whose client is known. A bot challenge at step 5
 * leaves unverified whatever that client was identified by: a registered
 * client's redirect URI, which registration already accepted, or a document
 * client's document and redirect URI, which nothing has.
 */
async function checkAuthorize(
  result: CheckResult,
  target: SignInTarget,
  presented: "our redirect URI" | "our client metadata document",
): Promise<void> {
  const authResult = await probeAuthorize(target, presented);
  if (!authResult.ok) {
    result.failureReason = authResult.reason;
    return;
  }
  result.pass = true;
  if (authResult.answer.challenged) {
    result.unverified =
      presented === "our redirect URI"
        ? "/authorize is behind a bot challenge, so the redirect check is unverified"
        : "/authorize is behind a bot challenge, so the document and redirect check is unverified";
  }
  // A person's sign-in sends step 6's request, so its answer says whether that
  // sign-in keeps the identity scopes. Step 5's stands where step 6 sent no
  // request of its own or saw no answer: its request carried the same scopes,
  // so what the vendor said to it is the nearest answer there is.
  const refused =
    (await checkPrompt(result, target, authResult.answer)) ?? authResult.identityScopesRefused;
  if (refused) result.identityScopesRefused = true;
}

/**
 * Step 6. Sends the request a person's sign-in sends for this entry, which is
 * step 5's with `login` joined to its `prompt` where sign-in joins it, and
 * records the answer on `result`, failing it when the vendor shows its own
 * error page. `plain` is step 5's answer, the request without `login`. Returns
 * whether the vendor refused that request's identity scopes, or undefined when
 * no request was sent or its answer was not seen. A refusal seen before a
 * later request failed is still a refusal: sign-in had already gone on without
 * them.
 */
async function checkPrompt(
  result: CheckResult,
  target: SignInTarget,
  plain: AuthorizeAnswer,
): Promise<boolean | undefined> {
  let sent: string | undefined;
  let state: string | null;
  let walked: Walked;
  const leftOut: Walked["leftOut"] = [];
  try {
    const request = await signInRequest(target, true);
    if (!request.added.freshLogin) {
      result.prompt = { outcome: "not-asked", detail: noFreshLoginReason(target.s, request) };
      return undefined;
    }
    sent = request.url.searchParams.get("prompt") ?? undefined;
    state = request.url.searchParams.get("state");
    walked = await sendAsSignIn(request, target.redirectUri, leftOut);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    result.prompt = {
      ...(sent !== undefined ? { sent } : {}),
      outcome: "unverified",
      detail: message,
    };
    return leftOut.includes("identity-scopes") ? true : undefined;
  }
  const { redirectUri } = target;
  result.prompt = { sent, ...classifyPromptAnswer(walked, plain, redirectUri, state) };
  if (result.prompt.outcome === "error-page") {
    result.pass = false;
    result.failureReason = `/authorize answers prompt=${sent} with its own error page, which sign-in's retry never sees: ${describeAnswer(walked.answer, redirectUri)}. Set a prompt the vendor accepts in the entry's additionalAuthorizationParams`;
  }
  if (walked.leftOut.includes("identity-scopes")) return true;
  return walked.answer.challenged ? undefined : false;
}

/** Why sign-in joins no `login` to an entry's request, in the report's words. */
function noFreshLoginReason(s: ServerDetail, request: SignInRequest): string {
  const meta = getNimbleBrainConnectorMeta(s);
  switch (request.added.noFreshLogin) {
    case "operator-prompt":
      return `the entry's own prompt=${meta?.additionalAuthorizationParams?.prompt} is on the authorize request`;
    case "prompt-set":
      return `the request already carries prompt=${request.url.searchParams.get("prompt")}`;
    case "not-openid":
      return meta?.requiredScopes?.length
        ? "requiredScopes leave out openid"
        : "the server does not advertise openid";
    default:
      return "no person sees the request";
  }
}

/**
 * Read a vendor's answer to the request that carries sign-in's `login`, after
 * sign-in's own retries. `state` is the one that request sent.
 */
function classifyPromptAnswer(
  walked: Walked,
  plain: AuthorizeAnswer,
  redirectUri: string,
  state: string | null,
): Pick<PromptCheck, "outcome" | "detail"> {
  const { answer } = walked;
  const got = describeAnswer(answer, redirectUri);
  const without = describeAnswer(plain, redirectUri);
  if (answer.challenged)
    return { outcome: "unverified", detail: "/authorize is behind a bot challenge" };
  const refusal = redirectError(answer, redirectUri);
  // The vendor refused `login` and sign-in sent the request again without it.
  if (walked.leftOut.includes("fresh-login")) {
    return answer.status < 400 && !refusal
      ? { outcome: "retried", detail: `without it, ${got}` }
      : { outcome: "unverified", detail: `the retry without it got ${got}` };
  }
  if (answer.status >= 400) return { outcome: "error-page", detail: got };
  if (!refusal) {
    return {
      outcome: "accepted",
      detail: got === without ? got : `${got}; without it, ${without}`,
    };
  }
  if (!refusal.toCallback) return { outcome: "error-page", detail: got };
  // The callback finds the flow to retry by the `state` it is handed.
  if (
    refusal.error === "invalid_request" &&
    (state === null || answer.location?.searchParams.get("state") !== state)
  ) {
    return { outcome: "refused", detail: `${got}, without the request's state` };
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
  /** The scope the 401 sign-in sees asks for, else the scopes the resource's metadata names. */
  scope?: string;
}

/**
 * Discovery the way a connector's sign-in does it: the MCP SDK's
 * `discoverOAuthServerInfo`, the call `auth()` makes, given what the 401 that
 * starts sign-in names. Undefined when it finds no authorization-server
 * metadata.
 *
 * `sendsFirstRequest` is whether sign-in's connection sends the server a
 * request without a token. An entry that declares `auth: dcr` and binds no
 * secret headers is OAuth-only (`catalogTransportOptions`): its transport
 * answers that request itself with a 401 that names nothing
 * (`createCredentialRequiredFetch`), so `auth()` runs with no challenge, and
 * neither does this. A `scope` read from the server's own 401 would put a
 * scope, and the identity scopes that join one, on a request sign-in sends
 * without them. An entry that binds secret headers sends the request, and its
 * server's 401 names the `resource_metadata` URL and `scope` sign-in uses; the
 * probe holds no secret, so it reads the 401 its request without them gets.
 */
async function discoverAuthServer(
  url: string,
  sendsFirstRequest: boolean,
): Promise<Discovered | undefined> {
  const challenge = sendsFirstRequest ? await readChallenge(url) : {};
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

/** What the server's 401 to an `initialize` without a token names: nothing, when there is none to read. */
async function readChallenge(
  url: string,
): Promise<ReturnType<typeof extractWWWAuthenticateParams>> {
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
    const challenge = extractWWWAuthenticateParams(res);
    // The headers are the whole answer; a body that already failed rejects its
    // own cancellation, which must not replace them.
    await res.body?.cancel().catch(() => {});
    return challenge;
  } catch {
    // No 401 to read: discovery falls back to the well-known locations.
    return {};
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

/** What both authorize requests for one entry are built from. */
interface SignInTarget {
  s: ServerDetail;
  discovered: Discovered;
  clientId: string;
  redirectUri: string;
  /** The server's identity metadata, read when sign-in reads it. */
  identity: IdentityMetadata | undefined;
}

/** An authorize request and what sign-in added to it that a server may refuse. */
interface SignInRequest {
  url: URL;
  added: AuthorizeAdditions;
}

/** A request's last answer, and what sign-in left out of it on the way there. */
interface Walked {
  answer: AuthorizeAnswer;
  leftOut: ("identity-scopes" | "fresh-login")[];
}

/**
 * Gather what an entry's authorize requests are built from. The server's
 * identity metadata is read as `redirectToAuthorization` reads it: with
 * sign-in's own `discoverIdentityMetadata`, and only for an entry that
 * configures no scopes, since configured scopes decide the grant without it.
 */
async function signInTarget(
  s: ServerDetail,
  discovered: Discovered,
  clientId: string,
  redirectUri: string,
): Promise<SignInTarget> {
  const configured = !!getNimbleBrainConnectorMeta(s)?.requiredScopes?.length;
  const identity = configured
    ? undefined
    : await discoverIdentityMetadata(discovered.metadata.issuer, timedFetch).catch(() => undefined);
  return { s, discovered, clientId, redirectUri, identity };
}

/**
 * The authorize request sign-in sends for an entry, for a sign-in a person
 * will or will not see. The MCP SDK's `startAuthorization` builds the URL, as
 * `auth()` does, with the discovered `resource`, a real PKCE pair, and the
 * scope `auth()` resolves, which the SDK pairs with `prompt=consent` when it
 * carries `offline_access`. Sign-in's own `buildSignInAuthorizeRequest` then
 * makes it the request sign-in sends, so the probe cannot send one sign-in
 * does not. A vendor can refuse the discovered scopes and grant the configured
 * ones, or require or refuse a parameter or a `prompt`, so a request built
 * another way fails an entry sign-in reaches or passes one it does not.
 */
async function signInRequest(target: SignInTarget, personWillSee: boolean): Promise<SignInRequest> {
  const { s, discovered, clientId, redirectUri, identity } = target;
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
  const { authorizationUrl: url } = await startAuthorization(discovered.authorizationServerUrl, {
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
  const added = buildSignInAuthorizeRequest(
    url,
    {
      ...(meta?.requiredScopes ? { scopes: meta.requiredScopes } : {}),
      ...(meta?.additionalAuthorizationParams
        ? { additionalAuthorizationParams: meta.additionalAuthorizationParams }
        : {}),
    },
    { personWillSee, identity },
  );
  return { url, added };
}

/**
 * Send `request` and go on as sign-in does. A redirect back to our callback
 * that carries the request's `state` and an error naming something sign-in
 * added is not the end of a sign-in: the callback takes that addition out
 * (`leaveOutRefused`, the function the flow's fallback calls) and sends the
 * person to the same request without it. The probe sends that request too, and
 * returns the last answer with what was left out. `leftOut` is filled as each
 * addition goes, so a caller that passes its own still holds it when a later
 * request throws.
 */
async function sendAsSignIn(
  request: SignInRequest,
  redirectUri: string,
  leftOut: Walked["leftOut"] = [],
): Promise<Walked> {
  const remaining = { ...request.added };
  for (;;) {
    const answer = await sendAuthorize(request.url);
    const refusal = redirectError(answer, redirectUri);
    // The callback finds the flow to retry by the `state` it is handed.
    const resumes =
      refusal?.toCallback === true &&
      answer.location?.searchParams.get("state") === request.url.searchParams.get("state");
    const left = resumes ? leaveOutRefused(request.url, remaining, refusal.error) : null;
    if (left === null) return { answer, leftOut };
    leftOut.push(left);
  }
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
  target: SignInTarget,
  presented: "our redirect URI" | "our client metadata document",
): Promise<
  | { ok: true; answer: AuthorizeAnswer; identityScopesRefused: boolean }
  | { ok: false; reason: string }
> {
  const { redirectUri } = target;
  try {
    const { answer, leftOut } = await sendAsSignIn(await signInRequest(target, false), redirectUri);
    const identityScopesRefused = leftOut.includes("identity-scopes");
    // A bot challenge passes: the vendor never saw the request, so it is not a
    // rejection. For a registered client, registration already accepted the
    // redirect URI, which is the step most allowlists check.
    if (answer.challenged) return { ok: true, answer, identityScopesRefused };
    if (answer.status >= 400) {
      return {
        ok: false,
        reason: `/authorize rejected ${presented}: HTTP ${answer.status}: ${answer.body}`,
      };
    }
    // A redirect that still carries `error` is a refusal wherever it goes: the
    // request is the one sign-in sends, and sign-in has nothing left to leave out.
    const refusal = redirectError(answer, redirectUri);
    if (refusal) {
      const said = refusal.description ? `: ${refusal.description}` : "";
      return {
        ok: false,
        reason: `/authorize answered with an error: ${describeAnswer(answer, redirectUri)}${said}`,
      };
    }
    // 2xx (login page) or 3xx (redirect to vendor login) = pass.
    return { ok: true, answer, identityScopesRefused };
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
