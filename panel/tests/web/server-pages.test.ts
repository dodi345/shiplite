import { expect, it } from "vitest";
import type { JobView, Runtime } from "../../web/src/api";
import { auditTitle, searchAudit } from "../../web/src/lib/audit-words";
import { conflictText, outsideText, syncResult } from "../../web/src/lib/dns-words";
import { ramParts } from "../../web/src/lib/ram";
import { appsText, runtimeActions } from "../../web/src/lib/runtime-rules";
import { summaryChanges, summaryText, zoneOptions } from "../../web/src/lib/summary";
import { hasUpdate } from "../../web/src/lib/version";

// ---- Riwayat ----------------------------------------------------------------------------------

it("aksi di riwayat ditulis dengan kata, termasuk yang belum dikenal", () => {
  expect(auditTitle("login")).toBe("Masuk");
  expect(auditTitle("env-set")).toBe("Ubah variabel");
  expect(auditTitle("pintu-tunnel")).toBe("Ubah alamat sementara");
  expect(auditTitle("github-setup")).toBe("Siapkan repositori");
  for (const action of ["github-start", "github-finish", "github-disconnect", "domain-mode"])
    expect(auditTitle(action)).not.toBe(action);
  for (const action of ["dns-disconnect", "backup-disconnect"])
    expect(auditTitle(action)).toMatch(/^Putuskan /);
  // Dari terminal atau dari aksi yang jawabannya tidak pernah tiba: asalnya tidak diketahui.
  expect(auditTitle("pintu")).toBe("Akses panel berubah");
  expect(auditTitle("sesuatu-baru")).toBe("sesuatu-baru");
  expect(auditTitle("constructor")).toBe("constructor");
});

const entry = (extra: object) => ({
  id: 1,
  at: "2026-12-22T00:00:00.000Z",
  username: "admin",
  cfEmail: null,
  ip: "192.0.2.1",
  action: "restart",
  target: "toko-api",
  ok: true,
  detail: null,
  ...extra,
});

it("pencarian riwayat memakai kata yang tampil di layar", () => {
  const rows = [entry({}), entry({ id: 2, action: "login", target: null, ok: false })];
  const ids = (text: string, failed = false) => searchAudit(rows, text, failed).map((r) => r.id);
  expect(ids("")).toEqual([1, 2]);
  expect(ids("mulai ulang")).toEqual([1]);
  expect(ids(" TOKO ")).toEqual([1]);
  expect(ids("192.0.2.1")).toEqual([1, 2]);
  expect(ids("", true)).toEqual([2]);
  expect(ids("toko", true)).toEqual([]);
});

// ---- Domain -----------------------------------------------------------------------------------

it("alasan konflik DNS dari engine menjadi petunjuk", () => {
  expect(conflictText('dipakai app "blog"')).toBe(conflictText('dipakai aplikasi "blog"'));
  expect(conflictText('dipakai app "blog"')).toBe(
    "Domain ini sudah digunakan oleh aplikasi blog. Hapus domain ini dari salah satu deploy.json, lalu lakukan deployment.",
  );
  expect(conflictText("sudah punya record A+CNAME yang tidak dibuat platform")).toBe(
    "Sudah ada catatan A dan CNAME yang tidak dibuat oleh Shiplite. Hapus catatan tersebut di Cloudflare, lalu sinkronkan DNS.",
  );
  expect(conflictText("alasan lain")).toBe("Alasan lain.");
  expect(conflictText(null)).toBe("Tidak ada keterangan.");
});

it("hasil Sinkronkan DNS menjelaskan domain yang zonanya di luar token", () => {
  const job = (status: JobView["status"], error: string | null): JobView => ({
    id: "20261222080000-abc001",
    type: "dns-sync",
    target: null,
    actor: "admin",
    status,
    startedAt: "2026-12-22T08:00:00.000Z",
    finishedAt: "2026-12-22T08:00:05.000Z",
    error,
  });
  const partly = job("failed", "sebagian DNS tidak dapat diterapkan; lihat log");
  const status = (zones: string[], domains: string[]) => ({
    zones: zones.map((name) => ({ name })),
    outside: domains.map((domain) => ({ domain, app: "toko-api" })),
  });
  const outside = status(["example.com"], ["toko.example.net"]);
  const result = syncResult(partly, outside);
  expect(result?.tone).toBe("warn");
  expect(result?.description).toContain("toko.example.net");
  expect(result?.description).toContain("deployment berikutnya ditolak");
  // Selain itu notifikasi biasa sudah cukup.
  expect(syncResult(partly, status(["example.com"], []))).toBeNull();
  expect(syncResult(job("ok", null), outside)).toBeNull();
  expect(syncResult(job("failed", "DNS otomatis belum diatur"), outside)).toBeNull();
  expect(syncResult(job("lost", null), outside)).toBeNull();

  // Token tanpa zona sama sekali: engine hanya memperingatkan, deployment tetap berjalan.
  const blind = syncResult(partly, status([], ["toko.example.net"]))?.description;
  expect(blind).toContain("tidak dapat melihat zona apa pun");
  expect(blind).toContain("Deployment tetap berjalan");
  expect(blind).not.toContain("ditolak");
  expect(outsideText(status([], ["toko.example.net"]))).not.toContain("ditolak");
  expect(outsideText(outside)).toContain("deployment berikutnya ditolak");
});

