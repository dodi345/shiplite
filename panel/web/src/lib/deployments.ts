import { ApiError, type AppDetail, type AppInfo, type Build, type Failure } from "../api";

// The history of the server and the failures that never reached it, as one list; and how often GitHub is asked.
// An engine before 0.8 sends no failures and no build: then only the history is left.

/** The same number as the server keeps. */
const SHOWN = 20;
/** GitHub ends a job after this. One that still "runs" was not asked about any more, for example without a connection. */
const LONGEST_BUILD_MS = 6 * 3_600_000;

export type DeploymentRow = {
  key: string;
  at: string;
  sha: string;
  title?: string;
  repository?: string;
  /** Absent for a failure that never became a version. */
  release?: string;
  result: string;
  error?: string;
  failure: Failure | null;
};

const time = (iso: string) => Date.parse(iso);

export function deploymentRows(app: AppDetail): DeploymentRow[] {
  const rows = [...app.history].reverse().map(
    (entry): DeploymentRow => ({
      ...entry,
      key: `${entry.at}-${entry.release}`,
      failure: null,
    }),
  );
  const failures = app.failures ?? [];
  if (failures.length === 0) return rows;

  /** The server gives a refusal and its entry in the history the same time. One of GitHub has no entry. */
  const entryOf = ({ sha, at, source }: Failure) =>
    rows.find(
      (row) =>
        source === "server" &&
        row.result === "failed" &&
        row.sha === sha &&
        time(row.at) === time(at),
    );
  const server = failures.filter(({ source }) => source === "server");
  const github = failures.filter(
    ({ source, sha, run }) =>
      source === "github" &&
      !server.some(
        (other) =>
          run !== null &&
          other.sha === sha &&
          other.run?.id === run.id &&
          other.run.attempt === run.attempt,
      ),
  );
  for (const failure of [...server, ...github]) {
    const entry = entryOf(failure);
    if (entry) entry.failure = failure;
    else
      rows.push({
        key: failure.id,
        at: failure.at,
        sha: failure.sha,
        title: failure.commitTitle ?? undefined,
        repository: app.repo?.fullName,
        result: "failed",
        failure,
      });
  }
  return rows.sort((a, b) => time(b.at) - time(a.at)).slice(0, SHOWN);
}

/** What is wrong with the latest deployment, until one succeeds. */
export function openFailure(app: AppDetail): Failure | null {
  const { failure } = app;
  if (!failure) return null;
  return app.failures?.find(({ id }) => id === failure.id) ?? { ...failure, evidence: [] };
}

const isBuilding = (build: Build | null | undefined): build is Build =>
  build?.status === "queued" || build?.status === "running";

export function runningBuild({ build }: Pick<AppInfo, "build">, now: number): Build | null {
  return isBuilding(build) && now - time(build.startedAt) < LONGEST_BUILD_MS ? build : null;
}

// ---- Asking GitHub, through the server ---------------------------------------------------------

export type BuildAnswer = { build: Build | null; failure: Failure | null };

/** Whether an open page of this app asks about its build. */
export const isWatched = (app: AppInfo | null, frozen: boolean): app is AppInfo =>
  app?.repo != null && app.build !== undefined && !frozen;

/** Until the next question, in ms; null = no other one. */
export function buildWait(
  answer: BuildAnswer | null,
  error: unknown,
  now = Date.now(),
): number | null {
  if (error !== null) return error instanceof ApiError && error.status === 404 ? null : 60_000;
  if (answer === null) return null;
  return runningBuild(answer, now) ? 15_000 : 60_000;
}
