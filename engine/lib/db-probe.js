// @ts-check
// Test of a connection: address known → port answers → password accepted → database there → tables can be made. All of it
// runs in one unit without rights (lib/db-run.js), in which this file is the program: it looks up the address, opens the
// port, and starts psql or mariadb. It reports only what it saw; what that means is decided outside, in testConnection.
// runClient uses it too, as `db-probe.js greeting <host> <port>`: does a MariaDB or MySQL server offer encryption?
import { spawn } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";

/** @typedef {import("./databases.js").Connection} Connection */
/** @typedef {"address" | "port" | "login" | "database" | "create-table"} Step */
/** @typedef {{ step: Step, ok: boolean, ms: number, problem: string | null }} StepResult */
/** @typedef {{ steps: StepResult[], server: { product: "postgres" | "mariadb" | "mysql", version: string } | null, encrypted: boolean | null }} TestResult */

/**
 * What the program in the unit is asked. command: without the password, which is in its environment; greeting: start it
 * only when the server offers encryption.
 * @typedef {{ host: string, port: number, command: string[], script: string, greeting: boolean, limitMs: number }} Question
 */
/**
 * What it answers, one line of JSON for each part that it reached.
 * @typedef {{ part: "address" | "port", ms: number, error: string | null }
 *   | { part: "client", ms: number, error: string | null, lines: string[], marks: number[], stderr: string }} Report
 *   error: null, "TIMEOUT", "EXIT", "NO-TLS", or a code such as ECONNREFUSED; lines: the first three; marks: when each came
 */

// ---- In the unit --------------------------------------------------------------------------

const LOOKUP_MS = 5_000;
const CONNECT_MS = 5_000;
const GREETING_MS = 10_000;
const KEEP_CHARS = 4_096;
const KEEP_LINES = 3;
/** In the capabilities of a server: it can go on with TLS. */
const CLIENT_SSL = 0x0800;

/** @param {unknown} error */
const codeOf = (error) => {
  // With more than one address there is an error for each.
  const { code, errors } = /** @type {{ code?: string, errors?: { code?: string }[] }} */ (error);
  return code ?? errors?.[0]?.code ?? "UNKNOWN";
};

/** @param {number} ms @returns {Promise<never>} */
const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject({ code: "TIMEOUT" }), Math.max(0, ms)));

/** @param {string} host @param {number} port @returns {Promise<net.Socket>} still open */
const connect = (host, port) =>
  new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 2_000 });
    socket.once("error", reject).once("connect", () => resolve(socket));
  });

/**
 * What the first packet of a MariaDB or MySQL server says about encryption. Nothing is sent to it.
 * @param {net.Socket} socket just connected; closed afterwards
 * @returns {Promise<{ error: string | null, stderr: string }>} stderr: as the client would write it
 */
const readGreeting = (socket) =>
  new Promise((resolve, reject) => {
    const other = { error: "EXIT", stderr: "no greeting of a MariaDB or MySQL server" };
    let data = Buffer.alloc(0);
    /** @param {{ error: string | null, stderr: string }} result */
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.on("error", reject).on("end", () => done(other));
    socket.on("data", (part) => {
      data = Buffer.concat([data, part]);
      if (data.length < 4) return;
      const size = data.readUIntLE(0, 3);
      // Such as "HTTP": the length of a greeting is far below this.
      if (size > KEEP_CHARS) return done(other);
      if (data.length < 4 + size) return;
      const packet = data.subarray(4, 4 + size);
      if (packet[0] === 0xff && size >= 3) return done({ error: "EXIT", stderr: `ERROR ${packet.readUInt16LE(1)} (HY000): ${packet.toString("utf8", 3).replace(/^#.{5}/, "")}` });
      // Protocol 10: version, 0, thread (4), scramble (8), 0, capabilities.
      const at = packet.indexOf(0, 1) + 14;
      if (packet[0] !== 10 || at === 13 || packet.length < at + 2) return done(other);
      done((packet.readUInt16LE(at) & CLIENT_SSL) === 0 ? { error: "NO-TLS", stderr: "the server does not offer encryption; no password was sent" } : { error: null, stderr: "" });
    });
  });

