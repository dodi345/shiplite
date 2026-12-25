import type { AppCertificates } from "../api";

// The HTTPS certificates of an app after a deployment: a new domain cannot be opened until Caddy has one.

export type CertificateStage =
  | { stage: "waiting" | "ready" | "unknown" }
  | { stage: "failed"; domains: string[]; reason: string };

/** null = not known (yet), which is never "ready". */
export function certificateStage(answer: AppCertificates | null): CertificateStage {
  const domains = answer?.domains ?? [];
  if (domains.length === 0) return { stage: "unknown" };
  if (domains.some(({ state }) => state === "waiting")) return { stage: "waiting" };
  const failed = domains.filter(({ state }) => state === "failed");
  if (failed.length === 0) return { stage: "ready" };
  const reasons = failed.flatMap(({ reason }) => (reason === null ? [] : [reason]));
  return {
    stage: "failed",
    domains: failed.map(({ domain }) => domain),
    reason: [...new Set(reasons)].join(" "),
  };
}

const MAX_FAILURES = 5;
/** `failures` = requests in a row without an answer: an older engine never gives one. */
export const mayAskAgain = ({ stage }: CertificateStage, failures: number): boolean =>
  stage !== "ready" && stage !== "failed" && failures < MAX_FAILURES;

/** Later than this the engine calls it failed, and the monitor has an alert about it. */
const RECENT_MS = 15 * 60_000;
export const isRecentDeploy = (at: string | undefined, now: number): boolean =>
  at !== undefined && now - Date.parse(at) < RECENT_MS;
