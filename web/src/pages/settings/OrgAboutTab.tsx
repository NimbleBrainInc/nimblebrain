import { type ReactNode, useEffect, useState } from "react";
import type {
  AboutAgentRuntime,
  AboutModelGateway,
  AboutOutput,
  AboutProbe,
} from "../../_generated/platform-schemas/about";
import { callToolWithoutWorkspace, getPlatformVersion } from "../../api/client";
import { parseToolResult } from "../../api/tool-result";
import { InlineError, Section, SettingsDashboardPage } from "./components";

/**
 * Org → About — what is running here: the runtime's version, what runs turns,
 * and where their model calls go.
 *
 * Each fact comes from the component that owns it. The version is the
 * runtime's own, from bootstrap. The agent runtime and the model gateway are
 * asked when the tab opens (`nb__about`), because a worker's agent and the
 * gateway answer for themselves and bootstrap must stay fast.
 *
 * Role-exempt: any signed-in user can read it, so nothing here names a URL, a
 * host or a secret, and the tool sends none.
 */
export function OrgAboutTab() {
  const { version, buildSha } = getPlatformVersion();
  const [about, setAbout] = useState<AboutOutput | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    callToolWithoutWorkspace("nb", "about", {})
      .then((res) => {
        if (!cancelled) setAbout(parseToolResult<AboutOutput>(res));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <SettingsDashboardPage title="About" description="What is running here.">
      <Section title="Runtime" flush>
        <Facts>
          <Fact label="Version" mono>
            {version ?? "unknown"}
          </Fact>
          {buildSha && buildSha !== version ? (
            <Fact label="Build" mono>
              {buildSha}
            </Fact>
          ) : null}
        </Facts>
      </Section>
      {error ? (
        <Section title="Execution">
          <InlineError message={`Couldn't ask what runs turns: ${error}`} />
        </Section>
      ) : about ? (
        <>
          <AgentRuntimeSection runtime={about.agentRuntime} />
          <ModelGatewaySection gateway={about.modelGateway} />
        </>
      ) : (
        <Section title="Agent runtime">
          <p className="text-sm text-muted-foreground" role="status">
            Asking…
          </p>
        </Section>
      )}
    </SettingsDashboardPage>
  );
}

function AgentRuntimeSection({ runtime }: { runtime: AboutAgentRuntime }) {
  return (
    <Section title="Agent runtime" description="What runs each turn.">
      <Facts>
        <Fact label="Runtime">{runtime.title}</Fact>
        <Fact label="Runs">
          {runtime.kind === "worker" ? "On a worker this runtime dials" : "In this process"}
        </Fact>
        {runtime.probe ? <ProbeFacts probe={runtime.probe} /> : null}
      </Facts>
    </Section>
  );
}

function ProbeFacts({ probe }: { probe: AboutProbe }) {
  if (probe.status === "not_answering") {
    return (
      <Fact label="Status">
        <span className="text-warning">Not answering</span>
        {probe.message ? (
          <span className="block text-muted-foreground">{probe.message}</span>
        ) : null}
      </Fact>
    );
  }
  return (
    <>
      <Fact label="Agent" mono>
        {probe.agent ? `${probe.agent.name} ${probe.agent.version}` : "unnamed"}
      </Fact>
      {probe.contract ? (
        <Fact label="Contract" mono>
          {probe.contract}
        </Fact>
      ) : null}
      <Fact label="Status">
        {probe.status === "admitted" ? (
          <span className="text-success">Admitted</span>
        ) : (
          <>
            <span className="text-destructive">Refused</span>
            <span className="block text-muted-foreground">{probe.reason}</span>
          </>
        )}
      </Fact>
    </>
  );
}

function ModelGatewaySection({ gateway }: { gateway: AboutModelGateway }) {
  return (
    <Section title="Model gateway" description="Where model calls go.">
      {gateway.configured ? (
        <Facts>
          <Fact label="Gateway">
            {gateway.answering ? (
              <span className="text-success">Answering</span>
            ) : (
              <span className="text-warning">Not answering</span>
            )}
          </Fact>
          <Fact label="Providers">
            {gateway.providers
              ? gateway.providers.length > 0
                ? gateway.providers.join(", ")
                : "None"
              : "Not yet known"}
          </Fact>
          {gateway.providers ? (
            <Fact label="Run grants">{gateway.enforcesGrants ? "Enforced" : "Not enforced"}</Fact>
          ) : null}
        </Facts>
      ) : (
        <p className="text-sm text-muted-foreground">
          None configured. Model calls go to each provider directly.
        </p>
      )}
    </Section>
  );
}

function Facts({ children }: { children: ReactNode }) {
  return <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">{children}</dl>;
}

function Fact({ label, mono, children }: { label: string; mono?: boolean; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={mono ? "font-mono" : undefined}>{children}</dd>
    </>
  );
}