/**
 * @param {string[]} command
 * @param {string} script
 * @param {number} limitMs
 * @returns {Promise<Omit<Extract<Report, { part: "client" }>, "part" | "ms">>}
 */
function runCommand([program = "", ...args], script, limitMs) {
  const start = performance.now();
  return new Promise((resolve) => {
    const child = spawn(program, args);
    let [stdout, stderr] = ["", ""];
    /** @type {number[]} */
    const marks = [];
    /** @type {string | null} */
    let error = null;
    const timer = setTimeout(() => {
      error = "TIMEOUT";
      child.kill("SIGKILL");
    }, Math.max(0, limitMs));
    child.stdout.setEncoding("utf8").on("data", (/** @type {string} */ text) => {
      stdout = (stdout + text).slice(0, KEEP_CHARS);
      for (let lines = Math.min(KEEP_LINES, stdout.split("\n").length - 1); marks.length < lines; ) marks.push(performance.now() - start);
    });
    child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ text) => {
      stderr = (stderr + text).slice(0, KEEP_CHARS);
    });
    child.stdin.on("error", () => {}); // it ended before it read everything
    child.on("error", (failure) => {
      error = codeOf(failure);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) error ??= "EXIT";
      resolve({ error, lines: stdout.split("\n").slice(0, marks.length), marks, stderr });
    });
    child.stdin.end(script);
  });
}

/** @param {Question} question @param {(report: Report) => void} report */
async function answer({ host, port, command, script, greeting, limitMs }, report) {
  const start = performance.now();
  const left = () => limitMs - (performance.now() - start);
  /** @param {"address" | "port"} part @param {() => Promise<unknown>} work @param {number} most */
  const attempt = async (part, work, most) => {
    const begin = performance.now();
    /** @type {string | null} */
    let error = null;
    try {
      await Promise.race([work(), timeout(Math.min(most, left()))]);
    } catch (failure) {
      error = codeOf(failure);
    }
    report({ part, ms: performance.now() - begin, error });
    return error === null;
  };
  if (!(await attempt("address", () => dns.promises.lookup(host), LOOKUP_MS))) return;
  // The greeting comes from the same connection: MySQL counts those that end without a login, and after a number of them
  // in a row (max_connect_errors) it blocks this server, also for the apps on it.
  const opening = connect(host, port);
  if (!(await attempt("port", () => opening, CONNECT_MS))) return;
  const begin = performance.now();
  if (!greeting) (await opening).destroy();
  const refused = greeting ? await greetingProblem(opening, left()) : null;
  const seen = refused === null ? await runCommand(command, script, left()) : { ...refused, lines: [], marks: [] };
  report({ part: "client", ms: performance.now() - begin, ...seen });
}

/** @param {Promise<net.Socket>} opening @param {number} limitMs @returns {Promise<{ error: string, stderr: string } | null>} null = it offers encryption */
async function greetingProblem(opening, limitMs) {
  try {
    const { error, stderr } = await Promise.race([opening.then(readGreeting), timeout(limitMs)]);
    return error === null ? null : { error, stderr };
  } catch (failure) {
    const code = codeOf(failure);
    return { error: code === "TIMEOUT" ? code : "EXIT", stderr: `no greeting of a MariaDB or MySQL server (${code})` };
  }
}

async function main() {
  const [what, host = "", port] = process.argv.slice(2);
  if (what === "greeting") {
    const refused = await greetingProblem(connect(host, Number(port)), GREETING_MS);
    if (refused !== null) fs.writeSync(2, `${refused.stderr}\n`);
    process.exit(refused === null ? 0 : 1);
  }
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
  await answer(JSON.parse(input), (report) => process.stdout.write(`${JSON.stringify(report)}\n`));
  // A lookup that hangs would keep the process.
  process.exit(0);
}

if (process.argv[1] === import.meta.filename) await main();

// ---- Outside ------------------------------------------------------------------------------

/** The unit ends the test when the program in it did not; together with the stop that stays below 20 seconds. */
const TEST_MS = 14_000;
const UNIT_SEC = 16;
const MAX_ORIGINAL = 300;

