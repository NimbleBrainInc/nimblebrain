import { describe, expect, test } from "bun:test";
import { skillDisplayName } from "../lib/skill-name";
import { describeCall } from "../lib/tool-display/describe";

describe("skillDisplayName", () => {
  test("reads a hyphenated name as words, with initialisms in capitals", () => {
    expect(skillDisplayName("meeting-recaps")).toBe("Meeting recaps");
    expect(skillDisplayName("usage")).toBe("Usage");
    expect(skillDisplayName("qa-rubric")).toBe("QA rubric");
    expect(skillDisplayName("q3-api-notes")).toBe("Q3 API notes");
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
    expect(skillDisplayName("")).toBe("");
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

  test("any other call's subject is untouched", () => {
    expect(call("files__read", { name: "meeting-recaps" }).headSubject).toBe("meeting-recaps");
  });
});
