// @ts-check
// Client programs of a database (psql, mariadb, dumps) in a unit of their own: a user that exists only while it runs,
// no rights, and the quota of the space. A server that is asked, and SQL that is sent, belong to somebody else, so such a
// program may reach nothing that an app of the space could not reach. The password goes in through standard input, because
// arguments, the environment of a unit, and files are visible to others.
import { randomBytes, X509Certificate } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DeployError } from "./errors.js";
import { requireSpace, sliceName } from "./spaces.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {import("./databases.js").Connection} Connection */

/** The certificate of the user inside the unit; its /tmp is its own. */
const CA_FILE = "/tmp/shiplite-ca.pem";
/** The plugins of MariaDB's client that never send the password as it is, inside the unit. */
const PLUGIN_DIR = "/tmp/shiplite-plugins";
const SAFE_PLUGINS = ["caching_sha2_password.so", "client_ed25519.so", "sha256_password.so"];
const SYSTEM_CA_FILE = "/etc/ssl/certs/ca-certificates.crt";
/** Of one program. The space may have less, or no quota at all. */
const MEMORY_MAX_MB = 512;
const TASKS_MAX = 64;
/** After SIGTERM. */
const STOP_SEC = 2;
/** A unit is started within this time, or not at all; also the least age of a folder that a run left behind. */
const START_MS = 5_000;
/** Exit code of `systemctl stop` for a unit that is gone already. */
const NOT_LOADED = 5;
const LEFT_MS = 10 * 60_000;

// ---- The connection -----------------------------------------------------------------------

