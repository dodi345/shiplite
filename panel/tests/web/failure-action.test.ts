import { readFileSync } from "node:fs";
import { matchPath } from "react-router";
import { describe, expect, it } from "vitest";
import type { AppInfo, Failure, FailureAction } from "../../web/src/api";
import { failureAction, failureReport, githubAddress } from "../../web/src/lib/failure-action";

const app = (extra: Partial<AppInfo> = {}): AppInfo => ({
  name: "toko",
  type: "php",
  runtime: { lang: "php", version: "8.4" },
  workers: [],
  domains: [],
  port: 4500,
  health: "/health",
  memoryLimit: "256M",
  current: { release: "r1", sha: "0000000", at: "2026-12-24T08:00:00.000Z" },
  previous: null,
  unit: null,
  healthCheck: null,
  repo: { id: 7, fullName: "contoh/toko" },
  ...extra,
});
const action = (kind: string, extra: Partial<FailureAction> = {}) =>
  ({ kind, value: null, manager: false, ...extra }) as FailureAction;
const KINDS = [
  "edit-manifest",
  "open-run",
  "variables",
  "runtime",
  "logs",
  "resources",
  "github-link",
  "domains",
  "database",
  "disk",
];
const RUN = "https://github.com/contoh/toko/actions/runs/12";

const source = (file: string) =>
  readFileSync(new URL(`../../web/src/${file}`, import.meta.url), "utf8");
