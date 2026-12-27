import type { AppType, Inspection } from "../api";
import type { Language } from "../ui/logos";

// Isian Tambah aplikasi menjadi deploy.json. Aturan lengkapnya ada di engine/lib/manifest.js dan diperiksa server lewat
// manifest-check; di sini hanya yang perlu dijelaskan sebelum dikirim (nama dan domain).

export type AppForm = {
  type: AppType;
  /** What the user chose or the engine recognised; Go, Rust, Bun and other programs share the type "binary". */
  language: Language;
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
  /** Whether folders are in the daily backup; "all" = each of them as a whole, see dailyBackup. */
  backup: boolean | "all";
  /** Dijalankan sekali per deployment sebelum versi baru aktif; kosong = tidak ada. */
  release: string;
  /** Folder of the repository in which the app is built; empty = the root. */
  directory: string;
  /** Values for the build. They are public in the repository. */
  buildEnv: Record<string, string>;
  /** The parts of the domain that it answers, for a domain shared with another app; empty = all of it. */
  paths: string[];
  /**
   * The deploy.json this form started from: the engine's proposal, or the file in the repository. Fields the form does
   * not know, and those the user did not change, are taken from it as they are. null = the form alone.
   */
  base: Record<string, unknown> | null;
  /** deploy.json is already in the repository: it is used unchanged, so nothing in the form can be edited. */
  locked: boolean;
};

type Defaults = Omit<AppForm, "name" | "domain">;
/** Fields of an app in a folder of its own, or on a shared domain. */
export const FOLDER = { directory: "", buildEnv: {}, paths: [] };
const SERVICE = {
  ...FOLDER,
  port: null,
  health: "/health",
  memory: "256M",
  shared: ["data"],
  backup: true,
  release: "",
  base: null,
  locked: false,
};
const DEFAULTS: Record<Language, Defaults> = {
  node: {
    ...SERVICE,
    type: "node",
    language: "node",
    version: "24",
    build: "npm ci && npm run build && npm prune --omit=dev",
    package: ["dist", "node_modules", "package.json"],
    start: "node dist/server.js",
  },
  php: {
    ...SERVICE,
    type: "php",
    language: "php",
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
    language: "python",
    version: "3.12",
    build: "python -m pip install --no-cache-dir --target vendor -r requirements.txt",
    package: ["app", "vendor"],
    start: "python -m gunicorn --bind 127.0.0.1:{port} app:app",
  },
  go: {
    ...SERVICE,
    type: "binary",
    language: "go",
    version: "1.27",
    build: "CGO_ENABLED=0 go build -o app .",
    package: ["app"],
    start: "./app",
  },
  // Same build as engine/templates/deploy.rust.json and deploy.bun.json, with "app" as the name of the program.
  rust: {
    ...SERVICE,
    type: "binary",
    language: "rust",
    version: "1.100",
    build: "cargo build --release --locked && cp target/release/app app",
    package: ["app"],
    start: "./app",
  },
  bun: {
    ...SERVICE,
    type: "binary",
    language: "bun",
    version: "1.5",
    build:
      "bun install --frozen-lockfile && bun build --compile --minify --target=bun-linux-x64-baseline --outfile app src/index.ts",
    package: ["app"],
    start: "./app",
  },
  other: {
    ...SERVICE,
    type: "binary",
    language: "other",
    version: "",
    build: "",
    package: [],
    start: "",
    health: "/",
  },
  static: {
    ...FOLDER,
    type: "static",
    language: "static",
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
    base: null,
    locked: false,
  },
};

export const defaultsFor = (language: Language): Defaults => DEFAULTS[language];
export const isLanguage = (value: unknown): value is Language =>
  typeof value === "string" && Object.hasOwn(DEFAULTS, value);