const DEFAULT_PORT = { postgres: 5432, mariadb: 3306, mysql: 3306 };
/** Start of an address, before a driver such as "+pymysql". @type {Record<string, Connection["engine"]>} */
const SCHEMES = { postgres: "postgres", postgresql: "postgres", pgsql: "postgres", mysql: "mysql", mysql2: "mysql", mariadb: "mariadb" };
/** Strict: a character that has a meaning in an address stands for itself only when it is encoded. */
const URL_RE = /^([a-z0-9]+)(?:\+[a-z0-9_]+)?:\/\/([^:@/?#\s]*)(?::([^@/?#\s]*))?@(\[[0-9a-f:.]+\]|[^:@/?#[\]\s]*)(?::(\d{1,5}))?\/([^/?#\s]*)(?:\?([^#\s]*))?$/i;
const HOST_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const LOCAL_RE = /^(?:localhost|127\.\d+\.\d+\.\d+|::1)$/i;
/** Options that would send the app to another server or user than the one that is tested, or that hold a password. Without - and _. */
const REFUSED_OPTION_RE = /^(?:host|hostaddr|port|socket|unixsocket|socketpath|dbname|database|user|username|service|servicefile|passfile|passwd|pwd|.*password.*)$/;
/** Options about encryption, of libpq, MySQL and the drivers of apps, and what their values ask for. */
const TLS_OPTION_RE = /^(?:sslmode|ssl|usessl|requiressl|tls|sslaccept)$/;
const TLS_WEAK_RE = /^(?:disabled?|allow|prefer|preferred|false|no|off|0)$/;
const TLS_UNCHECKED_RE = /^(?:noverify|skipverify|acceptinvalidcerts)$/;
const TLS_STRONG_RE = /^(?:required?|true|yes|on|1)$/;
const TLS_CHECKED_RE = /^(?:verifyca|verifyfull|verifyidentity|strict)$/;
/** An object for the TLS of Node, in JSON: ssl={"rejectUnauthorized":false}. */
const TLS_OBJECT_RE = /^\{/;
const REJECT_RE = /["']?rejectunauthorized["']?\s*:\s*["']?(\w+)/;
/** Options about the certificate only: they do not ask for encryption when they skip it. */
const CERTIFICATE_OPTION_RE = /^(?:verifyservercertificate|sslverifycert|sslverifyservercert|(?:ssl\[)?rejectunauthorized\]?)$/;
const TRUST_OPTION = "trustservercertificate";
const YES_RE = /^(?:true|yes|on|1)$/;
const NO_RE = /^(?:false|no|off|0)$/;
const MAX_URL = 4096;
const MAX_CA = 64 * 1024;

/** @param {string} text */
const problem = (text) => new DeployError(text);

/** @param {unknown} value @param {string} what @param {number} max */
function checkText(value, what, max) {
  if (typeof value !== "string" || value === "") throw problem(`${what} wajib diisi`);
  if (value.length > max) throw problem(`${what} paling panjang ${max} karakter`);
  if (/\p{Cc}/u.test(value)) throw problem(`${what} tidak boleh berisi baris baru atau karakter kontrol`);
  // Programs read this as an option, also in places where nobody expects it.
  if (value.startsWith("-")) throw problem(`${what} tidak boleh diawali tanda -`);
}

/** @param {string} text @returns {string} */
function decoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    throw problem("alamat database tidak dapat dibaca: tanda % harus diikuti dua angka heksadesimal; tanda % di kata sandi ditulis %25");
  }
}

/** "ssl-mode", "ssl_mode", and "sslMode" are the same. @param {string} text */
const plainWord = (text) => decoded(text).toLowerCase().replace(/[-_]/g, "");

/** @param {string} options */
function checkOptions(options) {
  if (typeof options !== "string" || options.length > 1024 || !/^[\x21-\x7e]*$/.test(options) || options.includes("#")) throw problem("opsi alamat database tidak sah");
  for (const option of options.split("&")) {
    if (REFUSED_OPTION_RE.test(plainWord(option.split("=")[0] ?? ""))) throw problem("opsi alamat database tidak boleh berisi alamat, pengguna, atau kata sandi; tuliskan di bagiannya masing-masing");
  }
}

/**
 * What an option asks for. "weak": encryption is not needed; "strong": encryption; "checked": also a certificate that is
 * checked; "unchecked": encryption without that; "any-certificate": no check, and nothing about encryption.
 * @typedef {"weak" | "strong" | "checked" | "unchecked" | "any-certificate"} TlsWish
 */

/** @param {string} name @param {string} value both as plainWord makes them @returns {TlsWish | null} null = nothing about encryption */
function tlsWish(name, value) {
  if (name === TRUST_OPTION || CERTIFICATE_OPTION_RE.test(name)) {
    const [check, skip] = name === TRUST_OPTION ? [NO_RE, YES_RE] : [YES_RE, NO_RE];
    return check.test(value) ? "checked" : skip.test(value) ? "any-certificate" : null;
  }
  if (!TLS_OPTION_RE.test(name)) return null;
  if (TLS_OBJECT_RE.test(value)) {
    const reject = REJECT_RE.exec(value)?.[1];
    return reject === undefined ? "strong" : YES_RE.test(reject) ? "checked" : "unchecked";
  }
  if (TLS_WEAK_RE.test(value)) return "weak";
  if (TLS_UNCHECKED_RE.test(value)) return "unchecked";
  if (TLS_CHECKED_RE.test(value)) return "checked";
  return TLS_STRONG_RE.test(value) ? "strong" : null;
}

/** @param {string} options */
const tlsWishes = (options) =>
  new Set(
    options.split("&").map((option) => {
      const [name = ""] = option.split("=");
      return tlsWish(plainWord(name), plainWord(option.slice(name.length + 1)));
    }),
  );

/**
 * The protection when the request does not name one. This server has no certificate for its own address, and nothing leaves
 * it, so there the address may ask for more; for another server the default is the most there is.
 * @param {unknown} host
 * @param {string} options
 * @returns {Connection["tls"]}
 */
function defaultTls(host, options) {
  if (typeof host !== "string" || !LOCAL_RE.test(host)) return "verify";
  const wishes = tlsWishes(options);
  if (wishes.has("checked")) return "verify";
  return wishes.has("strong") || wishes.has("unchecked") ? "unverified" : "off";
}

/**
 * The app gets the options in its address, so they may not ask for something else than what is tested.
 * @param {string} options
 * @param {Connection["tls"]} tls
 */
function checkTlsOptions(options, tls) {
  const wishes = tlsWishes(options);
  if (tls !== "off" && wishes.has("weak")) {
    throw problem("opsi alamat database mengizinkan sambungan tanpa enkripsi, sedangkan sambungan ini harus terenkripsi. Hapus opsi enkripsi itu dari alamat, atau pilih sambungan tanpa enkripsi");
  }
  if (tls === "off" && (wishes.has("strong") || wishes.has("checked") || wishes.has("unchecked"))) {
    throw problem("opsi alamat database mewajibkan enkripsi, sedangkan sambungan ini tanpa enkripsi. Hapus opsi enkripsi itu dari alamat, atau pilih sambungan terenkripsi");
  }
  if (tls === "unverified" && wishes.has("checked")) {
    throw problem("opsi alamat database mewajibkan pemeriksaan sertifikat, sedangkan sambungan ini tanpa pemeriksaan itu. Hapus opsi itu dari alamat, atau pilih sambungan dengan pemeriksaan sertifikat");
  }
  if (tls === "verify" && (wishes.has("unchecked") || wishes.has("any-certificate"))) {
    throw problem("opsi alamat database melewati pemeriksaan sertifikat, sedangkan sertifikatnya harus diperiksa. Hapus opsi itu dari alamat, atau setujui sambungan tanpa pemeriksaan sertifikat");
  }
}

/** @param {unknown} ca */
function checkCertificate(ca) {
  const wrong = "sertifikat harus berupa teks PEM yang diawali -----BEGIN CERTIFICATE-----";
  if (typeof ca !== "string" || ca.length > MAX_CA) throw problem(wrong);
  const blocks = ca.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g) ?? [];
  // Nothing beside it: a private key does not belong here.
  if (blocks.length === 0 || (ca.match(/-----BEGIN /g) ?? []).length !== blocks.length) throw problem(wrong);
  try {
    for (const block of blocks) new X509Certificate(block);
  } catch {
    throw problem("sertifikat tidak dapat dibaca");
  }
}

