import { expect, it } from "vitest";
import type { Alert, AppInfo } from "../../web/src/api";
import {
  appStatus,
  backupResult,
  homeAlerts,
  isRunning,
  visitorsText,
} from "../../web/src/pages/app/status";

const ref = { release: "r1", sha: "a1b2c3d", at: "2026-12-22T10:00:00.000Z" };
const app = (extra: Partial<AppInfo> = {}): AppInfo => ({
  name: "toko",
  type: "node",
  runtime: { lang: "node", version: "24" },
  workers: [],
  domains: [],
  port: 4500,
  health: "/health",
  memoryLimit: "256M",
  current: ref,
  previous: null,
  lastDeploy: { ...ref, result: "ok" },
  unit: { active: "active", sub: "running", restarts: 0, memoryBytes: 1, cpuNs: 1, since: null },
  healthCheck: { status: 200, ms: 3 },
  ...extra,
});
const failed = { ...ref, release: "r2", result: "failed", error: "x" };
const unit = (active: string) => ({ ...app().unit, active }) as AppInfo["unit"];

it("status aplikasi: keadaan yang berjalan lebih penting daripada deployment terakhir", () => {
  const cases: [Partial<AppInfo>, string, string, boolean][] = [
    [{}, "ok", "Berjalan", true],
    [{ lastDeploy: failed }, "warn", "Deployment gagal", true],
    [{ unit: unit("failed"), lastDeploy: failed }, "bad", "Tidak berjalan", false],
    [{ unit: unit("activating") }, "warn", "Sedang dimulai", false],
    [{ healthCheck: { status: 0, ms: 0 } }, "bad", "Tidak merespons", false],
    [{ healthCheck: { status: 500, ms: 9 } }, "bad", "Tidak merespons", false],
    [
      { type: null, current: null, unit: null, lastDeploy: null },
      "off",
      "Menunggu deployment",
      false,
    ],
    [
      { type: null, current: null, unit: null, lastDeploy: failed },
      "bad",
      "Deployment gagal",
      false,
    ],
    // Tipe dari Shiplite yang lebih baru: tidak dipantau panel ini.
    [{ type: null, unit: null }, "off", "Tidak dipantau", false],
  ];
  for (const [extra, status, label, running] of cases) {
    expect(appStatus(app(extra))).toEqual({ status, label });
    expect(isRunning(app(extra))).toBe(running);
  }
});

it("situs statis memakai hasil pemeriksaan terakhir", () => {
  const site = { type: "static" as const, unit: null, healthCheck: null };
  const check = (up: boolean) => ({ up, status: up ? 200 : 404, ms: 1, at: ref.at });
  expect(appStatus(app(site)).label).toBe("Berjalan");
  expect(appStatus(app({ ...site, lastCheck: check(true) })).label).toBe("Berjalan");
  expect(appStatus(app({ ...site, lastCheck: check(false) }))).toEqual({
    status: "bad",
    label: "Tidak dapat diakses",
  });
});

it("cadangan: belum diatur, belum pernah, berhasil, dan satu aplikasi gagal", () => {
  const backup = (extra: object | null) =>
    app({
      backup: extra && {
        enabled: true,
        lastAt: null,
        ok: null,
        bytes: null,
        error: null,
        lastSuccessAt: null,
        ...extra,
      },
    });
  const at = (day: number) => `2026-12-${day}T03:00:00.000Z`;
  expect(backupResult([backup(null), app()])).toEqual({ label: "Belum diatur", at: null });
  expect(backupResult([backup({ enabled: false })])).toEqual({ label: "Belum ada data", at: null });
  expect(backupResult([backup({})])).toEqual({ label: "Belum pernah", at: null });
  const good = backup({ lastAt: at(21), ok: true });
  expect(backupResult([good, backup({ lastAt: at(22), ok: true }), backup({})])).toEqual({
    label: "Berhasil",
    at: at(22),
  });
  expect(backupResult([good, backup({ lastAt: at(20), ok: false })])).toEqual({
    label: "Gagal",
    at: at(20),
  });
});

const alert = (id: number, key: string, level: Alert["level"], detail: string | null = null) => ({
  id,
  key,
  level,
  kind: "state" as const,
  title: key,
  detail,
  openedAt: ref.at,
  resolvedAt: null,
});