/**
 * Three answers, each on one line: signed in, version, and "t" when tables can be made.
 * @param {Connection} connection
 * @param {{ dir: string, client?: "mariadb" | "mysql" }} tools clientTools
 * @param {string[]} args connectionArgs
 */
function clientOf({ engine, database }, { dir, client = "mariadb" }, args) {
  if (engine === "postgres") {
    return {
      command: [`${dir}/psql`, "--no-psqlrc", "--no-password", "--quiet", "--no-align", "--tuples-only", "--set=ON_ERROR_STOP=1", "--file=-"],
      script: "SELECT 'login';\nSHOW server_version;\nCREATE TEMPORARY TABLE shiplite_test (id integer);\nSELECT has_schema_privilege(current_schema(), 'CREATE');\n",
    };
  }
  return {
    // The server may ask the client for a file of its own (LOAD DATA LOCAL).
    command: [`${dir}/${client}`, ...args, `--database=${database}`, "--local-infile=0", "--batch", "--skip-column-names", "--unbuffered"],
    script: "SHOW SESSION STATUS LIKE 'Ssl_cipher';\nSELECT VERSION(), @@version_comment;\nCREATE TEMPORARY TABLE shiplite_test (id integer);\nSELECT 't';\n",
  };
}

/** @param {Connection} connection */
const productName = ({ engine }) => (engine === "postgres" ? "PostgreSQL" : "MariaDB atau MySQL");

/** @param {string} code @param {number} ms @param {Connection} connection */
function networkProblem(code, ms, { host, port }) {
  switch (code) {
    case "ENOTFOUND":
      return `Alamat ${host} tidak dikenal. Periksa penulisannya.`;
    case "EAI_AGAIN":
      return `Alamat ${host} tidak dapat dicari karena layanan DNS tidak menjawab. Coba lagi sebentar lagi.`;
    case "ECONNREFUSED":
      return `Tidak ada layanan yang menerima sambungan di port ${port}.`;
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return `Alamat ${host} tidak dapat dijangkau dari server ini.`;
    case "TIMEOUT":
    case "ETIMEDOUT":
      return `Tidak ada jawaban dalam ${Math.round(ms / 1000)} detik. Mungkin firewall di sisi layanan database menutup port ${port} untuk server ini.`;
    default:
      return `Sambungan gagal (${code}).`;
  }
}

/** Refused after the password was accepted: only the database is wrong. */
const NO_DATABASE_RE = /database ".*" does not exist|permission denied for database|^ERROR 10(?:44|49)\b/m;

