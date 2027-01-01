import type { Releases } from "../chat/factory-data.ts";

type Release = Releases["releases"][number];

const looks: Record<string, { label: string; tone: string }> = {
  current: { label: "current", tone: "positive" }, released: { label: "released", tone: "positive" },
  superseded: { label: "superseded", tone: "idle" }, deploying: { label: "deploying", tone: "caution" },
  failed: { label: "failed", tone: "critical" }, cancelled: { label: "cancelled", tone: "idle" },
  unconfirmed: { label: "unconfirmed", tone: "caution" }, merged: { label: "merged", tone: "idle" },
};
/** What a state reads as; one this app does not know is unconfirmed. */
export const stateLook = (state: string) => looks[state] ?? looks.unconfirmed!;

// The service's rule: only these deploys and production records reach production; an upload or preview does not.
const productionWorkflow = /^(?:runner )?deploy$/i;
const evidenceWorkflow = /^(?:runner )?deploy\b|^Upload TestFlight build \d+$|^Release$/i;
const settled = (result: string) => result === "success" || result === "failure";

/**
 * The service says what the evidence shows. A service from before that sends only the producer's status, which stays
 * "building" for most commits and read "released" after a TestFlight receipt check, so nothing is claimed that this
 * answer's own runs and deployment records do not show.
 */
export function releaseState(r: Release, v: Releases, now = Date.now()): string {
  if (r.state) return r.state;
  const results: { key: string; production: boolean; result: string; at: number }[] = [];
  const add = (key: string, production: boolean, result: string, at: string | undefined) => {
    const time = Date.parse(at ?? "");
    results.push({ key, production, at: time, result: result || (now - time <= 3 * 3_600_000 ? "running" : "none") });
  };
  for (const w of v.workflowRuns) {
    if (w.releaseId !== r.id || !evidenceWorkflow.test(w.workflow)) continue;
    add(/^Upload/i.test(w.workflow) ? "testflight" : w.workflow.toLowerCase(), productionWorkflow.test(w.workflow),
      w.status === "completed" ? w.conclusion || "none" : "", w.completedAt ?? w.startedAt);
  }
  const recorded = v.deployments.filter(d => d.releaseId === r.id);
  for (const d of recorded) {
    const environment = d.environment.toLowerCase();
    if (environment !== "ios-testflight") add("environment:" + environment, environment === "production", settled(d.status) ? d.status : "", d.at);
  }
  const targets = new Map<string, (typeof results)[number]>();
  for (const next of results.sort((a, b) => b.at - a.at)) {
    const known = targets.get(next.key);
    // A later cancelled or silent attempt does not undo an earlier proven result.
    if (!known || settled(next.result) && (known.result === "cancelled" || known.result === "none")) targets.set(next.key, next);
  }
  const all = [...targets.values()];
  if (all.some(t => t.result === "failure")) return "failed";
  if (all.some(t => t.production && t.result === "running")) return "deploying";
  if (all.some(t => t.production) && all.every(t => t.result === "success")) return "released";
  return !all.length && !recorded.length && r.status === "failed" ? "failed" : "unconfirmed";
}

/** The service's title, else a recorded tag or the commit subject. Never the commit hash. */
export function releaseTitle(r: Release, v: Releases): string | undefined {
  if (r.title) return r.title;
  const version = r.version.trim();
  if (version && version.toLowerCase() !== r.sha.toLowerCase()) return /^\d+$/.test(version) ? "Release " + version : version;
  return v.graph?.commits.find(c => c.sha === r.sha)?.message.split("\n")[0]?.trim() || undefined;
}

/** The title, or when the change was recorded. */
export const releaseName = (r: Release, v: Releases) => releaseTitle(r, v)
  ?? "Change from " + new Date(r.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
