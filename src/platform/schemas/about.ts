import { type Static, Type } from "@sinclair/typebox";
import { StringEnum } from "./_shared.ts";

// ── nb__about ──────────────────────────────────────────────────────────────
//
// What runs this installation's turns and where their model calls go, each
// fact asked of the component that owns it when the tool is called: the
// default agent runtime's agent over a probe, and the model gateway's latest
// answer to `GET /providers`. Read by the org settings About tab, which any
// signed-in person can open, so nothing here names a URL, a host or a secret.

export const AboutInput = Type.Object({}, { additionalProperties: false });
export type AboutInput = Static<typeof AboutInput>;

/** The agent as it names itself at `initialize` (ACP's `agentInfo`). */
export const AboutAgent = Type.Object({
  name: Type.String(),
  version: Type.String(),
});
export type AboutAgent = Static<typeof AboutAgent>;

/** The agent answered, and this runtime drives it. */
export const AboutProbeAdmitted = Type.Object({
  status: Type.Literal("admitted"),
  agent: Type.Optional(AboutAgent),
  /** The contract version the agent announces, for a driver whose agent announces one. */
  contract: Type.Optional(Type.String()),
});

/** The agent answered, and its driver refuses it: a run on it would end before its session. */
export const AboutProbeRefused = Type.Object({
  status: Type.Literal("refused"),
  code: Type.Literal("agent_contract_mismatch"),
  /** The driver's reason, as a person reads it. */
  reason: Type.String(),
  agent: Type.Optional(AboutAgent),
  contract: Type.Optional(Type.String()),
});

/** The agent did not answer within the probe's time. */
export const AboutProbeNotAnswering = Type.Object({
  status: Type.Literal("not_answering"),
  code: Type.Literal("agent_unreachable"),
  /**
   * The runtime's own words for it (`Claude Code isn't answering. Start it …`),
   * naming the fix when its driver has one. Absent when the probe timed out.
   */
  message: Type.Optional(Type.String()),
});

export const AboutProbe = Type.Union([
  AboutProbeAdmitted,
  AboutProbeRefused,
  AboutProbeNotAnswering,
]);
export type AboutProbe = Static<typeof AboutProbe>;

/** The runtime every run executes on unless the door routes it elsewhere (`execution.default`). */
export const AboutAgentRuntime = Type.Object({
  id: Type.String(),
  /** The name a person knows it by (`Native engine`, `Claude Code`); its id when it has none. */
  title: Type.String(),
  /** `in_process`: the runtime's own loop, nothing to ask. `worker`: an agent it dials. */
  kind: StringEnum(["in_process", "worker"] as const),
  /** For a worker, what its agent answered just now. */
  probe: Type.Optional(AboutProbe),
});
export type AboutAgentRuntime = Static<typeof AboutAgentRuntime>;

/** The installation's model gateway, as it last answered `GET /providers`. */
export const AboutModelGateway = Type.Object({
  configured: Type.Boolean(),
  /** Whether its latest answer came back. Absent when none is configured. */
  answering: Type.Optional(Type.Boolean()),
  /** The providers it serves, once it has answered. */
  providers: Type.Optional(Type.Array(Type.String())),
  /** Whether it holds a run to the grant its credential carries, once it has answered. */
  enforcesGrants: Type.Optional(Type.Boolean()),
});
export type AboutModelGateway = Static<typeof AboutModelGateway>;

export const AboutOutput = Type.Object({
  agentRuntime: AboutAgentRuntime,
  modelGateway: AboutModelGateway,
});
export type AboutOutput = Static<typeof AboutOutput>;