/** The first that fits. The texts of psql and of the server, and the codes of MariaDB and MySQL. @type {[RegExp, string][]} */
const LOGIN_PROBLEMS = [
  [/requested a cleartext password|Plugin '?(?:mysql_clear_password|dialog)'? (?:could not|cannot) be loaded/i, "Layanan database meminta kata sandi dikirim apa adanya. Itu hanya diizinkan jika sertifikatnya diperiksa."],
  [/server does not support SSL|SSL is required,? but the server (?:does not|doesn't) support it/i, "Layanan database tidak menyediakan sambungan terenkripsi."],
  [/no pg_hba\.conf entry.*(?:no encryption|SSL off)|insecure transport|requires? (?:a )?secure connection|SSL connection is required/i, "Layanan database mewajibkan sambungan terenkripsi."],
  [/password authentication failed|no password supplied|role ".*" does not exist|^ERROR (?:1045|1698)\b/im, "Nama pengguna atau kata sandi ditolak."],
  [/does not match host name|hostname mismatch|Validation of SSL server certificate failed/i, "Sertifikat layanan database dibuat untuk alamat lain."],
  [/certificate/i, "Sertifikat layanan database tidak dikenal. Unggah sertifikat dari penyedianya, atau setujui sambungan tanpa pemeriksaan sertifikat."],
  [/pg_hba\.conf|^ERROR 1130\b/im, "Layanan database tidak mengizinkan pengguna ini masuk dari server ini."],
  [/too many (?:clients|connections)|remaining connection slots|^ERROR (?:1040|1203|1226)\b/im, "Layanan database sudah mencapai batas koneksinya."],
  [/the database system is /i, "Layanan database sedang dinyalakan atau dihentikan. Coba lagi sebentar lagi."],
];
const OTHER_SERVICE_RE = /no greeting of a MariaDB or MySQL server|invalid response to SSL negotiation|server closed the connection|expected authentication request|^ERROR (?:2007|2012|2013)\b/im;

/** @param {string} text @param {Connection} connection */
function loginProblem(text, connection) {
  const known = LOGIN_PROBLEMS.find(([pattern]) => pattern.test(text))?.[1];
  if (known !== undefined) return known;
  return OTHER_SERVICE_RE.test(text) ? `Sambungan diputus, atau yang menjawab di port ${connection.port} bukan ${productName(connection)}.` : "Layanan database menolak sambungan.";
}

/** @param {string} text */
function tableProblem(text) {
  if (/read-only|during recovery|^ERROR (?:1290|1792)\b/im.test(text)) return "Database ini hanya dapat dibaca.";
  return /denied/i.test(text) ? "Pengguna ini tidak boleh membuat tabel di database ini." : "Tabel tidak dapat dibuat di database ini.";
}

/** What the server or its client wrote, on one line. @param {string} text without the password */
function original(text) {
  const line = text
    .replace(/^-{14}\n[^]*?\n-{14}\n/, "") // mariadb repeats the statement
    .replace(/^psql:(?: error:|<stdin>:\d+:) /gm, "")
    .replace(/connection to server at "[^"]*"(?: \([^)]*\))?, port \d+ failed: /g, "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
  if (line === "") return "";
  return ` Jawaban aslinya: ${line.length > MAX_ORIGINAL ? `${line.slice(0, MAX_ORIGINAL)}…` : line}`;
}

/** @param {string} text @returns {Report[]} */
const reportsOf = (text) =>
  text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return []; // cut off when the unit was stopped
    }
  });

/** The first number of "16.16 (Ubuntu 16.16-0ubuntu1)" or "10.11.14-MariaDB-0ubuntu1". @param {string} text */
const versionOf = (text) => /\d+(?:\.\d+)*/.exec(text)?.[0] ?? "";

/**
 * @param {Extract<Report, { part: "client" }>} report
 * @param {Connection} connection
 * @param {string} shown stderr of the client without the password. The cause comes from the text as it is: a password such as
 *   "password" would take the words out of it.
 * @returns {TestResult} the steps from "login" on
 */
function readClient({ ms, error, lines, marks, stderr }, connection, shown) {
  const { engine, database, tls } = connection;
  /** @type {StepResult[]} */
  const steps = [];
  const passed = (/** @type {Step} */ step, /** @type {number} */ took) => steps.push({ step, ok: true, ms: Math.round(took), problem: null });
  const failed = (/** @type {Step} */ step, /** @type {string} */ why, took = ms - (marks[steps.length - 1] ?? 0)) =>
    steps.push({ step, ok: false, ms: Math.round(took), problem: why });
  const told = original(shown);
  const inTime = `dalam ${Math.round(ms / 1000)} detik.`;
  const late = error === "TIMEOUT" ? `Layanan database tidak menjawab ${inTime}` : null;
  const [first, second, third] = lines;
  // psql refuses to go on without the encryption that was asked for; mariadb goes on, unless it checks the certificate.
  const cipher = engine === "postgres" ? tls !== "off" : first === undefined ? tls === "verify" : (first.split("\t")[1] ?? "") !== "";

  if (error === "NO-TLS" || (first !== undefined && tls !== "off" && !cipher)) {
    failed("login", "Layanan database tidak menyediakan sambungan terenkripsi.");
    return { steps, server: null, encrypted: false };
  }
  if (first === undefined) {
    if (late === null && NO_DATABASE_RE.test(stderr)) {
      passed("login", ms);
      failed("database", `Database ${database} tidak ada, atau pengguna ini tidak boleh membukanya.${told}`, 0);
      return { steps, server: null, encrypted: engine === "postgres" || tls === "verify" ? cipher : tls === "off" ? false : null };
    }
    // The server of another product waits for the client, as the client waits for it.
    failed("login", late === null ? `${loginProblem(stderr, connection)}${told}` : `Yang menjawab di port ${connection.port} tidak menjawab sebagai ${productName(connection)} ${inTime}`);
    return { steps, server: null, encrypted: null };
  }
  passed("login", marks[0] ?? 0);
  if (second === undefined) {
    failed("database", late ?? `Database ${database} tidak dapat dibaca.${told}`);
    return { steps, server: null, encrypted: cipher };
  }
  passed("database", (marks[1] ?? 0) - (marks[0] ?? 0));
  const product = engine === "postgres" ? "postgres" : /mariadb/i.test(second) ? "mariadb" : "mysql";
  if (third === "t") passed("create-table", (marks[2] ?? 0) - (marks[1] ?? 0));
  else if (third === undefined) failed("create-table", late ?? `${tableProblem(stderr)}${told}`);
  else failed("create-table", "Pengguna ini tidak boleh membuat tabel di schema bawaan database ini.");
  return { steps, server: { product, version: versionOf(second) }, encrypted: cipher };
}

