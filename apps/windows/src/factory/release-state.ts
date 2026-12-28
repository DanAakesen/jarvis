import type { Releases } from "../chat/factory-data.ts";

type Release = Releases["releases"][number];

const testFlight = (environment: string) => environment.toLowerCase() === "ios-testflight";

/**
 * The service says what the evidence shows. A service from before that sends only the producer's status, so the same
 * rule as on iPhone applies: only outcomes its own runs and deployments prove are repeated.
 */
export function releaseState(r: Release, v: Releases, now = Date.now()): string {
  if (r.state) return r.state;
  const recorded = v.deployments.filter(d => d.releaseId === r.id), deployments = recorded.filter(d => !testFlight(d.environment));
  const runs = v.workflowRuns.filter(w => w.releaseId === r.id);
  const results = [
    ...runs.filter(w => /\bdeploy\b/i.test(w.workflow)).map(w => ({
      result: w.status === "completed" ? w.conclusion ?? "cancelled" : "", at: Date.parse(w.completedAt ?? w.startedAt ?? ""),
    })),
    ...deployments.map(d => ({ result: d.status === "success" || d.status === "failure" ? d.status : "", at: Date.parse(d.at) })),
  ];
  if (results.some(x => !x.result && now - x.at <= 3 * 3_600_000)) return "deploying";
  const newest = results.filter(x => x.result === "success" || x.result === "failure").sort((a, b) => b.at - a.at)[0];
  if (newest) return newest.result === "success" ? "released" : "failed";
  if (runs.some(w => w.workflow.startsWith("Upload TestFlight build ") && w.conclusion === "success")) return "released";
  if (recorded.length && !deployments.length) return "unconfirmed";
  return r.status === "released" || r.status === "failed" ? r.status : "unconfirmed";
}

/** The service's title, else a recorded tag or the commit subject. Never the commit hash. */
export function releaseTitle(r: Release, v: Releases): string | undefined {
  if (r.title) return r.title;
  const version = r.version.trim();
  if (version && version.toLowerCase() !== r.sha.toLowerCase()) return /^\d+$/.test(version) ? "Release " + version : version;
  return v.graph?.commits.find(c => c.sha === r.sha)?.message.split("\n")[0]?.trim() || undefined;
}