// ---- RAM --------------------------------------------------------------------------------------

it("RAM dibagi menjadi aplikasi, sistem, dan yang tersedia; jumlahnya selalu seluruh RAM", () => {
  const app = (name: string, memoryBytes: number | null) => ({
    name,
    unit: memoryBytes === null ? null : { memoryBytes },
  });
  const parts = ramParts({ totalBytes: 1000, availableBytes: 400 }, [
    app("kecil", 50),
    app("panel", 80),
    app("statis", null),
    app("besar", 200),
  ]);
  expect(parts.map(({ label, bytes }) => [label, bytes])).toEqual([
    ["besar", 200],
    ["Shiplite", 80],
    ["kecil", 50],
    ["Sistem", 270],
    ["Tersedia", 400],
  ]);
  expect(parts.map(({ kind }) => kind)).toEqual(["app", "app", "app", "system", "free"]);
});

it("RAM aplikasi yang tercatat lebih besar daripada yang terpakai: sistem tidak menjadi negatif", () => {
  const parts = ramParts({ totalBytes: 1000, availableBytes: 900 }, [
    { name: "a", unit: { memoryBytes: 150 } },
  ]);
  expect(parts.map(({ bytes }) => bytes)).toEqual([150, 0, 850]);
});

it("RAM: database services have their own colour and are not counted as the system", () => {
  const services = [
    { engine: "mariadb" as const, memoryBytes: 90 },
    { engine: "postgres" as const, memoryBytes: 150 },
  ];
  const parts = ramParts(
    { totalBytes: 1000, availableBytes: 400 },
    [{ name: "toko", unit: { memoryBytes: 100 } }],
    "Sistem",
    services,
  );
  expect(parts.map(({ key, label, bytes, slot }) => [key, label, bytes, slot])).toEqual([
    ["db:postgres", "PostgreSQL", 150, "postgres"],
    ["app:toko", "toko", 100, 1],
    ["db:mariadb", "MariaDB", 90, "mariadb"],
    ["system", "Sistem", 260, null],
    ["free", "Tersedia", 400, null],
  ]);
  // Not running or not known: not a part.
  const none = ramParts({ totalBytes: 10, availableBytes: 5 }, [], "Sistem", [
    { engine: "postgres", memoryBytes: null },
  ]);
  expect(none.map(({ key }) => key)).toEqual(["system", "free"]);
});

// ---- Runtime ----------------------------------------------------------------------------------

const runtime = (extra: Partial<Runtime>): Runtime => ({
  lang: "node",
  version: "24",
  full: "24.4.1",
  apps: [],
  latest: "24.5.0",
  ...extra,
});

it("pembaruan hanya ditawarkan jika ada versi yang lebih baru dan bahasanya dapat diperbarui", () => {
  expect(runtimeActions(runtime({})).update).toBe("24.5.0");
  expect(runtimeActions(runtime({ latest: "24.4.1" })).update).toBeNull();
  expect(runtimeActions(runtime({ latest: null })).update).toBeNull();
  // Versi lengkapnya tidak terbaca: belum tentu ada yang lebih baru.
  expect(runtimeActions(runtime({ full: null })).update).toBeNull();
  expect(
    runtimeActions(runtime({ lang: "python", version: "3.13", latest: "3.13.9" })).update,
  ).toBeNull();
  expect(runtimeActions(runtime({ lang: "go", version: null, latest: "1.26" })).update).toBeNull();
});

it("runtime yang digunakan dan Python bawaan tidak dapat dihapus, dengan alasannya", () => {
  expect(runtimeActions(runtime({})).remove).toBe(true);
  const used = runtimeActions(runtime({ apps: ["toko-api", "blog (sebelumnya)"] }));
  expect(used.remove).toBe(false);
  expect(used.notes.join(" ")).toContain("selama masih digunakan");
  const system = runtimeActions(runtime({ lang: "python", version: "3.12", latest: null }));
  expect(system.remove).toBe(false);
  expect(system.notes.join(" ")).toContain("bawaan Ubuntu");
  expect(runtimeActions(runtime({ lang: "go", version: null })).remove).toBe(true);
});

it("nama aplikasi disambung menjadi kalimat", () => {
  expect(appsText([])).toBe("tidak digunakan");
  expect(appsText(["a"])).toBe("digunakan oleh a");
  expect(appsText(["a", "b (sebelumnya)"])).toBe("digunakan oleh a dan versi sebelumnya dari b");
  expect(appsText(["a", "b", "c"])).toBe("digunakan oleh a, b, dan c");
});