/**
 * Test a connection as an app of the space would make it. Ends within 20 seconds.
 * @param {{ paths: import("./system.js").PlatformPaths, sys: import("./system.js").System }} ctx
 * @param {string} space
 * @param {Connection} connection
 * @returns {Promise<TestResult | { missing: string }>} missing: the package with the client program, which is not installed
 * @throws {DeployError} the test could not be done
 */
export async function testConnection(ctx, space, connection) {
  // Only here: in the unit this file runs without them.
  const [{ clientTools }, { connectionArgs, runUnit, withoutPassword }, { DeployError }] = await Promise.all([
    import("./db-service.js"),
    import("./db-run.js"),
    import("./errors.js"),
  ]);
  const tools = clientTools(ctx, connection.engine, null);
  if ("missing" in tools) return { missing: tools.missing };
  /** @type {Question} */
  const question = { host: connection.host, port: connection.port, greeting: connection.engine !== "postgres" && connection.tls === "unverified", limitMs: TEST_MS, ...clientOf(connection, tools, connectionArgs(connection, tools.client)) };
  const argv = [ctx.paths.nodeBin, import.meta.filename];
  const { status, stdout, stderr } = await runUnit(ctx, { space, connection, argv, input: JSON.stringify(question), limitSec: UNIT_SEC });

  /** @type {TestResult} */
  const result = { steps: [], server: null, encrypted: null };
  for (const report of reportsOf(stdout)) {
    if (report.part === "client") {
      if (report.error !== null && !["EXIT", "TIMEOUT", "NO-TLS"].includes(report.error)) throw new DeployError(`program klien database tidak dapat dijalankan (${report.error})`);
      const { steps, server, encrypted } = readClient(report, connection, withoutPassword(report.stderr, connection));
      return { steps: [...result.steps, ...steps], server, encrypted };
    }
    const { part, ms, error } = report;
    result.steps.push({ step: part, ok: error === null, ms: Math.round(ms), problem: error === null ? null : networkProblem(error, ms, connection) });
    if (error !== null) return result;
  }
  // The unit ended before its program did.
  if (status !== "timeout" && status !== "out-of-memory") {
    throw new DeployError(`tes koneksi tidak dapat dijalankan: ${stderr.trim().slice(-MAX_ORIGINAL) || "prosesnya berhenti di tengah jalan"}`);
  }
  const step = /** @type {Step[]} */ (["address", "port", "login"])[result.steps.length] ?? "login";
  const why =
    status === "timeout" ? "Tes melewati batas waktu." : "RAM untuk tes ini habis. Mungkin jatah RAM ruang ini sudah terpakai oleh aplikasinya, atau layanan database mengirim terlalu banyak data.";
  result.steps.push({ step, ok: false, ms: status === "timeout" ? UNIT_SEC * 1000 : 0, problem: why });
  return result;
}
