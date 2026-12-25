import { describe, expect, it } from "vitest";
import { ApiError, type AppDetail, type Build, type Failure } from "../../web/src/api";
import {
  buildWait,
  deploymentRows,
  isWatched,
  openFailure,
  runningBuild,
} from "../../web/src/lib/deployments";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 25, 8, minute)).toISOString();
const entry = (sha: string, minute: number, result = "ok", error?: string) => ({
  release: `r${minute}`,
  sha,
  at: at(minute),
  result,
  title: `Commit ${sha}`,
  ...(error && { error }),
});
const failure = (
  id: string,
  sha: string,
  minute: number,
  extra: Partial<Failure> = {},
): Failure => ({
  id,
  at: at(minute),
  source: "github",
  sha,
  commitTitle: `Commit ${sha}`,
  branch: "main",
  known: true,
  title: `Sebab ${id}`,
  text: "Teks.",
  fix: "Langkah.",
  action: null,
  step: null,
  run: null,
  count: 1,
  evidence: ["baris"],
  ...extra,
});
const run = (id: number, attempt = 1) => ({
  id,
  attempt,
  url: `https://github.com/a/b/actions/runs/${id}`,
});
const build = (extra: Partial<Build> = {}): Build => ({
  id: 5,
  attempt: 1,
  status: "running",
  sha: "aaa",
  title: "Commit aaa",
  url: "https://github.com/a/b/actions/runs/5",
  startedAt: at(0),
  ...extra,
});
const app = (extra: Partial<AppDetail> = {}): AppDetail => ({
  name: "toko",
  type: "node",
  runtime: null,
  workers: [],
  domains: [],
  port: 4500,
  health: "/",
  memoryLimit: null,
  current: null,
  previous: null,
  unit: null,
  healthCheck: null,
  repo: { id: 1, fullName: "a/b" },
  history: [],
  ...extra,
});
const shown = (of: AppDetail) =>
  deploymentRows(of).map((row) => [row.sha, row.result, row.failure?.id ?? null]);

describe("history and failures at GitHub as one list", () => {
  it("an engine without failures: the history, newest first", () => {
    const history = [entry("aaa", 1), entry("bbb", 2, "failed", "x")];
    const rows = deploymentRows(app({ history }));
    expect(rows.map(({ sha }) => sha)).toEqual(["bbb", "aaa"]);
    expect(rows[0]).toMatchObject({ error: "x", failure: null });
  });

  it("is in order of time, whichever list it came from", () => {
    const history = [entry("aaa", 1), entry("ccc", 5), entry("ddd", 9, "failed", "x")];
    const failures = [
      failure("f3", "ddd", 9, { source: "server" }),
      failure("f2", "bbb", 7),
      failure("f1", "zzz", 3),
    ];
    expect(shown(app({ history, failures }))).toEqual([
      ["ddd", "failed", "f3"],
      ["bbb", "failed", "f2"],
      ["ccc", "ok", null],
      ["zzz", "failed", "f1"],
      ["aaa", "ok", null],
    ]);
    expect(deploymentRows(app({ history, failures }))[1]?.repository).toBe("a/b");
  });

  it("one failure that both the server and GitHub know is shown once", () => {
    const history = [entry("aaa", 4, "failed", "x")];
    const server = failure("s", "aaa", 4, { source: "server", run: run(5) });
    const github = failure("g", "aaa", 5, { run: run(5) });
    expect(shown(app({ history, failures: [github, server] }))).toEqual([["aaa", "failed", "s"]]);
    // Not even a history, because the lock was not free.
    expect(shown(app({ failures: [github, server] }))).toEqual([["aaa", "failed", "s"]]);
  });

  it("another attempt of the same commit is another failure", () => {
    const history = [entry("aaa", 4, "failed", "x")];
    const server = failure("s", "aaa", 4, { source: "server", run: run(5) });
    const again = failure("g", "aaa", 30, { run: run(5, 2) });
    expect(shown(app({ history, failures: [again, server] }))).toEqual([
      ["aaa", "failed", "g"],
      ["aaa", "failed", "s"],
    ]);
  });

  it("the same commit refused twice: each entry has its own cause", () => {
    const history = [entry("aaa", 1, "failed", "x"), entry("aaa", 8, "failed", "y")];
    const failures = [
      failure("new", "aaa", 8, { source: "server" }),
      failure("old", "aaa", 1, { source: "server" }),
    ];
    expect(shown(app({ history, failures }))).toEqual([
      ["aaa", "failed", "new"],
      ["aaa", "failed", "old"],
    ]);
  });

  it("a commit that was run again and fails at GitHub is not the attempt that the server refused", () => {
    const history = [entry("xxx", 1, "failed", "env belum diisi: DB_URL"), entry("yyy", 10)];
    const again = failure("npm", "xxx", 40);
    expect(shown(app({ history, failures: [again] }))).toEqual([
      ["xxx", "failed", "npm"],
      ["yyy", "ok", null],
      ["xxx", "failed", null],
    ]);
  });

  it("refused twice for one cause, then failed at GitHub: three rows, each at its own time", () => {
    const history = [entry("xxx", 1, "failed", "x"), entry("xxx", 5, "failed", "x")];
    const failures = [
      failure("npm", "xxx", 40),
      failure("env", "xxx", 5, { source: "server", count: 2 }),
    ];
    const rows = deploymentRows(app({ history, failures }));
    expect(rows.map((row) => [row.at, row.failure?.id])).toEqual([
      [at(40), "npm"],
      [at(5), "env"],
      [at(1), undefined],
    ]);
  });

  it("a refusal that is not in the history does not take the row of another one", () => {
    const history = [entry("xxx", 1, "failed", "x")];
    const failures = [
      failure("busy", "xxx", 6, { source: "server" }),
      failure("env", "xxx", 1, { source: "server" }),
    ];
    expect(
      deploymentRows(app({ history, failures })).map((row) => [row.at, row.failure?.id]),
    ).toEqual([
      [at(6), "busy"],
      [at(1), "env"],
    ]);
  });

  it("at one time: of two commits the right one, and nothing of GitHub", () => {
    const history = [entry("xxx", 1, "failed", "x"), entry("yyy", 1, "failed", "y")];
    const causes = (failures: Failure[]) =>
      deploymentRows(app({ history, failures }))
        .map(({ sha, failure: cause }) => `${sha} ${cause?.id ?? "-"}`)
        .sort();
    const server = { source: "server" } as const;
    expect(causes([failure("of-x", "xxx", 1, server)])).toEqual(["xxx of-x", "yyy -"]);
    expect(causes([failure("of-y", "yyy", 1, server)])).toEqual(["xxx -", "yyy of-y"]);
    expect(causes([failure("npm", "yyy", 1)])).toEqual(["xxx -", "yyy -", "yyy npm"]);
  });

  it("shows no more than 20", () => {
    const history = Array.from({ length: 20 }, (_, i) => entry(`h${i}`, i * 2));
    const failures = Array.from({ length: 20 }, (_, i) => failure(`f${i}`, `g${i}`, i * 2 + 1));
    expect(deploymentRows(app({ history, failures }))).toHaveLength(20);
  });
});

