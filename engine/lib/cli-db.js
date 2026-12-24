// @ts-check
// `shiplite db …`: what the Database pages do, from the terminal. Passwords and addresses that contain one are never
// arguments: they are typed without being shown, or read from stdin.
import fs from "node:fs";
import { checkRemoval, connectExisting, createFor, forget, link, list, requireReady, reveal, unlink, update } from "./db-admin.js";
import { testConnection } from "./db-probe.js";
import { readConnection } from "./db-run.js";
import { installEstimate, requireEngine, serviceDetails, serviceLabel, services } from "./db-service.js";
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
 * @property {(type: "db-install" | "db-uninstall" | "db-tools" | "db-remove", args: Record<string, unknown>, space: string | null, what: string) => Promise<void>} job
 * @property {(rows: string[][]) => void} table
 * @property {() => Promise<string>} ask
 * @property {(prompt?: string) => Promise<string>} secret
 * @property {(text: string) => unknown} audit
 */

export const DB_USAGE = `Database (PostgreSQL dan MariaDB; --space <ruang> berlaku kecuali pada install dan uninstall):
  db install <postgres|mariadb> [--setuju]
                                  pasang layanan di server ini (--setuju: tetap pasang walau RAM sisa sedikit)
  db uninstall <postgres|mariadb> lepas layanan yang dipasang Shiplite dan tidak berisi database
  db list                         database di satu ruang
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
  db remove <nama> --tanpa-cadangan
                                  hapus database beserta isinya (yang dihubungkan hanya dikeluarkan dari daftar)
  db remove <nama> --lupakan      hanya untuk yang gagal dihapus: keluarkan dari daftar, database-nya tetap di server
`;

const ENGINES = { postgres: "PostgreSQL", mariadb: "MariaDB", mysql: "MySQL" };
const NOT_BACKED_UP = "! Database ini belum dicadangkan di versi ini. Simpan sendiri cadangan isinya jika penting.";
const NO_SECRETS = "kata sandi dan alamat database tidak boleh ditulis sebagai argumen, karena tersimpan di riwayat terminal dan terlihat oleh proses lain; alamatnya diminta secara tersembunyi, atau dibaca dari stdin";