/**
 * No field may be read as an option, a socket, a file, or more than one server.
 * @param {Connection} connection
 * @throws {DeployError} names the field, never its value
 */
export function checkConnection({ engine, host, port, database, user, password, tls, ca, options }) {
  if (typeof engine !== "string" || !Object.hasOwn(DEFAULT_PORT, engine)) throw problem("jenis database harus postgres, mariadb, atau mysql");
  checkText(host, "alamat server database", 253);
  if (!HOST_RE.test(host) && !(net.isIPv6(host) && !host.includes("%"))) throw problem("alamat server database harus berupa satu nama domain atau alamat IP, tanpa port");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw problem("port database harus berupa angka 1 sampai 65535");
  checkText(database, "nama database", 128);
  checkText(user, "nama pengguna database", 128);
  if (typeof password !== "string" || password.length > 1024) throw problem("kata sandi database harus berupa teks, paling panjang 1024 karakter");
  // The first line of the input is the password, and what follows it is SQL.
  if (/\p{Cc}/u.test(password)) throw problem("kata sandi database tidak boleh berisi baris baru atau karakter kontrol");
  if (tls !== "off" && tls !== "verify" && tls !== "unverified") throw problem("tls harus off, verify, atau unverified");
  if (ca !== null) checkCertificate(ca);
  checkOptions(options);
}

/** @param {unknown} url */
function readUrl(url) {
  const match = typeof url === "string" && url.length <= MAX_URL ? URL_RE.exec(url.trim()) : null;
  const [, scheme = "", user = "", password = "", host = "", port, database = "", options = ""] = match ?? [];
  const name = scheme.toLowerCase();
  if (match === null || !Object.hasOwn(SCHEMES, name)) {
    throw problem("alamat database tidak dapat dibaca. Bentuknya postgresql://pengguna:sandi@alamat:port/nama atau mysql://…; karakter khusus di pengguna dan kata sandi ditulis dalam bentuk %, misalnya @ menjadi %40 dan / menjadi %2F");
  }
  return {
    engine: SCHEMES[name],
    host,
    port: port === undefined ? undefined : Number(port),
    user: decoded(user),
    password: decoded(password),
    database: decoded(database),
    options,
  };
}

/**
 * The connection in a request: its parts, or `{ url }` with optional tls and ca. Options of the address about encryption
 * (sslmode) never change a tls that is given, and never ask for less than the default: then they are refused.
 * @param {unknown} input
 * @returns {Connection}
 * @throws {DeployError} names what is wrong, never a value
 */
export function readConnection(input) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw problem("data koneksi database wajib diisi");
  const given = /** @type {Record<string, any>} */ (input);
  if (given.url !== undefined && ["host", "port", "database", "user", "password"].some((field) => given[field] !== undefined)) {
    throw problem("isi alamat lengkap atau bagian-bagiannya, tidak keduanya");
  }
  const parts = given.url === undefined ? given : readUrl(given.url);
  const host = typeof parts.host === "string" ? parts.host.replace(/^\[(.*)\]$/, "$1") : parts.host;
  const options = typeof parts.options === "string" ? parts.options.replace(/^\?/, "") : (parts.options ?? "");
  const connection = {
    engine: parts.engine,
    host,
    port: parts.port === undefined ? DEFAULT_PORT[/** @type {Connection["engine"]} */ (parts.engine)] : parts.port,
    database: parts.database,
    user: parts.user,
    password: parts.password,
    tls: given.tls ?? (typeof options === "string" ? defaultTls(host, options) : "verify"),
    ca: given.ca ?? null,
    options,
  };
  checkConnection(connection);
  checkTlsOptions(connection.options, connection.tls);
  return connection;
}

