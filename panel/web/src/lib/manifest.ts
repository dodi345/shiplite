import type { AppType } from "../api";

// Isian Tambah aplikasi menjadi deploy.json. Aturan lengkapnya ada di engine/lib/manifest.js dan diperiksa server lewat
// manifest-check; di sini hanya yang perlu dijelaskan sebelum dikirim (nama dan domain).

export type AppForm = {
  type: AppType;
  name: string;
  domain: string;
  /** Node, PHP, Python: runtime di server. Program dan situs statis: versi untuk build saja, boleh kosong. */
  version: string;
  build: string;
  package: string[];
  /** Perintah menjalankan aplikasi; PHP dan situs statis: folder publik. "{port}" diganti nomor port. */
  start: string;
  /** null = dipilih server; situs statis tidak memilikinya. */
  port: number | null;
  health: string;
  memory: string;
  shared: string[];
  backup: boolean;
  /** Dijalankan sekali per deployment sebelum versi baru aktif; kosong = tidak ada. */
  release: string;
};

type Defaults = Omit<AppForm, "name" | "domain">;
const SERVICE = {
  port: null,
  health: "/health",
  memory: "256M",
  shared: ["data"],
  backup: true,
  release: "",
};
const DEFAULTS: Record<AppType, Defaults> = {
  node: {
    ...SERVICE,
    type: "node",
    version: "24",
    build: "npm ci && npm run build && npm prune --omit=dev",
    package: ["dist", "node_modules", "package.json"],
    start: "node dist/server.js",
  },
  php: {
    ...SERVICE,
    type: "php",
    version: "8.6",
    build: "composer install --no-dev --optimize-autoloader",
    // Sama dengan engine/templates/deploy.php.json. Tanpa resources dan database, Laravel tidak memiliki tampilan
    // dan migrasi.
    package:
      "app bootstrap config database public resources routes vendor artisan composer.json".split(
        " ",
      ),
    start: "public",
    health: "/up",
    shared: ["storage"],
  },
  python: {
    ...SERVICE,
    type: "python",
    version: "3.12",
    build: "python -m pip install --no-cache-dir --target vendor -r requirements.txt",
    package: ["app", "vendor"],
    start: "python -m gunicorn --bind 127.0.0.1:{port} app:app",
  },
  binary: {
    ...SERVICE,
    type: "binary",
    version: "1.27",
    build: "CGO_ENABLED=0 go build -o app .",
    package: ["app"],
    start: "./app",
  },
  static: {
    type: "static",
    version: "24",
    build: "npm ci && npm run build",
    package: ["dist"],
    start: "dist",
    port: null,
    health: "",
    memory: "",
    shared: [],
    backup: false,
    release: "",
  },
};

export const defaultsFor = (type: AppType): Defaults => DEFAULTS[type];

/** Kolom deploy.json untuk versi setiap bahasa. */
const VERSION_KEY: Record<AppType, string> = {
  node: "node",
  php: "php",
  python: "python",
  binary: "go",
  static: "node",
};

/** PHP yang menjalankan servernya sendiri; tanpa ini `start` adalah folder publik. */
export const isPhpCommand = (start: string) => /^php(?:\s|$)/.test(start.trim());

/** Alamat yang ditempel dari peramban menjadi nama domainnya saja. */
export const cleanDomain = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/\.$/, "");

/** `port` tidak ditulis selama masih null, supaya server mengusulkannya. */
export function buildManifest(form: AppForm): Record<string, unknown> {
  const { type, port, shared } = form;
  const version = form.version.trim();
  const build = form.build.trim();
  const domain = cleanDomain(form.domain);
  const start = form.start.trim();
  const manifest: Record<string, unknown> = {
    name: form.name.trim(),
    type,
    ...(version && { [VERSION_KEY[type]]: version }),
    domains: domain ? [domain] : [],
    ...(build && { build }),
    package: form.package,
  };
  if (type === "static") return { ...manifest, root: start };
  const command = start.replaceAll("{port}", String(port ?? 4500)).split(/\s+/);
  const release = form.release.trim();
  return {
    ...manifest,
    ...(type === "php" && !isPhpCommand(start) ? { root: start } : { start: command }),
    ...(port !== null && { port }),
    health: form.health.trim(),
    memory: form.memory.trim(),
    ...(shared.length > 0 && { shared }),
    ...(shared.length > 0 && form.backup && { backup: shared }),
    ...(release && { release: release.split(/\s+/) }),
  };
}

// ---- Masalah isian -------------------------------------------------------------------------