/** deploy.json field with the version of each language; null = the language has none. */
const VERSION_KEY: Record<Language, string | null> = {
  node: "node",
  php: "php",
  python: "python",
  go: "go",
  rust: "rust",
  bun: "bun",
  static: "node",
  other: null,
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

/** deploy.json from the form alone. `port` is left out while it is null, so that the server proposes one. */
function fromInputs(form: AppForm): Record<string, unknown> {
  const { type, port, shared } = form;
  const version = form.version.trim();
  const versionKey = VERSION_KEY[form.language];
  const build = form.build.trim();
  const domain = cleanDomain(form.domain);
  const start = form.start.trim();
  const manifest: Record<string, unknown> = {
    name: form.name.trim(),
    type,
    ...(version && versionKey && { [versionKey]: version }),
    domains: domain ? [domain] : [],
    ...(build && { build }),
    ...(form.directory.trim() && { directory: form.directory.trim() }),
    ...(Object.keys(form.buildEnv).length > 0 && { build_env: form.buildEnv }),
    package: form.package,
  };
  if (type === "static") return { ...manifest, root: start };
  const command = start.replaceAll("{port}", String(port ?? 4500)).split(/\s+/);
  const release = form.release.trim();
  return {
    ...manifest,
    ...(domain && form.paths.length > 0 && { paths: form.paths }),
    ...(type === "php" && !isPhpCommand(start) ? { root: start } : { start: command }),
    ...(port !== null && { port }),
    health: form.health.trim(),
    memory: form.memory.trim(),
    ...(shared.length > 0 && { shared }),
    ...(shared.length > 0 && form.backup && { backup: shared }),
    ...(release && { release: release.split(/\s+/) }),
  };
}

type Settings = Pick<
  AppForm,
  | "version"
  | "build"
  | "package"
  | "start"
  | "health"
  | "memory"
  | "shared"
  | "backup"
  | "release"
  | "directory"
  | "buildEnv"
  | "paths"
>;
const text = (value: unknown) => (typeof value === "string" ? value : "");
const texts = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const named = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries(typeof value === "object" && value !== null ? value : {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );

/** The form's view of a deploy.json. */
function settingsOf(manifest: Record<string, unknown>, language: Language): Settings {
  const versionKey = VERSION_KEY[language];
  const shared = texts(manifest.shared);
  return {
    version: versionKey === null ? "" : text(manifest[versionKey]),
    build: text(manifest.build),
    package: texts(manifest.package),
    start: text(manifest.root) || texts(manifest.start).join(" "),
    health: text(manifest.health),
    memory: text(manifest.memory),
    shared,
    backup: shared.length > 0 && texts(manifest.backup).length > 0,
    release: texts(manifest.release).join(" "),
    directory: text(manifest.directory),
    buildEnv: named(manifest.build_env),
    paths: texts(manifest.paths),
  };
}

/** Fields of deploy.json that each input writes. */
const WRITES: Record<Exclude<keyof Settings, "version" | "backup">, string[]> = {
  build: ["build"],
  package: ["package"],
  start: ["start", "root"],
  health: ["health"],
  memory: ["memory"],
  shared: ["shared", "backup"],
  release: ["release"],
  directory: ["directory"],
  buildEnv: ["build_env"],
  paths: ["paths"],
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isWithin = (path: string, folder: string) => `${path}/`.startsWith(`${folder}/`);

/**
 * The backup for a changed list of folders. It can hold a part of a folder, such as storage/app or one database, so each
 * folder keeps what was decided for it, and only one that is new is backed up as a whole.
 */
const backupFor = (shared: string[], before: { shared: string[]; backup: string[] }): string[] =>
  shared.flatMap((folder) => {
    const parts = before.backup.filter((path) => isWithin(path, folder));
    if (parts.length > 0) return parts;
    if (before.backup.some((path) => isWithin(folder, path))) return [folder];
    // Not backed up before: it must not take the place of one that was, unasked.
    return before.shared.some((old) => isWithin(folder, old)) ? [] : [folder];
  });

/** The file for this form. Whatever the user did not change stays exactly as in `base`, including absent fields. */
export function buildManifest(form: AppForm): Record<string, unknown> {
  const { base, language, port } = form;
  const made = fromInputs(form);
  if (base === null) return made;
  if (form.locked) return base;
  const before = settingsOf(base, language);
  const versionKey = VERSION_KEY[language];
  const kept = new Set(
    Object.keys(base).filter((key) => !["name", "domains", "port"].includes(key)),
  );
  if (versionKey !== null && !same(form.version, before.version)) kept.delete(versionKey);
  const untouched = new Set<string>();
  if (versionKey !== null && kept.has(versionKey)) untouched.add(versionKey);
  for (const [input, keys] of Object.entries(WRITES) as [keyof typeof WRITES, string[]][]) {
    const changed =
      !same(form[input], before[input]) || (input === "shared" && form.backup !== before.backup);
    for (const key of keys) {
      if (changed) kept.delete(key);
      else untouched.add(key);
    }
  }
  if (form.backup === true && before.backup && !kept.has("backup")) {
    const backup = texts(base.backup);
    made.backup = backupFor(form.shared, { shared: before.shared, backup });
    if (same(made.backup, [])) delete made.backup;
  }
  const manifest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(made)) if (!untouched.has(key)) manifest[key] = value;
  for (const key of kept) manifest[key] = base[key];
  // Only an app whose folder is served by PHP has it; the engine refuses it next to a command.
  if (!("root" in manifest)) delete manifest.path_param;
  if (Array.isArray(manifest.start))
    manifest.start = manifest.start.map((word) =>
      typeof word === "string" ? word.replaceAll("{port}", String(port ?? 4500)) : word,
    );
  return inOrder(manifest);
}

/** The box for the daily backup: what it stands for, whether it is ticked, and the value of `backup` that ticks it. */
export function dailyBackup(form: AppForm): {
  paths: string[];
  ticked: boolean;
  tick: true | "all";
} {
  const paths = (backup: true | "all") => texts(buildManifest({ ...form, backup }).backup);
  // Of what was backed up nothing may be left in the list; ticking the box then means the folders that are.
  const tick = form.backup !== "all" && paths(true).length > 0 ? true : "all";
  return { paths: paths(tick), ticked: form.backup === tick, tick };
}

/** The usual order of deploy.json, for people who read the pull request. */
const ORDER = [
  ...["name", "type", "node", "php", "python", "go", "rust", "bun"],
  ...["domains", "paths", "directory", "build", "build_env", "package"],
  ...["start", "root", "path_param", "port", "health", "memory", "shared", "backup", "release"],
];
const inOrder = (manifest: Record<string, unknown>) =>
  Object.fromEntries(
    [...ORDER, ...Object.keys(manifest)].flatMap((key) =>
      key in manifest ? [[key, manifest[key]]] : [],
    ),
  );

// ---- From a repository ---------------------------------------------------------------------------

const RESERVED = ["panel", "new"];
/** App name from "owner/Repo.Name"; a number is added while the name is taken. */
export function suggestName(fullName: string, taken: string[]): string {
  const words = (fullName.split("/").at(-1) ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const wanted = (/^[a-z]/.test(words) ? words : `app-${words}`).slice(0, 31).replace(/-+$/, "");
  const base = wanted.length < 2 ? "app" : wanted;
  const used = new Set([...RESERVED, ...taken]);
  for (let n = 1; ; n += 1) {
    const end = n === 1 ? "" : `-${n}`;
    const name = `${base.slice(0, 31 - end.length)}${end}`;
    if (!used.has(name)) return name;
  }
}

const TYPES: AppType[] = ["node", "python", "php", "binary", "static"];

/** Form for a repository, filled in by the engine. A valid deploy.json in the repository wins and locks the form. */
export function formFrom({ language, manifest, existing, repo, place }: Inspection): AppForm {
  const own = existing.deployJsonProblems.length === 0 ? existing.deployJson : null;
  const known = isLanguage(language) ? language : "other";
  const type = TYPES.find((name) => name === manifest.type) ?? "binary";
  return {
    ...settingsOf(manifest, known),
    type,
    language: known,
    name: text(own?.name) || suggestName(place?.name ?? repo.fullName, []),
    domain: texts(own?.domains)[0] ?? "",
    port: type !== "static" && typeof own?.port === "number" ? own.port : null,
    base: own ?? manifest,
    locked: own !== null,
  };
}

/** The same content gives the same text, whatever the order of the fields: the file may be written by hand. */
const content = (manifest: Record<string, unknown>) =>
  JSON.stringify(manifest, (_, value) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );

/** Whether both say the same; null = there is no valid deploy.json in the repository to compare with. */
export function sameAsFile(
  draft: AppForm,
  { existing: { deployJson, deployJsonProblems } }: Inspection,
): boolean | null {
  if (deployJson === null || deployJsonProblems.length > 0) return null;
  return content(buildManifest(draft)) === content(deployJson);
}

/**
 * What was filled in in this browser, if the deploy.json in the repository says something else; null = no difference.
 * That file is the one in use, so how the difference came about does not matter. A locked form only shows the file.
 */
export function ownSettings(draft: AppForm | null, inspection: Inspection | null): AppForm | null {
  if (draft === null || draft.locked || inspection === null) return null;
  return sameAsFile(draft, inspection) === false ? draft : null;
}

/** All domains of the app: of the file in the repository, or the one in the form. */
export const domainsOf = ({ locked, base, domain }: AppForm): string[] =>
  (locked && base ? texts(base.domains) : [domain]).map(cleanDomain).filter(Boolean);

const FILE_LABELS: Partial<Record<keyof AppForm, string>> = {
  name: "Nama aplikasi",
  domain: "Domain",
  version: "Versi bahasa",
  build: "Perintah build",
  package: "Daftar berkas yang dikirim ke server",
  start: "Perintah menjalankan aplikasi",
  port: "Port",
  health: "Jalur pemeriksaan kesehatan",
  memory: "Batas RAM",
  shared: "Folder data",
  release: "Perintah sebelum versi baru aktif",
  directory: "Folder aplikasi",
  buildEnv: "Nilai saat build",
  paths: "Bagian domain",
};
/** One problem of a deploy.json written by the user: what is wrong in plain words, and the exact rule of the engine. */
export function fileProblem(rule: string): { plain: string; rule: string } {
  const [, key = ""] = /^([a-z_]+)(?:\[\d+\])?:/.exec(rule) ?? [];
  if (/^[a-z_]+: field tidak dikenal/.test(rule))
    return { plain: `Isian ${key} tidak dikenal.`, rule };
  const field = Object.hasOwn(FIELDS, key) ? FIELDS[key] : undefined;
  const label = (field && FILE_LABELS[field]) ?? (key === "" ? undefined : `Isian ${key}`);
  return { plain: label ? `${label} belum benar.` : "Isi berkas belum dapat dipakai.", rule };
}

// ---- Masalah isian -------------------------------------------------------------------------

// Sama dengan NAME_RE dan DOMAIN_RE di engine/lib/manifest.js; dicocokkan di tests/web/manifest.test.ts.
export const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const LABEL = "(?!-)[a-z0-9-]{1,63}(?<!-)";
const DOMAIN_RE = new RegExp(`^(?=.{1,253}$)(?:${LABEL}\\.)+[a-z]{2,63}$`);

const NAME_HINT = "Gunakan 2 sampai 31 huruf kecil, angka, atau tanda hubung, diawali huruf.";
export const PORT_HINT = "Port harus berupa angka dari 1024 sampai 65535.";
export const PATHS_HINT =
  "Tulis 1 sampai 10 awalan yang diawali garis miring, misalnya /api, tanpa ada yang mencakup awalan lain.";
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
  rust: "version",
  bun: "version",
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
  directory: "directory",
  build_env: "buildEnv",
  paths: "paths",
  alamat: "paths",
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
function hint(field: keyof AppForm, type: AppType, language: Language): string {
  switch (field) {
    case "name":
      return NAME_HINT;
    case "domain":
      return DOMAIN_HINT;
    case "version":
      return `Versi ini tidak dikenal. Contoh yang benar: ${defaultsFor(language).version}.`;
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
    case "directory":
      return "Tulis folder di repositori tanpa garis miring di depan, misalnya apps/web.";
    case "paths":
      return PATHS_HINT;
    case "memory":
      return "Tulis jumlahnya dengan M atau G, misalnya 256M atau 1G.";
    default:
      return "Tulis paling banyak 10 folder yang berbeda, misalnya data atau public/uploads. Paling dalam tiga tingkat, tanpa titik dan spasi.";
  }
}

const asSentence = (text: string) =>
  `${text.charAt(0).toUpperCase()}${text.slice(1).replace(/\bapp "/g, 'aplikasi "')}.`;

/** Hasil manifest-check dibagi ke isiannya; `other` = masalah yang tidak memiliki isian. */
export function problemsByField(
  problems: string[],
  { type, language }: Pick<AppForm, "type" | "language">,
): { fields: Partial<Record<keyof AppForm, string>>; other: string[] } {
  const fields: Partial<Record<keyof AppForm, string>> = {};
  const other: string[] = [];
  for (const problem of problems) {
    const [, key = "", mark] = /^([a-z_]+)(?:\[\d+\])?(:?)/.exec(problem) ?? [];
    const field = Object.hasOwn(FIELDS, key) ? FIELDS[key] : undefined;
    const overlap = /^shared: "([^"]+)" juga ada di package/.exec(problem);
    const nested = /^shared: ("[^"]+" memuat "[^"]+");/.exec(problem);
    const value = /^build_env(?:\.(\w+))?: (.+)/s.exec(problem);
    if (value)
      fields.buildEnv ??= asSentence(value[1] ? `${value[1]}: ${value[2]}` : `${value[2]}`);
    else if (field === undefined) other.push(asSentence(problem));
    else if (nested) fields[field] ??= `Folder ${nested[1]}. Tulis salah satunya saja.`;
    else if (overlap)
      fields[field] ??=
        `Folder "${overlap[1]}" juga ada di Berkas yang dikirim ke server. Hapus dari salah satunya.`;
    else fields[field] ??= mark ? hint(field, type, language) : asSentence(problem);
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
      ...(/\bcargo build\b/.test(build) ? ["`Cargo.toml` dan `Cargo.lock`."] : []),
      ...(/\bbun install\b/.test(build) ? ["`package.json` dan `bun.lock`."] : []),
      ...(/\bbun build\b.*\.[jt]s\b/.test(build)
        ? [`\`${/\S+\.[jt]s\b/.exec(build)?.[0]}\`, berkas utama aplikasi.`]
        : []),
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
export function versionsOf(language: Language, { installed, available }: KnownRuntimes): string[] {
  const versions = [...installed, ...available].flatMap(({ lang, version }) =>
    lang === language && version !== null ? [version] : [],
  );
  return [...new Set(versions)].sort(newestFirst);
}

/** Versi yang terisi sendiri: yang sudah terpasang didahulukan. null = daftar runtime belum diketahui. */
export function defaultVersion(language: Language, runtimes: KnownRuntimes | null): string {
  const { type, version: usual } = defaultsFor(language);
  if (runtimes === null || !needsRuntime(type)) return usual;
  const installed = versionsOf(language, { ...runtimes, available: [] });
  const choices = installed.length > 0 ? installed : versionsOf(language, runtimes);
  return choices.includes(usual) ? usual : (choices[0] ?? usual);
}

// ---- Berkas untuk repositori -------------------------------------------------------------------

/** .github/workflows/deploy.yml di repositori aplikasi; sama dengan engine/templates/caller-workflow.yml. */
export const WORKFLOW = `name: Deploy

on:
  push:
    branches: ['main']

jobs:
  deploy:
    uses: dodi345/shiplite/.github/workflows/deploy.yml@v0
    secrets:
      DEPLOY_SSH_KEY: \${{ secrets.DEPLOY_SSH_KEY }}
      DEPLOY_HOST: \${{ secrets.DEPLOY_HOST }}
      DEPLOY_HOST_KEY: \${{ secrets.DEPLOY_HOST_KEY }}
      DEPLOY_PORT: \${{ secrets.DEPLOY_PORT }}
`;

/** For another default branch, escaped as in callerWorkflow (engine/lib/app-admin.js): `on.push.branches` is a filter. */
const filterText = (text: string) => text.replace(/[*?+[!\\]/g, "\\$&").replaceAll("'", "''");
export const workflowFor = (branch: string) =>
  WORKFLOW.replace("['main']", () => `['${filterText(branch)}']`);

/** The files of one app in its repository (engine/lib/repo-files.js). */
export const repoFiles = (name: string, separate = false) => ({
  manifest: separate ? `.shiplite/${name}.json` : "deploy.json",
  workflow: separate ? `deploy-${name}.yml` : "deploy.yml",
});

/** Like appWorkflow in engine/lib/repo-files.js: `watch` = folders and files whose changes deploy the app; none = all. */
export function appWorkflowFor(branch: string, name: string, watch: string[]): string {
  const patterns = watch.flatMap((entry) => {
    const path = entry.replace(/\/$/, "");
    const maybeFile = path === entry && path.slice(path.lastIndexOf("/") + 1).includes(".");
    return maybeFile ? [filterText(path), `${filterText(path)}/**`] : [`${filterText(path)}/**`];
  });
  const paths = [
    ...new Set(patterns),
    `.shiplite/${name}.json`,
    `.github/workflows/deploy-${name}.yml`,
  ];
  const list = paths.map((path) => `\n      - '${path}'`).join("");
  return workflowFor(branch)
    .replace("name: Deploy", () => `name: Deploy ${name}`)
    .replace(/(branches: .*)/, (line) => (watch.length > 0 ? `${line}\n    paths:${list}` : line))
    .replace("@v0\n", () => `@v0\n    with:\n      app: '${name}'\n`)
    .replace(
      "secrets.DEPLOY_SSH_KEY ",
      () => `secrets.DEPLOY_SSH_KEY_${name.toUpperCase().replaceAll("-", "_")} `,
    );
}

export const manifestText = (form: AppForm) => `${JSON.stringify(buildManifest(form), null, 2)}\n`;
