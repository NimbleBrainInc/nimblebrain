import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listConnectorOverlays,
  materializeConnectorSkill,
  readConnectorSkillCandidates,
  readPersonalConnectorSkillCandidates,
  removeConnectorSkillsForServer,
} from "../../../src/skills/connector-skill-store.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) if (existsSync(d)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cskstore-"));
  dirs.push(d);
  return d;
}

const OVERLAY = `---
name: gmail-usage
description: How to use the Gmail connector
metadata:
  nimblebrain:
    loading-strategy: always
    priority: 30
---

Confirm the recipient before calling gmail__send.
`;

describe("materializeConnectorSkill", () => {
  it("keeps an overlay's explicit empty tool-affinity through the file, so it binds no tool", () => {
    const root = tmp();
    const res = materializeConnectorSkill({
      connectorSkillsDir: root,
      serverName: "gmail",
      overlayBody: `---
name: gmail-reference
description: Gmail reference material
metadata:
  nimblebrain:
    tool-affinity: []
---

Label syntax reference.
`,
      source: "connector:gmail@v0.2.0",
      now: "2026-01-01T00:00:00.000Z",
    });
    expect(res).not.toBeNull();
    const [candidate] = readConnectorSkillCandidates(root);
    expect(candidate?.toolAffinity).toEqual([]);
    expect(listConnectorOverlays(root)[0]?.toolAffinity).toEqual([]);
  });

  it("writes <server>/<skill>.md and re-stamps runtime fields + connector provenance", () => {
    const root = tmp();
    const res = materializeConnectorSkill({
      connectorSkillsDir: root,
      serverName: "gmail",
      overlayBody: OVERLAY,
      source: "connector:gmail@v0.2.0",
      now: "2026-01-01T00:00:00.000Z",
    });

    expect(res).not.toBeNull();
    expect(res!.skillName).toBe("gmail-usage");
    expect(res!.path).toBe(join(root, "gmail", "gmail-usage.md"));
    expect(existsSync(res!.path)).toBe(true);

    const written = readFileSync(res!.path, "utf-8");
    // Runtime fields are re-stamped regardless of what the overlay author declared:
    // dynamic loading + tool-affinity bound to THIS install's namespace.
    expect(written).toContain("loading-strategy: dynamic");
    expect(written).toContain("gmail__*");
    expect(written).toContain("origin: connector");
    expect(written).toContain("connector:gmail@v0.2.0");
    // The author's `always` strategy did NOT survive.
    expect(written).not.toContain("loading-strategy: always");
  });

  it("returns null on an unparseable overlay (non-fatal to the caller)", () => {
    const root = tmp();
    const res = materializeConnectorSkill({
      connectorSkillsDir: root,
      serverName: "gmail",
      overlayBody: "no frontmatter, just prose",
      source: "connector:gmail@v0.2.0",
      now: "2026-01-01T00:00:00.000Z",
    });
    expect(res).toBeNull();
  });

  it("returns null on a valid-frontmatter but empty-body overlay (no dedup-defeating no-op)", () => {
    const root = tmp();
    const emptyBody = `---
name: gmail-usage
description: Gmail connector guidance
metadata:
  nimblebrain:
    loading-strategy: dynamic
---

`;
    const res = materializeConnectorSkill({
      connectorSkillsDir: root,
      serverName: "gmail",
      overlayBody: emptyBody,
      source: "connector:gmail@v0.2.0",
      now: "2026-01-01T00:00:00.000Z",
    });
    expect(res).toBeNull();
    expect(existsSync(join(root, "gmail"))).toBe(false);
  });
});

describe("readConnectorSkillCandidates", () => {
  it("returns [] for a missing dir", () => {
    expect(readConnectorSkillCandidates(join(tmp(), "nope"))).toEqual([]);
  });

  it("loads materialized overlays as candidates scoped 'connector' with tool-affinity", () => {
    const root = tmp();
    materializeConnectorSkill({
      connectorSkillsDir: root,
      serverName: "gmail",
      overlayBody: OVERLAY,
      source: "connector:gmail@v0.2.0",
      now: "2026-01-01T00:00:00.000Z",
    });

    const candidates = readConnectorSkillCandidates(root);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.name).toBe("gmail-usage");
    expect(candidates[0]!.scope).toBe("connector");
    expect(candidates[0]!.toolAffinity).toEqual(["gmail__*"]);
    expect(candidates[0]!.body).toContain("Confirm the recipient");
  });

  it("binds a declared tool-affinity to the install's server namespace", () => {
    const root = tmp();
    const declared = OVERLAY.replace(
      "    priority: 30\n",
      "    priority: 30\n    tool-affinity:\n      - draft_email\n      - send_*\n",
    );
    expect(declared).toContain("draft_email");
    materializeConnectorSkill({
      connectorSkillsDir: root,
      serverName: "work-mail",
      overlayBody: declared,
      source: "connector:gmail@v0.2.0",
      now: "2026-01-01T00:00:00.000Z",
    });

    const candidates = readConnectorSkillCandidates(root);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.toolAffinity).toEqual(["work-mail__draft_email", "work-mail__send_*"]);
  });

  it("accepts a nimblebrain block that declares only tool-affinity", () => {
    const root = tmp();
    const affinityOnly = `---
name: gmail-usage
description: How to use the Gmail connector
metadata:
  nimblebrain:
    tool-affinity:
      - send_*
---

Confirm the recipient before sending.
`;
    const res = materializeConnectorSkill({
      connectorSkillsDir: root,
      serverName: "work-mail",
      overlayBody: affinityOnly,
      source: "connector:gmail@v0.2.0",
      now: "2026-01-01T00:00:00.000Z",
    });

    expect(res).not.toBeNull();
    expect(readFileSync(res!.path, "utf-8")).toContain("loading-strategy: dynamic");
    expect(readConnectorSkillCandidates(root)[0]!.toolAffinity).toEqual(["work-mail__send_*"]);
    expect(listConnectorOverlays(root)[0]!.toolAffinity).toEqual(["work-mail__send_*"]);
  });
});

