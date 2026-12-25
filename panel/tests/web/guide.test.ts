import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { Session } from "../../web/src/api";
import { menuFor } from "../../web/src/lib/space";
import { TOPICS } from "../../web/src/pages/guide/topics";
import { SessionProvider } from "../../web/src/session";

// Only the text and links matter here; the copy button needs a browser.
vi.mock("../../web/src/ui/copy", () => ({ CopyButton: () => null }));

const MAIN = { id: "main", name: "Utama", frozen: false };
const TOKO = { id: "s3f9k2", name: "Toko Budi", frozen: false };
const session = (role: Session["role"], shared: boolean): Session => ({
  username: "budi",
  cfEmail: null,
  entry: "ip",
  doorWarning: null,
  notice: null,
  role,
  spaces: [role === "member" ? TOKO : MAIN],
  shared,
});
const ALONE = session("manager", false);
const MANAGER = session("manager", true);
const MEMBER = session("member", true);

const html = (id: string, of: Session = ALONE) =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(SessionProvider, {
        session: of,
        active: of.spaces[0]?.id ?? null,
        onSwitch: () => {},
        // biome-ignore lint/correctness/noChildrenProp: a .ts file has no JSX
        children: TOPICS.find((entry) => entry.id === id)?.body,
      }),
    ),
  );
const linksFor = (of: Session) =>
  TOPICS.flatMap(({ id }) =>
    [...html(id, of).matchAll(/href="(\/[^"]*)"/g)].map(([, to]) => to as string),
  );
/** Without markup, as it is read. */
const words = (id: string, of: Session = ALONE) =>
  html(id, of)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
/** Where the addresses of pages and tabs are declared. */
const DECLARED = ["main.tsx", "lib/connection-tabs.ts", "pages/Settings.tsx", "pages/Activity.tsx"]
  .map((file) => readFileSync(new URL(`../../web/src/${file}`, import.meta.url), "utf8"))
  .join("\n");
const GUIDE = TOPICS.map(({ id }) => `/guide/${id}`);

it("every topic has its own address, a title, and content", () => {
  expect(new Set(TOPICS.map(({ id }) => id)).size).toBe(TOPICS.length);
  for (const { id, title, text } of TOPICS) {
    expect(id).toMatch(/^[a-z-]+$/);
    expect(title.length).toBeGreaterThan(3);
    expect(text.length).toBeGreaterThan(10);
    expect(html(id)).toContain("<h2");
  }
});

it("links in the guide lead to pages and tabs that exist", () => {
  for (const of of [ALONE, MANAGER, MEMBER]) {
    const links = linksFor(of);
    expect(links.length).toBeGreaterThan(15);
    for (const to of new Set(links))
      expect(GUIDE.includes(to) || DECLARED.includes(`"${to}"`), to).toBe(true);
  }
});

describe("the reader's role", () => {
  it("a member is linked only to pages that open for a member", () => {
    const open = [...menuFor(MEMBER).map(({ to }) => to), "/apps/new", "/settings/account"];
    const closed = linksFor(MEMBER).filter(
      (to) => !open.includes(to) && !GUIDE.includes(to) && !to.startsWith("/connections/"),
    );
    expect(closed).toEqual([]);
    // The name of the page is still said.
    expect(words("troubleshooting", MEMBER)).toContain("Kondisi server");
    expect(words("sharing", MEMBER)).toContain("pengelola");
  });

  it("a manager is linked to the pages about the server", () => {
    const pages = ["/server", "/settings/users", "/settings/access", "/settings/version"];
    for (const of of [ALONE, MANAGER]) expect(linksFor(of)).toEqual(expect.arrayContaining(pages));
  });

  it("the page about spaces is linked only when there is one", () => {
    expect(linksFor(MANAGER)).toContain("/spaces");
    expect(linksFor(ALONE)).not.toContain("/spaces");
    // Where sharing starts.
    expect(linksFor(ALONE)).toContain("/spaces/share");
  });
});