it("the open failure comes with its evidence if the engine sent it", () => {
  const { evidence, ...open } = failure("f1", "aaa", 1);
  expect(
    openFailure(app({ failure: open, failures: [failure("f1", "aaa", 1)] }))?.evidence,
  ).toEqual(evidence);
  expect(openFailure(app({ failure: open }))?.evidence).toEqual([]);
  expect(openFailure(app({ failure: null, failures: [failure("f1", "aaa", 1)] }))).toBeNull();
  expect(openFailure(app())).toBeNull();
});

it("a build that is waiting or running, but not one that nobody asked about any more", () => {
  const now = Date.parse(at(10));
  expect(runningBuild(app({ build: build() }), now)?.id).toBe(5);
  expect(runningBuild(app({ build: build({ status: "queued" }) }), now)?.id).toBe(5);
  for (const status of ["ok", "failed", "cancelled"] as const)
    expect(runningBuild(app({ build: build({ status }) }), now)).toBeNull();
  expect(runningBuild(app({ build: build() }), now + 7 * 3_600_000)).toBeNull();
  expect(runningBuild(app({ build: null }), now)).toBeNull();
  expect(runningBuild(app(), now)).toBeNull();
});

describe("asking about the build", () => {
  it("only for an app with a repository, on an engine that knows builds, in a space that is in use", () => {
    expect(isWatched(app({ build: null }), false)).toBe(true);
    expect(isWatched(app({ build: null }), true)).toBe(false);
    expect(isWatched(app({ build: null, repo: null }), false)).toBe(false);
    expect(isWatched(app(), false)).toBe(false);
    expect(isWatched(null, false)).toBe(false);
  });

  it("every minute, every 15 seconds while it runs, and never again if the route is unknown", () => {
    const answer = (of: Build | null) => ({ build: of, failure: null });
    expect(buildWait(answer(null), null)).toBe(60_000);
    expect(buildWait(answer(build({ status: "ok" })), null)).toBe(60_000);
    const now = Date.parse(at(3));
    expect(buildWait(answer(build()), null, now)).toBe(15_000);
    expect(buildWait(answer(build({ status: "queued" })), null, now)).toBe(15_000);
    expect(buildWait(answer(build()), new ApiError(502, "x"))).toBe(60_000);
    expect(buildWait(null, new ApiError(404, "x"))).toBeNull();
    // Stored as running, but not looked at any more: nothing will change soon.
    const old = Date.parse(at(0)) + 7 * 3_600_000;
    expect(buildWait(answer(build()), null, old)).toBe(60_000);
    // Nothing is asked for this app.
    expect(buildWait(null, null)).toBeNull();
  });
});