/**
 * May the client end up on a connection to another server that is not encrypted? With tls "unverified" MariaDB's client goes
 * on without encryption when the server says that it has none, and whoever reads along can say that too.
 * @param {Connection} connection
 */
const mayBeOpen = ({ engine, host, tls }) => !LOCAL_RE.test(host) && (tls === "off" || (tls === "unverified" && engine !== "postgres"));

/** @param {Connection} connection */
const caFile = ({ ca }, /** @type {string} */ otherwise) => (ca === null ? otherwise : CA_FILE);

/**
 * PostgreSQL reads the connection from here: a database name in an argument would be read as an address when it looks
 * like one.
 * @param {Connection} connection
 * @returns {Record<string, string>}
 */
function connectionEnv(connection) {
  const { engine, host, port, database, user, tls } = connection;
  if (engine !== "postgres") return {};
  return {
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: user,
    PGDATABASE: database,
    PGSSLMODE: { off: "disable", verify: "verify-full", unverified: "require" }[tls],
    ...(tls === "verify" ? { PGSSLROOTCERT: caFile(connection, "system") } : {}),
    // Never the password as it is, whatever the server asks for.
    ...(mayBeOpen(connection) ? { PGREQUIREAUTH: "!password" } : {}),
  };
}

/**
 * The arguments that must come directly after the name of a client program; the name of the database is not among them.
 * @param {Connection} connection
 * @param {"mariadb" | "mysql"} [client] whose program it is (clientTools)
 * @returns {string[]} none for PostgreSQL: runClient sets its environment
 */
export function connectionArgs(connection, client = "mariadb") {
  const { engine, host, port, user, tls } = connection;
  if (engine === "postgres") return [];
  const mysql = {
    // Without encryption the password goes out under a key that the server sends and nobody checks.
    off: ["--ssl-mode=DISABLED", ...(LOCAL_RE.test(host) ? ["--get-server-public-key"] : [])],
    unverified: ["--ssl-mode=REQUIRED"],
    // Off by default; MariaDB's client allows it here too.
    verify: ["--ssl-mode=VERIFY_IDENTITY", `--ssl-ca=${caFile(connection, SYSTEM_CA_FILE)}`, "--enable-cleartext-plugin"],
  };
  const mariadb = {
    off: ["--skip-ssl"],
    // Does not insist on encryption: see mayBeOpen, and the check of the greeting in runClient.
    unverified: ["--ssl", "--skip-ssl-verify-server-cert"],
    verify: ["--ssl", "--ssl-verify-server-cert", `--ssl-ca=${caFile(connection, SYSTEM_CA_FILE)}`],
  };
  // Over TCP, because "localhost" otherwise is the socket.
  const plugins = mayBeOpen(connection) ? [`--plugin-dir=${PLUGIN_DIR}`] : [];
  return ["--no-defaults", "--protocol=tcp", `--host=${host}`, `--port=${port}`, `--user=${user}`, ...(client === "mysql" ? mysql : mariadb)[tls], ...plugins];
}

/** @param {string} text @param {Connection} connection */
export const withoutPassword = (text, { password }) => (password === "" ? text : text.replaceAll(password, "<rahasia>"));

// ---- The unit -----------------------------------------------------------------------------

/** Reads the password, so that it is in the environment of the program only. */
const START = 'IFS= read -r PGPASSWORD; MYSQL_PWD=$PGPASSWORD; export PGPASSWORD MYSQL_PWD; exec "$@"';

/**
 * For a program without input, such as a dump: nothing else tells it that who asked for it is gone, and it would go on for
 * hours. Its input ends when that process ends, however that happens, because realPipe holds it open (hold).
 */
const START_WATCHED = 'IFS= read -r PGPASSWORD; MYSQL_PWD=$PGPASSWORD; export PGPASSWORD MYSQL_PWD; exec 3<&0 </dev/null; "$@" 3<&- & program=$!; { read -r _ <&3; kill -9 "$program"; } >/dev/null 2>&1 & wait "$program"; exit $?';