describe("PHP and folders with data", async () => {
  // The engine has no type declarations.
  const { isForVisitors, isNeverServed, NEVER_PUBLIC } = await import(
    new URL("../../../engine/lib/php-stored.js", import.meta.url).href
  );

  it("explains the warnings in the words the panel shows", () => {
    const text = words("php");
    for (const part of [
      "Perlu Anda perhatikan",
      "Tidak ada versi PHP di server",
      "fungsi yang sudah dihapus dari PHP",
      "ditutup dengan .htaccess",
      "dapat dibuka dari internet",
      "ekstensi PHP yang tidak tersedia",
      "aturan yang tidak dibaca di server",
      "berisi berkas dari repositori",
    ])
      expect(text, part).toContain(part);
  });

  it("says which folders with data visitors can open by the kind of project, as the engine decides", () => {
    const text = words("php");
    const rule = text.slice(text.indexOf("Folder data yang dapat dibuka pengunjung"));
    expect(rule).toMatch(
      /folder publik sendiri \( public , web , atau webroot \): [^.]* dapat dibuka pengunjung, kecuali [^.]* misalnya backup atau private \./,
    );
    expect(rule).toMatch(
      /adalah folder utama , atau folder lain seperti htdocs : [^.]* tertutup, kecuali [^.]* misalnya uploads atau foto \. Contohnya, data dijawab 404/,
    );
    // A folder of its own for visitors, then the main folder or another one.
    for (const folder of ["public/data", "web/data", "webroot/data", "uploads", "htdocs/foto"])
      expect(isForVisitors(folder), folder).toBe(true);
    for (const folder of ["public/backup", "webroot/private", "data", "htdocs/data"])
      expect(isForVisitors(folder), folder).toBe(false);
  });

  it("index.php in the main folder: says what of the package can be opened, as the engine decides", () => {
    expect(words("php")).toMatch(
      /index\.php berada di folder utama, berkas lain yang dikirim ke server juga dapat dibuka pengunjung, misalnya \.txt dan \.csv \. Kode PHP, berkas tersembunyi, basis data SQLite, dan berkas \.sql tidak disajikan/,
    );
    const never = new RegExp(NEVER_PUBLIC, "is");
    for (const file of ["/a.txt", "/data/a.csv"]) expect(never.test(file), file).toBe(false);
    for (const file of ["/index.php.bak", "/a.inc", "/toko.sqlite", "/toko.sql", "/deploy.json"])
      expect(never.test(file), file).toBe(true);
  });

  it("a linked folder is judged by its own name", () => {
    expect(words("php")).toMatch(/ditautkan .*dinilai dari nama aslinya/);
  });

  it("databases are never handed out, and still do not belong there", () => {
    expect(words("php")).toMatch(
      /SQLite .*\.sqlite atau \.db .*tetap simpan di luar folder publik/,
    );
    for (const file of ["toko.sqlite", "toko.db", "toko.db-wal"])
      expect(isNeverServed(file), file).toBe(true);
  });

  it("says what is supported before anything else, and explains the public folder", () => {
    const text = words("php");
    expect(text).toMatch(/dengan atau tanpa framework/);
    const limits = text.slice(0, text.indexOf("Arti peringatan"));
    for (const part of ["WordPress", "PHP 8.2", "mail()"]) expect(limits, part).toContain(part);
    expect(text).toMatch(/folder publik, yaitu folder yang berisi index\.php/);
  });

  it("development mode must be off, in the way of each framework, and present keys are kept", () => {
    const text = words("php");
    const passage = text.slice(
      text.indexOf("Mode pengembangan harus mati"),
      text.indexOf("Arti peringatan"),
    );
    for (const part of ["DEBUG=false", "CI_ENV=production", "dua baris di web/index.php"])
      expect(passage, part).toContain(part);
    expect(passage).toMatch(/sudah memiliki data, .*APP_KEY .*SECURITY_SALT .*dipakai sekarang/);
    expect(html("php")).toContain('href="/guide/variables"');
  });

  it("says where errors are found, also for frameworks that write them to a file", () => {
    const text = words("php");
    for (const part of [
      "tab Log",
      "storage/logs",
      "LOG_CHANNEL=stderr",
      "writable/logs",
      "runtime/logs",
    ])
      expect(text, part).toContain(part);
  });

  it("says which version is proposed, with and without composer.lock", () => {
    expect(words("php")).toMatch(
      /versi terbaru yang cocok .* Tanpa composer\.lock , .*versi kedua terbaru/,
    );
  });

  it("a version that is missing: a manager is led to the page, a member is told whom to ask", () => {
    expect(html("php", MANAGER)).toContain('href="/runtimes"');
    expect(html("php", MEMBER)).not.toContain('href="/runtimes"');
    expect(words("php", MEMBER)).toMatch(/pengelola .*Runtime/);
  });

  it("the page about adding an app leads there", () => {
    expect(html("add-app")).toContain('href="/guide/php"');
  });
});