/** Options of every subcommand: flags without a value, and with one. Names: how many words it takes. */
const COMMANDS = /** @type {const} */ ({
  install: { names: 1, flags: ["--setuju"], values: [], form: " <postgres|mariadb> [--setuju]" },
  uninstall: { names: 1, flags: [], values: [], form: " <postgres|mariadb>" },
  list: { names: 0, flags: [], values: ["--space"], form: "" },
  create: { names: 1, flags: [], values: ["--space", "--engine"], form: " <nama> [--engine postgres|mariadb]" },
  connect: { names: 1, flags: ["--tetap"], values: ["--space", "--tls", "--ca"], form: " <nama> [--tls off|verify|unverified] [--ca <berkas>] [--tetap]" },
  link: { names: 2, flags: ["--db", "--ganti"], values: ["--space", "--url"], form: " <nama> <aplikasi> [--url <VARIABEL>] [--db] [--ganti]" },
  unlink: { names: 2, flags: ["--simpan-variabel"], values: ["--space"], form: " <nama> <aplikasi> [--simpan-variabel]" },
  test: { names: 1, flags: [], values: ["--space"], form: " <nama>" },
  show: { names: 1, flags: ["--sandi"], values: ["--space"], form: " <nama> [--sandi]" },
  remove: { names: 1, flags: ["--tanpa-cadangan", "--lupakan"], values: ["--space"], form: " <nama> --tanpa-cadangan | --lupakan" },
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
  if (names.length !== command.names) fail(names.length > command.names ? `${usage}\n${NO_SECRETS}` : usage);
  return { sub: /** @type {keyof typeof COMMANDS} */ (sub), names, flags, values };
}

/**
 * How a database is named in a command that is suggested. Its name is chosen by a user and the line is run with sudo, so
 * the shell must read nothing in it: single quotes. A name that parse() would refuse, or read as an option, gives way to the ID.
 * @param {{ id: string, name: string }} database
 */
function inCommand({ id, name }) {
  if (name.startsWith("-") || name.includes("://")) return id;
  return /^[A-Za-z0-9_.-]+$/.test(name) ? name : `'${name.replaceAll("'", "'\\''")}'`;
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
  return { ...own, sys: { ...own.sys, log } };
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
 * @returns {Promise<boolean>}
 */
async function runTest(ctx, tools, connection) {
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
  for (const { step, ok, ms, problem } of result.steps) ctx.sys.log(`  ${ok ? "✓" : "✗"} ${STEPS[step]} (${ms} ms)${problem === null ? "" : `\n    ${problem}`}`);
  const { server, encrypted } = result;
  const secured = encrypted === null ? [] : [encrypted ? "sambungan terenkripsi" : "sambungan tidak terenkripsi"];
  if (server !== null) ctx.sys.log(`  Server: ${[`${ENGINES[/** @type {keyof typeof ENGINES} */ (server.product)] ?? server.product} ${server.version}`, ...secured].join(", ")}`);
  return result.steps.every(({ ok }) => ok);
}

// ---- Commands ----------------------------------------------------------------------------------

/** @param {CliContext} ctx @param {Tools} tools @param {(bytes: number | null) => string} size */
function listCommand(ctx, tools, size) {
  const databases = list(ctx);
  if (databases.length === 0) {
    ctx.sys.log(`Belum ada database. Buat: sudo shiplite db create <nama>${spaceOption(ctx.paths)}`);
    return;
  }
  // A database that could not be dropped is not a healthy one: its size and connections mean nothing.
  const broken = databases.filter(({ removalProblem }) => removalProblem !== undefined);
  const state = (/** @type {DatabaseView} */ d) => (broken.length === 0 ? [] : [d.removalProblem === undefined ? "siap" : "gagal dihapus"]);
  tools.table([
    ["NAMA", "ID", "JENIS", "ASAL", "UKURAN", "KONEKSI", "APLIKASI", ...(broken.length === 0 ? [] : ["STATUS"])],
    ...databases.map((d) => [
      d.name,
      d.id,
      ENGINES[d.engine],
      d.origin === "created" ? "dibuat di sini" : "dihubungkan",
      d.removalProblem === undefined ? size(d.bytes) : "-",
      d.removalProblem !== undefined || d.connections === null ? "-" : `${d.connections}${d.connectionLimit === null ? "" : `/${d.connectionLimit}`}`,
      d.links.map(({ app }) => app).join(", ") || "-",
      ...state(d),
    ]),
  ]);
  for (const database of broken) {
    const { name, removalProblem } = database;
    ctx.sys.log(`! ${name}: ${removalProblem}. Hapus sekali lagi: sudo shiplite db remove ${inCommand(database)} --tanpa-cadangan${spaceOption(ctx.paths)}, atau keluarkan dari daftar: sudo shiplite db remove ${inCommand(database)} --lupakan${spaceOption(ctx.paths)}`);
  }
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
  ctx.sys.log(NOT_BACKED_UP);
  if (!(await runTest(ctx, tools, requireReady(ctx, database.id).connection))) {
    fail(`database sudah dibuat, tetapi tes koneksinya gagal. Ulangi: sudo shiplite db test ${inCommand(database)}${spaceOption(ctx.paths)}`);
  }
  ctx.sys.log(`Berikutnya: sudo shiplite db link ${inCommand(database)} <aplikasi>${spaceOption(ctx.paths)}`);
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} name @param {{ tls?: string, ca?: string, keep: boolean }} opts */
async function connect(ctx, tools, name, { tls, ca, keep }) {
  requireActive(ctx.paths, connectionSpace(ctx.paths));
  // Before the address is typed and tested for nothing; connectExisting refuses it as well.
  if (list(ctx).some((database) => database.name === name.trim())) fail(`nama "${name.trim()}" sudah dipakai database lain di ruang ini; pilih nama lain`);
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
  const input = { url, ...(tls === undefined ? {} : { tls }), ...(certificate === undefined ? {} : { ca: certificate }) };
  if (!(await runTest(ctx, tools, readConnection(input)))) {
    if (!keep) fail("tes koneksi gagal, jadi tidak ada yang disimpan. Perbaiki, atau tambahkan --tetap untuk menyimpannya juga");
    ctx.sys.log("! Tes koneksi gagal; disimpan karena --tetap.");
  }
  const { database } = await connectExisting(ctx, { name, connection: input, backup: false, actor: "terminal" });
  // On this server it is backed up with the rest, elsewhere not; the answer says which of the two it is.
  if (database.local) await update(ctx, database.id, { backup: true });
  tools.audit(`db-connect ${database.name} (${database.id})`);
  ctx.sys.log(`✓ Database "${database.name}" dihubungkan (ID ${database.id}).`);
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
  if (problem !== undefined) ctx.sys.log(`Hapus sekali lagi: sudo shiplite db remove ${inCommand(database)} --tanpa-cadangan${spaceOption(ctx.paths)} (atau --lupakan untuk mengeluarkannya dari daftar saja).`);
  else if (!withPassword) ctx.sys.log(`Dengan kata sandi: sudo shiplite db show ${inCommand(database)} --sandi${spaceOption(ctx.paths)}`);
}

/** @param {CliContext} ctx @param {Tools} tools @param {string} wanted @param {{ withoutBackup: boolean, leave: boolean }} opts */
async function remove(ctx, tools, wanted, { withoutBackup, leave }) {
  if (withoutBackup && leave) fail("pilih salah satu: --tanpa-cadangan (hapus database) atau --lupakan (keluarkan dari daftar)");
  const database = find(ctx, wanted);
  // With --lupakan the database stays on the server, so it only leaves the list, like a connected one.
  if (leave && database.origin === "created" && database.removalProblem === undefined) fail("--lupakan hanya untuk database yang gagal dihapus");
  const made = database.origin === "created" && !leave;
  if (database.links.length > 0) {
    fail(`database "${database.name}" masih dipakai aplikasi ${database.links.map(({ app }) => app).join(", ")}; lepas dahulu: sudo shiplite db unlink ${inCommand(database)} <aplikasi>${spaceOption(ctx.paths)}`);
  }
  // Names are unique only within a space, so the confirmation says which one this is.
  const spaces = readSpaces(ctx.paths);
  const where = spaces.length === 1 ? "" : ` di ruang "${spaces.find(({ id }) => id === connectionSpace(ctx.paths))?.name}"`;
  if (made) {
    if (!withoutBackup) fail("database belum dapat dicadangkan di versi ini; tambahkan --tanpa-cadangan jika isinya boleh hilang");
    checkRemoval(ctx, { id: database.id, name: database.name });
    ctx.sys.log(`HAPUS database "${database.name}"${where} beserta isinya, TANPA cadangan. Tidak bisa dibatalkan.`);
  } else {
    ctx.sys.log(`Keluarkan "${database.name}"${where} dari Shiplite. Database-nya sendiri tidak dihapus${leave ? ", begitu juga penggunanya" : ""}.`);
  }
  ctx.sys.log(`Ketik nama database (${database.name}) untuk konfirmasi:`);
  if ((await tools.ask()).trim() !== database.name) fail("konfirmasi tidak cocok; tidak ada yang dihapus");
  if (made) {
    await tools.job("db-remove", { id: database.id, name: database.name, withoutBackup: true }, connectionSpace(ctx.paths), `${database.name} (${database.id})`);
    return;
  }
  await forget(ctx, database.id);
  tools.audit(`db-forget ${database.name} (${database.id})`);
  ctx.sys.log(`✓ Database "${database.name}" dikeluarkan dari daftar.`);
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
  const [name = "", app = ""] = names;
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
      return remove(own, tools, name, { withoutBackup: flags.has("--tanpa-cadangan"), leave: flags.has("--lupakan") });
  }
}
