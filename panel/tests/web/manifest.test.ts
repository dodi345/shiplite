import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import {
  conflicts,
  DOMAIN_RE,
  ManifestError,
  NAME_RE,
  parseManifest,
} from "../../../engine/lib/manifest.js";
import type { AppType } from "../../web/src/api";
import {
  type AppForm,
  addressProblem,
  buildManifest,
  cleanDomain,
  defaultsFor,
  defaultVersion,
  dnsNote,
  domainProblem,
  nameProblem,
  problemsByField,
  requirements,
  WORKFLOW,
} from "../../web/src/lib/manifest";
import {
  dropDraft,
  readDraft,
  recentFailure,
  resumeStep,
  saveForm,
  saveStep,
  setBaseline,
  startDraft,
} from "../../web/src/pages/new-app/draft";

const TYPES: AppType[] = ["node", "python", "php", "binary", "static"];
const form = (type: AppType, extra: Partial<AppForm> = {}): AppForm => ({
  ...defaultsFor(type),
  name: "toko",
  domain: "toko.example.com",
  port: type === "static" ? null : 4500,
  ...extra,
});
const problemsOf = (manifest: unknown): string[] => {
  try {
    parseManifest(manifest);
    return [];
  } catch (error) {
    if (error instanceof ManifestError) return error.problems;
    throw error;
  }
};

it("isian bawaan setiap bahasa diterima engine", () => {
  for (const type of TYPES) {
    const manifest = buildManifest(form(type));
    expect(problemsOf(manifest), type).toEqual([]);
    // deploy.json yang disalin pengguna sudah melewati JSON.
    expect(problemsOf(JSON.parse(JSON.stringify(manifest))), type).toEqual([]);
    expect(parseManifest(manifest), type).toMatchObject({ type, domains: ["toko.example.com"] });
  }
  expect(buildManifest(form("static"))).not.toHaveProperty("port");
});

it("PHP: isian bawaan sama dengan templat engine, supaya Laravel yang baru dibuat dapat berjalan", () => {
  const template = JSON.parse(
    readFileSync(new URL("../../../engine/templates/deploy.php.json", import.meta.url), "utf8"),
  );
  const { build, package: files, root, health, shared, memory } = buildManifest(form("php"));
  expect(files).toEqual(template.package);
  expect({ build, root, health, shared, memory }).toEqual({
    build: template.build,
    root: template.root,
    health: template.health,
    shared: template.shared,
    memory: template.memory,
  });
});

it("perintah sebelum versi baru aktif: kosong = tidak ditulis", () => {
  expect(buildManifest(form("php"))).not.toHaveProperty("release");
  const manifest = buildManifest(form("php", { release: " php artisan migrate  --force " }));
  expect(manifest.release).toEqual(["php", "artisan", "migrate", "--force"]);
  expect(problemsOf(manifest)).toEqual([]);
  const broken = problemsOf(buildManifest(form("php", { release: "npm run migrate" })));
  expect(Object.keys(problemsByField(broken, "php").fields)).toEqual(["release"]);
});

