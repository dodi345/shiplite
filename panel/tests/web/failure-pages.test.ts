import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AppDetail,
  type AppInfo,
  type Build,
  type Failure,
  getGithub,
} from "../../web/src/api";
import { buildWait } from "../../web/src/lib/deployments";
import { failureAction } from "../../web/src/lib/failure-action";
import { AppDetailPage } from "../../web/src/pages/AppDetail";
import { DeploymentsTab } from "../../web/src/pages/app/Deployments";
import { OverviewTab } from "../../web/src/pages/app/Overview";
import { SettingsTab } from "../../web/src/pages/app/Settings";
import { DeployStep } from "../../web/src/pages/new-app/DeployStep";
import { Progress } from "../../web/src/pages/new-app/Progress";
import { SessionProvider } from "../../web/src/session";
import { ConfirmProvider } from "../../web/src/ui/dialog";
import { JobProvider } from "../../web/src/ui/jobs";

vi.mock("../../web/src/toast", () => ({ useToast: () => ({}) }));
/** What the server has answered already, and how often each question is asked again. */
const server = vi.hoisted(() => ({
  apps: null as unknown[] | null,
  answer: (_load: unknown, _every: unknown): unknown => null,
  every: [] as unknown[],
}));
vi.mock("../../web/src/overview", () => ({
  useOverview: () => ({ data: server.apps && { apps: server.apps }, reload() {} }),
}));
vi.mock("../../web/src/pages/app/use-live", () => ({
  useLive: (load: unknown, every: unknown) => {
    server.every.push(every);
    return { data: server.answer(load, every), error: null, loading: false, reload() {} };
  },
}));
beforeEach(() => {
  server.apps = null;
  server.answer = () => null;
  server.every = [];
});
// The real one refuses to be drawn without a browser.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_: unknown, read: () => unknown) => read(),
}));

// The pages as they are drawn first: no effects run, so nothing is asked from the server.

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const RUN = { id: 12, attempt: 1, url: "https://github.com/contoh/toko/actions/runs/12" };
const failure = (id: string, minutes: number, extra: Partial<Failure> = {}): Failure => ({
  id,
  at: ago(minutes),
  source: "github",
  sha: `${id}00000`,
  commitTitle: `Commit ${id}`,
  branch: "main",
  known: true,
  title: `Sebab ${id}`,
  text: "Teks.",
  fix: `Langkah ${id}.`,
  action: null,
  step: null,
  run: RUN,
  count: 1,
  evidence: ["baris"],
  ...extra,
});
const build: Build = { ...RUN, status: "running", sha: "ccc", title: "Uji", startedAt: ago(2) };
const app = (extra: Partial<AppDetail> = {}): AppDetail => ({
  name: "toko",
  type: "node",
  runtime: { lang: "node", version: "24" },
  workers: [],
  domains: [],
  port: 4500,
  health: "/",
  memoryLimit: null,
  current: { release: "r1", sha: "aaa", at: ago(90) },
  previous: null,
  unit: { active: "active", sub: "running", restarts: 0, memoryBytes: 1, cpuNs: 1, since: null },
  healthCheck: { status: 200, ms: 3 },
  repo: { id: 7, fullName: "contoh/toko" },
  build: null,
  failure: null,
  failures: [],
  history: [{ release: "r1", sha: "aaa", at: ago(90), result: "ok" }],
  ...extra,
});
const failing = (...failures: Failure[]) => ({ failures, failure: failures[0] ?? null });
const html = (page: ReactElement, address = "/apps/toko") => {
  const inside = [ConfirmProvider, JobProvider].reduceRight<ReactNode>(
    (children, Provider) => createElement(Provider, null, children),
    page,
  );
  const session = {
    username: "budi",
    cfEmail: null,
    entry: "ip" as const,
    doorWarning: null,
    notice: null,
    role: "manager" as const,
    spaces: [{ id: "main", name: "Utama", frozen: false }],
    shared: false,
  };
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: [address] },
      // biome-ignore lint/correctness/noChildrenProp: a .ts file has no JSX
      createElement(SessionProvider, { session, active: "main", onSwitch() {}, children: inside }),
    ),
  );
};
const actions = { busy: false, onRollback() {} };
const overview = (of: AppDetail) => html(createElement(OverviewTab, { app: of, ...actions }));
const deployments = (of: AppDetail) => html(createElement(DeploymentsTab, { app: of, ...actions }));
const settings = (of: AppDetail) =>
  html(createElement(SettingsTab, { app: of, newKey: null, onNewKey() {} }));
const count = (text: string, part: string) => text.split(part).length - 1;