describe("an overlay file that cannot be read as a skill", () => {
  it("is skipped by every reader, and the rest of the store is read", () => {
    const root = tmp();
    const good = materializeConnectorSkill({
      connectorSkillsDir: root,
      serverName: "gmail",
      overlayBody: OVERLAY,
      source: "connector:gmail@v0.2.0",
      now: "2026-01-01T00:00:00.000Z",
    });
    // Frontmatter that is not YAML throws in the parser.
    writeFileSync(join(root, "gmail", "broken.md"), "---\nname: [unclosed\n---\n\nBody.\n");

    expect(readConnectorSkillCandidates(root).map((c) => c.name)).toEqual(["gmail-usage"]);
    expect(listConnectorOverlays(root).map((o) => o.path)).toEqual([good!.path]);
    expect(
      readPersonalConnectorSkillCandidates(root, ["gmail"], (n) => `my_${n}`).map((c) => c.name),
    ).toEqual(["my_gmail:gmail-usage"]);
  });
});

describe("readPersonalConnectorSkillCandidates", () => {
  const wire = (name: string) => `my_${name}`;
  const overlay = (body: string, affinity = "") => `---
name: usage
description: How to use it
${affinity}---

${body}
`;
  const materialize = (root: string, serverName: string, overlayBody: string) =>
    materializeConnectorSkill({
      connectorSkillsDir: root,
      serverName,
      overlayBody,
      source: `plugin:${serverName}@test:usage`,
      now: "2026-01-01T00:00:00.000Z",
    });

  it("reads only the granted connections, each skill named and bound by its own connection", () => {
    const root = tmp();
    materialize(root, "mail", overlay("Mail guidance."));
    materialize(root, "notes", overlay("Notes guidance."));
    materialize(root, "calendar", overlay("Calendar guidance."));

    // Two connections whose skills share a name stay two skills.
    const candidates = readPersonalConnectorSkillCandidates(root, ["mail", "notes"], wire);
    expect(candidates.map((c) => [c.name, c.toolAffinity, c.body.trim()]).sort()).toEqual([
      ["my_mail:usage", ["my_mail__*"], "Mail guidance."],
      ["my_notes:usage", ["my_notes__*"], "Notes guidance."],
    ]);
    expect(readPersonalConnectorSkillCandidates(root, [], wire)).toEqual([]);
    expect(readPersonalConnectorSkillCandidates(join(root, "nope"), ["mail"], wire)).toEqual([]);
  });

  it("binds a declared tool-affinity under the wire source, and nothing outside its own server", () => {
    const root = tmp();
    const declared =
      "metadata:\n  nimblebrain:\n    tool-affinity:\n      - draft_email\n      - send_*\n";
    const written = materialize(root, "mail", overlay("Mail guidance.", declared));
    expect(readPersonalConnectorSkillCandidates(root, ["mail"], wire)[0]?.toolAffinity).toEqual([
      "my_mail__draft_email",
      "my_mail__send_*",
    ]);

    // A file edited to name another connection's tools binds none of them.
    const path = written!.path;
    writeFileSync(path, readFileSync(path, "utf-8").replace("mail__send_*", "crm__*"));
    expect(readConnectorSkillCandidates(root)[0]?.toolAffinity).toContain("crm__*");
    expect(readPersonalConnectorSkillCandidates(root, ["mail"], wire)[0]?.toolAffinity).toEqual([
      "my_mail__draft_email",
    ]);
  });
});

describe("removeConnectorSkillsForServer", () => {
  it("deletes the server's overlays and the now-empty dir", () => {
    const root = tmp();
    materializeConnectorSkill({
      connectorSkillsDir: root,
      serverName: "gmail",
      overlayBody: OVERLAY,
      source: "connector:gmail@v0.2.0",
      now: "2026-01-01T00:00:00.000Z",
    });
    expect(existsSync(join(root, "gmail"))).toBe(true);

    removeConnectorSkillsForServer(root, "gmail");
    expect(existsSync(join(root, "gmail"))).toBe(false);
    expect(readConnectorSkillCandidates(root)).toEqual([]);

    // Idempotent — removing an absent server is a no-op.
    expect(() => removeConnectorSkillsForServer(root, "gmail")).not.toThrow();
  });
});
