import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import {
  conflicts,
  DOMAIN_RE,
  ManifestError,
  NAME_RE,
  parseManifest,
} from "../../../engine/lib/manifest.js";
import {
  type AppForm,
  addressProblem,
  buildManifest,
  cleanDomain,
  dailyBackup,
  defaultsFor,
  defaultVersion,
  domainProblem,
  nameProblem,
  problemsByField,
  requirements,
  WORKFLOW,
} from "../../web/src/lib/manifest";
import {
  Setting,
  type SettingsProps,
  toInputs,
} from "../../web/src/pages/new-app/AdvancedSettings";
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
import type { Language } from "../../web/src/ui/logos";

const LANGUAGES: Language[] = ["node", "python", "php", "go", "rust", "bun", "static"];
const form = (type: Language, extra: Partial<AppForm> = {}): AppForm => ({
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
  for (const type of LANGUAGES) {
    const manifest = buildManifest(form(type));
    expect(problemsOf(manifest), type).toEqual([]);
    // deploy.json yang disalin pengguna sudah melewati JSON.
    expect(problemsOf(JSON.parse(JSON.stringify(manifest))), type).toEqual([]);
    expect(parseManifest(manifest), type).toMatchObject({
      type: defaultsFor(type).type,
      domains: ["toko.example.com"],
    });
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
  expect(Object.keys(problemsByField(broken, form("php")).fields)).toEqual(["release"]);
});

it("yang harus disediakan proyek mengikuti isian", () => {
  const needs = (type: Language, extra: Partial<AppForm> = {}) =>
    requirements(form(type, extra)).join("\n");
  for (const type of LANGUAGES.filter((t) => t !== "static")) {
    expect(needs(type), type).toContain(`\`${defaultsFor(type).health}\` dengan status 200`);
    expect(needs(type, { health: "/sehat", port: 4711 }), type).toContain("`/sehat`");
  }
  // Server yang membaca PORT tidak menjawab di port yang benar tanpa variabel itu.
  expect(needs("node", { port: 4711 })).toContain("`PORT=4711`");
  expect(needs("go", { port: 4711 })).toContain("`PORT=4711`");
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
  expect(needs("go")).toContain("`go.mod`");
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
  for (const type of LANGUAGES.filter((t) => t !== "static")) {
    const manifest = buildManifest(form(type, { domain: "" }));
    expect(manifest.domains, type).toEqual([]);
    expect(problemsOf(manifest), type).toEqual([]);
    expect(domainProblem("", defaultsFor(type).type)).toBeNull();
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
  for (const type of LANGUAGES) {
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
  expect(buildManifest(form("go", { version: "" }))).not.toHaveProperty("go");
});

it("workflow sama dengan templat engine", () => {
  const template = readFileSync(
    new URL("../../../engine/templates/caller-workflow.yml", import.meta.url),
    "utf8",
  );
  // Jalur salin manual selalu branch main; jalur pull request diisi engine.
  expect(WORKFLOW).toBe(template.replace(/^(?:#.*\n)+/, "").replace("{branch}", "main"));
  expect(WORKFLOW).toContain("shiplite/.github/workflows/deploy.yml@v0\n");
  expect(WORKFLOW).toMatch(/^ {6}DEPLOY_PORT: \$\{\{ secrets\.DEPLOY_PORT \}\}$/m);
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
    [{ shared: ["public/a/b/c"] }, "shared"],
    [{ shared: [".shiplite"] }, "shared"],
    [{ shared: ["public", "public/uploads"] }, "shared"],
    [{ package: ["dist/data"], shared: ["dist"] }, "shared"],
    [{ name: "Toko" }, "name"],
    [{ domain: "bukan domain" }, "domain"],
  ];
  for (const [extra, field] of broken) {
    const problems = problemsOf(buildManifest(form("node", extra)));
    expect(problems.length, field).toBeGreaterThan(0);
    const { fields, other } = problemsByField(problems, form("node"));
    expect(Object.keys(fields), JSON.stringify(extra)).toEqual([field]);
    expect(other).toEqual([]);
    expect(fields[field]).toMatch(/^[A-Z].*\.$/);
  }
  const root = problemsOf(buildManifest(form("static", { start: "/dist" })));
  expect(Object.keys(problemsByField(root, form("static")).fields)).toEqual(["start"]);
  const shared = (extra: Partial<AppForm>) =>
    problemsByField(problemsOf(buildManifest(form("node", extra))), form("node")).fields.shared;
  expect(shared({ package: ["dist/data"], shared: ["dist"] })).toContain('"dist"');
  expect(shared({ shared: ["public/uploads", "public"] })).toBe(
    'Folder "public" memuat "public/uploads". Tulis salah satunya saja.',
  );
  expect(shared({ shared: ["public/a/b/c"] })).toBe(
    "Tulis paling banyak 10 folder yang berbeda, misalnya data atau public/uploads. Paling dalam tiga tingkat, tanpa titik dan spasi.",
  );
});

it("shared folders inside other folders are accepted, and their backup follows them", () => {
  const nested = form("node", { shared: ["public/uploads", "web/assets/Foto", "data"] });
  expect(problemsOf(buildManifest(nested))).toEqual([]);
  // A folder that is empty in the repository may also be sent.
  const sent = form("node", { package: ["dist", "data"], shared: ["data"] });
  expect(problemsOf(buildManifest(sent))).toEqual([]);
  const base = buildManifest(
    form("node", { shared: ["public/uploads", "public/files"], backup: false }),
  );
  const backup = ["public/uploads/app.db", "public/files"];
  const edited = { ...nested, base: { ...base, backup } };
  expect(buildManifest({ ...edited, shared: ["public/uploads"] }).backup).toEqual([
    "public/uploads/app.db",
  ]);
  expect(buildManifest({ ...edited, shared: ["public/files", "data"] }).backup).toEqual([
    "public/files",
    "data",
  ]);
});

/** Laravel as the engine proposes it: only a part of storage is backed up. */
const partly = (shared: string[], backup: string[], extra: Partial<AppForm> = {}) => {
  const base = { ...buildManifest(form("php", { shared, backup: false })), backup };
  return form("php", { shared, base, ...extra });
};

it("a backup that differs from the folders is kept until the folders change", () => {
  const app = partly(["storage", "public/uploads"], ["storage/app", "public/uploads"]);
  const kept = ["storage/app", "public/uploads"];
  expect(buildManifest(app).backup).toEqual(kept);
  expect(buildManifest({ ...app, memory: "512M", build: "" }).backup).toEqual(kept);
  expect(problemsOf(buildManifest(app))).toEqual([]);
  expect(buildManifest({ ...app, backup: false })).not.toHaveProperty("backup");
  // Changed folders: each keeps what was decided for it, and a new one is backed up as a whole.
  const after = (shared: string[]) => {
    const manifest = buildManifest({ ...app, shared });
    expect(problemsOf(manifest)).toEqual([]);
    return manifest.backup;
  };
  expect(after(["storage"])).toEqual(["storage/app"]);
  expect(after(["storage", "public/uploads", "foto"])).toEqual([...kept, "foto"]);
  expect(after(["storage/app", "storage/logs", "public/uploads"])).toEqual(kept);
  expect(after(["storage/app/foto", "storage/logs"])).toEqual(["storage/app/foto"]);
  expect(after(["data"])).toEqual(["data"]);
  expect(after([])).toBeUndefined();
});

it("the box next to the folders says what is backed up", () => {
  const app = partly(["storage", "cache"], ["storage/app"]);
  expect(dailyBackup(app)).toEqual({ paths: ["storage/app"], ticked: true, tick: true });
  // Also before it is ticked, and with a proposal that has only caches.
  const off = { ...app, backup: false };
  expect(dailyBackup(off)).toEqual({ paths: ["storage/app"], ticked: false, tick: true });
  const caches = partly(["logs", "tmp"], [], { backup: false });
  expect(dailyBackup(caches)).toEqual({ paths: ["logs", "tmp"], ticked: false, tick: true });
  // Nothing of the earlier backup is left: the box is empty until the person ticks it.
  const other = { ...app, shared: ["cache"] };
  expect(dailyBackup(other)).toEqual({ paths: ["cache"], ticked: false, tick: "all" });
  expect(buildManifest(other)).not.toHaveProperty("backup");
  const all = { ...other, backup: "all" as const };
  expect(dailyBackup(all)).toEqual({ paths: ["cache"], ticked: true, tick: "all" });
  expect(buildManifest(all).backup).toEqual(["cache"]);
  expect(dailyBackup({ ...other, backup: false }).tick).toBe("all");

  const box = (form: AppForm) => {
    const props: SettingsProps & { field: "shared" } = {
      field: "shared",
      type: form.type,
      language: form.language,
      inputs: toInputs(form),
      daily: dailyBackup(form),
      problems: {},
      versions: [],
      reserved: null,
      hints: [],
      locked: false,
      onChange: () => {},
    };
    return renderToStaticMarkup(createElement(Setting, props))
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");
  };
  expect(box(form("node"))).toContain("Sertakan folder ini dalam cadangan harian");
  expect(box(form("node"))).not.toContain("tidak ikut");
  expect(box(form("node", { shared: ["data", "foto"] }))).toContain("Sertakan folder ini dalam");
  expect(box(app)).toContain("Sertakan storage/app dalam cadangan harian");
  expect(box(app)).toContain("Isi lain dari folder data tidak ikut dicadangkan.");
  expect(box({ ...app, backup: false })).toContain("Sertakan storage/app dalam cadangan harian");
  expect(box({ ...app, backup: false })).not.toContain("tidak ikut");
  expect(box(partly(["writable"], ["writable/a", "writable/b"]))).toContain(
    "Sertakan writable/a dan writable/b dalam cadangan harian",
  );
});

it("path_param of the proposal is kept as long as PHP serves a folder", () => {
  const base = { ...buildManifest(form("php", { start: "." })), path_param: "url" };
  const app = form("php", { start: ".", base });
  expect(buildManifest(app)).toHaveProperty("path_param", "url");
  expect(problemsOf(buildManifest(app))).toEqual([]);
  expect(buildManifest({ ...app, start: "public", memory: "512M" })).toMatchObject({
    root: "public",
    path_param: "url",
  });
  const keys = Object.keys(buildManifest(app));
  expect(keys.indexOf("path_param")).toBe(keys.indexOf("root") + 1);
  const command = buildManifest({ ...app, start: "php artisan serve" });
  expect(command).not.toHaveProperty("path_param");
  expect(problemsOf(command)).toEqual([]);
  const wrong = problemsOf({ ...base, path_param: "a b" });
  expect(problemsByField(wrong, app)).toEqual({
    fields: {},
    other: [expect.stringMatching(/^Path_param: nama parameter/)],
  });
});

it("bentrok dengan aplikasi lain menyebut nama aplikasinya; yang tidak dikenal tampil terpisah", () => {
  const mine = parseManifest(buildManifest(form("node")));
  const other = parseManifest(buildManifest(form("php", { name: "kasir" })));
  const { fields } = problemsByField(
    [...conflicts(mine, [other]), 'port 4500 sudah dipesan app "lain"'],
    form("node"),
  );
  expect(fields).toEqual({
    domain: 'Domain toko.example.com sudah dipakai aplikasi "kasir".',
    port: 'Port 4500 sudah dipakai aplikasi "kasir".',
  });
  expect(
    problemsByField(["deploy.json tidak dapat diperiksa", "spa: true/false"], form("node")),
  ).toEqual({ fields: {}, other: ["Deploy.json tidak dapat diperiksa.", "Spa: true/false."] });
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

it("the DNS mode is remembered only for the domain in the form", () => {
  const dns = [{ domain: "toko.example.com", mode: "manual" as const }];
  startDraft(form("node"), dns);
  expect(readDraft("toko")?.dns).toEqual(dns);
  saveForm(form("node", { domain: "baru.example.com" }), dns);
  expect(readDraft("toko")?.dns).toEqual([]);
  saveForm(form("node"), [{ domain: "toko.example.com", mode: "otomatis" as never }]);
  expect(readDraft("toko")?.dns).toEqual([]);
  dropDraft("toko");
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
