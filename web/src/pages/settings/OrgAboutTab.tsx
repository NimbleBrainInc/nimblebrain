import { type ReactNode, useEffect, useState } from "react";
import type {
  AboutAgentRuntime,
  AboutBudgetedRuns,
  AboutModelGateway,
  AboutOutput,
} from "../../_generated/platform-schemas/about";
import { callToolWithoutWorkspace, getPlatformVersion } from "../../api/client";
import { parseToolResult } from "../../api/tool-result";
import { useChatConfigContext } from "../../context/ChatContext";
import { InlineError, Section, SettingsDashboardPage } from "./components";

/**
 * Org → About — what is running here, as four facts.
 *
 * Each fact comes from the component that owns it. The version and the
 * providers are the runtime's, from bootstrap. The agent, whether the gateway
 * enforces run limits, and who holds a run's budget are asked when the tab
 * opens (`nb__about`),
 * because a worker's agent answers for itself and bootstrap must stay fast.
 *
 * Role-exempt: any signed-in user can read it, so nothing here names a URL, a
 * host or a secret, and the tool sends none.
 */
export function OrgAboutTab() {
  const { version, buildSha } = getPlatformVersion();
  const { configuredProviders } = useChatConfigContext();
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

  const pending = error ? null : "…";

  return (
    <SettingsDashboardPage title="About">
      <Section flush>
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
          <Fact label="Version">
            <span className="font-mono">{version ?? "unknown"}</span>
            {buildSha && buildSha !== version ? (
              <span className="ml-2 font-mono text-muted-foreground">{buildSha}</span>
            ) : null}
          </Fact>
          <Fact label="Agent">{about ? agentLine(about.agentRuntime) : pending}</Fact>
          <Fact label="Gateway">
            {about ? gatewayLine(about.modelGateway, configuredProviders) : pending}
          </Fact>
          <Fact label="Budgets">{about ? BUDGETS_LINE[about.budgetedRuns] : pending}</Fact>
        </dl>
        {error ? <InlineError message={`Couldn't ask what runs turns: ${error}`} /> : null}
      </Section>
    </SettingsDashboardPage>
  );
}

/** The agent that runs turns, in one line. */
function agentLine({ title, probe }: AboutAgentRuntime): string {
  if (!probe) return title;
  if (probe.status === "not_answering") return `${title} · not answering`;
  const parts = [probe.agent ? `${probe.agent.name} ${probe.agent.version}` : title];
  if (probe.contract) parts.push(`contract ${probe.contract}`);
  parts.push(probe.status === "admitted" ? "admitted" : `refused: ${probe.reason}`);
  return parts.join(" · ");
}

/** Where model calls go, in one line: the gateway's providers, and whether it enforces run limits. */
function gatewayLine(gateway: AboutModelGateway, providers: string[]): string {
  if (!gateway.configured) return "None";
  const served = providers.join(", ");
  return gateway.enforcesGrants ? `${served} · enforces run limits` : served;
}

/** Who holds a run with a spend budget (spend accounts or an input-token cap). */
const BUDGETS_LINE: Record<AboutBudgetedRuns, string> = {
  runtime: "Held by the agent runtime",
  gateway: "Held by the gateway",
  native: "Run on the native engine",
  refused: "Refused: configure a model gateway",
};

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{children}</dd>
    </>
  );
}