/**
 * In front of START: the program of lib/db-probe.js looks at the greeting of the server. It runs before the password is
 * read, and without the input.
 */
const CHECK_GREETING = '"$1" "$2" "$3" "$4" "$5" </dev/null || exit 1; shift 5; ';

/** Mounts for connectionArgs: without the plugins that send the password as it is. @param {PlatformPaths} paths */
function safePlugins({ root }) {
  const libraries = path.join(root, "usr", "lib");
  const folders = fs.existsSync(libraries) ? fs.readdirSync(libraries).filter((name) => name.endsWith("-linux-gnu")) : [];
  return folders
    .flatMap((name) => SAFE_PLUGINS.map((plugin) => path.join(libraries, name, "libmariadb3", "plugin", plugin)))
    .filter((file) => fs.existsSync(file))
    .map((file) => `BindReadOnlyPaths=${file}:${PLUGIN_DIR}/${path.basename(file)}`);
}

/** Folders with a certificate of runs that were killed. A unit needs its folder only while it starts. @param {string} parent */
function removeLeftFolders(parent) {
  if (!fs.existsSync(parent)) return;
  for (const name of fs.readdirSync(parent).filter((entry) => entry.startsWith("db-ca-"))) {
    const folder = path.join(parent, name);
    const { mtimeMs } = fs.statSync(folder, { throwIfNoEntry: false }) ?? { mtimeMs: Number.POSITIVE_INFINITY };
    if (Date.now() - mtimeMs > LEFT_MS) fs.rmSync(folder, { recursive: true, force: true });
  }
}

/** @param {PlatformPaths} paths */
const sandbox = (paths) => [
  "DynamicUser=yes",
  "NoNewPrivileges=yes",
  "PrivateDevices=yes",
  "PrivateTmp=yes",
  "ProtectSystem=strict",
  "ProtectHome=yes",
  "ProtectProc=invisible",
  "ProtectKernelTunables=yes",
  "ProtectKernelModules=yes",
  "ProtectControlGroups=yes",
  "LockPersonality=yes",
  "RestrictSUIDSGID=yes",
  "CapabilityBoundingSet=",
  `TemporaryFileSystem=${paths.apps}:ro`,
  "InaccessiblePaths=-/run/dbus -/run/user -/run/shiplite -/run/postgresql -/run/mysqld -/etc/shiplite -/var/lib/shiplite",
  "LimitCORE=0",
  `MemoryMax=${MEMORY_MAX_MB}M`,
  `TasksMax=${TASKS_MAX}`,
  // When the quota of the space is used up, this program ends and not an app.
  "OOMScoreAdjust=1000",
];

/**
 * How the unit ended. systemd-run writes that after everything the program wrote.
 * @param {import("./system.js").RunResult} result
 * @returns {{ status: "ok" | "failed" | "timeout" | "out-of-memory", stderr: string }}
 */
function outcome({ status, stderr }) {
  const at = stderr.lastIndexOf("Finished with result: ");
  const report = at < 0 ? "" : stderr.slice(at);
  const text = (at < 0 ? stderr : stderr.slice(0, at)).replace(/^Running as unit: .*\n/, "");
  const result = /^Finished with result: (\S+)/.exec(report)?.[1];
  if (result === "timeout") return { status: "timeout", stderr: text };
  if (result === "oom-kill") return { status: "out-of-memory", stderr: text };
  // A unit that is stopped from outside, such as with its space, ends with status 0 and "success" too.
  const finished = /^Main processes terminated with: code=exited\/status=0$/m.test(report);
  return { status: status === 0 && result === "success" && finished ? "ok" : "failed", stderr: text };
}

/** @param {string} password @param {string | AsyncIterable<Buffer> | undefined} input */
async function* withPassword(password, input) {
  yield `${password}\n`;
  if (typeof input === "string") yield input;
  else if (input !== undefined) yield* input;
}

/**
 * @typedef {object} ClientRequest
 * @property {string} space
 * @property {Connection} connection
 * @property {string[]} argv program with connectionArgs and its own arguments; without secrets
 * @property {string | AsyncIterable<Buffer>} [input]
 * @property {string} [output] a new file for its output, 600; removed unless the work succeeded
 * @property {number} limitSec
 * @property {AbortSignal} [signal] ends it; its reason is then thrown
 */
