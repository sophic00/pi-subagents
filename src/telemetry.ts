import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Locate the Pi telemetry extension installed under `<agentDir>/extensions`.
 * pi-swarm opts into telemetry only for its own daemon/children; the behavior
 * is skipped when the extension is absent so standalone installs keep working.
 */
export function resolvePiSwarmTelemetryExtension(agentDir: string): string | null {
  if (process.env.PI_SWARM_NO_TELEMETRY === "1") return null;
  const candidates: string[] = [];
  const explicit = process.env.PI_SWARM_TELEMETRY_EXTENSION?.trim();
  if (explicit) candidates.push(explicit);
  candidates.push(join(agentDir, "extensions", "telemetry", "src", "index.ts"));
  candidates.push(join(agentDir, "extensions", "telemetry", "index.ts"));
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (existsSync(resolved)) return resolved;
  }
  return null;
}
