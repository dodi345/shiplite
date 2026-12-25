// @ts-check
// `shiplite db …`: what the Database pages do, from the terminal. Passwords and addresses that contain one are never
// arguments: they are typed without being shown, or read from stdin.
import fs from "node:fs";
import path from "node:path";
import { openStorage } from "./backup-admin.js";
import { fileKeyFor, parsePrivateKey } from "./backup-crypto.js";
import { readBackupConfig, setupCommand } from "./backup.js";
import { connectExisting, createFor, forget, link, list, requireReady, reveal, serverOf, unlink, update } from "./db-admin.js";
import { checkRemove, checkRestore, checkRestoreRemoved, databaseHeader, databasesOverview, foundDatabases, listDatabaseBackups } from "./db-backup.js";
import { checkImport, requireImportFile } from "./db-import.js";
import { testConnection } from "./db-probe.js";
import { readConnection } from "./db-run.js";
import { cleanTools, installEstimate, requireEngine, requireNewerVersion, serviceDetails, serviceLabel, services } from "./db-service.js";
import { checkSwitch, findPrevious, requireCreated } from "./db-switch.js";
import { SCHEME_RE, variablePart } from "./db-variables.js";
import { checkEnvFile, envValue } from "./envfile.js";
import { DeployError } from "./errors.js";
import { isService } from "./manifest.js";
import { appPaths, isRegistered, readActiveManifest } from "./registry.js";
import { connectionSpace, inSpace, inSpaceOf, MAIN_SPACE, readSpaces, requireActive, spaceOption } from "./spaces.js";

/** @typedef {import("./cli.js").CliContext} CliContext */
/** @typedef {import("./db-admin.js").DatabaseView} DatabaseView */
/** @typedef {import("./databases.js").Variable} Variable */
/**
 * What cli.js lends to these commands.
 * @typedef {object} Tools
 * @property {(type: "db-install" | "db-uninstall" | "db-tools" | "db-remove" | "db-backup" | "db-verify" | "db-restore" | "db-import" | "db-switch" | "db-password", args: Record<string, unknown>, space: string | null, what: string, secret?: { fileKey?: Buffer, connection?: import("./databases.js").Connection }) => Promise<void>} job
 * @property {(keyFile: string | null) => Promise<string>} readKey the private key of the backups, as for `backup-restore`
 * @property {(rows: string[][]) => void} table
 * @property {() => Promise<string>} ask
 * @property {(prompt?: string) => Promise<string>} secret
 * @property {(text: string) => unknown} audit
 */

export const DB_USAGE = `Database (PostgreSQL dan MariaDB; --space <ruang> berlaku kecuali pada install, uninstall, dan tools):
  db install <postgres|mariadb> [--setuju]
                                  pasang layanan di server ini (--setuju: tetap pasang walau RAM sisa sedikit)
  db uninstall <postgres|mariadb> lepas layanan yang dipasang Shiplite dan tidak berisi database
  db tools 17|18                  pasang atau perbarui alat cadangan untuk PostgreSQL 17 atau 18 di server lain,
                                  dari apt.postgresql.org (tidak memasang layanan)
  db tools clean                  hapus sumber paket itu jika tidak ada lagi alatnya yang terpasang
  db list                         database di satu ruang, beserta cadangan terakhirnya
  db create <nama> [--engine postgres|mariadb]
                                  buat database di server ini, lalu tes koneksinya
  db connect <nama> [--tls off|verify|unverified] [--ca <berkas>] [--tetap]
                                  pakai database yang sudah ada; alamatnya diketik tanpa tampil, atau dari stdin
                                  (--tetap: simpan walaupun tes koneksi gagal)
  db link <nama> <aplikasi> [--url <VARIABEL>] [--db] [--ganti]
                                  isi variabel aplikasi dari database (--db: DB_HOST, DB_PASSWORD, dan lainnya)
  db unlink <nama> <aplikasi> [--simpan-variabel]
                                  lepaskan database dari aplikasi
  db test <nama>                  tes koneksi
  db show <nama> [--sandi]        rincian dan alamat (--sandi: sertakan kata sandi)
  db backup <nama>                cadangkan sekarang
  db backups <nama>               daftar cadangan, juga milik database yang sudah dihapus
  db backups --found              cadangan di penyimpanan ruang ini milik server lama atau ruang yang sudah dihapus;
                                  ID-nya dapat dipakai di db backups, db verify, dan db restore --as
  db verify <nama> [latest|berkas] [--key-file <berkas>]
                                  periksa apakah cadangan dapat dibuka dan isinya utuh
  db auto-backup <nama> on|off    nyalakan atau matikan cadangan harian
  db restore <nama> [latest|berkas] [--key-file <berkas>] [--tls off|verify|unverified] [--ca <berkas>]
                                  pulihkan ke database baru, lalu alihkan aplikasinya; untuk database yang
                                  dihubungkan, alamat database kosong tujuan diketik tanpa tampil
  db restore <nama> [latest|berkas] --as <nama baru> [--key-file <berkas>]
                                  buat lagi database yang sudah dihapus, dari cadangannya
  db import <nama> <berkas>       isi database dari berkas .sql, .sql.gz, atau arsip pg_dump: dimuat ke database baru,
                                  lalu aplikasinya dialihkan
  db copy <nama> [--tls off|verify|unverified] [--ca <berkas>]
                                  salin dari database di server lain dengan cara yang sama; alamatnya diketik
                                  tanpa tampil, atau dari stdin
  db previous <nama> [database] [--until <waktu>]
                                  daftar database sebelumnya, atau pakai kembali salah satunya; --until memilih
                                  di antara yang namanya sama
  db password <nama>              ganti kata sandi database buatan Shiplite
  db remove <nama> [--without-backup]
                                  buat cadangan terakhir, lalu hapus database beserta isinya
                                  (yang dihubungkan hanya dikeluarkan dari daftar)
  db remove <nama> --lupakan      hanya untuk yang gagal dihapus: keluarkan dari daftar, database-nya tetap di server
`;

const ENGINES = { postgres: "PostgreSQL", mariadb: "MariaDB", mysql: "MySQL" };
const NO_SECRETS = "kata sandi dan alamat database tidak boleh ditulis sebagai argumen, karena tersimpan di riwayat terminal dan terlihat oleh proses lain; alamatnya diminta secara tersembunyi, atau dibaca dari stdin";