const ROUTES = [...source("main.tsx").matchAll(/path="(\/[^"]*)"/g)].map(([, path]) => path ?? "");
const TABS = [...source("pages/AppDetail.tsx").matchAll(/^ {6}\["([a-z]*)", "/gm)].map(
  ([, tab]) => tab,
);

describe("the deployment file of an app", () => {
  const address = (separate: boolean, branch: string | null) =>
    failureAction(
      action("edit-manifest"),
      app({ repo: { id: 7, fullName: "contoh/toko", separate } }),
      {
        manager: true,
        branch,
      },
    )?.href;
  it("is its own one when the repository has several apps", () => {
    const files = "https://github.com/contoh/toko";
    expect(address(true, "main")).toBe(`${files}/edit/main/.shiplite/toko.json`);
    expect(address(true, null)).toBe(`${files}/blob/HEAD/.shiplite/toko.json`);
    expect(address(false, "main")).toBe(`${files}/edit/main/deploy.json`);
  });
});

describe("failureAction", () => {
  it.each(KINDS)("%s leads to a place that exists", (kind) => {
    const to = failureAction(action(kind), app(), { manager: true, run: RUN });
    expect(to?.label.length).toBeGreaterThan(3);
    expect([to?.to, to?.href].filter(Boolean)).toHaveLength(1);
    if (to?.href) return expect(to.href).toMatch(/^https:\/\/github\.com\/contoh\/toko\//);
    const path = (to?.to ?? "").split("#")[0] ?? "";
    expect(
      ROUTES.some((route) => matchPath(route, path)),
      path,
    ).toBe(true);
    const tab = matchPath("/apps/:name/:tab", path)?.params.tab;
    if (tab) expect(TABS).toContain(tab);
  });

  it("opens deploy.json on the branch of the build, or on the default branch", () => {
    const href = (branch: string | null, of = app()) =>
      failureAction(action("edit-manifest"), of, { manager: false, branch })?.href;
    // Half a character, left over from a cut.
    expect(href("fitur-\ud83d")).toBe("https://github.com/contoh/toko/blob/HEAD/deploy.json");
    expect(href("main")).toBe("https://github.com/contoh/toko/edit/main/deploy.json");
    expect(href("rilis/a b#c")).toBe(
      "https://github.com/contoh/toko/edit/rilis/a%20b%23c/deploy.json",
    );
    expect(href(null)).toBe("https://github.com/contoh/toko/blob/HEAD/deploy.json");
    expect(href("../../lain")).toBe("https://github.com/contoh/toko/blob/HEAD/deploy.json");
    // Not connected, but deployed from a repository that is known.
    const ref = { release: "r", sha: "a", at: "2026-12-25T00:00:00Z", repository: "contoh/lama" };
    expect(href(null, app({ repo: null, current: ref }))).toContain("github.com/contoh/lama/");
    expect(href(null, app({ repo: null }))).toBeUndefined();
    expect(href(null, app({ repo: { id: 1, fullName: "../x" } }))).toBeUndefined();
  });

  it("opens only addresses of GitHub", () => {
    for (const run of [
      "https://github.com.example.com/x",
      "http://github.com/x",
      "javascript:alert(1)",
      "https://github.com@example.com/",
      "https://example.com/https://github.com/",
      null,
    ]) {
      expect(githubAddress(run)).toBeNull();
      // The repository is known, so its list of builds still is a way on.
      expect(failureAction(action("open-run"), app(), { manager: true, run })?.href).toBe(
        "https://github.com/contoh/toko/actions",
      );
      expect(
        failureAction(action("open-run"), app({ repo: null }), { manager: true, run }),
      ).toBeNull();
    }
    expect(githubAddress(RUN)).toBe(RUN);
  });

  it("the value is only a word on the button, never a part of an address", () => {
    const value = "https://example.com/../x";
    for (const kind of KINDS) {
      const to = failureAction(action(kind, { value }), app(), { manager: true, run: RUN });
      expect(`${to?.to} ${to?.href}`).not.toContain("example.com");
    }
    expect(
      failureAction(action("runtime", { value: "PHP 8.3" }), app(), { manager: true }),
    ).toEqual({ label: "Pasang PHP 8.3", to: "/runtimes" });
  });

  it("someone without the right is told who can do it, and gets no button", () => {
    for (const kind of KINDS) {
      const to = failureAction(action(kind, { manager: true }), app(), {
        manager: false,
        run: RUN,
      });
      expect(to?.note, kind).toBe("Langkah ini hanya dapat dilakukan oleh pengelola server.");
      expect(to?.to ?? to?.href, kind).toBeUndefined();
    }
    // These pages are only for managers, whatever the engine says.
    for (const kind of ["runtime", "disk"])
      expect(failureAction(action(kind), app(), { manager: false })?.to).toBeUndefined();
    expect(failureAction(action("variables"), app(), { manager: false })).toEqual({
      label: "Buka Variabel",
      to: "/apps/toko/env",
    });
  });

  it("a full quota leads to the space of the app, where it is set", () => {
    const to = (space: string | null, manager: boolean) =>
      failureAction(action("disk", { manager: true }), app({ space }), { manager });
    expect(to("budi", true)).toEqual({ label: "Lihat jatah ruang", to: "/spaces/budi" });
    expect(to("../x", true)?.to).toBe("/spaces/..%2Fx");
    expect(to(null, true)?.to).toBe("/server");
    expect(to("budi", false)?.note).toBeDefined();
  });

  it("no button to a log that has nothing about it", () => {
    const to = (value: string | null, extra: Partial<AppInfo> = {}) =>
      failureAction(action("logs", { value }), app(extra), { manager: true })?.to;
    expect(to(null)).toBe("/apps/toko/logs");
    expect(to("antrean", { workers: ["antrean"] })).toBe("/apps/toko/logs");
    // The log page has nothing before the first version, and only knows the workers of the version that runs.
    expect(to(null, { current: null })).toBeUndefined();
    expect(to("antrean", { current: null, workers: ["antrean"] })).toBeUndefined();
    expect(to("antrean", { workers: ["surat"] })).toBeUndefined();
  });

  it("the part of the page about GitHub has the words of the button that leads there", () => {
    const to = failureAction(action("github-link"), app(), { manager: false });
    expect(to).toEqual({ label: "Perbarui sambungan GitHub", to: "/apps/toko/settings#github" });
  });

  it("a member reads the same words here and in a message", () => {
    const { note } = failureAction(action("disk"), app(), { manager: false }) ?? {};
    const monitor = readFileSync(new URL("../../src/monitor/monitor.ts", import.meta.url), "utf8");
    expect(monitor).toContain(` ${note}"`);
  });

  it("no button to a tab that the app does not have, or for a kind of a newer engine", () => {
    for (const kind of ["variables", "logs"])
      expect(
        failureAction(action(kind), app({ type: "static" }), { manager: true }),
        kind,
      ).toBeNull();
    expect(failureAction(action("sesuatu-baru"), app(), { manager: true })).toBeNull();
    expect(failureAction(action("constructor"), app(), { manager: true })).toBeNull();
    expect(failureAction(null, app(), { manager: true })).toBeNull();
  });
});

const failure: Failure = {
  id: "f1",
  at: "2026-12-25T08:00:00.000Z",
  source: "github",
  sha: "a1b2c3d4e5f6",
  commitTitle: "Perbarui paket",
  branch: "main",
  known: true,
  title: "Versi PHP tidak cocok",
  text: "Paket nette/schema hanya mendukung PHP 8.1 sampai 8.4.",
  fix: 'Ubah "php" menjadi "8.4" di deploy.json, lalu push.',
  action: null,
  step: "Pasang paket",
  run: { id: 12, attempt: 1, url: RUN },
  count: 3,
  evidence: ["Problem 1", "  - nette/schema requires php 8.1 - 8.4"],
};

it("the report has everything needed to ask someone else, and no address", () => {
  const report = failureReport(failure, app());
  for (const part of [
    "toko (PHP 8.4)",
    "GitHub",
    "a1b2c3d",
    "Pasang paket",
    "3 kali",
    failure.title,
    failure.text,
    failure.fix,
    "nette/schema requires",
  ])
    expect(report, part).toContain(part);
  expect(report).not.toContain("https://");
  const bare = failureReport({ ...failure, step: null, count: 1, evidence: [] }, app());
  expect(bare).not.toMatch(/null|undefined|Bukti|Langkah|kali/);
});