// ---- Versi ------------------------------------------------------------------------------------

it("versi baru dibandingkan angka demi angka; rilis akhir lebih baru daripada calonnya", () => {
  expect(hasUpdate("0.4.0", "0.4.1")).toBe(true);
  expect(hasUpdate("0.9.0", "0.10.0")).toBe(true);
  expect(hasUpdate("0.4.0", "0.4.0")).toBe(false);
  expect(hasUpdate("0.4.0", "0.3.9")).toBe(false);
  expect(hasUpdate("0.4.0-rc.1", "0.4.0")).toBe(true);
  expect(hasUpdate("0.4.0-rc.1", "0.3.0")).toBe(false);
  expect(hasUpdate(null, "0.4.0")).toBe(false);
  expect(hasUpdate("0.4.0", null)).toBe(false);
});

// ---- Ringkasan harian -------------------------------------------------------------------------

const stored = (summaryTime: string | null, timezone = "Asia/Jakarta") => ({
  summaryTime,
  timezone,
});

it("ringkasan harian menyebut jam dan zona yang tersimpan", () => {
  expect(summaryText(stored("08:00"))).toContain("pukul 08.00 WIB");
  expect(summaryText(stored("21:30", "Asia/Makassar"))).toContain("pukul 21.30 WITA");
  expect(summaryText(stored("07:00", "Asia/Singapore"))).toContain("pukul 07.00 (Asia/Singapore)");
  expect(summaryText(stored(null))).toContain("Tidak dikirim");
});

it("hanya pengaturan ringkasan yang berubah yang dikirim", () => {
  const same = { off: false, time: "08:00", zone: "Asia/Jakarta" };
  expect(summaryChanges(stored("08:00"), same)).toEqual({});
  expect(summaryChanges(stored("08:00"), { ...same, time: "07:30" })).toEqual({
    DAILY_SUMMARY_TIME: "07:30",
  });
  expect(summaryChanges(stored("08:00"), { ...same, zone: "Asia/Jayapura" })).toEqual({
    ALERT_TIMEZONE: "Asia/Jayapura",
  });
  // Mematikan tidak menyentuh zona, walau pilihannya sempat diubah.
  const off = { off: true, time: "07:30", zone: "Asia/Jayapura" };
  expect(summaryChanges(stored("08:00"), off)).toEqual({ DAILY_SUMMARY_TIME: "off" });
  expect(summaryChanges(stored(null), off)).toEqual({});
  expect(summaryChanges(stored(null), same)).toEqual({ DAILY_SUMMARY_TIME: "08:00" });
});

it("zona yang tersimpan selalu dapat dipilih, tanpa pilihan ganda", () => {
  const values = (zone: string, here: string) => zoneOptions(zone, here).map(([value]) => value);
  const usual = ["Asia/Jakarta", "Asia/Makassar", "Asia/Jayapura"];
  expect(values("Asia/Jakarta", "Asia/Makassar")).toEqual(usual);
  expect(values("Asia/Singapore", "Asia/Jakarta")).toEqual([...usual, "Asia/Singapore"]);
  expect(values("Asia/Singapore", "Asia/Singapore")).toEqual([...usual, "Asia/Singapore"]);
  expect(values("Asia/Singapore", "Europe/Paris")).toEqual([
    ...usual,
    "Asia/Singapore",
    "Europe/Paris",
  ]);
});

it("RAM: every app has its own colour, which does not depend on its size", () => {
  const app = (name: string, memoryBytes: number) => ({ name, unit: { memoryBytes } });
  const slots = (apps: ReturnType<typeof app>[]) =>
    Object.fromEntries(
      ramParts({ totalBytes: 10_000, availableBytes: 100 }, apps).map(({ key, slot }) => [
        key,
        slot,
      ]),
    );
  const before = slots([app("toko", 300), app("blog", 200), app("kasir", 100)]);
  expect(before).toEqual({
    "app:blog": 1,
    "app:kasir": 2,
    "app:toko": 3,
    system: null,
    free: null,
  });
  expect(slots([app("toko", 100), app("blog", 200), app("kasir", 300)])).toEqual(before);
});

it("RAM: with more than eight apps the smallest ones share the neutral colour", () => {
  const apps = Array.from({ length: 10 }, (_, i) => ({
    name: `app${i}`,
    unit: { memoryBytes: 100 + i },
  }));
  const parts = ramParts({ totalBytes: 10_000, availableBytes: 100 }, apps);
  const inApps = parts.filter(({ kind }) => kind === "app");
  expect(inApps.filter(({ slot }) => slot === null).map(({ label }) => label)).toEqual([
    "app1",
    "app0",
  ]);
  expect(new Set(inApps.map(({ slot }) => slot)).size).toBe(9);
});