// Sama dengan NAME_RE dan DOMAIN_RE di engine/lib/manifest.js; dicocokkan di tests/web/manifest.test.ts.
export const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const LABEL = "(?!-)[a-z0-9-]{1,63}(?<!-)";
const DOMAIN_RE = new RegExp(`^(?=.{1,253}$)(?:${LABEL}\\.)+[a-z]{2,63}$`);

const NAME_HINT = "Gunakan 2 sampai 31 huruf kecil, angka, atau tanda hubung, diawali huruf.";
export const PORT_HINT = "Port harus berupa angka dari 1024 sampai 65535.";
const DOMAIN_HINT = "Tulis satu nama domain yang lengkap, misalnya toko.example.com.";

/** Alasan nama ini tidak dapat dipakai; null = sah. `existing` = nama aplikasi yang sudah terdaftar. */
export function nameProblem(name: string, existing: string[]): string | null {
  if (name === "") return "Isi nama aplikasi.";
  if (!NAME_RE.test(name)) return NAME_HINT;
  if (name === "panel") return "Nama panel dipakai oleh Shiplite sendiri. Pilih nama lain.";
  if (name === "new") return "Nama new dipakai oleh alamat halaman panel. Pilih nama lain.";
  return existing.includes(name) ? `Aplikasi ${name} sudah ada. Pilih nama lain.` : null;
}

export function domainProblem(text: string, type: AppType): string | null {
  const domain = cleanDomain(text);
  if (domain === "") return type === "static" ? "Situs statis memerlukan domain." : null;
  return DOMAIN_RE.test(domain) ? null : DOMAIN_HINT;
}

/** Isian tempat satu kolom deploy.json diubah. "domain" dan "port" juga awal pesan bentrok. */
const FIELDS: Record<string, keyof AppForm> = {
  name: "name",
  domains: "domain",
  domain: "domain",
  node: "version",
  php: "version",
  python: "version",
  go: "version",
  build: "build",
  package: "package",
  start: "start",
  root: "start",
  port: "port",
  health: "health",
  memory: "memory",
  shared: "shared",
  backup: "shared",
  release: "release",
};

const START_HINT: Record<AppType, string> = {
  node: "Tulis perintah yang diawali node dan sebuah berkas, misalnya node dist/server.js. Perintah npm tidak didukung.",
  python: "Tulis perintah yang diawali python, misalnya python -m gunicorn app:app.",
  php: "Tulis folder di dalam paket, misalnya public, atau perintah yang diawali php dan sebuah berkas.",
  binary: "Tulis program di dalam paket, misalnya ./app.",
  static: "Tulis folder di dalam paket, misalnya dist.",
};

const RELEASE_HINT: Record<AppType, string> = {
  node: "Tulis perintah yang diawali node dan sebuah berkas, misalnya node dist/migrate.js.",
  python: "Tulis perintah yang diawali python, misalnya python -m app.migrate.",
  php: "Tulis perintah yang diawali php dan sebuah berkas, misalnya php artisan migrate --force.",
  binary: "Tulis program di dalam paket, misalnya ./app migrate.",
  static: "",
};

/** Bentuk isian yang benar, sebagai pengganti pesan engine yang memakai istilah deploy.json. */
function hint(field: keyof AppForm, type: AppType): string {
  switch (field) {
    case "name":
      return NAME_HINT;
    case "domain":
      return DOMAIN_HINT;
    case "version":
      return `Versi ini tidak dikenal. Contoh yang benar: ${defaultsFor(type).version}.`;
    case "build":
      return "Perintah build paling panjang 500 karakter.";
    case "package":
      return "Tulis 1 sampai 30 folder atau berkas di dalam repositori, tanpa garis miring di depan.";
    case "start":
      return `${START_HINT[type]} Tanda kutip dan karakter khusus tidak didukung.`;
    case "release":
      return `${RELEASE_HINT[type]} Tanda kutip dan karakter khusus tidak didukung.`;
    case "port":
      return PORT_HINT;
    case "health":
      return "Jalur harus diawali garis miring, misalnya /health.";
    case "memory":
      return "Tulis jumlahnya dengan M atau G, misalnya 256M atau 1G.";
    default:
      return "Tulis paling banyak 10 nama folder sederhana yang berbeda, misalnya data.";
  }
}

const asSentence = (text: string) =>
  `${text.charAt(0).toUpperCase()}${text.slice(1).replace(/\bapp "/g, 'aplikasi "')}.`;