/** Options of every subcommand: flags without a value, and with one. Names: how many words it takes; optional: more. */
const COMMANDS = /** @type {const} */ ({
  install: { names: 1, flags: ["--setuju"], values: [], form: " <postgres|mariadb> [--setuju]" },
  uninstall: { names: 1, flags: [], values: [], form: " <postgres|mariadb>" },
  tools: { names: 1, flags: [], values: [], form: " 17|18|clean" },
  list: { names: 0, flags: [], values: ["--space"], form: "" },
  create: { names: 1, flags: [], values: ["--space", "--engine"], form: " <nama> [--engine postgres|mariadb]" },
  connect: { names: 1, flags: ["--tetap"], values: ["--space", "--tls", "--ca"], form: " <nama> [--tls off|verify|unverified] [--ca <berkas>] [--tetap]" },
  link: { names: 2, flags: ["--db", "--ganti"], values: ["--space", "--url"], form: " <nama> <aplikasi> [--url <VARIABEL>] [--db] [--ganti]" },
  unlink: { names: 2, flags: ["--simpan-variabel"], values: ["--space"], form: " <nama> <aplikasi> [--simpan-variabel]" },
  test: { names: 1, flags: [], values: ["--space"], form: " <nama>" },
  show: { names: 1, flags: ["--sandi"], values: ["--space"], form: " <nama> [--sandi]" },
  backup: { names: 1, flags: [], values: ["--space"], form: " <nama>" },
  backups: { names: 0, optional: 1, flags: ["--found"], values: ["--space"], form: " <nama> | --found" },
  verify: { names: 1, optional: 1, flags: [], values: ["--space", "--key-file"], form: " <nama> [latest|berkas] [--key-file <berkas>]" },
  "auto-backup": { names: 2, flags: [], values: ["--space"], form: " <nama> on|off" },
  restore: { names: 1, optional: 1, flags: [], values: ["--space", "--key-file", "--as", "--tls", "--ca"], form: " <nama> [latest|berkas] [--key-file <berkas>] [--as <nama baru>]" },
  import: { names: 2, flags: [], values: ["--space"], form: " <nama> <berkas>" },
  copy: { names: 1, flags: [], values: ["--space", "--tls", "--ca"], form: " <nama> [--tls off|verify|unverified] [--ca <berkas>]" },
  previous: { names: 1, optional: 1, flags: [], values: ["--space", "--until"], form: " <nama> [database] [--until <waktu>]" },
  password: { names: 1, flags: [], values: ["--space"], form: " <nama>" },
  // --tanpa-cadangan: the name of --without-backup in 0.7.0-rc.2.
  remove: { names: 1, flags: ["--without-backup", "--tanpa-cadangan", "--lupakan"], values: ["--space"], form: " <nama> [--without-backup | --lupakan]" },
});

/** @param {string} message @returns {never} */
function fail(message) {
  throw new DeployError(message);
}

/**
 * Nothing of a refused argument is repeated: it may be a password.
 * @param {string[]} args
 */
function parse(args) {
  const [sub = "", ...rest] = args;
  if (!Object.hasOwn(COMMANDS, sub)) fail(`pemakaian: sudo shiplite db ${Object.keys(COMMANDS).join(" | ")}`);
  const command = COMMANDS[/** @type {keyof typeof COMMANDS} */ (sub)];
  const usage = `pemakaian: sudo shiplite db ${sub}${command.form}`;
  if (rest.some((arg) => arg.includes("://") || /^--(sandi=|password|kata-sandi)/.test(arg))) fail(NO_SECRETS);
  /** @type {string[]} */
  const names = [];
  /** @type {Set<string>} */
  const flags = new Set();
  /** @type {Map<string, string>} */
  const values = new Map();
  for (let i = 0; i < rest.length; i++) {
    const arg = /** @type {string} */ (rest[i]);
    if (/** @type {readonly string[]} */ (command.values).includes(arg)) {
      const value = rest[++i];
      if (value === undefined || value.startsWith("-") || values.has(arg)) fail(usage);
      values.set(arg, value);
    } else if (/** @type {readonly string[]} */ (command.flags).includes(arg)) flags.add(arg);
    else if (arg === "--space") fail(`--space tidak berlaku untuk perintah "db ${sub}"`);
    else if (arg.startsWith("-")) fail(usage);
    else names.push(arg);
  }
  const most = command.names + ("optional" in command ? command.optional : 0);
  if (names.length < command.names || names.length > most) fail(names.length > most ? `${usage}\n${NO_SECRETS}` : usage);
  return { sub: /** @type {keyof typeof COMMANDS} */ (sub), names, flags, values };
}

/**
 * How a database is named in a command that is suggested. Its name is chosen by a user and the line is run with sudo, so
 * the shell must read nothing in it: single quotes. A name that parse() would refuse, or read as an option, gives way to the ID.
 * @param {{ id: string, name: string }} database
 */
function inCommand({ id, name }) {
  return asWord(name) ?? id;
}