describe("where a failed deployment is explained", () => {
  const two = app(failing(failure("fff", 3), failure("eee", 30)));

  it("Ringkasan: one card, about the latest", () => {
    const text = overview(two);
    expect(text).toContain("Sebab fff");
    expect(text).toContain("Langkah fff.");
    expect(text).not.toContain("Sebab eee");
    expect(overview(app())).not.toContain("Salin laporan");
  });

  it("Deployment tab: the whole explanation only for the latest, the others can be opened", () => {
    const text = deployments(two);
    expect(count(text, "Yang perlu dilakukan")).toBe(1);
    expect(text).toContain("Langkah fff.");
    expect(text).toContain("<summary>Sebab eee</summary>");
    expect(text).not.toContain("<summary>Sebab fff</summary>");
    expect(text).not.toContain("Langkah eee.");
  });

  it("a static site that is down is not said to serve visitors", () => {
    const lastCheck = { up: false, status: 502, ms: 1, at: ago(1) };
    const site = app({ ...failing(failure("fff", 3)), type: "static", unit: null, lastCheck });
    for (const text of [overview(site), deployments(site)]) {
      expect(text).toContain("tidak dapat diakses");
      expect(text).not.toContain("melayani pengunjung");
    }
  });

  it("the page gives the Deployment tab what only the list of apps knows", () => {
    const site = app({ ...failing(failure("fff", 3)), type: "static", unit: null });
    server.apps = [
      { ...site, lastCheck: { up: false, status: 502, ms: 1, at: ago(1) } } as AppInfo,
    ];
    server.answer = (_, every) => (every === 15_000 ? site : null);
    const text = html(
      createElement(
        Routes,
        null,
        createElement(Route, { path: "/apps/:name/:tab?", element: createElement(AppDetailPage) }),
      ),
      "/apps/toko/deployments",
    );
    expect(text).toContain("Sebab fff");
    expect(text).toContain("Versi sebelumnya juga sedang tidak dapat diakses.");
  });

  it("the last step of a new app", () => {
    const at = ago(3);
    const first = app({
      ...failing(failure("fff", 3, { source: "server", at })),
      current: null,
      history: [],
      lastDeploy: { release: "r2", sha: "fff00000", at, result: "failed", error: "x" },
    });
    const byHand = createElement(DeployStep, {
      app: "toko",
      form: null,
      dns: [],
      detail: first,
      error: null,
      memory: {
        values: {},
        lines: {},
        plain: [],
        same: [],
        round: 0,
        choice: null,
        working: false,
      },
      remember() {},
    });
    const byGithub = createElement(Progress, {
      app: "toko",
      repo: { id: 7, fullName: "contoh/toko" },
      dns: [],
      detail: first,
      failed: first.lastDeploy ?? null,
      error: null,
      repository: { inspection: null, forget() {} } as unknown as Parameters<
        typeof Progress
      >[0]["repository"],
    });
    for (const page of [byHand, byGithub]) expect(html(page)).toContain("Sebab fff");
  });
});

it("a build that runs is shown on both pages; how long is not read out every minute", () => {
  for (const text of [overview(app({ build })), deployments(app({ build }))]) {
    expect(text).toContain("sudah 2 menit");
    const spoken = [...text.matchAll(/role="status"[^>]*>([^<]*)</g)].map(([, said]) => said);
    // The empty one is for the jobs of the panel.
    expect(spoken.filter(Boolean)).toEqual(["Sedang dibangun di GitHub"]);
  }
  expect(overview(app())).not.toContain("Sedang dibangun");
});

it("an app without a repository: one line about what is not shown, and how to change that", () => {
  const github = { state: "ok", app: null, repos: 1, problem: null };
  server.answer = (load) => (load === getGithub ? github : null);
  const missing = "Build yang gagal di GitHub belum ditampilkan di sini.";
  const text = deployments(app({ repo: null }));
  expect(count(text, missing)).toBe(1);
  expect(text).toContain("sudo shiplite github-link toko");
  expect(deployments(app())).not.toContain(missing);
  github.state = "none";
  expect(deployments(app({ repo: null }))).toContain('href="/connections/github"');
});

it("the page of an app asks about its build, as often as the build needs", () => {
  server.answer = (_, every) => (every === 15_000 ? app() : null);
  html(
    createElement(
      Routes,
      null,
      createElement(Route, { path: "/apps/:name", element: createElement(AppDetailPage) }),
    ),
  );
  expect(server.every).toContain(buildWait);
});

describe("the part of Pengaturan that the button for a broken connection opens", () => {
  const action = { kind: "github-link", value: null, manager: false } as const;

  it("has the words and the place of the button", () => {
    const button = failureAction(action, app(), { manager: true });
    const text = settings(app());
    const id = button?.to?.split("#")[1] ?? "none";
    const part = text.slice(text.indexOf(`id="${id}"`));
    expect(text).toContain(`id="${id}"`);
    expect(part).toMatch(/^[^<]*><header><div><h2>Sambungan GitHub<\/h2>/);
    expect(part.slice(0, part.indexOf("</section>"))).toContain(`>${button?.label}</button>`);
    expect(text).not.toContain("Buat kunci baru");
  });

  it("promises to send the secrets only if the server can do that", () => {
    expect(settings(app())).toContain("dikirim lagi ke GitHub");
    const byHand = settings(app({ repo: null }));
    expect(byHand).not.toContain("dikirim lagi ke GitHub");
    expect(byHand).toContain("Anda salin ke GitHub");
  });
});