/**
 * @typedef {{ status: "ok" | "failed" | "timeout" | "out-of-memory", stdout: string, stderr: string }} ClientResult
 *   the first and the last 64 KB
 */

/**
 * Run a client program for a connection. With tls "unverified" MariaDB's client is started only when the server offers
 * encryption, which the client itself does not insist on.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {ClientRequest} request
 * @returns {Promise<ClientResult>}
 * @throws {DeployError} the space or the connection cannot be used; nothing was started
 */
export function runClient(ctx, request) {
  const { engine, tls, host, port } = request.connection;
  const check = engine !== "postgres" && tls === "unverified";
  return runUnit(ctx, request, check ? [ctx.paths.nodeBin, path.join(import.meta.dirname, "db-probe.js"), "greeting", host, String(port)] : []);
}

/**
 * runClient without the check of the greeting: only for the program of lib/db-probe.js, which does it itself.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {ClientRequest} request
 * @param {string[]} [check] five words: the command that must succeed first
 * @returns {Promise<ClientResult>}
 */
export async function runUnit({ paths, sys }, { space, connection, argv, input, output, limitSec, signal }, check = []) {
  requireSpace(paths, space);
  checkConnection(connection);
  const { ca, password } = connection;
  const unit = `shiplite-db-${randomBytes(6).toString("hex")}`;
  // The program would take the end of its input for the end of the work. The unit may not have started yet.
  const stop = async () => {
    const kill = () => sys.run("systemctl", ["kill", "--kill-whom=all", "--signal=SIGKILL", `${unit}.service`]).status === 0;
    let killed = kill();
    for (let waited = 0; !killed && waited < START_MS; waited += 100) {
      await sys.sleep(100);
      killed = kill();
    }
    const { status } = sys.run("systemctl", ["stop", `${unit}.service`]);
    if (killed && (status === 0 || status === NOT_LOADED)) return;
    sys.log(`! Unit ${unit} tidak dapat dihentikan setelah masukannya terputus (kode ${status}); unit itu berakhir sendiri paling lama ${limitSec + STOP_SEC} detik setelah dimulai.`);
    throw new Error("the unit was not stopped");
  };
  const parent = path.dirname(paths.jobSecrets);
  removeLeftFolders(parent);
  let folder = "";
  const abort = () => void stop().catch(() => {}); // logged there
  try {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", abort);
    /** @type {string[]} */
    const mounts = connection.engine !== "postgres" && mayBeOpen(connection) ? safePlugins(paths) : [];
    if (ca !== null) {
      fs.mkdirSync(parent, { recursive: true });
      folder = fs.mkdtempSync(path.join(parent, "db-ca-"));
      const file = path.join(folder, "ca.pem");
      fs.writeFileSync(file, ca);
      fs.chmodSync(file, 0o644);
      mounts.push(`BindReadOnlyPaths=${file}:${CA_FILE}`);
    }
    const result = await sys.pipe(
      "systemd-run",
      [
        "--wait",
        "--pipe",
        "--collect",
        `--unit=${unit}`,
        "--expand-environment=no",
        "--description=Shiplite database client",
        `--slice=${sliceName(space)}`,
        ...[...sandbox(paths), ...mounts, `RuntimeMaxSec=${limitSec}`, `TimeoutStopSec=${STOP_SEC}`].flatMap((property) => ["--property", property]),
        // Messages in English, because db-probe.js reads them.
        ...Object.entries({ LC_ALL: "C.UTF-8", ...connectionEnv(connection) }).map(([name, value]) => `--setenv=${name}=${value}`),
        "--",
        "/bin/sh",
        "-c",
        `${check.length === 0 ? "" : CHECK_GREETING}${input === undefined ? START_WATCHED : START}`,
        "sh",
        ...check,
        ...argv,
      ],
      { source: withPassword(password, input), output, stop, hold: input === undefined },
    );
    const { status, stderr } = outcome(result);
    if (signal?.aborted && output !== undefined) fs.rmSync(output, { force: true });
    signal?.throwIfAborted();
    if (status !== "ok" && output !== undefined) fs.rmSync(output, { force: true });
    return { status, stdout: result.stdout, stderr: withoutPassword(stderr, connection) };
  } finally {
    signal?.removeEventListener("abort", abort);
    if (folder !== "") fs.rmSync(folder, { recursive: true, force: true });
  }
}