/** Hasil manifest-check dibagi ke isiannya; `other` = masalah yang tidak memiliki isian. */
export function problemsByField(
  problems: string[],
  type: AppType,
): { fields: Partial<Record<keyof AppForm, string>>; other: string[] } {
  const fields: Partial<Record<keyof AppForm, string>> = {};
  const other: string[] = [];
  for (const problem of problems) {
    const [, key = "", mark] = /^([a-z_]+)(?:\[\d+\])?(:?)/.exec(problem) ?? [];
    const field = Object.hasOwn(FIELDS, key) ? FIELDS[key] : undefined;
    const overlap = /^shared: "([^"]+)" juga ada di package/.exec(problem);
    if (field === undefined) other.push(asSentence(problem));
    else if (overlap)
      fields[field] ??=
        `Folder "${overlap[1]}" juga ada di Berkas yang dikirim ke server. Hapus dari salah satunya.`;
    else fields[field] ??= mark ? hint(field, type) : asSentence(problem);
  }
  return { fields, other };
}

// ---- Yang harus disediakan proyek --------------------------------------------------------------

/** Aplikasi menerima koneksi sendiri di portnya; PHP dengan folder publik dilayani Shiplite. */
const listens = ({ type, start }: AppForm) =>
  type !== "static" && (type !== "php" || isPhpCommand(start));

/** true = perintahnya tidak menyebut port, jadi aplikasi harus mengetahuinya dengan cara lain. */
export const needsPortVariable = (form: AppForm): boolean =>
  listens(form) &&
  form.port !== null &&
  !form.start.includes("{port}") &&
  !new RegExp(`(?<!\\d)${form.port}(?!\\d)`).test(form.start);

/** Berkas yang harus ada di repositori atau setelah build, dibaca dari perintahnya. */
function files({ type, build, start, package: sent }: AppForm): string[] {
  const words = start.trim().split(/\s+/);
  const built = build.trim() ? " setelah build" : "";
  const npm = [
    ...(/\bnpm ci\b/.test(build) ? ["`package.json` dan `package-lock.json`."] : []),
    ...(/\bnpm run build\b/.test(build) ? ["Skrip `build` di `package.json`."] : []),
  ];
  if (type === "static") return [...npm, `\`${start.trim()}/index.html\` ada${built}.`];
  if (type === "node") {
    const entry = words.find((word) => /\.[cm]?[jt]s$/.test(word));
    return [...npm, ...(entry ? [`\`${entry}\` ada${built}.`] : [])];
  }
  if (type === "binary")
    return [
      ...(/\bgo build\b/.test(build) ? ["`go.mod` dan kode program yang dibangun."] : []),
      `Program \`${words[0]}\` ada${built}.`,
    ];
  if (type === "python") {
    const module = words[words.indexOf("-m") + 1];
    const [, path, variable] =
      words.map((w) => /^([a-z_][\w.]*):(\w+)$/i.exec(w)).find(Boolean) ?? [];
    const file = path?.replaceAll(".", "/");
    const single = file !== undefined && sent.includes(`${file}.py`);
    const where = single || file?.includes("/") ? `${file}.py` : `${file}/__init__.py`;
    return [
      ...(build.includes("requirements.txt")
        ? [
            `\`requirements.txt\`${words.includes("-m") && module ? `, yang juga memuat \`${module}\`` : ""}.`,
          ]
        : []),
      ...(file
        ? [
            `Variabel \`${variable}\` di \`${where}\`.${
              single || file.includes("/")
                ? ""
                : ` Jika kodenya satu berkas \`${file}.py\`, ${sent.includes(file) ? `ganti \`${file}\` dengan` : "tulis"} \`${file}.py\` di Berkas yang dikirim ke server.`
            }`,
          ]
        : []),
    ];
  }
  return [
    ...(/\bcomposer install\b/.test(build) ? ["`composer.json` dan `composer.lock`."] : []),
    ...(isPhpCommand(start) ? [] : [`\`${start.trim()}/index.php\`.`]),
  ];
}

/** Laravel dengan pengaturan bawaan: halaman kesehatannya menjawab, tetapi halaman lain gagal tanpa ini. */
const laravel = ({ name, release, shared }: AppForm): string[] => [
  "Variabel `APP_KEY`, isi di langkah berikutnya. Buat nilainya dengan `php artisan key:generate --show`.",
  `Database yang sudah dimigrasi: dengan pengaturan bawaan, Laravel menyimpan sesi dan cache di sana.${
    release.trim()
      ? ""
      : " Agar migrasi berjalan pada setiap deployment, isi Perintah sebelum versi baru aktif di Pengaturan lanjutan dengan `php artisan migrate --force`."
  }`,
  ...(shared.includes("storage")
    ? [
        `Untuk SQLite, isi variabel \`DB_DATABASE=/srv/apps/${name}/shared/storage/database.sqlite\` di langkah berikutnya.`,
      ]
    : []),
];

