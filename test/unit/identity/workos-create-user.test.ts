/**
 * `WorkosIdentityProvider.createUser` through `manage_users`: the user is
 * created, joins the configured organization in the role picked, and is stored
 * locally; a refusal says why and leaves no half-made user.
 *
 * The SDK client is the real one over a fake fetch, so the tests cover the
 * requests it sends and the errors it makes of WorkOS's answers.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkOS } from "@workos-inc/node";
import type { WorkosAuth } from "../../../src/identity/instance.ts";
import { WorkosIdentityProvider } from "../../../src/identity/providers/workos.ts";
import type { OrgRole } from "../../../src/identity/types.ts";
import { UserStore } from "../../../src/identity/user.ts";
import { log } from "../../../src/observability/log.ts";
import { createManageUsersTool } from "../../../src/tools/user-tools.ts";
import { fakeFetch } from "../../helpers/fake-fetch.ts";
import { makeIdentity } from "../../helpers/identity.ts";
import { resultText } from "../../helpers/tool-result.ts";

const USERS = "POST /user_management/users";
const MEMBERSHIPS = "POST /user_management/organization_memberships";
const DELETE_USER = "DELETE /user_management/users/user_new";

const CREATED = {
  object: "user",
  id: "user_new",
  email: "sam@example.com",
  first_name: "Sam",
  last_name: "Example",
  email_verified: false,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
};

type Answer = [status: number, body: object];

let workDir: string;
let userStore: UserStore;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "nb-workos-create-"));
  userStore = new UserStore(workDir);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** Create sam@example.com as `caller` while WorkOS gives these answers. */
async function create(
  answers: Record<string, Answer>,
  options: { orgRole?: OrgRole; caller?: OrgRole; config?: Partial<WorkosAuth> } = {},
) {
  const provider = new WorkosIdentityProvider(
    { adapter: "workos", clientId: "client_test", organizationId: "org_test", ...options.config },
    userStore,
  );
  const calls: Array<{ call: string; body: unknown }> = [];
  // biome-ignore lint/complexity/useLiteralKeys: workos is private; bracket access is TypeScript's typed path to it
  provider["workos"] = new WorkOS("sk_test_fake", {
    fetchFn: fakeFetch(async (input, init) => {
      const call = `${init?.method} ${new URL(String(input)).pathname}`;
      calls.push({ call, body: init?.body ? JSON.parse(String(init.body)) : null });
      const [status, body] = answers[call] ?? [500, { message: `Unexpected ${call}` }];
      return Response.json(body, { status, headers: { "X-Request-ID": "req_test" } });
    }),
  });
  const tool = createManageUsersTool({
    getIdentity: () => makeIdentity({ id: "user_caller", orgRole: options.caller ?? "admin" }),
    userStore,
    provider,
  });
  const warn = spyOn(log, "warn").mockImplementation(() => {});
  try {
    const result = await tool.handler({
      action: "create",
      email: "sam@example.com",
      displayName: "Sam Example",
      ...(options.orgRole && { orgRole: options.orgRole }),
    });
    return { result, calls, logged: [...warn.mock.calls] };
  } finally {
    warn.mockRestore();
  }
}

/** The body WorkOS refuses a creation with, for these reasons. */
function creationError(...errors: Array<{ code: string; message?: string }>): Answer {
  return [400, { code: "user_creation_error", message: "Could not create user.", errors }];
}