describe("sharing the server", () => {
  it("covers starting, members, quotas, leaving, and the limits of trust", () => {
    const text = words("sharing", MANAGER);
    for (const part of [
      "Pakai server ini bersama",
      "Tambah anggota",
      "Batasi RAM dan disk",
      "Bekukan",
      "Hapus ruang",
      "Batas kepercayaan",
    ])
      expect(text, part).toContain(part);
    // Quotas are a choice, and nothing hides what root can do.
    expect(text).toMatch(/tanpa batas/i);
    expect(text).toMatch(/pengelola .*secara teknis dapat membuka semua/i);
    const trust = text.slice(text.indexOf("Batas kepercayaan"));
    for (const secret of ["GitHub", "Cloudflare", "penyimpanan", "Telegram", "Discord"])
      expect(trust, secret).toContain(secret);
  });

  it("no topic says that every user has the same power without saying when", () => {
    expect(words("access", MEMBER)).not.toMatch(/setiap pengguna memiliki kuasa yang sama/i);
  });
});

it("says what is in a backup, and its limit, as the engine has it", () => {
  const text = words("backups");
  expect(text).toMatch(/cache, log, dan berkas sementara tidak ikut/);
  expect(text).toMatch(/halaman Cadangan menyebut folder data yang belum tercantum/i);
  expect(text).toMatch(/basis data SQLite di dalam folder yang tercantum disalin dengan aman/i);
  expect(text).toMatch(/Yang berada di luarnya tidak ikut/);
  const engine = readFileSync(
    new URL("../../../engine/lib/backup-crypto.js", import.meta.url),
    "utf8",
  );
  expect(engine).toContain("const MAX_CONTENT_BYTES = 2 ** 36 - 32;");
  expect(text).toMatch(/Satu berkas cadangan paling besar 64 GB/);
  expect(text).not.toContain("256 MB");
});

it("says how the backups of a removed space can be used again", () => {
  const text = words("sharing", MANAGER);
  expect(text).toContain("salin foldernya di penyimpanan ke folder ruang tujuan");
  expect(text).toContain("db backups --found");
  expect(text).toContain("selalu sebagai database baru");
});

it("says how databases are backed up, restored, and removed", () => {
  const text = words("backups");
  for (const part of [
    "Database dicadangkan pada jadwal yang sama",
    "di layanan lain hanya jika dipilih",
    "dipasang ke database baru",
    "disimpan 7 hari",
    "Pakai kembali",
    "cadangan terakhir dibuat lebih dahulu",
    "dipulihkan sebagai database baru",
  ])
    expect(text, part).toContain(part);
});

it("says when an alert about a database is sent, with the limits of the monitor", () => {
  const text = words("notifications");
  expect(text).toContain("Layanan PostgreSQL atau MariaDB berhenti");
  expect(text).toContain("80% dari batas koneksinya selama 5 menit");
  expect(text).toContain("Database yang dihubungkan tidak menjawab selama 5 menit");
});

it("says that a new domain waits for its certificate, and that databases move along", () => {
  expect(words("domains")).toMatch(/Menyiapkan sertifikat HTTPS.*galat keamanan.*Siap dibuka/);
  expect(words("sharing", MANAGER)).toContain("aplikasi beserta data dan databasenya");
  expect(words("sharing", MANAGER)).toContain("impor, serta aplikasi dan database baru ditolak");
});

it("the database topic says when SQLite is enough, how to begin, and what it cannot do", () => {
  const text = words("database");
  for (const part of [
    "Kapan SQLite cukup",
    "Buat database",
    "Pakai yang sudah ada",
    ".env",
    "Jadikan variabel biasa",
    "satu menit",
    "Buka dari laptop",
    "dicadangkan setiap hari",
    "mulai versi ini",
    "Cadangkan isinya setiap hari",
    "Hentikan",
    "Ganti kata sandi",
    "db verify",
    "db auto-backup",
    "Mengimpor data",
    "Unggah berkas SQL",
    "Salin dari database lain",
    "digantikan, tidak digabung",
    "100 MB",
    "sudo shiplite db import",
    "PostgreSQL 17 dan 18",
    "lebih baru dari versi 18",
    "build tidak dapat membaca database",
    "Redis dan MongoDB",
    ".env.example",
    "composer.json",
    "Tambah database",
    "tidak memasang MySQL",
    "sudah ada di server sebelumnya",
    "belum dibatasi",
    "dihitung ke jatah disk ruang",
  ])
    expect(text, part).toContain(part);
  expect(text).not.toMatch(
    /laravel|belum dicadangkan|tidak dapat dihapus|tidak dapat dipindahkan|belum dihitung/i,
  );
  expect(html("database")).toContain('href="/databases"');
});

it("a deployment that failed is explained in the panel, without a visit to GitHub", () => {
  const text = words("troubleshooting");
  expect(text).toMatch(/Deployment gagal .*penyebab.*juga jika build-nya gagal di GitHub/);
  expect(text).not.toContain("Actions");
  expect(words("terminal")).toContain("sudo shiplite explain");
});