/** A value of a user as one word of a suggested command; null = it cannot be an argument. @param {string} value */
function asWord(value) {
  if (value.startsWith("-") || value.includes("://")) return null;
  return /^[A-Za-z0-9_.-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * A database by its id or its name, among those of this space.
 * @param {CliContext} ctx in that space
 * @param {string} wanted
 * @returns {DatabaseView}
 */
function find(ctx, wanted) {
  const all = list(ctx);
  const found = all.filter(({ id, name }) => id === wanted || name === wanted);
  if (found.length === 0) fail(`database "${wanted}" tidak ditemukan; lihat: sudo shiplite db list${spaceOption(ctx.paths)}`);
  if (found.length > 1) fail(`ada beberapa database bernama "${wanted}"; sebutkan ID-nya (lihat: sudo shiplite db list${spaceOption(ctx.paths)})`);
  return /** @type {DatabaseView} */ (found[0]);
}

/**
 * A context of one space whose journal lines do not show up in the terminal.
 * @param {CliContext} ctx
 * @param {string} space
 * @param {Tools} tools
 */
function contextOf(ctx, space, tools) {
  const own = inSpace(ctx, space);
  const log = (/** @type {string} */ line) => (line.startsWith("[agent] ") ? void tools.audit(line.slice("[agent] ".length)) : ctx.sys.log(line));
  return { ...own, isTerminal: true, sys: { ...own.sys, log } };
}

// ---- Services ----------------------------------------------------------------------------------

/** @param {CliContext} ctx @param {Tools} tools @param {string} word @param {boolean} agreed */
async function install(ctx, tools, word, agreed) {
  const engine = requireEngine(word);
  const label = serviceLabel(engine);
  const state = serviceDetails(ctx).find((service) => service.engine === engine)?.state;
  let consent = agreed;
  if (state === "absent") {
    const { availableMb, afterMb, needsConsent } = installEstimate(ctx, engine);
    ctx.sys.log(`RAM tersedia sekarang ${availableMb} MB; sesudah memasang ${label} kira-kira ${afterMb} MB.`);
    if (needsConsent && !consent) {
      ctx.sys.log("Aplikasi dapat berhenti jika RAM server habis. Ketik ya untuk tetap memasang:");
      if ((await tools.ask()).trim().toLowerCase() !== "ya") fail("dibatalkan; tidak ada yang dipasang");
      consent = true;
    }
  }
  await tools.job("db-install", { engine, consent }, null, engine);
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} word */
async function uninstall(ctx, tools, word) {
  const engine = requireEngine(word);
  // Before anything is typed; removeService refuses it as well.
  const service = serviceDetails(ctx).find((item) => item.engine === engine);
  if (service?.state === "ours" && service.databases > 0) fail(`${serviceLabel(engine)} masih berisi ${service.databases} database, termasuk yang tidak tercatat di Shiplite; hapus dahulu`);
  ctx.sys.log(`Lepas ${serviceLabel(engine)} dari server ini. Data dan pengaturannya tidak dihapus.`);
  ctx.sys.log(`Ketik ${engine} untuk lanjut:`);
  if ((await tools.ask()).trim() !== engine) fail("konfirmasi tidak cocok; tidak ada yang dilepas");
  await tools.job("db-uninstall", { engine }, null, engine);
}

// ---- Test --------------------------------------------------------------------------------------

const STEPS = { address: "Alamat server dikenal", port: "Port menjawab", login: "Kata sandi diterima", database: "Database ada", "create-table": "Boleh membuat tabel" };

/**
 * Tests a connection as an app of the space would, installing the missing client program first.
 * @param {CliContext} ctx in that space
 * @param {Tools} tools
 * @param {import("./databases.js").Connection} connection
 * @param {{ isSource?: boolean }} [opts] isSource: it is only read, so it does not matter whether tables can be made in it
 * @returns {Promise<boolean>}
 */
async function runTest(ctx, tools, connection, { isSource = false } = {}) {
  const space = connectionSpace(ctx.paths);
  requireActive(ctx.paths, space);
  let result = await testConnection(ctx, space, connection);
  if ("missing" in result) {
    ctx.sys.log("Alat untuk menguji database ini belum terpasang; dipasang sekarang.");
    await tools.job("db-tools", { tool: result.missing }, space, result.missing);
    result = await testConnection(ctx, space, connection);
    if ("missing" in result) fail(`${result.missing} belum terpasang, jadi koneksi tidak dapat diuji`);
  }
  ctx.sys.log("Tes koneksi:");
  const steps = result.steps.filter(({ step }) => !isSource || step !== "create-table");
  for (const { step, ok, ms, problem } of steps) ctx.sys.log(`  ${ok ? "✓" : "✗"} ${STEPS[step]} (${ms} ms)${problem === null ? "" : `\n    ${problem}`}`);
  const { server, encrypted } = result;
  const secured = encrypted === null ? [] : [encrypted ? "sambungan terenkripsi" : "sambungan tidak terenkripsi"];
  if (server !== null) ctx.sys.log(`  Server: ${[`${ENGINES[/** @type {keyof typeof ENGINES} */ (server.product)] ?? server.product} ${server.version}`, ...secured].join(", ")}`);
  return steps.every(({ ok }) => ok);
}

// ---- Commands ----------------------------------------------------------------------------------

/** @param {CliContext} ctx @param {Tools} tools @param {(bytes: number | null) => string} size */
function listCommand(ctx, tools, size) {
  const databases = list(ctx);
  const { removed } = databasesOverview(ctx.paths);
  const listRemoved = () => {
    for (const database of removed) {
      ctx.sys.log(`Sudah dihapus, cadangannya masih ada: ${database.name} (ID ${database.id}). Lihat: sudo shiplite db backups ${database.id}${spaceOption(ctx.paths)}`);
    }
  };
  if (databases.length === 0) {
    ctx.sys.log(`Belum ada database. Buat: sudo shiplite db create <nama>${spaceOption(ctx.paths)}`);
    listRemoved();
    return;
  }
  // A database that could not be dropped is not a healthy one: its size and connections mean nothing.
  const broken = databases.filter(({ removalProblem }) => removalProblem !== undefined);
  const state = (/** @type {DatabaseView} */ d) => (broken.length === 0 ? [] : [d.removalProblem === undefined ? "siap" : "gagal dihapus"]);
  tools.table([
    ["NAMA", "ID", "JENIS", "ASAL", "UKURAN", "KONEKSI", "APLIKASI", "CADANGAN", ...(broken.length === 0 ? [] : ["STATUS"])],
    ...databases.map((d) => [
      d.name,
      d.id,
      ENGINES[d.engine],
      d.origin === "created" ? "dibuat di sini" : "dihubungkan",
      d.removalProblem === undefined ? size(d.bytes) : "-",
      d.removalProblem !== undefined || d.connections === null ? "-" : `${d.connections}${d.connectionLimit === null ? "" : `/${d.connectionLimit}`}`,
      d.links.map(({ app }) => app).join(", ") || "-",
      lastBackupOf(d),
      ...state(d),
    ]),
  ]);
  for (const { name, lastBackup } of databases) {
    if (lastBackup !== null && !lastBackup.ok) ctx.sys.log(`! ${name}: cadangan terakhir gagal: ${lastBackup.error}${lastBackup.lastSuccessAt ? ` (terakhir berhasil ${lastBackup.lastSuccessAt})` : ""}`);
  }
  if (readBackupConfig(ctx.paths) === null) ctx.sys.log(`! ${NO_STORAGE} ${setupCommand(ctx.paths)}`);
  for (const database of broken) {
    const { name, removalProblem } = database;
    ctx.sys.log(`! ${name}: ${removalProblem}. Hapus sekali lagi: sudo shiplite db remove ${inCommand(database)} --without-backup${spaceOption(ctx.paths)}, atau keluarkan dari daftar: sudo shiplite db remove ${inCommand(database)} --lupakan${spaceOption(ctx.paths)}`);
  }
  listRemoved();
}

const NO_STORAGE = "Penyimpanan cadangan ruang ini belum diatur, jadi database tidak dicadangkan. Atur:";

/** @param {DatabaseView} database */
function lastBackupOf({ lastBackup, backup }) {
  if (lastBackup !== null) return `${lastBackup.ok ? "✓" : "✗"} ${lastBackup.at}`;
  return backup ? "belum pernah" : "tidak dipilih";
}

/** @param {CliContext} ctx @param {string | undefined} wanted */
function chooseEngine(ctx, wanted) {
  if (wanted !== undefined) return requireEngine(wanted);
  const usable = services(ctx).filter(({ state, running }) => (state === "ours" || state === "existing") && running);
  if (usable.length === 0) fail("belum ada layanan database yang berjalan di server ini; pasang: sudo shiplite db install <postgres|mariadb>");
  if (usable.length > 1) fail("PostgreSQL dan MariaDB sama-sama tersedia; sebutkan: --engine postgres atau --engine mariadb");
  return /** @type {import("./db-service.js").ServiceEngine} */ (usable[0]?.engine);
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} name @param {string | undefined} wanted */
async function create(ctx, tools, name, wanted) {
  const engine = chooseEngine(ctx, wanted);
  const { database } = await createFor(ctx, { engine, name, actor: "terminal" });
  tools.audit(`db-create ${database.name} (${database.id})`);
  ctx.sys.log(`✓ Database ${ENGINES[engine]} "${database.name}" dibuat (ID ${database.id}).`);
  if (database.name !== name.trim()) ctx.sys.log(`Nama "${name.trim()}" sudah dipakai di ruang ini, jadi database ini dicatat sebagai "${database.name}".`);
  if (database.database !== database.name) ctx.sys.log(`Nama sebenarnya di server: ${database.database}`);
  if (engine === "postgres" && readSpaces(ctx.paths).length > 1) ctx.sys.log("! PostgreSQL memperlihatkan nama semua database kepada setiap penggunanya, juga dari ruang lain.");
  ctx.sys.log(readBackupConfig(ctx.paths) === null ? `! ${NO_STORAGE} ${setupCommand(ctx.paths)}` : "Database ini dicadangkan setiap hari.");
  if (!(await runTest(ctx, tools, requireReady(ctx, database.id).connection))) {
    fail(`database sudah dibuat, tetapi tes koneksinya gagal. Ulangi: sudo shiplite db test ${inCommand(database)}${spaceOption(ctx.paths)}`);
  }
  ctx.sys.log(`Berikutnya: sudo shiplite db link ${inCommand(database)} <aplikasi>${spaceOption(ctx.paths)}`);
}

/** The fields of a connection, with the address typed without being shown. @param {Tools} tools @param {string | undefined} tls @param {string | undefined} ca */
async function askConnection(tools, tls, ca) {
  let certificate;
  if (ca !== undefined) {
    try {
      certificate = fs.readFileSync(ca, "utf8");
    } catch {
      fail("berkas sertifikat (--ca) tidak dapat dibaca");
    }
  }
  const url = (await tools.secret("Alamat database postgresql://… atau mysql://… (tidak tampil): ")).trim();
  if (url === "") fail("alamat database wajib diisi");
  return { url, ...(tls === undefined ? {} : { tls }), ...(certificate === undefined ? {} : { ca: certificate }) };
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} name @param {{ tls?: string, ca?: string, keep: boolean }} opts */
async function connect(ctx, tools, name, { tls, ca, keep }) {
  requireActive(ctx.paths, connectionSpace(ctx.paths));
  // Before the address is typed and tested for nothing; connectExisting refuses it as well.
  if (list(ctx).some((database) => database.name === name.trim())) fail(`nama "${name.trim()}" sudah dipakai database lain di ruang ini; pilih nama lain`);
  const input = await askConnection(tools, tls, ca);
  if (!(await runTest(ctx, tools, readConnection(input)))) {
    if (!keep) fail("tes koneksi gagal, jadi tidak ada yang disimpan. Perbaiki, atau tambahkan --tetap untuk menyimpannya juga");
    ctx.sys.log("! Tes koneksi gagal; disimpan karena --tetap.");
  }
  const { database } = await connectExisting(ctx, { name, connection: input, backup: false, actor: "terminal" });
  // On this server it is backed up with the rest, elsewhere not; the answer says which of the two it is.
  if (database.local) await update(ctx, database.id, { backup: true });
  tools.audit(`db-connect ${database.name} (${database.id})`);
  ctx.sys.log(`✓ Database "${database.name}" dihubungkan (ID ${database.id}).`);
  if (readBackupConfig(ctx.paths) === null) ctx.sys.log(`! ${NO_STORAGE} ${setupCommand(ctx.paths)}`);
  else if (database.local) ctx.sys.log("Database ini dicadangkan setiap hari.");
  else ctx.sys.log(`Database di layanan lain tidak dicadangkan setiap hari, kecuali dipilih. Pilih: sudo shiplite db auto-backup ${inCommand(database)} on${spaceOption(ctx.paths)}`);
  ctx.sys.log(`Berikutnya: sudo shiplite db link ${inCommand(database)} <aplikasi>${spaceOption(ctx.paths)}`);
}

const DB_VARIABLES = /** @type {const} */ ([["DB_CONNECTION", "connection"], ["DB_HOST", "host"], ["DB_PORT", "port"], ["DB_DATABASE", "database"], ["DB_USERNAME", "user"], ["DB_PASSWORD", "password"]]);

/**
 * The word of an address or of DB_CONNECTION that the app has now, so that it stays ("mariadb", "postgresql+asyncpg").
 * @param {string} text of .env
 * @param {string} name
 * @param {Variable["part"]} part
 * @returns {Variable}
 */
function variableOf(text, name, part) {
  const value = envValue(text, name) ?? "";
  const word = part === "url" ? /^(.*?):\/\//.exec(value)?.[1] : part === "connection" ? value : undefined;
  return word === undefined || !SCHEME_RE.test(word) ? { name, part } : { name, part, scheme: word };
}

/**
 * The variables to fill: those given, or else those of the app whose names are of a database, after a confirmation.
 * @param {CliContext} ctx in the space of the app
 * @param {Tools} tools
 * @param {string} app
 * @param {{ url?: string, db: boolean }} given
 * @returns {Promise<Variable[]>}
 */
async function chooseVariables(ctx, tools, app, { url, db }) {
  const file = appPaths(ctx.paths, app).env;
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (url !== undefined || db) {
    return [
      ...(url === undefined ? [] : [variableOf(text, url, "url")]),
      ...(db ? DB_VARIABLES.map(([name, part]) => variableOf(text, name, part)) : []),
    ];
  }
  const manifest = readActiveManifest(ctx.paths, app);
  const known = [...new Set([...checkEnvFile(text).keys, ...(isService(manifest) ? manifest.required_env : [])])];
  const variables = known.flatMap((name) => {
    const part = variablePart(name);
    return part === null ? [] : [variableOf(text, name, part)];
  });
  if (variables.length === 0) fail("tidak ada variabel database yang dikenali di aplikasi ini; sebutkan: --url DATABASE_URL, atau --db untuk DB_CONNECTION, DB_HOST, DB_PORT, DB_DATABASE, DB_USERNAME, dan DB_PASSWORD");
  ctx.sys.log(`Variabel yang dikenali di aplikasi "${app}" dan akan diisi: ${variables.map(({ name }) => name).join(", ")}`);
  ctx.sys.log("Untuk memilih sendiri, pakai --url <VARIABEL> atau --db. Ketik ya untuk lanjut:");
  if ((await tools.ask()).trim().toLowerCase() !== "ya") fail("dibatalkan; tidak ada yang diubah");
  return variables;
}

/** @param {CliContext} ctx @param {string} app @param {import("./agent.js").EnvRestart | null} restart */
function reportRestart(ctx, app, restart) {
  if (restart === null) return;
  if (restart.skipped) ctx.sys.log("Nilainya berlaku saat aplikasi di-deploy atau dijalankan.");
  else if (restart.ok) ctx.sys.log(`${app} dimulai ulang dan sehat ✅`);
  else fail(restart.error ?? `${app} gagal dimulai ulang`);
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} wanted @param {string} app @param {{ url?: string, db: boolean, replace: boolean }} opts */
async function linkApp(ctx, tools, wanted, app, opts) {
  const database = find(ctx, wanted);
  const variables = await chooseVariables(ctx, tools, app, opts);
  let changed;
  try {
    changed = await link(ctx, database.id, app, variables, { replace: opts.replace, actor: "terminal" });
  } catch (error) {
    if (error instanceof DeployError && error.message.includes("sudah berisi nilai lain")) fail(`${error.message}. Di terminal: tambahkan --ganti`);
    throw error;
  }
  const names = variables.map(({ name }) => name).join(", ");
  if (changed.restart === null || changed.restart.ok) ctx.sys.log(`✓ Database "${database.name}" terhubung ke aplikasi ${app}: ${names}`);
  reportRestart(ctx, app, changed.restart);
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} wanted @param {string} app @param {boolean} keepValues */
async function unlinkApp(ctx, tools, wanted, app, keepValues) {
  const database = find(ctx, wanted);
  if (!database.links.some((item) => item.app === app)) fail("aplikasi ini tidak tertaut ke database tersebut");
  if (!keepValues) {
    ctx.sys.log(`Variabel database dihapus dari aplikasi "${app}", lalu aplikasi dimulai ulang tanpa database ini. Untuk menyimpannya, pakai --simpan-variabel.`);
    ctx.sys.log(`Ketik nama app (${app}) untuk lanjut:`);
    if ((await tools.ask()).trim() !== app) fail("dibatalkan; tidak ada yang diubah");
  }
  const { restart } = await unlink(ctx, database.id, app, { keepValues, actor: "terminal" });
  if (restart === null || restart.ok) ctx.sys.log(`✓ Database "${database.name}" dilepas dari aplikasi ${app}${keepValues ? "; variabelnya tetap ada" : ""}.`);
  reportRestart(ctx, app, restart);
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} wanted @param {boolean} withPassword @param {(bytes: number | null) => string} size */
function show(ctx, tools, wanted, withPassword, size) {
  const database = find(ctx, wanted);
  const problem = database.removalProblem;
  // Its login may be locked already, so there is no address to give; with --sandi the engine says why.
  const { password, url } = problem === undefined || withPassword ? reveal(ctx, database.id) : { password: "", url: "" };
  if (withPassword) tools.audit(`db-reveal ${database.name} (${database.id})`);
  /** @type {[string, string][]} */
  const rows = [
    ["Nama", database.name],
    ...(problem === undefined ? [] : [/** @type {[string, string]} */ (["Status", `gagal dihapus: ${problem}`])]),
    ["ID", database.id],
    ["Jenis", ENGINES[database.engine]],
    ["Asal", database.origin === "created" ? "dibuat di server ini" : "dihubungkan"],
    ["Server", `${database.host}:${database.port}`],
    ["Database", database.database],
    ["Pengguna", database.user],
    ["Ukuran", size(database.bytes)],
    ["Aplikasi", database.links.map(({ app, variables }) => `${app} (${variables.map(({ name }) => name).join(", ")})`).join("; ") || "belum dipakai"],
    ...(problem === undefined ? [/** @type {[string, string]} */ (["Alamat", withPassword ? url : url.replace(`:${encodeURIComponent(password)}@`, "@")])] : []),
  ];
  for (const [label, value] of rows) ctx.sys.log(`${label.padEnd(10)}${value}`);
  if (problem !== undefined) ctx.sys.log(`Hapus sekali lagi: sudo shiplite db remove ${inCommand(database)} --without-backup${spaceOption(ctx.paths)} (atau --lupakan untuk mengeluarkannya dari daftar saja).`);
  else if (!withPassword) ctx.sys.log(`Dengan kata sandi: sudo shiplite db show ${inCommand(database)} --sandi${spaceOption(ctx.paths)}`);
}

/**
 * A database that was removed and still has backups, by its id or its name.
 * @param {CliContext} ctx in that space
 * @param {string} wanted
 */
function findRemoved(ctx, wanted) {
  const found = databasesOverview(ctx.paths).removed.filter(({ id, name }) => id === wanted || name === wanted);
  if (found.length > 1) fail(`ada beberapa database bernama "${wanted}" yang sudah dihapus; sebutkan ID-nya (lihat: sudo shiplite db list${spaceOption(ctx.paths)})`);
  return found[0];
}

/**
 * One of a lost server or a removed space, by its id. Its name is only inside the backup.
 * @param {CliContext} ctx in the space whose storage has it
 * @param {string} wanted
 */
async function findForeign(ctx, wanted) {
  return readBackupConfig(ctx.paths) !== null && (await foundDatabases(ctx)).some(({ id }) => id === wanted) ? { id: wanted, name: wanted } : undefined;
}

/** One in the list, or else one that was removed, here or with its server. @param {CliContext} ctx @param {string} wanted */
async function findBackedUp(ctx, wanted) {
  const listed = list(ctx).some(({ id, name }) => id === wanted || name === wanted);
  const removed = listed ? undefined : (findRemoved(ctx, wanted) ?? (await findForeign(ctx, wanted)));
  return removed === undefined ? { ...find(ctx, wanted), removed: false } : { ...removed, removed: true };
}

/** Names are unique only within a space, so a confirmation says which one this is. @param {CliContext} ctx */
function spaceOfDatabase(ctx) {
  const spaces = readSpaces(ctx.paths);
  return spaces.length === 1 ? "" : ` di ruang "${spaces.find(({ id }) => id === connectionSpace(ctx.paths))?.name}"`;
}

/** @param {Tools} tools @param {CliContext} ctx @param {string} name */
async function confirmName(tools, ctx, name) {
  ctx.sys.log(`Ketik nama database (${name}) untuk konfirmasi:`);
  if ((await tools.ask()).trim() !== name) fail("konfirmasi tidak cocok; tidak ada yang diubah");
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} wanted */
async function backupNow(ctx, tools, wanted) {
  const { id, name } = find(ctx, wanted);
  requireReady(ctx, id);
  openStorage(ctx); // refused before a job starts
  await tools.job("db-backup", { id }, connectionSpace(ctx.paths), `${name} (${id})`);
}

/** @param {CliContext} ctx @param {string} wanted @param {(bytes: number | null) => string} size */
async function listBackupsCommand(ctx, wanted, size) {
  const database = await findBackedUp(ctx, wanted);
  const backups = await listDatabaseBackups(ctx, database.id);
  if (backups.length === 0) {
    ctx.sys.log(`Belum ada cadangan untuk database "${database.name}".`);
    return;
  }
  for (const { key, size: bytes, time } of backups) ctx.sys.log(`${new Date(time).toISOString()}  ${size(bytes).padStart(9)}  ${path.basename(key)}`);
  const restore = `sudo shiplite db restore ${database.removed ? database.id : inCommand(database)}`;
  ctx.sys.log(`Pulihkan yang terbaru: ${restore}${database.removed ? " --as <nama baru>" : ""}${spaceOption(ctx.paths)}`);
}

/** Backups of databases that this server does not know. @param {CliContext} ctx @param {Tools & { size: (bytes: number | null) => string }} tools */
async function listFound(ctx, tools) {
  const found = await foundDatabases(ctx);
  if (found.length === 0) {
    ctx.sys.log("Tidak ada cadangan database milik server atau ruang lain di penyimpanan ini.");
    return;
  }
  tools.table([["ID", "CADANGAN", "TERBARU", "TOTAL"], ...found.map(({ id, count, time, bytes }) => [id, String(count), new Date(time).toISOString(), tools.size(bytes)])]);
  const id = found.length === 1 ? found[0]?.id : "<id>";
  ctx.sys.log(`Nama dan jenis database hanya ada di dalam berkasnya. Lihat: sudo shiplite db verify ${id} latest --key-file <berkas>${spaceOption(ctx.paths)}`);
  ctx.sys.log(`Pulihkan sebagai database baru: sudo shiplite db restore ${id} --as <nama baru> --key-file <berkas>${spaceOption(ctx.paths)}`);
}

/**
 * The key of one backup file, from the private key, which goes no further than this.
 * @param {CliContext} ctx
 * @param {Tools} tools
 * @param {string} id
 * @param {string} key
 * @param {string | null} keyFile
 */
async function fileKeyOf(ctx, tools, id, key, keyFile) {
  const header = Buffer.from(await databaseHeader(ctx, id, key), "base64");
  const secret = await tools.readKey(keyFile);
  if (parsePrivateKey(secret).publicKey !== readBackupConfig(ctx.paths)?.publicKey) fail("kunci privat ini bukan pasangan kunci publik di config backup server");
  return fileKeyFor(secret, header);
}

/** @param {CliContext} ctx @param {string} id @param {string} which */
async function chooseBackup(ctx, id, which) {
  const backups = await listDatabaseBackups(ctx, id);
  const found = which === "latest" ? backups[0] : backups.find(({ key }) => key === which || path.basename(key) === which);
  if (found === undefined) fail(which === "latest" ? "belum ada cadangan untuk database ini" : "berkas cadangan tidak ditemukan");
  return { key: found.key, made: new Date(found.time).toISOString() };
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} wanted @param {string} which @param {string | null} keyFile */
async function verify(ctx, tools, wanted, which, keyFile) {
  openStorage(ctx); // refused before anything is asked
  const { id, name } = await findBackedUp(ctx, wanted);
  const { key } = await chooseBackup(ctx, id, which);
  const fileKey = await fileKeyOf(ctx, tools, id, key, keyFile);
  await tools.job("db-verify", { id, key }, connectionSpace(ctx.paths), `${name} (${id})`, { fileKey });
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} wanted @param {string} word */
async function autoBackup(ctx, tools, wanted, word) {
  if (word !== "on" && word !== "off") fail("pemakaian: sudo shiplite db auto-backup <nama> on|off");
  const view = await update(ctx, find(ctx, wanted).id, { backup: word === "on" });
  tools.audit(`db-update ${view.name} (${view.id})`);
  ctx.sys.log(`✓ Database "${view.name}" ${view.backup ? "dicadangkan" : "tidak lagi dicadangkan"} setiap hari.`);
  if (view.backup && readBackupConfig(ctx.paths) === null) ctx.sys.log(`! ${NO_STORAGE} ${setupCommand(ctx.paths)}`);
}

/**
 * @param {CliContext} ctx
 * @param {Tools} tools
 * @param {string} wanted
 * @param {string} which
 * @param {{ as?: string, keyFile: string | null, tls?: string, ca?: string }} opts
 */
async function restore(ctx, tools, wanted, which, { as, keyFile, tls, ca }) {
  openStorage(ctx); // refused before anything is asked
  const space = connectionSpace(ctx.paths);
  const noTarget = () => {
    if (tls !== undefined || ca !== undefined) fail("--tls dan --ca hanya untuk memulihkan database yang dihubungkan");
  };
  if (as !== undefined) {
    noTarget();
    const removed = findRemoved(ctx, wanted) ?? (await findForeign(ctx, wanted));
    if (removed === undefined) fail(`--as hanya untuk database yang sudah dihapus; lihat: sudo shiplite db list${spaceOption(ctx.paths)}, atau untuk server lama: sudo shiplite db backups --found${spaceOption(ctx.paths)}`);
    const name = checkRestoreRemoved(ctx, removed.id, as);
    const { key, made } = await chooseBackup(ctx, removed.id, which);
    ctx.sys.log(`Database baru "${name}"${spaceOfDatabase(ctx)} dibuat di server ini dari cadangan "${removed.name}" tanggal ${made}. Belum ada aplikasi yang memakainya.`);
    await confirmName(tools, ctx, name);
    const fileKey = await fileKeyOf(ctx, tools, removed.id, key, keyFile);
    await tools.job("db-restore", { id: removed.id, key, as: name }, space, `${removed.name} (${removed.id})`, { fileKey });
    return;
  }
  if (!list(ctx).some(({ id, name }) => id === wanted || name === wanted)) {
    const removed = findRemoved(ctx, wanted);
    if (removed === undefined && (await findForeign(ctx, wanted)) !== undefined) fail(`database ${wanted} tidak ada di server ini; pulihkan sebagai database baru: sudo shiplite db restore ${wanted} --as <nama baru>${spaceOption(ctx.paths)}`);
    if (removed !== undefined) fail(`database "${removed.name}" sudah dihapus; pulihkan sebagai database baru: sudo shiplite db restore ${removed.id} --as <nama baru>${spaceOption(ctx.paths)}`);
  }
  const database = find(ctx, wanted);
  const { id, name } = database;
  const { origin } = checkSwitch(ctx, id);
  const { key, made } = await chooseBackup(ctx, id, which);
  let target = null;
  if (origin === "created") {
    noTarget();
    checkRestore(ctx, id, null);
  } else {
    ctx.sys.log(`Database "${name}" tidak dibuat Shiplite, jadi cadangannya dipulihkan ke database lain yang kosong. Siapkan database itu lebih dahulu.`);
    target = readConnection(await askConnection(tools, tls, ca));
    checkRestore(ctx, id, target);
    if (!(await runTest(ctx, tools, target))) fail("tes koneksi database tujuan gagal; tidak ada yang diubah");
  }
  const apps = database.links.map(({ app }) => app).join(", ");
  ctx.sys.log(`Cadangan tanggal ${made} dipulihkan ke ${target === null ? "database baru di server ini" : "database tujuan"}${spaceOfDatabase(ctx)}.`);
  ctx.sys.log(apps === "" ? `Sesudah itu "${name}" memakai database tersebut.` : `Sesudah itu aplikasi ${apps} dialihkan ke database tersebut dan dimulai ulang. Data yang ditulis sesudah cadangan dibuat tidak ada di sana.`);
  ctx.sys.log(`Database yang sekarang disimpan 7 hari${target === null ? "" : " dalam daftar"}, jadi masih dapat dipakai kembali.`);
  await confirmName(tools, ctx, name);
  const fileKey = await fileKeyOf(ctx, tools, id, key, keyFile);
  await tools.job("db-restore", { id, key }, space, `${name} (${id})`, { fileKey, ...(target !== null && { connection: target }) });
  ctx.sys.log(`✓ Database "${name}" dipulihkan.`);
  showPrevious(ctx, database);
}

/** One without tables is not kept. @param {CliContext} ctx @param {DatabaseView} database */
function showPrevious(ctx, database) {
  if (find(ctx, database.id).previous.length > 0) ctx.sys.log(`Database sebelumnya: sudo shiplite db previous ${inCommand(database)}${spaceOption(ctx.paths)}`);
}

/**
 * Existing data from a file, or from another server. Everything that can be refused is refused before something is typed.
 * @param {CliContext} ctx
 * @param {Tools} tools
 * @param {string} wanted
 * @param {{ file: string } | { tls?: string, ca?: string }} from
 */
async function importInto(ctx, tools, wanted, from) {
  const database = find(ctx, wanted);
  const { id, name } = database;
  checkImport(ctx, id, null);
  const file = "file" in from ? path.resolve(from.file) : null;
  if (file !== null) requireImportFile(file);
  let source = null;
  if (!("file" in from)) {
    source = readConnection(await askConnection(tools, from.tls, from.ca));
    checkImport(ctx, id, source);
    if (!(await runTest(ctx, tools, source, { isSource: true }))) fail("tes koneksi database sumber gagal; tidak ada yang diubah");
  }
  const apps = database.links.map(({ app }) => app).join(", ");
  ctx.sys.log(`${source === null ? "Isi berkas dimuat" : "Database sumber disalin"} ke database baru di server ini${spaceOfDatabase(ctx)}.`);
  ctx.sys.log(apps === "" ? `Sesudah itu "${name}" memakai database tersebut.` : `Sesudah itu aplikasi ${apps} dialihkan ke database tersebut dan dimulai ulang.`);
  ctx.sys.log("Isi database yang sekarang tidak digabungkan. Database itu disimpan 7 hari, jadi masih dapat dipakai kembali.");
  await confirmName(tools, ctx, name);
  await tools.job("db-import", { id, ...(file !== null && { file }) }, connectionSpace(ctx.paths), `${name} (${id})`, source === null ? undefined : { connection: source });
  showPrevious(ctx, database);
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} wanted @param {string | undefined} real @param {string | undefined} given of --until */
async function previousCommand(ctx, tools, wanted, real, given) {
  const database = find(ctx, wanted);
  const { id, name, previous } = database;
  const usable = previous.filter(({ keptFor }) => keptFor === undefined);
  const namesakes = (/** @type {string} */ wantedName) => usable.filter((old) => old.database === wantedName);
  if (real === undefined) {
    if (given !== undefined) fail(`pemakaian: sudo shiplite db previous${COMMANDS.previous.form}`);
    if (previous.length === 0) ctx.sys.log(`Database "${name}" tidak memiliki database sebelumnya.`);
    for (const old of previous) {
      if (old.keptFor !== undefined) {
        ctx.sys.log(`${old.database} di ${old.server}: masa simpannya habis; tetap disimpan selama ${old.keptFor.length > 0 ? `aplikasi ${old.keptFor.join(", ")}` : "aplikasi lain di server ini"} masih menyebut penggunanya.`);
        continue;
      }
      const word = asWord(old.database);
      const back = word === null ? "pakai kembali lewat panel" : `sudo shiplite db previous ${inCommand(database)} ${word}${namesakes(old.database).length > 1 ? ` --until ${old.until}` : ""}${spaceOption(ctx.paths)}`;
      ctx.sys.log(`${old.database} di ${old.server}: disimpan sampai ${old.until}. Pakai kembali: ${back}`);
    }
    return;
  }
  const record = checkSwitch(ctx, id);
  let until = given;
  const choices = namesakes(real);
  if (until === undefined && choices.length > 1) {
    ctx.sys.log(`Ada beberapa database sebelumnya bernama "${real}":`);
    for (const [index, old] of choices.entries()) ctx.sys.log(`${index + 1}. ${old.server}, disimpan sampai ${old.until}`);
    ctx.sys.log(`Ketik nomornya (1-${choices.length}):`);
    const answer = (await tools.ask()).trim();
    until = choices.find((_old, index) => answer === String(index + 1))?.until ?? fail("nomor itu tidak ada dalam daftar; tidak ada yang diubah");
  }
  const server = serverOf(findPrevious(ctx, record, real, until).connection);
  const apps = database.links.map(({ app }) => app).join(", ");
  ctx.sys.log(`"${name}"${spaceOfDatabase(ctx)} memakai kembali database "${real}" di ${server}${apps === "" ? "" : `, dan aplikasi ${apps} dimulai ulang. Data yang ditulis sesudah database itu diganti tidak ada di sana`}.`);
  ctx.sys.log("Database yang sekarang disimpan 7 hari.");
  await confirmName(tools, ctx, name);
  await tools.job("db-switch", { id, database: real, ...(until !== undefined && { until }) }, connectionSpace(ctx.paths), `${name} (${id})`);
  ctx.sys.log(`✓ Database "${name}" memakai kembali "${real}".`);
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} wanted */
async function password(ctx, tools, wanted) {
  const database = find(ctx, wanted);
  const { id, name } = database;
  requireCreated(checkSwitch(ctx, id));
  const apps = database.links.map(({ app }) => app).join(", ");
  ctx.sys.log(`Kata sandi database "${name}"${spaceOfDatabase(ctx)} diganti${apps === "" ? "" : `, variabel aplikasi ${apps} diisi ulang, lalu aplikasinya dimulai ulang`}. Program di luar Shiplite yang memakai kata sandi lama perlu diberi yang baru.`);
  await confirmName(tools, ctx, name);
  await tools.job("db-password", { id }, connectionSpace(ctx.paths), `${name} (${id})`);
  ctx.sys.log(`✓ Kata sandi diganti. Lihat: sudo shiplite db show ${inCommand(database)} --sandi${spaceOption(ctx.paths)}`);
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} wanted @param {{ withoutBackup: boolean, leave: boolean }} opts */
async function remove(ctx, tools, wanted, { withoutBackup, leave }) {
  if (withoutBackup && leave) fail("pilih salah satu: --without-backup (hapus database) atau --lupakan (keluarkan dari daftar)");
  const database = find(ctx, wanted);
  const { id, name } = database;
  // With --lupakan the database stays on the server, so it only leaves the list, like a connected one.
  if (leave && database.origin === "created" && database.removalProblem === undefined) fail("--lupakan hanya untuk database yang gagal dihapus");
  const made = database.origin === "created" && !leave;
  if (database.links.length > 0) {
    fail(`database "${name}" masih dipakai aplikasi ${database.links.map(({ app }) => app).join(", ")}; lepas dahulu: sudo shiplite db unlink ${inCommand(database)} <aplikasi>${spaceOption(ctx.paths)}`);
  }
  const where = spaceOfDatabase(ctx);
  if (made) {
    let needsBackup;
    try {
      ({ needsBackup } = checkRemove(ctx, { id, name, withoutBackup }));
    } catch (error) {
      if (error instanceof DeployError && error.message.includes("tanpa cadangan")) fail(`${error.message}. Di terminal: tambahkan --without-backup`);
      throw error;
    }
    if (needsBackup) ctx.sys.log("Cadangan terakhir dibuat lebih dahulu. Jika gagal, database tidak dihapus.");
    ctx.sys.log(`HAPUS database "${name}"${where} beserta isinya dan database sebelumnya${withoutBackup ? ", TANPA cadangan terakhir" : ""}. Tidak bisa dibatalkan.`);
    const { unlinkedUsers = [] } = database;
    if (unlinkedUsers.length > 0) {
      ctx.sys.log(`! Aplikasi ${unlinkedUsers.join(", ")} tidak tertaut, tetapi pengguna database ini atau database sebelumnya masih ada di variabelnya (atau variabel itu tidak dapat dibaca). Aplikasi itu tidak dapat lagi memakai database ini setelah dihapus.`);
    }
  } else {
    ctx.sys.log(`Keluarkan "${name}"${where} dari Shiplite. Database-nya sendiri tidak dihapus${leave ? ", begitu juga penggunanya" : ""}.`);
  }
  await confirmName(tools, ctx, name);
  if (made) {
    await tools.job("db-remove", { id, name, withoutBackup }, connectionSpace(ctx.paths), `${name} (${id})`);
    if (databasesOverview(ctx.paths).removed.some((item) => item.id === id)) {
      ctx.sys.log(`Cadangannya tetap ada. Untuk membuatnya lagi: sudo shiplite db restore ${id} --as <nama baru>${spaceOption(ctx.paths)}`);
    }
    return;
  }
  await forget(ctx, id);
  tools.audit(`db-forget ${name} (${id})`);
  ctx.sys.log(`✓ Database "${name}" dikeluarkan dari daftar.`);
}

/**
 * @param {CliContext} ctx
 * @param {string[]} args everything after `db`
 * @param {string | null} space of --space, already checked
 * @param {Tools & { size: (bytes: number | null) => string }} tools
 * @returns {Promise<void>}
 */
export async function dbCommand(ctx, args, space, tools) {
  const { sub, names, flags, values } = parse(args);
  const [name = "", second] = names;
  const app = sub === "link" || sub === "unlink" ? (second ?? "") : "";
  if (sub === "tools") {
    if (name === "clean") return cleanTools(ctx);
    const version = requireNewerVersion(/^\d+$/.test(name) ? Number(name) : null);
    return tools.job("db-tools", { version }, null, `PostgreSQL ${version}`);
  }
  if (sub === "install") return install(ctx, tools, name, flags.has("--setuju"));
  if (sub === "uninstall") return uninstall(ctx, tools, name);

  // With an app, its space counts when none is named, as for the other commands.
  let chosen = space ?? MAIN_SPACE;
  if (app !== "") {
    if (!isRegistered(ctx.paths, app)) fail(`app "${app}" belum terdaftar`);
    const owner = connectionSpace(inSpaceOf(ctx, app).paths);
    if (space !== null && owner !== space) fail(`app "${app}" tidak berada di ruang "${readSpaces(ctx.paths).find(({ id }) => id === space)?.name}"`);
    chosen = owner;
  }
  const own = contextOf(ctx, chosen, tools);
  switch (sub) {
    case "list":
      return listCommand(own, tools, tools.size);
    case "create":
      return create(own, tools, name, values.get("--engine"));
    case "connect":
      return connect(own, tools, name, { tls: values.get("--tls"), ca: values.get("--ca"), keep: flags.has("--tetap") });
    case "link":
      return linkApp(own, tools, name, app, { url: values.get("--url"), db: flags.has("--db"), replace: flags.has("--ganti") });
    case "unlink":
      return unlinkApp(own, tools, name, app, flags.has("--simpan-variabel"));
    case "test": {
      const database = find(own, name);
      if (!(await runTest(own, tools, requireReady(own, database.id).connection))) fail("tes koneksi gagal");
      return;
    }
    case "show":
      return show(own, tools, name, flags.has("--sandi"), tools.size);
    case "remove":
      return remove(own, tools, name, { withoutBackup: flags.has("--without-backup") || flags.has("--tanpa-cadangan"), leave: flags.has("--lupakan") });
    case "backup":
      return backupNow(own, tools, name);
    case "backups":
      if (flags.has("--found") === (name !== "")) fail(`pemakaian: sudo shiplite db backups${COMMANDS.backups.form}`);
      if (flags.has("--found")) return listFound(own, tools);
      return listBackupsCommand(own, name, tools.size);
    case "restore":
      return restore(own, tools, name, second ?? "latest", { as: values.get("--as"), keyFile: values.get("--key-file") ?? null, tls: values.get("--tls"), ca: values.get("--ca") });
    case "import":
      return importInto(own, tools, name, { file: second ?? "" });
    case "copy":
      return importInto(own, tools, name, { tls: values.get("--tls"), ca: values.get("--ca") });
    case "verify":
      return verify(own, tools, name, second ?? "latest", values.get("--key-file") ?? null);
    case "auto-backup":
      return autoBackup(own, tools, name, second ?? "");
    case "previous":
      return previousCommand(own, tools, name, second, values.get("--until"));
    case "password":
      return password(own, tools, name);
  }
}