it("peringatan di halaman Aplikasi: satu baris per aplikasi, yang kritis dulu, dan mengarah ke tempat memperbaikinya", () => {
  const down = app({ name: "kasir", unit: unit("failed"), lastDeploy: failed });
  const first = app({ name: "baru", type: null, current: null, unit: null, lastDeploy: failed });
  const alerts = homeAlerts({
    apps: [
      app({ domains: ["toko.example.com"] }),
      app({ name: "blog", lastDeploy: failed }),
      down,
      first,
    ],
    openAlerts: [
      alert(1, "disk", "warning", "Tersisa 2 GB."),
      alert(4, "cert:lain.example.com", "warning"),
      alert(5, "cert:toko.example.com", "warning"),
      alert(6, "backup:kasir", "critical"),
      alert(2, "backup:toko", "critical"),
      alert(3, "app:kasir", "critical", "Tidak menjawab selama 5 menit."),
    ],
  });
  expect(alerts.map(({ status, title, text, to }) => [status, title, text, to])).toEqual([
    ["bad", "app:kasir", "backup:kasir. Deployment kasir gagal.", "/apps/kasir"],
    ["bad", "backup:toko", "cert:toko.example.com.", "/backups/toko"],
    [
      "bad",
      "Deployment blog gagal",
      "Versi sebelumnya tetap melayani pengunjung.",
      "/apps/blog/deployments",
    ],
    [
      "bad",
      "Deployment baru gagal",
      "Aplikasi belum memiliki versi yang berjalan.",
      "/apps/baru/deployments",
    ],
    ["warn", "disk", "Tersisa 2 GB.", "/server"],
    ["warn", "cert:lain.example.com", null, "/domains"],
  ]);
  expect(homeAlerts({ apps: [app()], openAlerts: [] })).toEqual([]);
});

it("a failed backup of a database leads to its backups", () => {
  const [only] = homeAlerts({
    apps: [],
    openAlerts: [alert(1, "db-backup:dtoko0001", "critical")],
  });
  expect(only).toMatchObject({ to: "/databases/dtoko0001/backups", action: "Lihat cadangan" });
});

it("alerts about databases lead to the database, or to all of them for a service", () => {
  const target = (key: string) =>
    homeAlerts({ apps: [], openAlerts: [alert(1, key, "critical")] })[0]?.to;
  expect(target("db-connections:dtoko0001")).toBe("/databases/dtoko0001");
  expect(target("db-unreachable:dtoko0001")).toBe("/databases/dtoko0001");
  expect(target("db-service:postgres")).toBe("/databases");
  expect(target("db-service:postgres:s1toko")).toBe("/databases");
});

it("aplikasi yang tidak berjalan dan deployment-nya gagal tanpa peringatan monitor", () => {
  const [only] = homeAlerts({
    apps: [app({ unit: unit("failed"), lastDeploy: failed })],
    openAlerts: [],
  });
  expect(only?.text).toBe("Aplikasi juga sedang tidak berjalan.");
});

it("a failure at GitHub counts, although the last deployment on the server was fine", () => {
  const failure = {
    id: "f1",
    at: ref.at,
    source: "github",
    sha: "b2",
    title: "Versi PHP tidak cocok",
    count: 1,
  } as AppInfo["failure"];
  const broken = app({ failure });
  expect(appStatus(broken)).toEqual({ status: "warn", label: "Deployment gagal" });
  expect(isRunning(broken)).toBe(true);
  expect(
    appStatus(app({ failure, type: null, current: null, unit: null, lastDeploy: null })),
  ).toEqual({ status: "bad", label: "Deployment gagal" });
  expect(appStatus(app({ failure: null })).label).toBe("Berjalan");

  // The home page names the cause, and also beside something that matters more.
  const [only] = homeAlerts({ apps: [broken], openAlerts: [] });
  expect(only).toMatchObject({
    title: "Deployment toko gagal",
    text: "Versi PHP tidak cocok. Versi sebelumnya tetap melayani pengunjung.",
    to: "/apps/toko/deployments",
  });
  const [first] = homeAlerts({
    apps: [broken],
    openAlerts: [alert(1, "app:toko", "critical", "Tidak menjawab.")],
  });
  expect(first?.text).toBe("Deployment toko gagal. Versi PHP tidak cocok.");
});

it("what visitors get is said with the state of the app, not always as stopped", () => {
  const check = { up: false, status: 502, ms: 3, at: ref.at };
  const text = (extra: Partial<AppInfo>) => {
    const of = app({ lastDeploy: failed, ...extra });
    return visitorsText(of, isRunning(of));
  };
  expect(text({})).toBe("Versi sebelumnya tetap melayani pengunjung.");
  expect(text({ unit: unit("activating") })).toBe("Versi sebelumnya sedang dimulai.");
  expect(text({ unit: unit("reloading") })).toBe("Versi sebelumnya sedang dimulai.");
  expect(text({ healthCheck: { status: 500, ms: 3 } })).toBe(
    "Versi sebelumnya juga sedang tidak merespons.",
  );
  expect(text({ type: "static", unit: null, lastCheck: check })).toBe(
    "Versi sebelumnya juga sedang tidak dapat diakses.",
  );
  expect(text({ unit: null })).toBe("Versi sebelumnya tidak dipantau.");
  expect(text({ unit: unit("failed") })).toBe("Aplikasi juga sedang tidak berjalan.");
  expect(text({ current: null })).toBe("Aplikasi belum memiliki versi yang berjalan.");
  // Everything in a frozen space is stopped.
  expect(visitorsText(app({ lastDeploy: failed }), false)).toBe(
    "Aplikasi juga sedang tidak berjalan.",
  );
});