describe("WorkOS createUser", () => {
  it.each<[OrgRole | undefined, OrgRole, string]>([
    [undefined, "member", "member"],
    ["member", "member", "member"],
    ["admin", "admin", "org-admin"],
  ])(
    "asked for role %s, adds the user to the organization as %s and lists them",
    async (orgRole, stored, roleSlug) => {
      const { result, calls } = await create(
        { [USERS]: [201, CREATED], [MEMBERSHIPS]: [201, {}] },
        { orgRole, config: { adminRoleSlugs: ["org-admin"] } },
      );
      expect(result.isError).toBe(false);
      expect(calls.map(({ call }) => call)).toEqual([USERS, MEMBERSHIPS]);
      expect(calls[1]?.body).toMatchObject({
        organization_id: "org_test",
        user_id: "user_new",
        role_slug: roleSlug,
      });
      expect(await userStore.list()).toMatchObject([
        { id: "user_new", email: "sam@example.com", displayName: "Sam Example", orgRole: stored },
      ]);
    },
  );

  it("asks WorkOS for nothing when the caller is not an org admin", async () => {
    const { result, calls } = await create({}, { caller: "member" });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
    expect(await userStore.list()).toEqual([]);
  });

  it("creates a member and no membership when no organization is configured", async () => {
    const { result, calls } = await create(
      { [USERS]: [201, CREATED] },
      { orgRole: "admin", config: { organizationId: undefined } },
    );
    expect(result.isError).toBe(false);
    expect(calls.map(({ call }) => call)).toEqual([USERS]);
    expect(await userStore.list()).toMatchObject([{ id: "user_new", orgRole: "member" }]);
  });

  it.each<[string, Answer, string]>([
    ["deletes the new user", [200, {}], "No user was created."],
    [
      "says the user is left when the delete fails too",
      [404, { message: "Not found." }],
      "The user was left in WorkOS: add them to the organization there.",
    ],
  ])("when the organization refuses them, %s", async (_what, deletion, outcome) => {
    const { result, calls, logged } = await create({
      [USERS]: [201, CREATED],
      [MEMBERSHIPS]: [
        400,
        {
          code: "invalid_request",
          message: "Could not add the user.",
          errors: [{ code: "invalid_role", message: "That role does not exist." }],
        },
      ],
      [DELETE_USER]: deletion,
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe(
      `Failed to create user: WorkOS did not add them to the organization: That role does not exist. ${outcome}`,
    );
    expect(calls.map(({ call }) => call)).toEqual([USERS, MEMBERSHIPS, DELETE_USER]);
    expect(await userStore.list()).toEqual([]);
    expect(logged.map(([message]) => message)).toEqual([
      "[workos] createOrganizationMembership failed",
    ]);
  });

  it("refuses an email a deactivated user holds, and asks WorkOS for nothing", async () => {
    await userStore.create({ id: "user_old", email: "Sam@example.com", displayName: "Sam" });
    await userStore.softDelete("user_old");
    const { result, calls } = await create({ [USERS]: [201, CREATED], [MEMBERSHIPS]: [201, {}] });
    expect(resultText(result)).toBe(
      'Failed to create user: A user with email "sam@example.com" already exists',
    );
    expect(calls).toEqual([]);
    expect(await userStore.list()).toMatchObject([{ id: "user_old" }]);
  });

  it("refuses an email WorkOS already holds, and adds no one to the organization", async () => {
    const { result, calls } = await create({
      [USERS]: creationError({
        code: "email_not_available",
        message: "This email is not available.",
      }),
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe(
      'Failed to create user: A user with email "sam@example.com" already exists in WorkOS. ' +
        "If they are not in this organization, add them to it in WorkOS.",
    );
    expect(calls.map(({ call }) => call)).toEqual([USERS]);
    expect(await userStore.list()).toEqual([]);
  });

  it("gives every other reason in WorkOS's words, or its code when it has none", async () => {
    const { result } = await create({
      [USERS]: creationError(
        { code: "invalid_email", message: "The email address is invalid." },
        { code: "some_new_code" },
      ),
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe(
      "Failed to create user: The email address is invalid. some_new_code",
    );
  });

  it("keeps the message of a refusal that lists no reasons", async () => {
    const { result } = await create({
      [USERS]: [403, { code: "policy_denied", message: "Sign-ups from this domain are blocked." }],
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe(
      "Failed to create user: Sign-ups from this domain are blocked.",
    );
  });

  it.each([
    ["with listed reasons", 400, "BadRequestException", ["email_not_available"]],
    ["with none", 403, "GenericServerException", []],
  ])(
    "logs a refusal %s by its kind, codes and request id, never WorkOS's words",
    async (_which, status, error, codes) => {
      const { result, logged } = await create({
        [USERS]: [
          status,
          {
            code: "user_creation_error",
            message: "Could not create sam@example.com.",
            ...(codes.length > 0 && {
              errors: codes.map((code) => ({ code, message: "sam@example.com is not available." })),
            }),
          },
        ],
      });
      expect(result.isError).toBe(true);
      expect(logged).toEqual([
        ["[workos] createUser failed", { error, codes, requestId: "req_test" }],
      ]);
    },
  );
});
