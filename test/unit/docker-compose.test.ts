import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// A local model's URL names the host as `host.docker.internal`. The platform
// writes it and the agent worker calls it, so both must resolve that name, on
// Linux too, where only the `host-gateway` mapping makes it.

const compose = Bun.YAML.parse(
  readFileSync(join(import.meta.dir, "../../docker-compose.yml"), "utf8"),
) as { services: Record<string, { extra_hosts?: string[] }> };

describe("docker-compose.yml", () => {
  for (const service of ["platform", "agent"]) {
    test(`${service} reaches the host as host.docker.internal`, () => {
      expect(compose.services[service]?.extra_hosts).toContain("host.docker.internal:host-gateway");
    });
  }
});