/** Daftar untuk pengguna; bagian di antara tanda \` adalah kode. Diuji dengan proyek sungguhan per bahasa. */
export function requirements(form: AppForm): string[] {
  const { type, port, health } = form;
  return [
    ...files(form),
    `Semua yang dikirim ke server ada setelah build: ${form.package.map((file) => `\`${file}\``).join(", ")}.`,
    ...(listens(form) && port !== null
      ? [
          `Aplikasi menerima koneksi di \`127.0.0.1:${port}\`.${
            needsPortVariable(form)
              ? ` Jika portnya dibaca dari variabel, isi \`PORT=${port}\` di langkah berikutnya.`
              : ""
          }`,
        ]
      : []),
    ...(type !== "static" ? [`Aplikasi menjawab \`${health.trim()}\` dengan status 200.`] : []),
    ...(type === "php" && form.package.includes("artisan") ? laravel(form) : []),
  ];
}

// ---- DNS domain ---------------------------------------------------------------------------------

type Dns =
  | { configured: false }
  | { configured: true; originIp: string; zones: { name: string }[] };

/**
 * Yang perlu diketahui sebelum deployment pertama, sesuai ensureAppDns di engine/lib/dns.js. refused = deployment
 * ditolak sampai domain ada di Cloudflare dan token; manual = catatan DNS dibuat sendiri (`ip` null = tidak diketahui).
 */
export function dnsNote(
  domain: string,
  dns: Dns | null,
  serverIp: string | null,
): { kind: "refused" } | { kind: "manual"; ip: string | null } | null {
  if (domain === "" || dns === null) return null;
  if (!dns.configured) return { kind: "manual", ip: serverIp };
  // Token yang tidak melihat zona apa pun: engine melewati DNS, tidak menolak.
  if (dns.zones.length === 0) return { kind: "manual", ip: dns.originIp };
  const known = dns.zones.some(({ name }) => domain === name || domain.endsWith(`.${name}`));
  return known ? null : { kind: "refused" };
}

// ---- Alamat server -------------------------------------------------------------------------------

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?!$)|$)){4}$/;
const IPV6 = /^(?=(?:.*:){2})[0-9a-f:]{3,39}$/i;

/** Alasan teks ini tidak dapat menjadi DEPLOY_HOST; null = dapat dipakai. */
export function addressProblem(text: string): string | null {
  const address = text.trim();
  if (IPV4.test(address) || IPV6.test(address) || DOMAIN_RE.test(address.toLowerCase()))
    return null;
  return "Tulis alamat IP server saja, misalnya 203.0.113.10, tanpa https:// dan tanpa nomor port.";
}

// ---- Versi runtime ---------------------------------------------------------------------------

type Known = { lang: string; version: string | null };
export type KnownRuntimes = { installed: Known[]; available: Known[] };

/** Bahasa yang harus terpasang di server supaya aplikasi dapat berjalan. */
export const needsRuntime = (type: AppType) => type !== "binary" && type !== "static";

const newestFirst = (a: string, b: string) => b.localeCompare(a, "en", { numeric: true });

/** Versi yang dapat dipilih, terbaru dulu: yang terpasang dan yang dapat dipasang. */
export function versionsOf(type: AppType, { installed, available }: KnownRuntimes): string[] {
  const versions = [...installed, ...available].flatMap(({ lang, version }) =>
    lang === type && version !== null ? [version] : [],
  );
  return [...new Set(versions)].sort(newestFirst);
}

/** Versi yang terisi sendiri: yang sudah terpasang didahulukan. null = daftar runtime belum diketahui. */
export function defaultVersion(type: AppType, runtimes: KnownRuntimes | null): string {
  const usual = defaultsFor(type).version;
  if (runtimes === null || !needsRuntime(type)) return usual;
  const installed = versionsOf(type, { ...runtimes, available: [] });
  const choices = installed.length > 0 ? installed : versionsOf(type, runtimes);
  return choices.includes(usual) ? usual : (choices[0] ?? usual);
}

// ---- Berkas untuk repositori -------------------------------------------------------------------

/** .github/workflows/deploy.yml di repositori aplikasi; sama dengan engine/templates/caller-workflow.yml. */
export const WORKFLOW = `name: Deploy

on:
  push:
    branches: [main]

jobs:
  deploy:
    uses: dodi345/shiplite/.github/workflows/deploy.yml@main
    secrets:
      DEPLOY_SSH_KEY: \${{ secrets.DEPLOY_SSH_KEY }}
      DEPLOY_HOST: \${{ secrets.DEPLOY_HOST }}
      DEPLOY_HOST_KEY: \${{ secrets.DEPLOY_HOST_KEY }}
`;

export const manifestText = (form: AppForm) => `${JSON.stringify(buildManifest(form), null, 2)}\n`;