it("yang harus disediakan proyek mengikuti isian", () => {
  const needs = (type: AppType, extra: Partial<AppForm> = {}) =>
    requirements(form(type, extra)).join("\n");
  for (const type of TYPES.filter((t) => t !== "static")) {
    expect(needs(type), type).toContain(`\`${defaultsFor(type).health}\` dengan status 200`);
    expect(needs(type, { health: "/sehat", port: 4711 }), type).toContain("`/sehat`");
  }
  // Server yang membaca PORT tidak menjawab di port yang benar tanpa variabel itu.
  expect(needs("node", { port: 4711 })).toContain("`PORT=4711`");
  expect(needs("binary", { port: 4711 })).toContain("`PORT=4711`");
  expect(needs("python", { port: 4711 })).not.toContain("PORT=");
  expect(needs("node", { start: "node server.js --port {port}" })).not.toContain("PORT=");
  expect(needs("node", { start: "node server.js --port 4500" })).not.toContain("PORT=");
  expect(needs("php")).not.toContain("PORT=");
  expect(needs("node")).toMatch(
    /`dist\/server\.js`[\s\S]*`build`|`build`[\s\S]*`dist\/server\.js`/,
  );
  expect(needs("node", { build: "", start: "node server.js" })).not.toContain("`build`");
  expect(needs("python")).toContain("`requirements.txt`");
  expect(needs("python")).toContain("`gunicorn`");
  // Yang dikirim menentukan bentuknya: dengan folder app, sebuah app.py tidak ikut terkirim.
  expect(needs("python")).toMatch(/`app`.*`app\/__init__\.py`/);
  // Folder app yang tidak ada menggagalkan build, jadi diganti, bukan ditambah.
  expect(needs("python")).toContain("ganti `app` dengan `app.py`");
  const single = needs("python", { package: ["app.py", "vendor"] });
  expect(single).toMatch(/`app` di `app\.py`/);
  expect(single).not.toContain("__init__");
  expect(needs("python", { start: "python -m uvicorn app.main:api --port {port}" })).toMatch(
    /`api`.*`app\/main\.py`/,
  );
  expect(needs("binary")).toContain("`go.mod`");
  expect(needs("static")).toContain("`dist/index.html`");
  expect(needs("static")).not.toContain("status 200");
  expect(needs("php")).toContain("`public/index.php`");
  expect(needs("php")).toMatch(/`APP_KEY`[^\n]*di langkah berikutnya/);
  expect(needs("php")).toMatch(/`DB_DATABASE=[^\n]*di langkah berikutnya/);
  expect(needs("php")).toContain("Perintah sebelum versi baru aktif");
  expect(needs("php")).toContain("Semua yang dikirim ke server ada setelah build:");
  expect(needs("php")).toContain("`php artisan migrate --force`");
  expect(needs("php")).toContain("/srv/apps/toko/shared/storage/database.sqlite");
  expect(needs("php", { release: "php artisan migrate --force" })).not.toContain("migrate");
  // Tanpa artisan bukan Laravel.
  expect(needs("php", { package: ["public", "vendor"] })).not.toContain("APP_KEY");
});

it("alamat server: IP atau nama host saja", () => {
  for (const good of ["192.0.2.10", "2001:db8::10", "server.example.com"])
    expect(addressProblem(good), good).toBeNull();
  for (const bad of [
    "",
    "https://192.0.2.10",
    "192.0.2.10:22",
    "192.0.2",
    "300.0.2.1",
    "a b",
    "root@192.0.2.10",
    "server",
  ])
    expect(addressProblem(bad), bad).toMatch(/\.$/);
});

it("tanpa domain: layanan diterima engine, situs statis ditolak dengan penjelasan", () => {
  for (const type of TYPES.filter((t) => t !== "static")) {
    const manifest = buildManifest(form(type, { domain: "" }));
    expect(manifest.domains, type).toEqual([]);
    expect(problemsOf(manifest), type).toEqual([]);
    expect(domainProblem("", type)).toBeNull();
  }
  expect(problemsOf(buildManifest(form("static", { domain: "" })))).toHaveLength(1);
  expect(domainProblem("", "static")).toContain("memerlukan domain");
});

it("folder tetap dan cadangannya", () => {
  const backup = (extra: Partial<AppForm>) => buildManifest(form("node", extra)).backup;
  expect(defaultsFor("node").backup).toBe(true);
  expect(backup({ shared: ["data", "unggahan"] })).toEqual(["data", "unggahan"]);
  expect(backup({ shared: [], backup: true })).toBeUndefined();
  expect(backup({ shared: ["data"], backup: false })).toBeUndefined();
  expect(buildManifest(form("node", { shared: [] }))).not.toHaveProperty("shared");
});

it("port: ditulis ke perintah, dan tidak disebut selama belum dipilih", () => {
  expect(parseManifest(buildManifest(form("python", { port: 4711 }))).start).toContain(
    "127.0.0.1:4711",
  );
  for (const type of TYPES) {
    const manifest = buildManifest(form(type, { port: null }));
    expect(manifest).not.toHaveProperty("port");
    expect(JSON.stringify(manifest)).not.toContain("{port}");
    if (type !== "static") expect(problemsOf(manifest)).toEqual([expect.stringMatching(/^port:/)]);
  }
});

it("PHP: folder publik atau perintah; versi build yang kosong tidak ditulis", () => {
  expect(buildManifest(form("php"))).toMatchObject({ root: "public" });
  const command = buildManifest(form("php", { start: "php  server.php --port {port}" }));
  expect(command).toMatchObject({ start: ["php", "server.php", "--port", "4500"] });
  expect(command).not.toHaveProperty("root");
  expect(problemsOf(command)).toEqual([]);
  expect(buildManifest(form("static", { version: "", build: " " }))).not.toHaveProperty("node");
  expect(buildManifest(form("static", { version: "", build: " " }))).not.toHaveProperty("build");
  expect(buildManifest(form("binary", { version: "" }))).not.toHaveProperty("go");
});

it("workflow sama dengan templat engine", () => {
  const template = readFileSync(
    new URL("../../../engine/templates/caller-workflow.yml", import.meta.url),
    "utf8",
  );
  expect(WORKFLOW).toBe(template.replace(/^(?:#.*\n)+/, ""));
  expect(WORKFLOW.startsWith("name:")).toBe(true);
});

it("nama: aturan engine, nama panel, dan nama yang sudah ada", () => {
  const samples = ["toko", "a1", "a", "", "Toko", "1toko", "toko_a", "toko a", "-a", "to-ko-"];
  samples.push("a".repeat(31), "a".repeat(32));
  for (const name of samples) expect(nameProblem(name, []) === null, name).toBe(NAME_RE.test(name));
  expect(nameProblem("panel", [])).toContain("Shiplite");
  // /apps/new adalah alamat halaman ini, jadi halaman aplikasinya tidak akan dapat dibuka.
  expect(nameProblem("new", [])).toContain("Pilih nama lain");
  expect(nameProblem("kasir", ["toko", "kasir"])).toContain("sudah ada");
});

it("domain: alamat yang ditempel dirapikan, sisanya mengikuti aturan engine", () => {
  expect(cleanDomain("  https://Toko.Example.com/masuk?x=1 ")).toBe("toko.example.com");
  expect(cleanDomain("toko.example.com.")).toBe("toko.example.com");
  const samples = ["toko.example.com", "localhost", "a b.example.com", "-a.example.com", "x.1"];
  samples.push("a.example.com,b.example.com", "192.0.2.10", "xn--p1ai.example.com");
  for (const domain of samples)
    expect(domainProblem(domain, "node") === null, domain).toBe(DOMAIN_RE.test(domain));
  expect(buildManifest(form("node", { domain: "https://Toko.example.com/" })).domains).toEqual([
    "toko.example.com",
  ]);
});

it("catatan DNS mengikuti yang dilakukan engine saat deployment", () => {
  const zone = (name: string) => ({ name });
  const on = (...names: string[]) => ({
    configured: true as const,
    originIp: "192.0.2.10",
    zones: names.map(zone),
  });
  expect(dnsNote("toko.example.com", on("example.com"), null)).toBeNull();
  expect(dnsNote("example.com", on("example.org", "example.com"), null)).toBeNull();
  // Engine menolak deployment jika zonanya tidak terlihat oleh token.
  expect(dnsNote("toko.example.net", on("example.com"), null)).toEqual({ kind: "refused" });
  expect(dnsNote("bukanexample.com", on("example.com"), null)).toEqual({ kind: "refused" });
  // Token yang tidak melihat zona apa pun: DNS dilewati, deployment tetap jalan.
  expect(dnsNote("toko.example.com", on(), null)).toEqual({ kind: "manual", ip: "192.0.2.10" });
  const off = { configured: false as const };
  expect(dnsNote("toko.example.com", off, "192.0.2.20")).toEqual({
    kind: "manual",
    ip: "192.0.2.20",
  });
  expect(dnsNote("toko.example.com", off, null)).toEqual({ kind: "manual", ip: null });
  expect(dnsNote("", off, null)).toBeNull();
  expect(dnsNote("toko.example.com", null, null)).toBeNull();
});

it("masalah dari engine tampil di isiannya", () => {
  const broken: [Partial<AppForm>, keyof AppForm][] = [
    [{ version: "dua" }, "version"],
    [{ build: "x".repeat(501) }, "build"],
    [{ package: [] }, "package"],
    [{ package: ["../rahasia"] }, "package"],
    [{ start: "npm start" }, "start"],
    [{ port: 80 }, "port"],
    [{ health: "health" }, "health"],
    [{ memory: "banyak" }, "memory"],
    [{ shared: ["Data Besar"] }, "shared"],
    [{ shared: ["dist"] }, "shared"],
    [{ name: "Toko" }, "name"],
    [{ domain: "bukan domain" }, "domain"],
  ];
  for (const [extra, field] of broken) {
    const problems = problemsOf(buildManifest(form("node", extra)));
    expect(problems.length, field).toBeGreaterThan(0);
    const { fields, other } = problemsByField(problems, "node");
    expect(Object.keys(fields), JSON.stringify(extra)).toEqual([field]);
    expect(other).toEqual([]);
    expect(fields[field]).toMatch(/^[A-Z].*\.$/);
  }
  const root = problemsOf(buildManifest(form("static", { start: "/dist" })));
  expect(Object.keys(problemsByField(root, "static").fields)).toEqual(["start"]);
  expect(
    problemsByField(problemsOf(buildManifest(form("node", { shared: ["dist"] }))), "node").fields
      .shared,
  ).toContain('"dist"');
});

it("bentrok dengan aplikasi lain menyebut nama aplikasinya; yang tidak dikenal tampil terpisah", () => {
  const mine = parseManifest(buildManifest(form("node")));
  const other = parseManifest(buildManifest(form("php", { name: "kasir" })));
  const { fields } = problemsByField(
    [...conflicts(mine, [other]), 'port 4500 sudah dipesan app "lain"'],
    "node",
  );
  expect(fields).toEqual({
    domain: 'Domain toko.example.com sudah dipakai aplikasi "kasir".',
    port: 'Port 4500 sudah dipakai aplikasi "kasir".',
  });
  expect(problemsByField(["deploy.json tidak dapat diperiksa", "spa: true/false"], "node")).toEqual(
    { fields: {}, other: ["Deploy.json tidak dapat diperiksa.", "Spa: true/false."] },
  );
});

it("versi bawaan: utamakan yang sudah terpasang", () => {
  const runtime = (lang: string, version: string) => ({ lang, version });
  const list = (installed: string[], available: string[]) => ({
    installed: installed.map((version) => runtime("python", version)),
    available: available.map((version) => runtime("python", version)),
  });
  const { version } = defaultsFor("python");
  expect(defaultVersion("python", null)).toBe(version);
  expect(defaultVersion("python", list([], ["3.12", "3.13"]))).toBe(version);
  expect(defaultVersion("python", list([version, "3.13"], []))).toBe(version);
  expect(defaultVersion("python", list(["3.9", "3.13"], ["3.12"]))).toBe("3.13");
  expect(defaultVersion("python", list([], ["3.14", "3.15"]))).toBe("3.15");
  expect(defaultVersion("static", list([], []))).toBe(defaultsFor("static").version);
});

// ---- Penyiapan yang dilanjutkan ----

let stored: Map<string, string>;
beforeEach(() => {
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});

const deployment = (at: string, result: "ok" | "failed" | "rollback") => ({
  release: at,
  sha: "a",
  at,
  result,
});
const OLD = "2026-12-01T00:00:00.000Z";
const NEW = "2026-12-22T00:00:00.000Z";

it("isian aplikasi yang belum di-deploy dapat dibaca lagi, sampai dihapus", () => {
  startDraft(form("php"));
  expect(readDraft("toko")).toMatchObject({ form: form("php"), step: 2, reserved: 4500 });
  saveStep("toko", 3);
  expect(readDraft("toko")).toMatchObject({ form: form("php"), step: 3, reserved: 4500 });
  // Mengubah isian setelah terdaftar tidak mengubah port yang dipesan.
  saveForm(form("php", { port: 4600 }));
  expect(readDraft("toko")).toMatchObject({ step: 2, reserved: 4500, form: { port: 4600 } });
  expect(readDraft("kasir")).toBeNull();
  saveStep("kasir", 3);
  expect(readDraft("kasir")).toMatchObject({ form: null, step: 3, reserved: null });
  dropDraft("toko");
  dropDraft("kasir");
  expect(stored.size).toBe(0);
});

it("pendaftaran yang ditolak mengembalikan yang tersimpan sebelumnya", () => {
  startDraft(form("node"))();
  expect(stored.size).toBe(0);
  // Percobaan pertama kehilangan jawabannya, yang kedua ditolak karena sudah terdaftar.
  startDraft(form("node"));
  startDraft(form("node", { port: 4999 }))();
  expect(readDraft("toko")).toMatchObject({ form: { port: 4500 }, reserved: 4500 });
});

it("isian yang rusak atau penyimpanan yang diblokir diabaikan", () => {
  startDraft(form("node"));
  const [key = ""] = [...stored.keys()];
  const good = JSON.parse(stored.get(key) ?? "");
  for (const bad of [{ package: "dist" }, { type: "ruby" }, { name: "lain" }, { port: "4500" }]) {
    stored.set(key, JSON.stringify({ ...good, form: { ...good.form, ...bad } }));
    expect(readDraft("toko"), JSON.stringify(bad)).toMatchObject({ form: null, step: 2 });
  }
  stored.set(key, "bukan json");
  expect(readDraft("toko")).toBeNull();
  vi.stubGlobal("localStorage", undefined);
  expect(() => startDraft(form("node"))()).not.toThrow();
  expect(readDraft("toko")).toBeNull();
});

it("melanjutkan penyiapan: langkah terakhir, atau perkiraan dari keadaan aplikasi", () => {
  const failed = deployment(NEW, "failed");
  expect(resumeStep(null, null)).toBe(2);
  expect(resumeStep(null, failed)).toBe(3);
  saveStep("toko", 3);
  expect(resumeStep(readDraft("toko"), null)).toBe(3);
  saveStep("toko", 2);
  expect(resumeStep(readDraft("toko"), failed)).toBe(3);
});

it("riwayat sebelum aplikasi didaftarkan lagi bukan hasil penyiapan ini", () => {
  startDraft(form("node"));
  // Baru terdaftar: belum ada yang dapat melakukan deployment, jadi yang terakhir pasti dari sebelumnya.
  expect(recentFailure(readDraft("toko"), deployment(OLD, "failed"))).toBeNull();
  setBaseline("toko", deployment(OLD, "failed"));
  expect(recentFailure(readDraft("toko"), deployment(OLD, "failed"))).toBeNull();
  expect(resumeStep(readDraft("toko"), deployment(OLD, "failed"))).toBe(2);
  expect(recentFailure(readDraft("toko"), deployment(NEW, "failed"))?.at).toBe(NEW);
  expect(resumeStep(readDraft("toko"), deployment(NEW, "failed"))).toBe(3);
  // Patokannya hanya dicatat sekali.
  setBaseline("toko", deployment(NEW, "failed"));
  expect(recentFailure(readDraft("toko"), deployment(NEW, "failed"))?.at).toBe(NEW);
  // Di peramban lain: yang berhasil tetapi tidak berjalan pasti dari sebelum aplikasi dihapus.
  expect(recentFailure(null, deployment(OLD, "ok"))).toBeNull();
  expect(resumeStep(null, deployment(OLD, "rollback"))).toBe(2);
  expect(recentFailure(null, null)).toBeNull();
});
