import { describe, expect, test } from "bun:test";
import { ownDescription, skillDisplayName } from "../lib/skill-name";
import { aggregateGroup } from "../lib/tool-display/aggregate";
import { describeCall } from "../lib/tool-display/describe";

describe("skillDisplayName", () => {
  test("reads a hyphenated name as words, with initialisms in capitals", () => {
    expect(skillDisplayName("meeting-recaps")).toBe("Meeting recaps");
    expect(skillDisplayName("usage")).toBe("Usage");
    expect(skillDisplayName("qa-rubric")).toBe("QA rubric");
    expect(skillDisplayName("q3-api-notes")).toBe("Q3 API notes");
    expect(skillDisplayName("db-query-charts")).toBe("DB query charts");
  });

  test("writes a product's name as its owner does", () => {
    expect(skillDisplayName("my_github-mcp:github-direct")).toBe("GitHub direct");
    expect(skillDisplayName("sync-hubspot-deals")).toBe("Sync HubSpot deals");
    expect(skillDisplayName("googlecalendar")).toBe("Google Calendar");
  });

  test("shows only the skill's own name of one a plugin brings", () => {
    expect(skillDisplayName("plugin:notes@acme:meeting-recaps")).toBe("Meeting recaps");
    expect(skillDisplayName("connector:helpdesk:reply-tone")).toBe("Reply tone");
    expect(skillDisplayName("my_gmail:drafting")).toBe("Drafting");
  });

  test("keeps the path that tells two of a server's skills apart", () => {
    expect(skillDisplayName("connector:acme:billing/usage")).toBe("Billing / Usage");
    expect(skillDisplayName("connector:acme:crm/usage")).toBe("CRM / Usage");
  });

  test("leaves a name in any other form as it is", () => {
    expect(skillDisplayName("Release Notes")).toBe("Release Notes");
    expect(skillDisplayName("SKILL_v2")).toBe("SKILL_v2");
    // A colon in a name of a server's own is part of it, prefixed or not.
    expect(skillDisplayName("release:notes")).toBe("release:notes");
    expect(skillDisplayName("connector:acme:release:notes")).toBe("connector:acme:release:notes");
    expect(skillDisplayName("")).toBe("");
  });
});

describe("ownDescription", () => {
  test("is what the author wrote, unless it only repeats the name", () => {
    expect(ownDescription({ name: "refund-rules", description: "When to refund" })).toBe(
      "When to refund",
    );
    expect(ownDescription({ name: "refund-rules", description: "refund-rules" })).toBeUndefined();
    expect(ownDescription({ name: "refund-rules", description: "Refund rules" })).toBeUndefined();
    expect(ownDescription({ name: "refund-rules" })).toBeUndefined();
  });
});

describe("a call that loads a skill", () => {
  const call = (name: string, input: Record<string, unknown>) =>
    describeCall({ id: "t1", name, status: "done", input });

  test("names the skill as the UI does, and keeps its input as sent", () => {
    const d = call("nb__use_skill", { name: "plugin:notes@acme:meeting-recaps" });
    expect(d.headSubject).toBe("Meeting recaps");
    expect(d.input[0]?.display).toBe("plugin:notes@acme:meeting-recaps");
    expect(call("skills__activate", { id: "/work/skills/house-style.md" }).headSubject).toBe(
      "House style",
    );
    // A catalog name with a path is not a file: its path stays.
    expect(call("nb__use_skill", { name: "connector:acme:billing/usage" }).headSubject).toBe(
      "Billing / Usage",
    );
  });

  test("reads the same in a group's rows, and two skills of one name are not one subject", () => {
    const a = call("nb__use_skill", { name: "connector:acme:usage" });
    const b = call("nb__use_skill", { name: "connector:helpdesk:usage" });
    expect([a.summary, b.summary]).toEqual(["Usage", "Usage"]);
    expect(a.input[0]?.display).toBe("connector:acme:usage");
    expect(aggregateGroup([a, b]).subject).toBeNull();
    expect(aggregateGroup([a, a]).subject).toBe("Usage");
  });

  test("any other call's subject is untouched", () => {
    expect(call("files__read", { name: "meeting-recaps" }).headSubject).toBe("meeting-recaps");
  });
});
